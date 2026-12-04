/* Paseo agents per task, read from each host's Paseo daemon with Paseo's own client
   (server/paseo-client.js; one websocket call returns every agent with its labels, which the CLI's
   JSON output drops).
   A host this copy can't reach directly (local: false, no target) is read from the report its
   own board copy writes into the synced data folder (`hosts/<serverId>.json`, via Syncthing).
   A host that can't be reached keeps its last known agents, marked offline, never dropped. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { connectDaemon } from './paseo-client.js';

const QUESTION = /❓\s*\*\*Q\d+/g;
const TICK_MS = Number(process.env.TB_AGENTS_EVERY_MS || 20000);
const REPORT_EVERY_MS = 60000; // rewrite an unchanged report this often, as a heartbeat
const REPORT_STALE_MS = 3 * 60000; // older report = that host (or its board copy) is down

/* Text of the agent's last reply: the assistant messages after its last tool call or user message. */
function lastReply(entries) {
  const parts = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const it = entries[i].item || {};
    if (it.type === 'assistant_message') parts.unshift(it.text || '');
    else if (it.type === 'reasoning') continue;
    else if (parts.length || it.type === 'user_message' || it.type === 'tool_call') break;
  }
  return parts.join('\n');
}

export class Agents {
  constructor({ hosts, stateDir, shareDir, log }) {
    this.hosts = hosts; // [{label, serverId, target?, local?}]
    this.shareDir = shareDir;
    this.lastReport = new Map(); // serverId -> {json, at}
    this.stateDir = stateDir;
    this.log = log;
    this.byHost = new Map(); // serverId -> {online, checkedAt, error, agents: [...]}
    this.replyCache = new Map(); // agentId -> {updatedAt, count}
  }

  async start() {
    await mkdir(this.stateDir, { recursive: true });
    if (this.shareDir) await mkdir(this.shareDir, { recursive: true });
    for (const h of this.hosts) {
      const saved = await readFile(join(this.stateDir, `agents-${h.serverId}.json`), 'utf8').then(JSON.parse, () => null);
      this.byHost.set(h.serverId, {
        online: false,
        checkedAt: saved?.checkedAt || null,
        error: 'not checked yet',
        agents: saved?.agents || [],
        names: saved?.names || {},
        manager: saved?.manager || null,
      });
    }
    await this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await Promise.all(this.hosts.map(h => this.refreshHost(h)));
    } finally {
      this.running = false;
    }
  }

  async refreshHost(h) {
    const prev = this.byHost.get(h.serverId);
    // No direct route (the other machine's daemon): use the report its own board copy syncs over.
    if (h.local === false && !h.target) return this.readReport(h, prev);
    let client;
    try {
      client = await connectDaemon({ target: h.target, stateDir: this.stateDir });
      const raw = [];
      let cursor;
      do {
        // Background agents too: a card's Links block may name one, and a note may go to it.
        const page = await client.fetchAgents({
          filter: { includeBackground: true },
          sort: [{ key: 'created_at', direction: 'desc' }],
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        raw.push(...page.entries.map(e => e.agent));
        cursor = page.pageInfo.nextCursor ?? undefined;
      } while (cursor);
      const live = raw.filter(a => !a.archivedAt);
      const agents = [];
      for (const a of live) {
        const l = a.labels || {};
        if (!l.project || !l.task) continue;
        agents.push(await this.describe(client, h, a, live));
      }
      // The manager: the one live agent labelled role=manager.
      const m = live.find(a => a.labels?.role === 'manager');
      const manager = m ? await this.describe(client, h, m, live) : null;
      // Every agent's title (archived too), for the Paseo chats linked in task notes; `running` for
      // the instant line when the owner moves a card (server/instant-line.js).
      const names = Object.fromEntries(
        raw.map(a => [a.id, { title: a.title || a.id.slice(0, 7), archived: !!a.archivedAt, running: !a.archivedAt && a.status === 'running' }]),
      );
      const entry = { online: true, checkedAt: new Date().toISOString(), error: null, agents, names, manager };
      this.byHost.set(h.serverId, entry);
      await writeFile(join(this.stateDir, `agents-${h.serverId}.json`), JSON.stringify({ checkedAt: entry.checkedAt, agents, names, manager }) + '\n');
      await this.writeReport(h, agents, names, manager);
    } catch (e) {
      const msg = e?.message || String(e);
      if (prev?.online !== false || prev?.error !== msg) this.log(`agents: ${h.label} unreachable: ${msg}`);
      this.byHost.set(h.serverId, { ...prev, online: false, error: msg });
    } finally {
      await client?.close().catch(() => {});
    }
  }

  /* Write this host's agents for the other board copy: when they change, else once a minute. */
  async writeReport(h, agents, names, manager) {
    if (!this.shareDir) return;
    const json = JSON.stringify({ agents, names, manager });
    const last = this.lastReport.get(h.serverId);
    if (last && last.json === json && Date.now() - last.at < REPORT_EVERY_MS) return;
    const path = join(this.shareDir, `${h.serverId}.json`);
    const tmp = join(this.shareDir, `.${h.serverId}.json.tmp`);
    await writeFile(tmp, JSON.stringify({ serverId: h.serverId, label: h.label, checkedAt: new Date().toISOString(), agents, names, manager }) + '\n');
    await rename(tmp, path);
    this.lastReport.set(h.serverId, { json, at: Date.now() });
  }

  async readReport(h, prev) {
    const r = this.shareDir ? await readFile(join(this.shareDir, `${h.serverId}.json`), 'utf8').then(JSON.parse, () => null) : null;
    if (!r || r.serverId !== h.serverId || !Array.isArray(r.agents)) {
      this.byHost.set(h.serverId, { ...prev, online: false, error: 'no report from that host yet' });
      return;
    }
    const fresh = Date.now() - Date.parse(r.checkedAt) < REPORT_STALE_MS;
    // Links and labels in the report are the other host's own; keep our label for that host.
    const agents = r.agents.map(a => ({ ...a, host: h.label }));
    const names = r.names && typeof r.names === 'object' ? r.names : prev?.names || {};
    const manager = r.manager ? { ...r.manager, host: h.label } : null;
    this.byHost.set(h.serverId, { online: fresh, checkedAt: r.checkedAt, error: fresh ? null : `last report ${r.checkedAt}`, agents, names, manager });
    if (fresh) await writeFile(join(this.stateDir, `agents-${h.serverId}.json`), JSON.stringify({ checkedAt: r.checkedAt, agents, names, manager }) + '\n');
  }

  async describe(client, h, a, live) {
    const pending = (a.pendingPermissions || []).length;
    let questions = 0;
    // Judge the main agent itself: helpers running under an idle main agent don't make it "working".
    if (a.status !== 'running') questions = await this.questions(client, a);
    const helpersWorking = live.filter(x => x.labels?.['paseo.parent-agent-id'] === a.id && x.status === 'running').length;
    const needs = pending + questions;
    return {
      host: h.label,
      serverId: h.serverId,
      agentId: a.id,
      title: a.title || a.id.slice(0, 7),
      status: a.status,
      state: needs ? 'needs-you' : a.status === 'running' ? 'working' : 'idle',
      needsCount: needs,
      pendingPermissions: pending,
      questions,
      helpersWorking,
      project: a.labels.project,
      task: a.labels.task,
      role: a.labels.role || null,
      updatedAt: a.updatedAt,
      link: {
        app: `paseo://h/${h.serverId}/agent/${a.id}`,
        web: `https://app.paseo.sh/h/${h.serverId}/agent/${a.id}`,
      },
    };
  }

  async questions(client, a) {
    const c = this.replyCache.get(a.id);
    if (c && c.updatedAt === a.updatedAt) return c.count;
    let count = 0;
    try {
      const tl = await client.fetchAgentTimeline(a.id, { direction: 'tail', limit: 40, timeout: 10000 });
      count = (lastReply(tl.entries || []).match(QUESTION) || []).length;
    } catch (e) {
      this.log(`agents: timeline of ${a.id.slice(0, 7)} failed: ${e?.message || e}`);
      return c?.count || 0;
    }
    this.replyCache.set(a.id, { updatedAt: a.updatedAt, count });
    return count;
  }

  /* Every agent with project/task labels, each marked with its host's online state. */
  all() {
    const out = [];
    for (const h of this.hosts) {
      const e = this.byHost.get(h.serverId);
      for (const a of e?.agents || []) out.push({ ...a, offline: !e.online });
    }
    return out;
  }

  /* The manager agent (role=manager) from whichever host has it, marked offline like the rest. */
  manager() {
    for (const h of this.hosts) {
      const e = this.byHost.get(h.serverId);
      if (e?.manager) return { ...e.manager, offline: !e.online };
    }
    return null;
  }

  hostsStatus() {
    return this.hosts.map(h => {
      const e = this.byHost.get(h.serverId) || {};
      return { label: h.label, serverId: h.serverId, online: !!e.online, checkedAt: e.checkedAt || null, error: e.error || null };
    });
  }

  /* This copy talks to that host's daemon itself (not only through its board copy's report). */
  canSend(serverId) {
    const h = this.hosts.find(x => x.serverId === serverId);
    return !!h && (h.local !== false || !!h.target);
  }

  /* Put a message in an agent's chat, as the owner (steer: a running turn takes it in, not stopped). */
  async send(serverId, agentId, text) {
    const h = this.hosts.find(x => x.serverId === serverId);
    if (!h || !this.canSend(serverId)) throw new Error(`no direct route to ${serverId}`);
    const client = await connectDaemon({ target: h.target, stateDir: this.stateDir });
    try {
      await client.sendAgentMessage(agentId, text, { activeTurnBehavior: 'steer' });
    } finally {
      await client.close().catch(() => {});
    }
  }

  /* The serverId of the host where this agent is running right now (its host's last list, host
     online), or null: idle, archived, unknown, or its host unreachable. */
  runningOn(id) {
    for (const h of this.hosts) {
      const e = this.byHost.get(h.serverId);
      if (e?.online && e.names?.[id]?.running) return h.serverId;
    }
    return null;
  }

  /* The serverId of the host that has this agent (from each host's last list), or null. */
  hostOf(id) {
    for (const h of this.hosts) if (this.byHost.get(h.serverId)?.names?.[id]) return h.serverId;
    return null;
  }

  /* {agentId: {title, host, archived}} for the given ids, from every host's last list. */
  names(ids) {
    const out = {};
    for (const h of this.hosts) {
      const n = this.byHost.get(h.serverId)?.names || {};
      for (const id of ids) if (n[id] && !out[id]) out[id] = { title: n[id].title, host: h.label, archived: !!n[id].archived };
    }
    return out;
  }

  /* Labels match the project name and the task title exactly (the task id also works). */
  forTask(task, project) {
    const rank = { 'needs-you': 0, working: 1, idle: 2 };
    return this.all()
      .filter(a => a.project === project?.name && (a.task === task.title || a.task === task.id))
      .sort((a, b) => rank[a.state] - rank[b.state] || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
}
