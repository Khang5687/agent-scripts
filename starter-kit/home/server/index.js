/* Task server: the one task list for the board, a voice assistant and agents. See docs/API.md. */
import http from 'node:http';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIORITIES, STATUSES, STATUS_NAMES, Store, blankTask, changedFields, htmlToText, logChange, newId, textToHtml } from './data.js';
import { joinDesc, splitDesc } from '../src/core/links-block.js';
import { loadTokens, need, ownerCaller, tokenCaller } from './auth.js';
import { Agents } from './agents.js';
import { Machine } from './machine.js';
import { Repos } from './repos.js';
import { InstantLine } from './instant-line.js';
import { Notes } from './notes.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const HOME = homedir();
const CFG = {
  dataDir: env.TB_DATA_DIR || join(HOME, 'task-board-data'),
  stateDir: env.TB_STATE_DIR || join(HOME, '.local/state/task-board'),
  tokensFile: env.TB_TOKENS_FILE || join(HOME, '.config/task-board/tokens.json'),
  dist: env.TB_DIST || join(ROOT, 'dist'),
  host: env.TB_HOST || '127.0.0.1',
  port: Number(env.TB_PORT || 9830),
  // Unset = the default runtime path; set to empty = no Serve socket (dev, the Mac copy).
  socket: env.TB_SOCKET !== undefined ? env.TB_SOCKET : env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'task-board/board.sock') : '',
  allowedLogins: new Set(
    (env.TB_ALLOWED_LOGINS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  ),
  openBoardPort: Number(env.TB_OPEN_BOARD_PORT || 0),
  // FileBrowser Quantum, served under /files (unset = no /files). The open port has no login, so
  // it passes TB_FILES_USER as the user.
  filesUrl: env.TB_FILES_URL || '',
  // Every allowed login is the owner, so FileBrowser always sees one user, TB_FILES_USER.
  filesUser: env.TB_FILES_USER || 'owner',
  filesHeader: (env.TB_FILES_HEADER || '').toLowerCase(),
  // Home's Machine tabs: the catalog, the nightly pool sizes file, the control
  // room's read-only status API on loopback.
  catalogFile: env.TB_CATALOG || '',
  poolSizesFile: env.TB_POOL_SIZES || '',
  controlRoomUrl: env.TB_CONTROL_ROOM_URL || 'http://127.0.0.1:9800',
  // Where the catalog's how-to paths open, e.g. the repo's blob/main/ URL (unset = path only).
  howtoBase: env.TB_HOWTO_BASE || '',
  paseoHosts: JSON.parse(env.TB_PASEO_HOSTS || '[{"label":"local","serverId":"local"}]'),
  // Where task links like `<repo>:<path>` open: the GitHub origins of the clones here.
  gitDir: env.TB_GIT_DIR || join(HOME, 'git'),
};
const log = (...a) => console.log(new Date().toISOString(), ...a);

const store = new Store(CFG.dataDir);
// Each board copy reports its own host's agents into the synced data folder, so the other copy
// shows them without a direct route to that host's Paseo daemon.
const agents = new Agents({ hosts: CFG.paseoHosts, stateDir: CFG.stateDir, shareDir: join(CFG.dataDir, 'hosts'), log });
const machine = new Machine({ catalogFile: CFG.catalogFile, sizesFile: CFG.poolSizesFile, controlRoomUrl: CFG.controlRoomUrl, log });
const repos = new Repos(CFG.gitDir);
// Owner notes on cards, sent to the agents' chats (server/notes.js); queued in the synced data folder.
const notes = new Notes({ store, agents, dir: join(CFG.dataDir, 'notes'), log });
// One line to the running agents on a card when the owner ticks it done, deletes or moves it.
const instant = new InstantLine({ agents, log });
/* {task, project} of a card, for the instant line. */
const cardState = async t => t && { task: t, project: await store.project(t.project) };

/* ---------- helpers ---------- */
class HttpError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}
const fail = (status, message, body) => {
  throw new HttpError(status, message, body);
};

function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2_000_000) fail(413, 'body too large');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, 'body is not JSON');
  }
}

const str = (v, max, name) => {
  if (typeof v !== 'string') fail(400, `${name} must be a string`);
  const s = v.trim();
  if (!s) fail(400, `${name} is empty`);
  if (s.length > max) fail(400, `${name} longer than ${max}`);
  return s;
};

/* The public task shape for a voice assistant and agents: plain-text notes, no board internals. */
function apiTask(t) {
  return {
    id: t.id,
    key: t.key,
    project: t.project,
    title: t.title,
    status: t.status,
    priority: t.priority,
    notes: htmlToText(t.desc),
    due: t.due || null,
    created: t.created,
    updated: t.updated,
    createdBy: t.createdBy || null,
    from: t.from || null,
    updatedBy: t.updatedBy || null,
    changes: t.changes || [],
    rev: t.rev || 0,
  };
}
const apiComment = c => ({ id: c.id, by: c.by, text: c.text, at: c.at });
const apiProject = p => ({
  id: p.id,
  key: p.key,
  name: p.name,
  spoken: p.spoken || '',
  aliases: p.aliases || [],
  color: p.color,
  status: p.status,
  archived: !!p.archived,
  workspace: p.workspace || null,
});

function pickFields(body, { creating }) {
  const f = {};
  if (creating || body.title !== undefined) f.title = str(body.title, 300, 'title');
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) fail(400, `status must be one of ${STATUSES.join(', ')}`);
    f.status = body.status;
  }
  if (body.priority !== undefined) {
    if (!PRIORITIES.includes(body.priority)) fail(400, `priority must be one of ${PRIORITIES.join(', ')}`);
    f.priority = body.priority;
  }
  if (body.notes !== undefined) {
    if (typeof body.notes !== 'string' || body.notes.length > 20000) fail(400, 'notes must be a string up to 20000 chars');
    f.desc = textToHtml(body.notes);
  }
  if (body.due !== undefined) {
    if (body.due !== null && !/^\d{4}-\d{2}-\d{2}$/.test(body.due)) fail(400, 'due must be YYYY-MM-DD or null');
    f.due = body.due;
  }
  return f;
}

/* Activity line + member entry on the board for writes made through the API. */
async function noteActivity(by, verb, t, extra = '') {
  const b = await store.board();
  b.members = b.members || [];
  if (!b.members.some(m => m.id === by)) {
    b.members.push({
      id: by,
      name: by[0].toUpperCase() + by.slice(1),
      email: '',
      role: 'Member',
      team: '',
      title: 'Agent',
      c: '#8A867E',
      status: 'active',
      last: 0,
      tz: '',
    });
  }
  b.activity = [{ id: newId('a'), by, verb, task: t.id, project: t.project, at: Date.now(), extra }, ...(b.activity || [])].slice(0, 500);
  await store.saveBoard(b);
}

const statusFilter = url => {
  const s = url.searchParams.get('status');
  return s ? new Set(s.split(',')) : null;
};

/* ---------- routes ---------- */
async function route(req, res, caller, url) {
  const m = req.method;
  const p = url.pathname.replace(/\/+$/, '') || '/';
  let r;

  if (p === '/api/v1/projects' && m === 'GET') {
    need(caller, 'read');
    return send(res, 200, (await store.projects()).map(apiProject));
  }
  if ((r = /^\/api\/v1\/projects\/([a-z0-9-]+)$/.exec(p))) {
    const proj = await store.project(r[1]);
    if (!proj) fail(404, 'no such project');
    if (m === 'GET') {
      need(caller, 'read', proj.id);
      return send(res, 200, apiProject(proj));
    }
    if (m === 'PATCH') {
      const body = await readBody(req);
      need(caller, body.name !== undefined || body.workspace !== undefined ? 'projects' : 'names', proj.id);
      return store.serial(async () => {
        const file = await store.projectsFile();
        const cur = file.projects.find(x => x.id === proj.id);
        if (body.name !== undefined) cur.name = str(body.name, 80, 'name');
        if (body.spoken !== undefined) cur.spoken = body.spoken === '' ? '' : str(body.spoken, 80, 'spoken');
        if (body.aliases !== undefined) {
          if (!Array.isArray(body.aliases) || body.aliases.some(a => typeof a !== 'string' || a.length > 80)) fail(400, 'aliases must be a list of strings');
          cur.aliases = body.aliases.map(a => a.trim()).filter(Boolean);
        }
        if (body.workspace !== undefined) {
          const w = body.workspace;
          if (
            w !== null &&
            (typeof w !== 'object' || !/^srv_[A-Za-z0-9]+$/.test(w.serverId || '') || typeof w.cwd !== 'string' || !w.cwd.startsWith('/') || w.cwd.length > 300)
          ) {
            fail(400, 'workspace must be null or {"serverId": "srv_...", "cwd": "/absolute/path"}');
          }
          cur.workspace = w && { serverId: w.serverId, cwd: w.cwd };
        }
        // A spoken name or alias must point at one project only, or a voice assistant can't tell them apart.
        const said = x => [x.name, x.spoken, ...(x.aliases || [])].filter(Boolean).map(s => s.trim().toLowerCase());
        const mine = new Set(said(cur));
        for (const other of file.projects) {
          if (other.id === cur.id) continue;
          const clash = said(other).find(s => mine.has(s));
          if (clash) fail(409, `"${clash}" already names project ${other.id}`);
        }
        await store.saveProjects(file);
        send(res, 200, apiProject(cur));
      });
    }
  }
  if ((r = /^\/api\/v1\/projects\/([a-z0-9-]+)\/tasks$/.exec(p))) {
    const proj = await store.project(r[1]);
    if (!proj) fail(404, 'no such project');
    if (m === 'GET') {
      need(caller, 'read', proj.id);
      const sf = statusFilter(url);
      const ts = (await store.tasks()).filter(t => t.project === proj.id && !t.archived && (!sf || sf.has(t.status)));
      return send(res, 200, ts.sort((a, b) => a.order - b.order).map(apiTask));
    }
    if (m === 'POST') {
      need(caller, 'add', proj.id);
      const body = await readBody(req);
      const fields = pickFields(body, { creating: true });
      // A proposal: remember which Paseo agent made it and link its chat, so the card says who.
      if (body.from !== undefined) {
        if (typeof body.from !== 'string' || !/^[\w-]{6,64}$/.test(body.from)) fail(400, 'from must be a Paseo agent id');
        fields.from = body.from;
        // A brand-new agent may not be in the last list yet: look once more before giving up.
        const server = agents.hostOf(body.from) || (await agents.tick(), agents.hostOf(body.from));
        if (server) {
          const { body: notes, links } = splitDesc(fields.desc || '');
          fields.desc = joinDesc(notes, [...links, `paseo://h/${server}/agent/${body.from}`]);
        }
      }
      return store.serial(async () => {
        const t = blankTask(proj, fields, await store.tasks(), caller.name);
        await store.saveTask(t);
        await noteActivity(caller.name, t.status === 'suggested' ? 'suggested' : 'created', t);
        send(res, 201, apiTask(t));
      });
    }
  }
  if (p === '/api/v1/tasks' && m === 'GET') {
    need(caller, 'read');
    const sf = statusFilter(url);
    const pf = url.searchParams.get('project');
    const ts = (await store.tasks()).filter(t => !t.archived && (!sf || sf.has(t.status)) && (!pf || t.project === pf));
    return send(res, 200, ts.sort((a, b) => a.order - b.order).map(apiTask));
  }
  // Cards removed from the board: agents check here before adding a card again.
  if (p === '/api/v1/deleted' && m === 'GET') {
    const pf = url.searchParams.get('project');
    need(caller, 'read', pf || undefined);
    const stones = (await store.tombstones()).filter(s => !pf || s.project === pf);
    return send(
      res,
      200,
      stones.sort((a, b) => b.at - a.at).map(s => ({ title: s.title, project: s.project, key: s.key, by: s.by, how: s.how, at: s.at })),
    );
  }
  if ((r = /^\/api\/v1\/tasks\/([a-z0-9]+)$/.exec(p))) {
    const id = r[1];
    if (m === 'GET') {
      const t = await store.task(id);
      if (!t) fail(404, 'no such task');
      need(caller, 'read', t.project);
      return send(res, 200, { ...apiTask(t), comments: (t.comments || []).map(apiComment) });
    }
    if (m === 'PATCH') {
      const body = await readBody(req);
      return store.serial(async () => {
        const t = await store.task(id);
        if (!t) fail(404, 'no such task');
        need(caller, 'update', t.project);
        if (!Number.isInteger(body.rev)) fail(400, 'rev is required (the rev you last read)');
        if (body.rev !== (t.rev || 0)) fail(409, 'task changed since you read it', apiTask(t));
        const f = pickFields(body, { creating: false });
        const old = t.status;
        const was = { ...t };
        const before = caller.owner && (await cardState(was));
        Object.assign(t, f, { rev: (t.rev || 0) + 1, updated: Date.now(), updatedBy: caller.name });
        if (f.status === 'done' && old !== 'done') t.completedAt = Date.now();
        logChange(t, caller.name, changedFields(was, t));
        await store.saveTask(t);
        if (before) instant.changed(caller, before, await cardState(t));
        await noteActivity(
          caller.name,
          f.status && f.status !== old ? (f.status === 'done' ? 'completed' : 'moved') : 'updated',
          t,
          f.status && f.status !== old && f.status !== 'done' ? `from ${STATUS_NAMES[old]} to ${STATUS_NAMES[f.status]}` : '',
        );
        send(res, 200, apiTask(t));
      });
    }
    if (m === 'DELETE') {
      return store.serial(async () => {
        const t = await store.task(id);
        if (!t) fail(404, 'no such task');
        need(caller, 'delete', t.project);
        await store.deleteTask(id);
        await store.tombstone(t, caller.name, 'deleted');
        if (caller.owner) instant.changed(caller, await cardState(t), null);
        await noteActivity(caller.name, 'deleted', t, t.title);
        send(res, 200, { deleted: id });
      });
    }
  }
  if ((r = /^\/api\/v1\/tasks\/([a-z0-9]+)\/comments$/.exec(p)) && m === 'POST') {
    const body = await readBody(req);
    const text = str(body.text, 10000, 'text');
    return store.serial(async () => {
      const t = await store.task(r[1]);
      if (!t) fail(404, 'no such task');
      need(caller, 'comment', t.project);
      const c = { id: newId('c'), task: t.id, by: caller.name, at: Date.now(), text, re: {} };
      t.comments = [...(t.comments || []), c];
      Object.assign(t, { rev: (t.rev || 0) + 1, updated: Date.now(), updatedBy: caller.name });
      logChange(t, caller.name, ['comments']);
      await store.saveTask(t);
      await noteActivity(caller.name, 'commented on', t);
      send(res, 201, apiComment(c));
    });
  }
  if ((r = /^\/api\/v1\/tasks\/([a-z0-9]+)\/agents$/.exec(p)) && m === 'GET') {
    const t = await store.task(r[1]);
    if (!t) fail(404, 'no such task');
    need(caller, 'read', t.project);
    return send(res, 200, agents.forTask(t, await store.project(t.project)));
  }
  if (p === '/api/v1/machine' && m === 'GET') {
    need(caller, 'read');
    // No catalog = a copy that is not the Machine (the Mac): Home hides the Machine tabs.
    return send(res, 200, CFG.catalogFile ? { enabled: true, howtoBase: CFG.howtoBase, ...(await machine.payload()) } : { enabled: false });
  }
  if (p === '/api/v1/agents' && m === 'GET') {
    need(caller, 'read');
    const [ts, ps] = [await store.tasks(), await store.projects()];
    const byTask = {};
    for (const t of ts) {
      const list = agents.forTask(
        t,
        ps.find(x => x.id === t.project),
      );
      if (list.length) byTask[t.id] = list;
    }
    // Names for the Paseo chats in tasks' Links blocks (labelled or not), so link buttons say who,
    // and for each suggested card's proposing agent (`from`).
    const ids = new Set(ts.flatMap(t => [...String(t.desc || '').matchAll(/paseo:\/\/h\/[\w-]+\/agent\/([\w-]+)/g)].map(x => x[1])));
    for (const t of ts) if (t.from) ids.add(t.from);
    // noteTo: who a note on each card would go to now (Q134); notes: each sent note's state by comment.
    const noteTo = {};
    for (const t of ts) {
      if (t.archived) continue;
      const to = notes.route(
        t,
        ps.find(x => x.id === t.project),
      );
      if (to) noteTo[t.id] = to;
    }
    const nb = await notes.forBoard();
    return send(res, 200, {
      hosts: agents.hostsStatus(),
      byTask,
      linked: agents.names(ids),
      manager: agents.manager(),
      noteTo,
      notes: nb.byComment,
      recentNotes: nb.recent,
    });
  }
  if ((r = /^\/api\/v1\/tasks\/([a-z0-9]+)\/note$/.exec(p)) && m === 'POST') {
    need(caller, 'board');
    const body = await readBody(req);
    const text = str(body.text, 4000, 'text');
    if (body.comment !== undefined && (typeof body.comment !== 'string' || !/^[\w-]{2,40}$/.test(body.comment))) fail(400, 'comment must be a comment id');
    if (body.action !== undefined && body.action !== null && !['add', 'dismiss'].includes(body.action)) fail(400, 'action must be add, dismiss or null');
    if (body.hold !== undefined && typeof body.hold !== 'boolean') fail(400, 'hold must be true or false');
    if (body.hold && body.action) fail(400, 'a note on Add or Dismiss is sent at once; it cannot be held');
    const t = await store.task(r[1]);
    if (!t) fail(404, 'no such task');
    let n;
    try {
      n = await notes.create({
        task: t,
        project: await store.project(t.project),
        comment: body.comment || null,
        text,
        action: body.action || null,
        hold: !!body.hold,
      });
    } catch (e) {
      fail(e.status || 500, e.message);
    }
    return send(res, 201, { id: n.id, state: n.state, to: n.to, error: n.error });
  }
  if (p === '/api/v1/notes/send-held' && m === 'POST') {
    need(caller, 'board');
    return send(res, 200, await notes.sendHeld());
  }
  if (p === '/api/v1/repos' && m === 'GET') {
    need(caller, 'read');
    return send(res, 200, await repos.map());
  }

  /* ---------- board sync (the gr8r app) ---------- */
  if (p === '/api/v1/board' && m === 'GET') {
    need(caller, 'board');
    const etag = await store.etag();
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-store' });
      return res.end();
    }
    const pf = await store.projectsFile();
    return send(
      res,
      200,
      { projects: pf.projects, projOrder: pf.order, projectsBase: hashOf(pf), tasks: await store.tasks(), board: await store.board() },
      { etag },
    );
  }
  if ((r = /^\/api\/v1\/board\/tasks\/([a-z0-9]+)$/.exec(p)) && m === 'PUT') {
    need(caller, 'board');
    const { task: t, baseRev } = await readBody(req);
    if (!t || t.id !== r[1]) fail(400, 'task.id must match the URL');
    return store.serial(async () => {
      const cur = await store.task(t.id);
      if ((cur?.rev || 0) !== (baseRev || 0)) fail(409, 'task changed elsewhere', { task: cur });
      if (!(await store.project(t.project))) fail(400, 'no such project');
      if (!STATUSES.includes(t.status)) fail(400, 'bad status');
      const saved = { ...t, rev: (cur?.rev || 0) + 1, updatedBy: caller.name, createdBy: cur?.createdBy || t.createdBy || caller.name };
      // The server's list wins over the board's copy; a card back from Undo keeps the list it had.
      const fields = cur ? changedFields(cur, saved) : [t.changes?.length ? 'restored' : 'created'];
      logChange(saved, caller.name, fields, cur ? cur.changes : t.changes);
      await store.saveTask(saved);
      if (saved.archived && !cur?.archived) await store.tombstone(saved, caller.name, 'archived');
      else if (!saved.archived && (!cur || cur.archived)) await store.dropTombstone(saved.id);
      if (caller.owner) instant.changed(caller, await cardState(cur), await cardState(saved));
      send(res, 200, { task: saved });
    });
  }
  if (p === '/api/v1/board/projects' && m === 'PUT') {
    need(caller, 'board');
    const { projects, projOrder, base } = await readBody(req);
    if (!Array.isArray(projects) || !Array.isArray(projOrder)) fail(400, 'projects and projOrder must be lists');
    return store.serial(async () => {
      const cur = await store.projectsFile();
      if (base !== hashOf(cur)) fail(409, 'projects changed elsewhere', { projects: cur.projects, projOrder: cur.order });
      if (projects.some(x => !/^[a-z0-9-]+$/.test(x.id || ''))) fail(400, 'bad project id');
      // Spoken names and aliases belong to the API (voice); keep them if the board copy lacks them.
      const old = new Map(cur.projects.map(x => [x.id, x]));
      for (const x of projects) {
        const o = old.get(x.id);
        if (x.spoken === undefined) x.spoken = o?.spoken || '';
        if (x.aliases === undefined) x.aliases = o?.aliases || [];
        if (x.workspace === undefined) x.workspace = o?.workspace || null;
      }
      const next = { projects, order: projOrder };
      await store.saveProjects(next);
      send(res, 200, { base: hashOf(next) });
    });
  }
  if (p === '/api/v1/board/workspace' && m === 'PUT') {
    need(caller, 'board');
    const { board } = await readBody(req);
    if (!board || typeof board !== 'object') fail(400, 'board must be an object');
    return store.serial(async () => {
      // Activity and members also come from API writes: merge them, don't overwrite.
      const cur = await store.board();
      const byId = new Map();
      for (const a of [...(cur.activity || []), ...(board.activity || [])]) byId.set(a.id, a);
      const activity = [...byId.values()].sort((a, b) => b.at - a.at).slice(0, 500);
      const members = [...(board.members || [])];
      for (const mm of cur.members || []) if (!members.some(x => x.id === mm.id)) members.push(mm);
      await store.saveBoard({ ...board, activity, members });
      send(res, 200, { ok: true });
    });
  }
  fail(404, 'no such route');
}

export const hashOf = v => createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 16);

/* ---------- static board files ---------- */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};
const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
async function serveStatic(res, pathname) {
  let rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(CFG.dist, rel);
  if (!file.startsWith(CFG.dist)) fail(404, 'not found');
  let st = await stat(file).catch(() => null);
  if (!st || st.isDirectory()) {
    file = join(CFG.dist, 'index.html');
    st = await stat(file).catch(() => null);
    if (!st) fail(503, 'board not built (npm run build)');
  }
  const body = await readFile(file);
  const immutable = rel.startsWith('/assets/');
  res.writeHead(200, {
    'content-type': TYPES[extname(file)] || 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

/* ---------- /files: FileBrowser Quantum behind the board's own login check ----------
   FileBrowser trusts the user header blindly, so only this proxy may set it: any copy the browser
   sent is dropped, and the header carries the login the board already checked. Its pages get one
   plain link back to Home (FileBrowser's own links always open a new tab). */
// The header NAME is a secret from the env file (TB_FILES_HEADER), so another local process that
// reaches FileBrowser's loopback port can't pose as the owner.
const FILES_HEADER = CFG.filesHeader;
const HOME_LINK =
  '<a id="home-back" href="/" aria-label="Back to Home"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg><span>Home</span></a>';
function proxyFiles(req, res, user) {
  const up = new URL(CFG.filesUrl);
  const page = req.method === 'GET' && /\btext\/html\b/.test(req.headers.accept || '');
  const headers = { ...req.headers, host: up.host };
  delete headers[FILES_HEADER];
  headers[FILES_HEADER] = user;
  for (const h of ['tailscale-user-login', 'tailscale-user-name', 'tailscale-user-profile-pic']) delete headers[h];
  if (page) headers['accept-encoding'] = 'identity';
  const out = http.request({ host: up.hostname, port: up.port, method: req.method, path: req.url, headers }, upRes => {
    if (!page || !/^text\/html\b/.test(upRes.headers['content-type'] || '')) {
      res.writeHead(upRes.statusCode, upRes.headers);
      return upRes.pipe(res);
    }
    const parts = [];
    upRes.on('data', c => parts.push(c));
    upRes.on('end', () => {
      const body = Buffer.from(
        Buffer.concat(parts)
          .toString('utf8')
          .replace(/<body([^>]*)>/i, m => m + HOME_LINK),
      );
      const h = { ...upRes.headers, 'content-length': body.length };
      delete h['transfer-encoding'];
      res.writeHead(upRes.statusCode, h);
      res.end(body);
    });
  });
  out.on('error', e => {
    log('files proxy:', e.code || e.message);
    if (!res.headersSent) send(res, 502, { error: 'FileBrowser is not answering' });
    else res.destroy();
  });
  req.pipe(out);
}

/* ---------- listeners ---------- */
// kind: 'token' = loopback TCP for agents; 'serve' = Tailscale Serve socket; 'open' = trusted local board port.
function handler(kind) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      let caller = null;
      if (kind === 'serve') {
        const login = req.headers['tailscale-user-login'];
        if (!login || !CFG.allowedLogins.has(String(login))) {
          log(`refused serve request from login=${login ? 'set-but-not-allowed' : 'none'}`);
          fail(403, 'not allowed');
        }
        caller = ownerCaller();
      } else if (kind === 'open') caller = ownerCaller();
      if (url.pathname === '/files' || url.pathname.startsWith('/files/')) {
        if (kind === 'token' || !CFG.filesUrl || !CFG.filesHeader) fail(404, 'not found');
        return proxyFiles(req, res, CFG.filesUser);
      }
      if (!url.pathname.startsWith('/api/')) {
        if (kind === 'token') fail(404, 'the board is not served on this port');
        if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'method not allowed');
        return await serveStatic(res, url.pathname);
      }
      if (kind === 'token') {
        caller = tokenCaller(await loadTokens(CFG.tokensFile), req.headers.authorization);
        if (!caller) fail(401, 'missing or unknown bearer token');
      }
      if (req.method !== 'GET') {
        // Writes: JSON only (forces a CORS preflight that is never answered) and same-site only.
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) fail(415, 'send Content-Type: application/json');
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') fail(403, 'cross-site write refused');
      }
      await route(req, res, caller, url);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) log('error', req.method, url.pathname, e.stack || e);
      if (!res.headersSent) send(res, status, e.body !== undefined ? { error: e.message, current: e.body } : { error: e.message });
    }
  };
}

function socketAnswers(path) {
  return new Promise(ok => {
    const req = http.get({ socketPath: path, path: '/healthz', timeout: 1500 }, res => {
      res.resume();
      ok(true);
    });
    req.on('error', () => ok(false));
    req.on('timeout', () => {
      req.destroy();
      ok(false);
    });
  });
}

async function listen(server, where) {
  await new Promise((ok, bad) => {
    server.once('error', bad);
    server.listen(where, ok);
  });
}

async function main() {
  await store.init();
  await mkdir(CFG.stateDir, { recursive: true });
  // Never take over a socket another task server is still answering on (e.g. a dev copy next to the live one).
  if (CFG.socket && (await socketAnswers(CFG.socket))) throw new Error(`${CFG.socket} is in use by another task server`);
  const tcp = http.createServer(handler('token'));
  await listen(tcp, { host: CFG.host, port: CFG.port });
  log(`api on http://${CFG.host}:${CFG.port} (bearer tokens)`);
  if (CFG.socket) {
    await mkdir(dirname(CFG.socket), { recursive: true, mode: 0o700 });
    // A socket file left behind by a crash; a live one was refused above.
    await unlink(CFG.socket).catch(() => {});
    const sock = http.createServer(handler('serve'));
    await listen(sock, CFG.socket);
    await chmod(CFG.socket, 0o600);
    log(`board for Tailscale Serve on unix:${CFG.socket} (${CFG.allowedLogins.size} allowed login(s))`);
  }
  if (CFG.openBoardPort) {
    const open = http.createServer(handler('open'));
    await listen(open, { host: '127.0.0.1', port: CFG.openBoardPort });
    log(`open board on http://127.0.0.1:${CFG.openBoardPort} (no auth: single-user machines only)`);
  }
  agents.start().catch(e => log('agents start failed', e));
  await notes.start();
  setInterval(() => notes.deliver().catch(e => log('notes deliver failed', e)), 20000).unref();
}

main().catch(e => {
  log('fatal', e.stack || e);
  process.exit(1);
});
