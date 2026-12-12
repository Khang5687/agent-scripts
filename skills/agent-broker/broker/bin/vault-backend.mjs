// Where the logins live. One interface, two backends:
//   bw    the Bitwarden CLI (one pinned version, /opt/agent-broker/node_modules/.bin/bw) signed in as the robot account,
//         which sees only the "Agents" organization of Ken's Vaultwarden. The robot's master password is in
//         vault/robot.json (0600, this user's private folder, never printed); the session key lives in this process.
//   fake  a JSON file (tests only: AGENT_BROKER_DEV_ROOT plus AGENT_VAULT_BACKEND=fake), same interface.
// An item here is { id, name, uris: [sites], username, password, totp, notes }. Callers show only itemMeta(item).
// No value ever goes on a command line: the robot password goes in the environment, items go to bw on stdin.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { rmdirSync } from 'node:fs';
import path from 'node:path';
import { DIR, ROOT, UsageError, makeScrubber, writePrivate } from './lib.mjs';

const DEV = process.env.AGENT_BROKER_DEV_ROOT;
export const ORG_NAME = 'Agents';

export class VaultError extends UsageError {}
const vaultFail = (msg) => { throw new VaultError(msg); };

/** What agents may see of an item: names, sites, notes, and yes/no per field. */
export const itemMeta = (item) => ({
  name: item.name,
  sites: [...item.uris],
  notes: item.notes ?? '',
  user: Boolean(item.username),
  password: Boolean(item.password),
  totp: Boolean(item.totp),
});

/** Every value of an item that must never reach an output (the scrubber's input). */
export const itemSecrets = (item) => [item.username, item.password, item.totp].filter((v) => typeof v === 'string' && v);

export function findItem(items, name) {
  const hits = items.filter((i) => i.name.toLowerCase() === String(name).toLowerCase());
  if (hits.length !== 1) vaultFail(`${hits.length ? `${hits.length} logins are` : 'no login is'} named "${name}"; see: agent-vault list`);
  return hits[0];
}

// ---- Fake (tests) --------------------------------------------------------------------------------------------------

function fakeBackend() {
  const file = path.join(DIR.vault, 'fake.json');
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{"items":[]}'));
  return {
    async items() { return (await read()).items; },
    async add(item) {
      const db = await read();
      const at = db.items.findIndex((i) => i.name.toLowerCase() === item.name.toLowerCase());
      const stored = { id: at >= 0 ? db.items[at].id : `fake-${db.items.length + 1}`, ...item };
      if (at >= 0) db.items[at] = stored; else db.items.push(stored);
      await writePrivate(file, `${JSON.stringify(db)}\n`);
      return at >= 0 ? 'replaced' : 'added';
    },
    async confirmOwner() { return 'fake'; },
  };
}

// ---- bw ------------------------------------------------------------------------------------------------------------

export const robotFile = () => path.join(DIR.vault, 'robot.json');
const bwPath = () => (DEV && process.env.AGENT_VAULT_BW) || path.join(ROOT, 'node_modules/.bin/bw');

export async function loadRobot() {
  let r;
  try {
    r = JSON.parse(await fs.readFile(robotFile(), 'utf8'));
  } catch {
    vaultFail('the vault robot is not set up yet: the owner runs vault/setup.sh once (sudo)');
  }
  if (!r?.email || !r?.password || !r?.server) vaultFail('the vault robot file is incomplete: rerun vault/setup.sh');
  return r;
}

/** Runs bw. Values never go in `args`: `env` carries the master password, `input` the item JSON. */
function bwRun(robot, args, { session, input } = {}) {
  const dataDir = path.join(DIR.vault, 'bw');
  const env = {
    PATH: [path.join(ROOT, 'node/bin'), '/usr/bin', '/bin'].join(':'),
    HOME: DIR.tmp,
    BITWARDENCLI_APPDATA_DIR: dataDir,
    NODE_NO_WARNINGS: '1',
    BW_NOINTERACTION: 'true',
    ...(args.includes('--passwordenv') && { BW_AGENT_PW: robot.password }),
    ...(session && { BW_SESSION: session }),
  };
  const scrub = makeScrubber([robot.password, ...(session ? [session] : [])]);
  return new Promise((resolve, reject) => {
    const p = spawn(bwPath(), [...args, '--nointeraction'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', () => reject(new VaultError('cannot start bw (the pinned Bitwarden CLI): run install.sh again')));
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new VaultError(`bw ${args[0]} failed: ${scrub((err || out).trim().split('\n')[0] ?? '').slice(0, 160)}`));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
  });
}

const itemFromBw = (i) => ({
  id: i.id,
  name: i.name,
  uris: (i.login?.uris ?? []).map((u) => u.uri).filter(Boolean),
  username: i.login?.username ?? '',
  password: i.login?.password ?? '',
  totp: i.login?.totp ?? '',
  notes: i.notes ?? '',
});

/** Signs the robot in (or unlocks), syncs; returns { robot, bw, session }. Throws VaultError when the sign-in fails. */
async function bwOpen() {
  const robot = await loadRobot();
  await fs.mkdir(path.join(DIR.vault, 'bw'), { recursive: true, mode: 0o700 });
  const bw = (args, o) => bwRun(robot, args, o);
  let status = JSON.parse(await bw(['status']));
  if (status.serverUrl?.replace(/\/$/, '') !== robot.server.replace(/\/$/, '')) {
    if (status.status !== 'unauthenticated') await bw(['logout']).catch(() => {});
    await bw(['config', 'server', robot.server]);
    status = JSON.parse(await bw(['status']));
  }
  const session = (await bw([status.status === 'unauthenticated' ? 'login' : 'unlock', ...(status.status === 'unauthenticated' ? [robot.email] : []), '--passwordenv', 'BW_AGENT_PW', '--raw'])).trim();
  if (!session) vaultFail('bw gave no session key');
  await bw(['sync'], { session });
  return { robot, bw, session };
}

/**
 * Setup only, read-only: how far has the robot got? { robot: 'none' | 'saved' | 'works', orgs, ken }
 *   none   no vault/robot.json    saved  the file exists but the sign-in fails (the account was never made)
 *   works  signed in; orgs = how many organizations named Agents it sees (orgId when exactly 1); ken = 'missing' | 'invited' | 'accepted' | 'confirmed' | null
 */
export async function setupProbe(email) {
  if (!(await fs.stat(robotFile()).then(() => true, () => false))) return { robot: 'none' };
  return withLock(async () => {
    let open;
    try { open = await bwOpen(); } catch { return { robot: 'saved' }; }
    const { bw, session } = open;
    const orgs = JSON.parse(await bw(['list', 'organizations'], { session })).filter((o) => o.name === ORG_NAME);
    let ken = null;
    if (orgs.length === 1) {
      const m = JSON.parse(await bw(['list', 'org-members', '--organizationid', orgs[0].id], { session })).find((x) => String(x.email).toLowerCase() === email.toLowerCase());
      ken = !m ? 'missing' : ['invited', 'accepted', 'confirmed'][m.status] ?? 'invited';
    }
    return { robot: 'works', orgs: orgs.length, orgId: orgs.length === 1 ? orgs[0].id : null, ken };
  });
}

async function bwBackend() {
  const { robot, bw, session } = await bwOpen();
  const orgs = JSON.parse(await bw(['list', 'organizations'], { session })).filter((o) => o.name === ORG_NAME);
  if (orgs.length !== 1) vaultFail(`the robot sees ${orgs.length} organizations named ${ORG_NAME}, expected 1: rerun vault/setup.sh`);
  const org = orgs[0].id;
  const raw = async () => JSON.parse(await bw(['list', 'items', '--organizationid', org], { session })).filter((i) => i.type === 1);
  return {
    robot,
    org,
    async items() { return (await raw()).map(itemFromBw); },
    async add(item) {
      const existing = (await raw()).find((i) => i.name.toLowerCase() === item.name.toLowerCase());
      const login = { uris: item.uris.map((uri) => ({ match: null, uri })), username: item.username, password: item.password, totp: item.totp || null };
      const encode = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
      if (existing) {
        await bw(['edit', 'item', existing.id], { session, input: encode({ ...existing, name: item.name, notes: item.notes || null, login: { ...existing.login, ...login } }) });
        return 'replaced';
      }
      const cols = JSON.parse(await bw(['list', 'org-collections', '--organizationid', org], { session }));
      if (!cols.length) vaultFail('the Agents organization has no collection: rerun vault/setup.sh');
      const collection = cols.sort((a, b) => a.name.localeCompare(b.name))[0].id;
      await bw(['create', 'item'], { session, input: encode({ organizationId: org, collectionIds: [collection], folderId: null, type: 1, name: item.name, notes: item.notes || null, favorite: false, login, fields: [], reprompt: 0 }) });
      return 'added';
    },
    /** Confirms `email` as a member of the org (setup). Returns 'missing' | 'invited' | 'confirmed' | 'already'. */
    async confirmOwner(email) {
      const members = JSON.parse(await bw(['list', 'org-members', '--organizationid', org], { session }));
      const m = members.find((x) => String(x.email).toLowerCase() === email.toLowerCase());
      if (!m) return 'missing';
      if (m.status === 2) return 'already';
      if (m.status === 1) {
        await bw(['confirm', 'org-member', m.id, '--organizationid', org], { session });
        return 'confirmed';
      }
      return 'invited';
    },
  };
}

// ---- A lock around bw (one shared login folder: two parallel logins would trample its data file) ---------------------

async function withLock(fn) {
  const dir = path.join(DIR.vault, 'bw.lock');
  const deadline = Date.now() + 120000;
  for (;;) {
    try {
      await fs.mkdir(dir, { mode: 0o700 });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const age = Date.now() - (await fs.stat(dir).then((s) => s.mtimeMs, () => Date.now()));
      if (age > 120000) { await fs.rmdir(dir).catch(() => {}); continue; } // a crashed holder
      if (Date.now() > deadline) vaultFail('the vault is busy (another call holds it); try again');
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  // An exit mid-call (Ctrl-C at an `add` question while the vault is read) still frees the lock.
  const drop = () => { try { rmdirSync(dir); } catch {} };
  process.on('exit', drop);
  try {
    return await fn();
  } finally {
    process.off('exit', drop);
    await fs.rmdir(dir).catch(() => {});
  }
}

/** Opens the backend, runs fn(backend), closes. The bw lock is held for the whole call, so keep fn short (no browser work). */
export async function withVault(fn) {
  if (DEV && process.env.AGENT_VAULT_BACKEND === 'fake') return fn(fakeBackend());
  return withLock(async () => fn(await bwBackend()));
}

