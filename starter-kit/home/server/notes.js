/* Notes for agents: the owner writes a note on a card, Home sends it to the
   right agent's Paseo chat, and the agent answers on the card (a comment through the task API).

   Who gets it (Q134), the first that fits:
     1. an agent working on the card (its project/task labels, or its chat linked in the notes),
     2. the agent that proposed the card (`from`), if not archived,
     3. the project's main agent (role=main with that project label),
     4. the manager (role=manager), which starts or picks an agent.

   Each note is one file in the synced data folder (`notes/<id>.json`). Every board copy sends the
   waiting notes for the agents on its own machine, so a note for a Mac agent waits until the Mac
   copy runs again (Q133). Only the copy that sends a note writes its file after it is made.

   A note can also be saved for later (state `held`): it waits until the owner taps
   "Send all notes" on Home, which sends every held note, one message per agent. */
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { splitDesc } from '../src/core/links-block.js';
import { newId } from './data.js';

const CHAT = /paseo:\/\/h\/([\w-]+)\/agent\/([\w-]+)/;

/* The Paseo chats in a card's Links block: [{serverId, agentId}]. */
export const chatLinks = task =>
  splitDesc(task.desc || '')
    .links.map(l => CHAT.exec(l))
    .filter(Boolean)
    .map(([, serverId, agentId]) => ({ serverId, agentId }));

const MAX_TRIES = 10;

const WHY = {
  card: 'it works on this card',
  proposer: 'it proposed this card',
  main: 'it is the main agent of this project',
  manager: 'no agent works on this card yet',
};

export class Notes {
  constructor({ store, agents, dir, log }) {
    Object.assign(this, { store, agents, dir, log });
    this.sending = false;
  }

  async start() {
    await mkdir(this.dir, { recursive: true });
  }

  /* Q134: {agentId, serverId, title, host, why} or null when no agent can be found. */
  route(task, project) {
    const pick = (a, why) => ({ agentId: a.agentId, serverId: a.serverId, title: a.title, host: a.host, why });
    const onCard = this.agents.forTask(task, project);
    if (onCard.length) return pick(onCard[0], 'card');
    const chats = chatLinks(task);
    const names = this.agents.names([...chats.map(c => c.agentId), ...(task.from ? [task.from] : [])]);
    const live = c => names[c.agentId] && !names[c.agentId].archived;
    const linked = chats.find(c => c.agentId !== task.from && live(c));
    if (linked) return { ...linked, title: names[linked.agentId].title, host: names[linked.agentId].host, why: 'card' };
    if (task.from && names[task.from] && !names[task.from].archived) {
      const serverId = chats.find(c => c.agentId === task.from)?.serverId || this.agents.hostOf(task.from);
      if (serverId) return { agentId: task.from, serverId, title: names[task.from].title, host: names[task.from].host, why: 'proposer' };
    }
    const main = this.agents
      .all()
      .filter(a => a.role === 'main' && a.project === project?.name)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
    if (main) return pick(main, 'main');
    const m = this.agents.manager();
    return m ? pick(m, 'manager') : null;
  }

  /* Make a note for one card comment and try to send it now (or keep it for "Send all notes"). */
  async create({ task, project, comment, text, action, hold }) {
    const to = this.route(task, project);
    if (!to) throw Object.assign(new Error('no agent to send the note to (no manager found)'), { status: 503 });
    const note = {
      id: newId('n'),
      task: task.id,
      key: task.key,
      title: task.title,
      project: project?.name || task.project,
      comment,
      text,
      action: action || null,
      to,
      state: hold ? 'held' : 'waiting',
      at: Date.now(),
      tries: 0,
      error: null,
      sentAt: null,
    };
    await this.store.writeJson(join(this.dir, `${note.id}.json`), note);
    if (hold) return note;
    await this.deliver();
    return (await this.store.readJson(join(this.dir, `${note.id}.json`), note)) || note;
  }

  /* "Send all notes" (q162): every held note goes out. They share a batch, so each agent gets one
     message listing its cards. Who gets each is worked out again now (the card may have an agent
     by now). Returns the count of each state after the first try. */
  async sendHeld() {
    const held = (await this.all()).filter(n => n.state === 'held');
    const batch = newId('b');
    for (const n of held) {
      const t = await this.store.task(n.task);
      const to = t && this.route(t, await this.store.project(t.project));
      Object.assign(n, { state: 'waiting', batch, ...(to ? { to } : {}) });
      await this.store.writeJson(join(this.dir, `${n.id}.json`), n);
    }
    await this.deliver();
    const ids = new Set(held.map(n => n.id));
    const count = { held: held.length, agents: new Set(held.map(n => n.to.agentId)).size, sent: 0, waiting: 0, failed: 0 };
    for (const n of await this.all()) if (ids.has(n.id)) count[n.state] = (count[n.state] || 0) + 1;
    return count;
  }

  /* One message to one agent: a single note, or the notes "Send all notes" released for it. */
  message(ns) {
    const did = n => (n.action === 'add' ? ' He added it to To Do.' : n.action === 'dismiss' ? ' He dismissed it (the card is deleted).' : '');
    const card = n => `card ${n.key} "${n.title}" (task id ${n.task}, project ${n.project}).${did(n)}`;
    const one = ns.length === 1;
    const body = one
      ? [`[Home note] The owner wrote a note on ${card(ns[0])}`, '', ns[0].text, '', `Sent to you because ${WHY[ns[0].to.why]}.`]
      : [
          `[Home notes] The owner saved ${ns.length} notes on cards for you and sent them together.`,
          ...ns.flatMap((n, i) => ['', `${i + 1}. On ${card(n)} Sent to you because ${WHY[n.to.why]}.`, n.text]),
          '',
        ];
    return [
      ...body,
      ...(ns.some(n => n.to.why === 'manager')
        ? ['Start or pick the agent that should handle it, link its chat to the card (the "Links:" block in its notes), and pass the note on.']
        : []),
      one
        ? `Treat it as the owner's message about this card. Answer on the card: POST /api/v1/tasks/${ns[0].task}/comments {"text": "<reply>"} on Home's task API (http://127.0.0.1:9830, token in ~/.config/task-board/agent.token).`
        : 'Treat each as the owner\'s message about that card. Answer on each card: POST /api/v1/tasks/<task id>/comments {"text": "<reply>"} on Home\'s task API (http://127.0.0.1:9830, token in ~/.config/task-board/agent.token).',
    ].join('\n');
  }

  async all() {
    const files = (await readdir(this.dir).catch(() => [])).filter(f => /^n[\w-]+\.json$/.test(f));
    const out = [];
    for (const f of files) {
      const n = await this.store.readJson(join(this.dir, f), null).catch(() => null);
      if (n?.id) out.push(n);
    }
    return out;
  }

  /* Send every waiting note whose agent lives on a machine this copy reaches directly. Notes from
     one "Send all notes" tap (same batch) for the same agent go as one message. */
  async deliver() {
    if (this.sending) return;
    this.sending = true;
    try {
      const groups = new Map();
      for (const n of await this.all()) {
        if (n.state !== 'waiting' || !this.agents.canSend(n.to.serverId)) continue;
        const k = `${n.batch || n.id}|${n.to.agentId}`;
        groups.set(k, [...(groups.get(k) || []), n]);
      }
      for (const ns of groups.values()) {
        ns.sort((a, b) => a.at - b.at);
        const { serverId, agentId } = ns[0].to;
        const keys = ns.map(n => n.key).join(', ');
        try {
          await this.agents.send(serverId, agentId, this.message(ns));
          for (const n of ns) Object.assign(n, { state: 'sent', sentAt: Date.now(), error: null });
          this.log(`notes: ${keys} sent to ${agentId.slice(0, 8)}`);
        } catch (e) {
          const error = e?.message || String(e);
          for (const n of ns) {
            n.tries = (n.tries || 0) + 1;
            n.error = error;
            if (n.tries >= MAX_TRIES) n.state = 'failed';
          }
          this.log(`notes: ${keys} to ${agentId.slice(0, 8)} failed (${ns[0].tries}): ${error}`);
        }
        for (const n of ns) await this.store.writeJson(join(this.dir, `${n.id}.json`), n);
      }
    } finally {
      this.sending = false;
    }
  }

  /* For the board: `byComment` {commentId: {state, to, sentAt, error}} for the line under each note
     comment, and `recent`: Home's Notes line (Q160), every note not sent yet plus the sent ones from
     the last day, newest first (dismissed cards' notes too: the note keeps the card's key and title). */
  async forBoard() {
    const byComment = {};
    const recent = [];
    const dayAgo = Date.now() - 86400000;
    for (const n of await this.all()) {
      const to = { title: n.to.title, host: n.to.host, why: n.to.why };
      if (n.comment) byComment[n.comment] = { state: n.state, to, sentAt: n.sentAt, error: n.error };
      if (n.state !== 'sent' || (n.sentAt || n.at) > dayAgo)
        recent.push({
          id: n.id,
          task: n.task,
          key: n.key,
          title: n.title,
          text: n.text,
          action: n.action,
          state: n.state,
          to,
          at: n.at,
          sentAt: n.sentAt,
          error: n.error,
        });
    }
    recent.sort((a, b) => b.at - a.at);
    return { byComment, recent };
  }
}
