/* Task data on disk: one JSON file per task, projects in one file, board extras in one file.
   Small files so a Syncthing clash hits one task only. Every read goes to disk (the data is
   tiny), so edits made by Syncthing or by hand show up without a restart. */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// suggested: an agent proposed it; the owner adds it (to To Do) or dismisses it.
export const STATUSES = ['suggested', 'backlog', 'todo', 'progress', 'review', 'done'];
export const STATUS_NAMES = { suggested: 'Suggested', backlog: 'Backlog', todo: 'To Do', progress: 'In Progress', review: 'Review', done: 'Done' };
export const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'];
const TASK_ID = /^t[a-z0-9]{3,24}$/;

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.tasksDir = join(dir, 'tasks');
    this.deletedDir = join(dir, 'deleted');
    this.lock = Promise.resolve();
  }

  async init() {
    await mkdir(this.tasksDir, { recursive: true });
    await mkdir(this.deletedDir, { recursive: true });
  }

  /* One writer at a time inside this process. */
  serial(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  async readJson(path, fallback) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      throw new Error(`bad JSON in ${path}: ${e.message}`);
    }
  }

  async writeJson(path, value) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    const tmp = join(dir, `.${path.slice(dir.length + 1)}.${randomBytes(4).toString('hex')}.tmp`);
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, path);
  }

  /* ---------- projects ---------- */
  async projectsFile() {
    return this.readJson(join(this.dir, 'projects.json'), { projects: [], order: [] });
  }
  async projects() {
    return (await this.projectsFile()).projects;
  }
  async project(id) {
    return (await this.projects()).find(p => p.id === id) || null;
  }
  async saveProjects(file) {
    await this.writeJson(join(this.dir, 'projects.json'), file);
  }

  /* ---------- board extras (members, activity, prefs ...) ---------- */
  async board() {
    return this.readJson(join(this.dir, 'board.json'), {});
  }
  async saveBoard(board) {
    await this.writeJson(join(this.dir, 'board.json'), board);
  }

  /* ---------- tasks ---------- */
  taskPath(id) {
    if (!TASK_ID.test(id)) throw Object.assign(new Error('bad task id'), { status: 400 });
    return join(this.tasksDir, `${id}.json`);
  }
  async task(id) {
    if (!TASK_ID.test(id)) return null;
    return this.readJson(this.taskPath(id), null);
  }
  async tasks() {
    const names = (await readdir(this.tasksDir)).filter(n => n.endsWith('.json') && !n.startsWith('.'));
    const out = [];
    for (const n of names) {
      const t = await this.readJson(join(this.tasksDir, n), null);
      if (t && t.id === n.slice(0, -5)) out.push(t);
    }
    return out;
  }
  async saveTask(t) {
    await this.writeJson(this.taskPath(t.id), t);
  }
  async deleteTask(id) {
    try {
      await unlink(this.taskPath(id));
      return true;
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
  }

  /* ---------- tombstones: deleted and archived cards ----------
     One file per card in `deleted/`, so agents can check they are not re-creating a card the owner
     removed. The board's activity list is capped at 500, so it can't hold this. */
  async tombstone(t, by, how) {
    this.taskPath(t.id); // throws on a bad id
    const stone = { id: t.id, title: t.title, project: t.project, key: t.key, by, how, at: Date.now() };
    await this.writeJson(join(this.deletedDir, `${t.id}.json`), stone);
  }
  /* The card is back (Undo, or restored from the archive). */
  async dropTombstone(id) {
    if (!TASK_ID.test(id)) return;
    await unlink(join(this.deletedDir, `${id}.json`)).catch(e => {
      if (e.code !== 'ENOENT') throw e;
    });
  }
  async tombstones() {
    const names = (await readdir(this.deletedDir).catch(() => [])).filter(n => n.endsWith('.json') && !n.startsWith('.'));
    const out = [];
    for (const n of names) {
      const s = await this.readJson(join(this.deletedDir, n), null).catch(() => null);
      if (s?.id) out.push(s);
    }
    return out;
  }

  /* Changes whenever any data file changes (also edits from Syncthing). */
  async etag() {
    const h = createHash('sha1');
    for (const n of ['projects.json', 'board.json']) {
      const s = await stat(join(this.dir, n)).catch(() => null);
      h.update(`${n}:${s ? `${s.mtimeMs}:${s.size}` : '-'};`);
    }
    for (const n of (await readdir(this.tasksDir)).sort()) {
      if (n.startsWith('.')) continue;
      const s = await stat(join(this.tasksDir, n)).catch(() => null);
      if (s) h.update(`${n}:${s.mtimeMs}:${s.size};`);
    }
    return '"' + h.digest('hex').slice(0, 20) + '"';
  }
}

export const newTaskId = () => 't' + randomBytes(6).toString('hex').slice(0, 8);
export const newId = p => p + randomBytes(4).toString('hex').slice(0, 6);

export function nextKey(project, tasks) {
  let max = 99;
  for (const t of tasks) {
    if (t.project !== project.id) continue;
    const n = Number(
      String(t.key || '')
        .split('-')
        .pop(),
    );
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${project.key}-${max + 1}`;
}

/* A full task in gr8r's shape, plus rev / updatedBy / comments for the server. */
export function blankTask(project, fields, tasks, by) {
  const now = Date.now();
  const order = tasks.reduce((m, t) => Math.max(m, t.order || 0), 0) + 1;
  return {
    id: newTaskId(),
    key: nextKey(project, tasks),
    project: project.id,
    title: '',
    status: 'todo',
    assignee: 'owner', // the owner's own list: every task is his unless the board says otherwise
    priority: 'none',
    due: null,
    start: null,
    labels: [],
    subtasks: [],
    attachments: [],
    deps: [],
    desc: '',
    estimate: null,
    created: now,
    updated: now,
    order,
    fav: false,
    recur: null,
    ...fields,
    rev: 1,
    createdBy: by,
    updatedBy: by,
    comments: [],
    changes: [{ at: now, by, fields: ['created'] }],
  };
}

/* ---------- who changed what on a card: the last CHANGES_MAX writes ----------
   `updatedBy` keeps only the last writer, so an agent's write right after the owner's hides his. The
   next-message hook reads this list instead. `fields` use the API's names (`notes`, not `desc`). */
export const CHANGES_MAX = 20;
// Bookkeeping every write touches; not a change anyone made.
const NOT_FIELDS = new Set(['rev', 'updated', 'updatedBy', 'createdBy', 'changes']);
const apiField = k => (k === 'desc' ? 'notes' : k);

/* The fields that differ between two versions of a card, sorted. */
export function changedFields(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter(k => !NOT_FIELDS.has(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .map(apiField)
    .sort();
}

/* Adds one write to the card's list, in place. A write that changed nothing adds nothing. */
export function logChange(t, by, fields, prev = t.changes) {
  const list = Array.isArray(prev) ? prev : [];
  t.changes = fields.length ? [...list, { at: Date.now(), by, fields: fields.map(apiField) }].slice(-CHANGES_MAX) : list;
}

/* ---------- notes: the board keeps rich text (HTML), the API speaks plain text ---------- */
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
export function htmlToText(html) {
  return String(html || '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '- ')
    .replace(/<\/\s*(p|div|li|h[1-6]|ul|ol)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, m => ENT[m])
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
const escHtml = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export function textToHtml(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  return t
    .split(/\n\s*\n/)
    .map(p => `<p>${escHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}
