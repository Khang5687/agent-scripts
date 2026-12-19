// agent-vault: the yes rules. Agents sign in to sites with logins from Ken's Vaultwarden "Agents" space, only after
// his sudo yes, and never see a value (the fill engine types it into the page). This module holds what is the broker's
// own: requests, yeses ("grants"), the use trail, and the verbs. Runs as _deployer (agents through
// `agent-broker vault ...`, the owner's verbs through `agent-broker-admin vault ...` with the owner's password).
// Where the logins live: vault-backend.mjs. Typing them in: vault-fill.mjs. Guide: skills/agent-broker/SKILL.md
//
// Files (all 0600, in _deployer's private folders):
//   queue/R<n>.json        a request waiting for a yes (the broker's own queue; kind "vault"; approve/reject/pending see it).
//                          A use request has no `want`; `want: "site"` asks to add one website to a login (owner Q321).
//   vault/grants/G<n>.json a yes: login + project + once | until <time> | always. Beside it, markers that only ever
//                          appear: G<n>.spent (a `once` was used: created with O_EXCL, so two callers cannot both win)
//                          and G<n>.ended (revoked)
//   vault/uses.jsonl       one line per use and per result: who (project, chat), which login, when, ok or failed
//   log/broker.log         every ask, allow, use and revoke (audit)
// Guard, not wall: agents run as the owner's user. The chat id comes from the caller and is only recorded.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import readline from 'node:readline';
import { DIR, UsageError, audit, fail, gitRoot, makeScrubber, parseArgs, resolveProject, writePrivate } from './lib.mjs';
import { VaultError, findItem, itemMeta, itemSecrets, withVault } from './vault-backend.mjs';
import { fillLogin, siteEntryUsable } from './vault-fill.mjs';
import { parseKey } from './totp.mjs';

const DEV = process.env.AGENT_BROKER_DEV_ROOT;
const USE = 'type it into the sign-in page';
const MAX_MS = 366 * 24 * 3600 * 1000;
const UNIT_MS = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 };

export const WAITING = 3; // exit code: no yes yet

const dirs = () => ({ requests: DIR.queue, grants: path.join(DIR.vault, 'grants'), uses: path.join(DIR.vault, 'uses.jsonl') });
const ensure = async () => { await fs.mkdir(dirs().grants, { recursive: true, mode: 0o700 }); };

// ---- Small rules -------------------------------------------------------------------------------------------------

/** "30m" "3h" "7d" "1w" -> milliseconds; anything else (or longer than a year, or zero) -> null. 1w = 7 days. */
export function parseDuration(text) {
  const m = /^(\d{1,4})([mhdw])$/.exec(String(text ?? '').trim().toLowerCase());
  if (!m) return null;
  const ms = Number(m[1]) * UNIT_MS[m[2]];
  return ms > 0 && ms <= MAX_MS ? ms : null;
}

const pad = (n) => String(n).padStart(2, '0');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** "14:35" when it is today, else "Sat 2026-12-19 14:35". */
export function fmtWhen(date, now = new Date()) {
  const d = new Date(date);
  return ymd(d) === ymd(now) ? hm(d) : `${DAYS[d.getDay()]} ${ymd(d)} ${hm(d)}`;
}
const fmtStamp = (iso) => { const d = new Date(iso); return `${ymd(d)} ${hm(d)}`; };

const LOGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._@+-]{0,62}$/;
export const checkLogin = (name) => (LOGIN_NAME.test(name ?? '') ? name : fail(`invalid login name: ${name ?? '(missing)'}`));
/** The chat id from the caller (PASEO_AGENT_ID, passed by the wrapper): recorded, never used for a decision. */
export const chatId = (raw) => (/^[A-Za-z0-9._-]{1,64}$/.test(raw ?? '') ? raw : 'unknown');
const shortChat = (c) => (c.length > 12 ? c.slice(0, 8) : c);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const isSiteReq = (r) => r.want === 'site';
const sameSite = (a, b) => same(String(a).replace(/\/+$/, ''), String(b).replace(/\/+$/, ''));
const SITE_RULE = 'use the full name of the one site (app.example.com), not a bare top-level name, and not a name shared by many owners (vercel.app, github.io, netlify.app, pages.dev, herokuapp.com, co.uk ...)';
/** One line naming a waiting request: what it asks for. */
const reqWhat = (q) => (q.site ? `website ${q.site.replace(/^https?:\/\//, '')} for ${q.login}` : `${q.login} for ${q.project}`);

/** { key, name, folder }: the registered project of the folder, else its git top level. The yes belongs to the key. */
export async function scopeOf(cwd) {
  try {
    const P = await resolveProject(cwd, undefined, undefined, { registeredOnly: true });
    return { key: `project:${P.name}`, name: P.name, folder: P.project.paths[0] ?? P.root };
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
  }
  const dir = await fs.realpath(cwd).catch(() => cwd);
  const folder = (await gitRoot(dir)) ?? dir;
  return { key: `folder:${folder}`, name: path.basename(folder) || folder, folder };
}

// ---- Records -----------------------------------------------------------------------------------------------------

const numOf = (id) => Number(String(id).replace(/\D/g, ''));

export async function readRecords(dir, re) {
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => re.test(n));
  const out = [];
  for (const n of names) {
    try { out.push(JSON.parse(await fs.readFile(path.join(dir, n), 'utf8'))); } catch { /* half-written or foreign: skip */ }
  }
  return out.sort((a, b) => numOf(a.id) - numOf(b.id));
}
export const exists = (file) => fs.access(file).then(() => true, () => false);

/** Writes <prefix><n>.json with the next free number. A hard link makes the name appear whole and exactly once. */
export async function newRecord(dir, prefix, body) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const re = new RegExp(`^${prefix}(\\d+)\\.json$`);
  let n = 1 + Math.max(0, ...(await fs.readdir(dir)).map((f) => Number(re.exec(f)?.[1] ?? 0)));
  for (;;) {
    const id = `${prefix}${n}`;
    const tmp = path.join(dir, `.${id}.${randomUUID().slice(0, 8)}.tmp`);
    await fs.writeFile(tmp, `${JSON.stringify({ id, ...body }, null, 2)}\n`, { mode: 0o600 });
    try {
      await fs.link(tmp, path.join(dir, `${id}.json`));
      return id;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      n++;
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  }
}

const vaultRequests = async () => (await readRecords(dirs().requests, /^R\d+\.json$/)).filter((r) => r.kind === 'vault');
const loadRequest = async (id) => {
  if (!/^R\d{1,9}$/.test(id ?? '')) fail(`invalid request id: ${id ?? '(missing)'} (expected R7)`);
  const r = JSON.parse(await fs.readFile(path.join(dirs().requests, `${id}.json`), 'utf8').catch(() => fail(`no request ${id}`)));
  return r.kind === 'vault' ? r : fail(`${id} is not a vault request`);
};
const saveRequest = (r) => writePrivate(path.join(dirs().requests, `${r.id}.json`), `${JSON.stringify(r, null, 2)}\n`);

async function grantState(g, now) {
  const base = path.join(dirs().grants, g.id);
  if (await exists(`${base}.ended`)) return 'ended';
  if (g.kind === 'once' && (await exists(`${base}.spent`))) return 'spent';
  if (g.until && Date.parse(g.until) <= now) return 'expired';
  return 'live';
}
const allGrants = () => readRecords(dirs().grants, /^G\d+\.json$/);

async function liveGrants(now) {
  const out = [];
  for (const g of await allGrants()) if ((await grantState(g, now)) === 'live') out.push(g);
  return out;
}

/** A live yes for this login in this project, preferring one that is not a `once` (a once is never burned when another works). */
async function findGrant(login, scope, now) {
  const hits = (await liveGrants(now)).filter((g) => same(g.login, login) && g.project.key === scope.key);
  return hits.find((g) => g.kind !== 'once') ?? hits[0] ?? null;
}

/**
 * Uses the yes. Returns false when it is no longer there (spent by another caller, revoked, expired); the caller then
 * types nothing. A revoke or an end time that races a use wins: both are checked before the `once` is spent and again
 * after, so a use that began before the revoke still stops if the revoke landed while it was starting.
 * `afterSpent` is a test seam: it runs between the spend and the second check.
 */
export async function consume(g, chat, now = Date.now(), afterSpent = null) {
  const base = path.join(dirs().grants, g.id);
  const gone = async (at) => (await exists(`${base}.ended`)) || Boolean(g.until && Date.parse(g.until) <= at);
  if (await gone(now)) return false;
  if (g.kind === 'once') {
    try {
      await fs.writeFile(`${base}.spent`, `${JSON.stringify({ at: new Date(now).toISOString(), chat })}\n`, { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  }
  await afterSpent?.();
  return !(await gone(Math.max(now, Date.now())));
}

const appendUse = (entry) => fs.appendFile(dirs().uses, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
async function readUses() {
  const text = await fs.readFile(dirs().uses, 'utf8').catch(() => '');
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return out;
}

// ---- Reports (no values, ever) -----------------------------------------------------------------------------------

export async function report(now = Date.now()) {
  const live = await liveGrants(now);
  const uses = await readUses();
  const results = new Map(uses.filter((u) => u.event === 'result').map((u) => [u.use, u]));
  const useRows = uses.filter((u) => u.event === 'use').map((u) => ({ ...u, ok: results.get(u.use)?.ok ?? null, step: results.get(u.use)?.step ?? null }));
  return {
    at: new Date(now).toISOString(),
    live: live.map((g) => {
      const mine = useRows.filter((u) => u.grant === g.id);
      const byChat = {};
      for (const u of mine) byChat[u.chat] = (byChat[u.chat] ?? 0) + 1;
      return { id: g.id, login: g.login, project: g.project.name, projectKey: g.project.key, kind: g.kind, until: g.until ?? null, allowedBy: g.allowedBy, createdAt: g.createdAt, uses: mine.length, byChat };
    }),
    waiting: (await vaultRequests()).filter((r) => r.status === 'pending').map((r) => ({ id: r.id, login: r.login, project: r.project.name, chat: r.chat, createdAt: r.createdAt, ...(isSiteReq(r) && { site: r.site }) })),
    last: useRows.slice(-10).reverse().map((u) => ({ at: u.at, login: u.login, project: u.project, chat: u.chat, kind: u.kind, ok: u.ok, step: u.step })),
  };
}

// ---- Control room (owner Q318) -----------------------------------------------------------------------------------
// After every ask, allow, deny, use, result and revoke, one status file `agent-vault` (category host, service vault)
// goes to the Omen's control room through its own writer. Names, projects and counts only; never a value. A missing
// writer or folder means nothing is written; the vault never fails because of it. Tests point it at their own folder
// with AGENT_VAULT_STATUS_DIR (sudo drops that variable, so the real broker always uses /srv/omen-status).
const STATUS_WRITER = process.env.AGENT_VAULT_STATUS_WRITER || '/usr/local/lib/omen-status/write_status.py';
const STATUS_DIR = DEV ? process.env.AGENT_VAULT_STATUS_DIR : '/srv/omen-status';

export function statusLine(r) {
  const waiting = r.waiting.length ? `${r.waiting.length} waiting (${r.waiting.map((q) => `${q.id} ${reqWhat(q)}`).join(', ')})` : 'nothing waiting';
  const live = r.live.length ? `${r.live.length} live (${r.live.map((g) => `${g.login} ${g.project} ${g.kind === 'timed' ? `until ${g.until.slice(0, 16).replace('T', ' ')}Z` : g.kind}`).join(', ')})` : 'no live yes';
  const last = r.last[0] ? `; last: ${r.last[0].login} ${r.last[0].project} ${r.last[0].ok === false ? 'failed' : r.last[0].ok ? 'ok' : 'started'}` : '';
  return { result: r.waiting.length ? 'warn' : 'ok', summary: `${waiting}; ${live}${last}`.slice(0, 400) };
}

async function writeStatus() {
  if (!STATUS_DIR) return;
  try {
    await fs.access(STATUS_WRITER);
    const r = await report();
    const { result, summary } = statusLine(r);
    const { execFile } = await import('node:child_process');
    await new Promise((resolve) => execFile('python3', [STATUS_WRITER, '--job', 'agent-vault', '--result', result, '--summary', summary,
      '--category', 'host', '--service', 'vault', '--num', `waiting=${r.waiting.length}`, '--num', `live=${r.live.length}`],
    { env: { PATH: '/usr/bin:/bin', OMEN_STATUS_DIR: STATUS_DIR }, timeout: 10000 }, () => resolve()));
  } catch { /* no writer here: nothing to do */ }
}

/** Audit one vault event, then refresh the control room file. */
async function note(event) {
  await audit(event);
  await writeStatus();
}

function renderReport(r, now = new Date()) {
  const lines = [];
  const w1 = Math.max(0, ...r.live.map((g) => g.login.length), ...r.waiting.map(() => 'waiting'.length)) + 2;
  const w2 = Math.max(0, ...r.live.map((g) => g.project.length)) + 2;
  for (const g of r.live) {
    const when = g.kind === 'once' ? 'once' : g.kind === 'always' ? 'always' : `until ${fmtWhen(g.until, now)}`;
    const chats = Object.entries(g.byChat).map(([c, n]) => `${shortChat(c)}${n > 1 ? ` x${n}` : ''}`);
    lines.push(`${g.login.padEnd(w1)}${g.project.padEnd(w2)}${when}${g.kind === 'once' && !g.uses ? ', unused' : ''}`);
    if (g.uses) lines.push(`${' '.repeat(w1)}used ${g.uses}x: ${chats.join(', ')}`);
  }
  for (const q of r.waiting) lines.push(`${'waiting'.padEnd(w1)}${q.id} ${reqWhat(q)} (chat ${shortChat(q.chat)})`);
  if (!lines.length) lines.push('no live yes, nothing waiting');
  if (r.last.length) {
    lines.push('', 'last uses:');
    for (const u of r.last) lines.push(`  ${fmtStamp(u.at)}  ${u.login}  ${u.project}  chat ${shortChat(u.chat)}  ${u.ok === null ? 'started' : u.ok ? 'ok' : `failed (${u.step ?? '?'})`}`);
  }
  return lines.join('\n');
}

// ---- Agent verbs: list, fill, grants -----------------------------------------------------------------------------

export const out = (text) => process.stdout.write(`${text}\n`);

async function list() {
  const items = await withVault((v) => v.items());
  if (!items.length) { out('no logins in the Agents space yet (the owner adds them: agent-vault add <name>)'); return 0; }
  const w = Math.max(...items.map((i) => i.name.length)) + 2;
  const yn = (b) => (b ? 'yes' : 'no');
  for (const i of items.sort((a, b) => a.name.localeCompare(b.name))) {
    const m = itemMeta(i);
    const scrub = makeScrubber(itemSecrets(i));
    const [first = '', ...more] = m.sites.map((s) => s.replace(/^https?:\/\//, ''));
    out(`${m.name.padEnd(w)}${(first || '-').padEnd(26)}user ${yn(m.user)}  password ${yn(m.password)}  2FA ${yn(m.totp)}`);
    for (const s of more) out(`${' '.repeat(w)}also: ${s}`);
    if (m.notes) for (const l of scrub(m.notes).split('\n')) out(`${' '.repeat(w)}note: ${l}`);
  }
  out(`${items.length} login${items.length === 1 ? '' : 's'} in the Agents space`);
  return 0;
}

async function grantsVerb(args) {
  const { opts } = parseArgs(args, { json: 'bool' });
  const r = await report();
  out(opts.json ? JSON.stringify(r, null, 2) : renderReport(r));
  return 0;
}

async function fill(cwd, args) {
  const { opts, positional } = parseArgs(args, { port: 'string', chat: 'string', timeout: 'string' });
  if (positional.length !== 1) fail('usage: agent-vault fill <name> --port <browser debugging port>');
  const login = checkLogin(positional[0]);
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be the browser\'s remote-debugging port (1-65535)');
  const timeout = opts.timeout === undefined ? 60 : Number(opts.timeout);
  if (!Number.isInteger(timeout) || timeout < 5 || timeout > 300) fail('--timeout must be 5 to 300 seconds');
  const chat = chatId(opts.chat);
  const scope = await scopeOf(cwd);
  await ensure();

  const openItem = async () => {
    try {
      return await withVault(async (v) => findItem(await v.items(), login));
    } catch (e) {
      if (!(e instanceof VaultError)) throw e;
      out(`failed: vault: ${e.message}`);
      // The ready command for Ken: with --for, his answer to its last question is this project's yes, so no allow
      // follows (2026-12-20 miss: an agent gave the add from memory without --for, and Ken had to run allow too).
      if (/^no login is named/.test(e.message)) {
        out(`Ask Ken to add it (his answer there is this project's yes; give it as written, with --for):`);
        out(`  sudo agent-vault add ${login} --site <website> --for ${scope.folder}`);
      }
      return null;
    }
  };
  const waiting = async (name) => (await vaultRequests()).find((r) => r.status === 'pending' && !isSiteReq(r) && same(r.login, name) && r.project.key === scope.key && r.chat === chat);
  const ask = async (name, known) => {
    const existing = known ?? (await waiting(name));
    const id = existing?.id ?? await newRecord(dirs().requests, 'R', { kind: 'vault', login: name, project: scope, chat, use: USE, status: 'pending', createdAt: new Date().toISOString() });
    if (!existing) await note({ vault: 'ask', request: id, login: name, project: scope.name, chat });
    out(existing ? `Not allowed yet. Request ${id} is already waiting for Ken.` : `Not allowed yet. Request ${id} sent to Ken.`);
    out(`Ask Ken to run:  sudo agent-vault allow ${id}`);
    return WAITING;
  };

  // No live yes: the vault (bw) stays closed. A request already waiting is only repeated. Only a new request opens
  // the vault, once, to check that the name is a login in the Agents space.
  let grant = await findGrant(login, scope, Date.now());
  if (!grant) {
    const known = await waiting(login);
    if (known) return ask(known.login, known);
    const found = await openItem();
    if (!found) return 1;
    return ask(found.name);
  }

  const item = await openItem();
  if (!item) return 1;
  if (!item.uris.length) {
    out(`failed: "${item.name}" has no website yet, so no page can match it. Suggest one: agent-vault site ${item.name} <website> (Ken approves it)`);
    return 1;
  }
  const scrub = makeScrubber(itemSecrets(item));

  let used = null;
  let useId = null;
  const result = await fillLogin(port, { username: item.username, password: item.password, totp: item.totp, uris: item.uris }, {
    timeoutMs: timeout * 1000,
    settleMs: DEV && process.env.AGENT_VAULT_DEV_SETTLE_MS ? Number(process.env.AGENT_VAULT_DEV_SETTLE_MS) : 12000,
    scrub,
    // Spent only after the page is known to be the right site, and before the first character is typed.
    authorize: async () => {
      grant = (await findGrant(item.name, scope, Date.now())) ?? grant;
      if (!(await consume(grant, chat))) return false;
      used = grant;
      useId = randomUUID().slice(0, 8);
      await appendUse({ event: 'use', use: useId, at: new Date().toISOString(), grant: grant.id, kind: grant.kind, login: item.name, project: scope.name, key: scope.key, chat });
      await note({ vault: 'use', grant: grant.id, kind: grant.kind, login: item.name, project: scope.name, chat });
      return true;
    },
  });
  if (!used && result.denied) return ask(item.name); // the yes was spent or revoked while the page was checked
  if (used) {
    await appendUse({ event: 'result', use: useId, at: new Date().toISOString(), ok: result.ok, step: result.step });
    await note({ vault: 'result', grant: used.id, login: item.name, project: scope.name, chat, ok: result.ok, step: result.step });
  }
  const tail = `step: ${scrub(result.step)}${result.path ? `; page ${result.path}` : ''}`;
  if (result.ok) {
    out(`ok: typed into the sign-in page (${tail})`);
    return 0;
  }
  out(`failed: ${scrub(result.reason ?? 'sign-in did not finish')} (${tail})`);
  return 1;
}

/** An agent suggests a website for a login (Q321): a request; the site is added only on Ken's yes. */
async function suggestSite(cwd, args) {
  const { opts, positional } = parseArgs(args, { chat: 'string' });
  if (positional.length !== 2) fail('usage: agent-vault site <name> <website>   (asks Ken to add that website to the login)');
  const login = checkLogin(positional[0]);
  const site = withScheme(positional[1].trim());
  if (!siteEntryUsable(site)) fail(`"${positional[1]}" is not a site a login can be tied to: ${SITE_RULE}`);
  const chat = chatId(opts.chat);
  const scope = await scopeOf(cwd);
  await ensure();
  let item;
  try {
    item = await withVault(async (v) => findItem(await v.items(), login));
  } catch (e) {
    if (!(e instanceof VaultError)) throw e;
    out(`failed: vault: ${e.message}`);
    return 1;
  }
  if (item.uris.some((u) => sameSite(u, site))) { out(`"${item.name}" already has ${site}; nothing to ask.`); return 0; }
  const known = (await vaultRequests()).find((r) => r.status === 'pending' && isSiteReq(r) && same(r.login, item.name) && sameSite(r.site, site));
  const id = known?.id ?? await newRecord(dirs().requests, 'R', { kind: 'vault', want: 'site', site, login: item.name, project: scope, chat, use: `add the website ${site} to this login`, status: 'pending', createdAt: new Date().toISOString() });
  if (!known) await note({ vault: 'ask-site', request: id, login: item.name, site, project: scope.name, chat });
  out(known ? `Request ${id} for this website is already waiting for Ken.` : `Request ${id} sent to Ken: add ${site} to "${item.name}".`);
  out(`Ask Ken to run:  sudo agent-vault allow ${id}`);
  return WAITING;
}

export async function agentVerb(cwd, [verb, ...args]) {
  switch (verb) {
    case 'list': return list();
    case 'fill': return fill(cwd, args);
    case 'site': return suggestSite(cwd, args);
    case 'grants': return grantsVerb(args);
    default: return fail(`unknown vault verb: ${verb ?? '(none)'}. Agents use: list, fill <name> --port <cdp port>, site <name> <website>, grants`);
  }
}

// ---- The owner's verbs: allow, revoke, add (run with sudo; a person at a terminal) --------------------------------

/** One prompter for a whole run: a terminal (hidden answers: no echo) or piped lines (tests). */
export function prompter() {
  const tty = Boolean(process.stdin.isTTY);
  let muted = false;
  const sink = new Writable({ write(chunk, _enc, cb) { if (!muted) process.stdout.write(chunk); cb(); } });
  const rl = readline.createInterface({ input: process.stdin, output: sink, terminal: tty });
  rl.on('SIGINT', () => { process.stdout.write('\n'); process.exit(130); });
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(text, hidden = false) {
      process.stdout.write(text);
      muted = hidden;
      const { value, done } = await lines.next();
      muted = false;
      if (tty && hidden) process.stdout.write('\n');
      if (done) fail('input ended before the question was answered');
      return value;
    },
    /** Several visible lines; an empty line or the end of the input ends them. */
    async askLines(text) {
      process.stdout.write(text);
      const got = [];
      for (;;) {
        const { value, done } = await lines.next();
        if (done || value.trim() === '') return got.join('\n');
        got.push(value.trimEnd());
        if (tty) process.stdout.write('  ');
      }
    },
    close: () => rl.close(),
  };
}

/** A sudo-only verb is for a person: stdin must be a terminal (tests pass the dev root). */
export function needTerminal(command = 'sudo agent-vault ...') {
  if (process.stdin.isTTY) return;
  if (DEV && process.env.AGENT_VAULT_FORCE_TTY !== '1') return;
  fail(`this is the owner's command: run it yourself in a terminal (${command})`);
}

/** Re-reads the request: stops when it is no longer waiting (answered by another terminal, approve or reject). */
async function stillPending(id) {
  const now = await loadRequest(id);
  if (now.status !== 'pending') fail(`request ${id} was already answered (${now.status}); nothing changed`);
}

/**
 * The one way of saying yes, for allow and add --for here and for `agent-broker-admin mcp-allow`:
 * the menu "1 once, 2 two hours, 3 always, n no, or a typed length". Returns { kind, until } (until is null unless timed), or null for no.
 * `once: false` leaves "1 once" out of the menu and refuses it: a use that has no single moment (an MCP server connects
 * again and again) has no "once".
 */
export async function askLength(p, { once = true } = {}) {
  for (;;) {
    const a = (await p.ask(`? ${once ? '1 once  ' : ''}2 two hours  3 always  n no, or a length like 30m 3h 7d 1w: `)).trim().toLowerCase();
    if (a === 'n' || a === 'no') return null;
    if (once && (a === '1' || a === 'once')) return { kind: 'once', until: null };
    if (a === '3' || a === 'always') return { kind: 'always', until: null };
    if (a === '2') return { kind: 'timed', until: new Date(Date.now() + 2 * 3600e3).toISOString() }; // the menu's own choice: no second confirm
    const ms = parseDuration(a);
    if (ms === null) { out(`Not understood. Type ${once ? '1, ' : ''}2, 3, n, or a length: a number and m, h, d or w (30m, 3h, 7d, 1w; at most a year).`); continue; }
    const end = new Date(Date.now() + ms);
    out(`  Ends  ${DAYS[end.getDay()]} ${ymd(end)} ${hm(end)}`);
    const ok = (await p.ask('? Save this? [Y/n]: ')).trim().toLowerCase();
    if (ok === '' || ok === 'y' || ok === 'yes') return { kind: 'timed', until: end.toISOString() };
  }
}

/** Writes a yes (grant) and answers every waiting use request for that login in that project with it. */
async function grantYes({ login, project, kind, until, by, link }) {
  await ensure();
  const now = new Date();
  const id = await newRecord(dirs().grants, 'G', { login, project, kind, ...(until && { until }), createdAt: now.toISOString(), allowedBy: by, ...link });
  for (const r of await vaultRequests()) {
    if (r.status === 'pending' && !isSiteReq(r) && same(r.login, login) && r.project.key === project.key) await saveRequest({ ...r, status: 'allowed', grant: id, decidedAt: now.toISOString(), decidedBy: by });
  }
  return { id, now };
}

async function allow(args) {
  const { opts, positional } = parseArgs(args, { by: 'string' });
  if (positional.length !== 1) fail('usage: sudo agent-vault allow R<n>   (the length is asked, never typed on the command line)');
  needTerminal();
  const req = await loadRequest(positional[0]);
  if (req.status !== 'pending') fail(`request ${req.id} is ${req.status}`);
  const by = /^[A-Za-z0-9._-]{1,32}$/.test(opts.by ?? '') ? opts.by : 'owner';
  if (isSiteReq(req)) return allowSite(req, by);
  out(`Request ${req.id}\n  Login    ${req.login}\n  Project  ${req.project.name}\n  Folder   ${req.project.folder}\n  Chat     ${shortChat(req.chat)}\n  Use      ${req.use}`);
  const p = prompter();
  try {
    const yes = await askLength(p);
    if (!yes) {
      await stillPending(req.id);
      await saveRequest({ ...req, status: 'denied', decidedAt: new Date().toISOString(), decidedBy: by });
      await note({ vault: 'deny', request: req.id, login: req.login, project: req.project.name, chat: req.chat, by });
      out(`Said no to ${req.id}. The agent must ask again.`);
      return 0;
    }
    const { kind, until } = yes;
    await stillPending(req.id); // the answer took a while: another terminal may have answered or rejected it meanwhile
    const { id, now } = await grantYes({ login: req.login, project: req.project, kind, until, by, link: { request: req.id } }); // also answers req itself
    await note({ vault: 'allow', request: req.id, grant: id, login: req.login, project: req.project.name, chat: req.chat, kind, until, by });
    const what = `${req.project.name} may use ${req.login}`;
    out(kind === 'once' ? `+ ${what} once.` : kind === 'always' ? `+ ${what}. No end time.` : `+ ${what} until ${fmtWhen(until, now)}.`);
    out(`# Undo: sudo agent-vault revoke ${req.login}`);
    return 0;
  } finally {
    p.close();
  }
}

/** Yes or no to a website an agent suggested. A yes adds it to the login; using the login still needs its own yes. */
async function allowSite(req, by) {
  out(`Request ${req.id}\n  Login    ${req.login}\n  Add      ${req.site}\n  Asked in ${req.project.name} (${req.project.folder})\n  Chat     ${shortChat(req.chat)}`);
  out('The vault types this login only on its websites. Say yes only if this is really the site of this login.');
  const p = prompter();
  try {
    let a;
    do a = (await p.ask('? y add it  n no: ')).trim().toLowerCase(); while (!['y', 'yes', 'n', 'no'].includes(a));
    await stillPending(req.id);
    const now = new Date().toISOString();
    if (a[0] === 'n') {
      await saveRequest({ ...req, status: 'denied', decidedAt: now, decidedBy: by });
      await note({ vault: 'deny-site', request: req.id, login: req.login, site: req.site, project: req.project.name, chat: req.chat, by });
      out(`Said no to ${req.id}. The website was not added.`);
      return 0;
    }
    await withVault(async (v) => {
      const item = findItem(await v.items(), req.login);
      if (!item.uris.some((u) => sameSite(u, req.site))) await v.add({ ...item, uris: [...item.uris, req.site] });
    });
    for (const r of await vaultRequests()) {
      if (r.status === 'pending' && isSiteReq(r) && same(r.login, req.login) && sameSite(r.site, req.site)) await saveRequest({ ...r, status: 'allowed', decidedAt: now, decidedBy: by });
    }
    await note({ vault: 'allow-site', request: req.id, login: req.login, site: req.site, project: req.project.name, chat: req.chat, by });
    out(`+ Added ${req.site} to "${req.login}".`);
    out('# Agents still need your yes to use the login.');
    return 0;
  } finally {
    p.close();
  }
}

async function revoke(args) {
  const { opts, positional } = parseArgs(args, { project: 'string', by: 'string' });
  if (positional.length !== 1) fail('usage: sudo agent-vault revoke <name>|all [--project <folder>]');
  const what = positional[0] === 'all' ? null : checkLogin(positional[0]);
  const by = /^[A-Za-z0-9._-]{1,32}$/.test(opts.by ?? '') ? opts.by : 'owner';
  let key = null;
  if (opts.project !== undefined) {
    const st = await fs.stat(opts.project).catch(() => null);
    if (st?.isDirectory()) key = (await scopeOf(opts.project)).key;
    else {
      const all = await allGrants();
      key = all.find((g) => g.project.name === opts.project || g.project.key === opts.project)?.project.key ?? `project:${opts.project}`;
    }
  }
  const now = Date.now();
  await ensure();
  const done = [];
  for (const g of await liveGrants(now)) {
    if ((what && !same(g.login, what)) || (key && g.project.key !== key)) continue;
    await fs.writeFile(path.join(dirs().grants, `${g.id}.ended`), `${JSON.stringify({ at: new Date(now).toISOString(), by })}\n`, { flag: 'a', mode: 0o600 });
    await note({ vault: 'revoke', grant: g.id, login: g.login, project: g.project.name, by });
    done.push(g);
  }
  if (!done.length) { out('Nothing to take back: no live yes matches.'); return 0; }
  for (const g of done) out(`+ Taken back: ${g.login} for ${g.project.name}. It must ask again.`);
  return 0;
}

const withScheme = (s) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);

async function add(args) {
  const { opts, positional } = parseArgs(args, { by: 'string', site: 'list', for: 'string' });
  if (positional.length !== 1) fail('usage: agent-vault add <name> [--site <website>]... [--for <project folder>]   (websites are not secret, so they may be on the command line; the rest is asked)');
  const name = checkLogin(positional[0]);
  const given = (opts.site ?? []).flatMap((s) => s.split(/[\s,]+/)).filter(Boolean);
  for (const site of given) if (!siteEntryUsable(withScheme(site))) fail(`"${site}" is not a site a login can be tied to: ${SITE_RULE}`);
  let scope = null; // --for: the project whose yes this command is (the same key `fill` finds from its own folder)
  if (opts.for !== undefined) {
    if (!(await fs.stat(opts.for).catch(() => null))?.isDirectory()) fail(`--for ${opts.for}: not a folder on this machine`);
    scope = await scopeOf(opts.for);
  }
  needTerminal();
  // Each bw call takes 1-2 s, so the vault is read while the owner types (the questions don't depend on it).
  const check = withVault((v) => v.items()).then((items) => items.some((i) => same(i.name, name)), (e) => e);
  const p = prompter();
  try {
    let sites = given;
    if (sites.length) out(`Websites: ${sites.join(' ')}`);
    else sites = (await p.ask('Websites (several ok, separated by spaces; blank = an agent suggests one): ')).split(/[\s,]+/).filter(Boolean);
    const username = (await p.ask('Username: ')).trim();
    const password = await p.ask('Password (hidden): ', true);
    const totp = (await p.ask('2FA key (hidden, blank = none): ', true)).trim();
    out('Notes are NOT secret: every agent reads them with `agent-vault list`. Instructions only (e.g. "use the staging account"), never a password.');
    const notes = (await p.askLines('Notes (visible; several lines ok; an empty line ends them): ')).trim();
    for (const site of sites) if (!siteEntryUsable(withScheme(site))) fail(`"${site}" is not a site a login can be tied to: ${SITE_RULE}`);
    if (!password) fail('the password is empty');
    if (totp) { try { parseKey(totp); } catch (e) { fail(`the 2FA key is not usable: ${e.message}`); } }
    const already = await check;
    if (already instanceof Error) throw already;
    if (already) {
      const a = (await p.ask(`"${name}" already exists in the Agents space. Replace it? [y/N]: `)).trim().toLowerCase();
      if (a !== 'y' && a !== 'yes') { out('Left as it was.'); return 0; }
    }
    const by = /^[A-Za-z0-9._-]{1,32}$/.test(opts.by ?? '') ? opts.by : 'owner';
    let yes = null; // asked last (after the login parts and notes), saved after the login: n still saves the login
    if (scope) {
      out(`  Project  ${scope.name}  (${scope.folder})`);
      yes = await askLength(p);
    }
    out('Saving to the vault (about 10 seconds)...');
    const how = await withVault((v) => v.add({ name, uris: [...new Set(sites.map(withScheme))], username, password, totp, notes }));
    await note({ vault: 'add', login: name, how, by });
    const verb = how === 'replaced' ? 'Replaced' : 'Saved';
    if (!scope) out(`+ ${verb} "${name}" in the Agents space.`);
    if (!sites.length) out('# No website yet: an agent suggests one (agent-vault site), you approve it.');
    if (!scope) {
      out('# No project has a yes yet. The first agent that needs it asks you (allow).');
      return 0;
    }
    if (!yes) {
      out(`+ ${verb} "${name}". You said no: ${scope.name} has no yes yet. The first agent that needs it asks you (allow).`);
      return 0;
    }
    const { id, now } = await grantYes({ login: name, project: scope, kind: yes.kind, until: yes.until, by, link: { via: 'add' } });
    await note({ vault: 'allow', via: 'add', grant: id, login: name, project: scope.name, kind: yes.kind, until: yes.until, by });
    const what = `${scope.name} may use it`;
    out(`+ ${verb} "${name}". ${yes.kind === 'once' ? `${what} once.` : yes.kind === 'always' ? `${what}. No end time.` : `${what} until ${fmtWhen(yes.until, now)}.`}`);
    out(`# Undo: sudo agent-vault revoke ${name}`);
    return 0;
  } finally {
    p.close();
  }
}

const UPDATE_PARTS = ['sites', 'username', 'password', 'totp', 'notes'];

/**
 * Changes some parts of a saved login and keeps the rest (no retyping). The part flags pick what is asked; with none,
 * every part is asked and Enter keeps it. The login's name stays, so its yeses stay too.
 */
async function update(args) {
  const { opts, positional } = parseArgs(args, { by: 'string', ...Object.fromEntries(UPDATE_PARTS.map((k) => [k, 'bool'])) });
  if (positional.length !== 1) fail('usage: sudo agent-vault update <name> [--sites] [--username] [--password] [--totp] [--notes]   (no flag: every part is asked, Enter keeps it)');
  const name = checkLogin(positional[0]);
  needTerminal();
  out('Reading the vault...');
  const item = await withVault(async (v) => findItem(await v.items(), name));
  const parts = UPDATE_PARTS.filter((k) => opts[k]);
  const asking = parts.length ? parts : UPDATE_PARTS;
  const next = { ...item };
  const changed = [];
  const p = prompter();
  try {
    for (const part of asking) {
      if (part === 'sites') {
        out(`  Websites now: ${item.uris.join(' ') || '(none)'}`);
        const a = (await p.ask('Websites, the whole new list (several ok, separated by spaces; Enter = keep): ')).split(/[\s,]+/).filter(Boolean);
        if (!a.length) continue;
        for (const site of a) if (!siteEntryUsable(withScheme(site))) fail(`"${site}" is not a site a login can be tied to: ${SITE_RULE}`);
        next.uris = [...new Set(a.map(withScheme))];
        changed.push('websites');
      } else if (part === 'username') {
        const a = (await p.ask(`Username (${item.username ? 'saved' : 'none yet'}; Enter = keep): `)).trim();
        if (a) { next.username = a; changed.push('username'); }
      } else if (part === 'password') {
        const a = await p.ask('Password (hidden; Enter = keep): ', true);
        if (a) { next.password = a; changed.push('password'); }
      } else if (part === 'totp') {
        const a = (await p.ask(`2FA key (hidden; ${item.totp ? 'one is saved' : 'none yet'}; Enter = keep, - = remove): `, true)).trim();
        if (a === '-') { if (item.totp) { next.totp = ''; changed.push('2FA key removed'); } continue; }
        if (!a) continue;
        try { parseKey(a); } catch (e) { fail(`the 2FA key is not usable: ${e.message}`); }
        next.totp = a;
        changed.push('2FA key');
      } else {
        out(`  Notes now: ${item.notes ? item.notes.split('\n').join('\n             ') : '(none)'}`);
        out('Notes are NOT secret: every agent reads them with `agent-vault list`. Instructions only, never a password.');
        const a = (await p.askLines('Notes, the whole new text (several lines ok; an empty first line = keep, - = remove): ')).trim();
        if (a === '-') { if (item.notes) { next.notes = ''; changed.push('notes removed'); } continue; }
        if (a) { next.notes = a; changed.push('notes'); }
      }
    }
  } finally {
    p.close();
  }
  if (!changed.length) { out(`Nothing changed: "${name}" is as it was.`); return 0; }
  const by = /^[A-Za-z0-9._-]{1,32}$/.test(opts.by ?? '') ? opts.by : 'owner';
  out('Saving to the vault (about 10 seconds)...');
  await withVault((v) => v.add(next));
  await note({ vault: 'update', login: item.name, parts: changed, by });
  out(`+ Updated "${item.name}": ${changed.join(', ')}. Its yeses stay as they were.`);
  return 0;
}

export async function adminVerb([verb, ...args]) {
  switch (verb) {
    case 'allow': return allow(args);
    case 'revoke': return revoke(args);
    case 'add': return add(args);
    case 'update': return update(args);
    default: return fail(`unknown vault verb: ${verb ?? '(none)'}. The owner uses: allow R<n>, revoke <name>|all [--project <folder>], add <name> [--site <web>]... [--for <folder>], update <name> [--sites] [--username] [--password] [--totp] [--notes]`);
  }
}

/** Used by approve / reject in agent-broker-admin, so a vault request is one of the broker's own queue items. */
export async function denyRequest(id, by = 'owner') {
  const req = await loadRequest(id);
  if (req.status !== 'pending') fail(`request ${req.id} is ${req.status}`);
  await saveRequest({ ...req, status: 'denied', decidedAt: new Date().toISOString(), decidedBy: by });
  await note({ vault: 'deny', request: req.id, login: req.login, project: req.project.name, chat: req.chat, by });
  out(`Said no to ${req.id}. The agent must ask again.`);
  return 0;
}
export const allowRequest = allow;
export const isVaultRequest = (req) => req?.kind === 'vault';
export { vaultRequests };
