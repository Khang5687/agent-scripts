// agent-vault yes rules, on a fake vault (and a stand-in `bw` for the real backend's command lines). No browser here:
// a fill that has a live yes goes on to look for a browser on the port, finds none and fails with exit 1; that is how
// these tests tell "covered by a yes" (1) from "must ask" (3). The typing itself is test/vault-fill.test.mjs.
// Runs without sudo: AGENT_BROKER_DEV_ROOT puts the broker's home in a temp folder.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dev = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-vault-test-'));
process.env.AGENT_BROKER_DEV_ROOT = dev;
process.env.AGENT_VAULT_BACKEND = 'fake';
const vault = await import('../bin/vault.mjs');
const lib = await import('../bin/lib.mjs');
const BIN = path.resolve(import.meta.dirname, '../bin');
const WRAPPER = path.resolve(import.meta.dirname, '../wrappers/agent-vault');

const USER = 'dummy.user@example.test';
const PASS = 'dummy-Passw0rd-Qx9!';
const TOTP = 'JBSWY3DPEHPK3PXP';
const ADDED = ['suffix-Passw0rd-Kk3!', 'add-Passw0rd-Zz1!', 'new-Passw0rd-Zz1!', 'bw-Passw0rd-Aa1!', 'bw.user@example.test', 'KRSXG5CTMVRXEZLU', 'ROBOT-master-Pw-77!', 'SESSION-KEY-123'];
const VALUES = [USER, PASS, TOTP, ...ADDED];
const env = { ...process.env, AGENT_BROKER_DEV_ROOT: dev, AGENT_VAULT_BACKEND: 'fake' };
const outputs = []; // everything any verb printed: the "no values" test reads it at the end

const run = (bin, args, { cwd = dev, input, extra = {} } = {}) => {
  const r = spawnSync(process.execPath, [path.join(BIN, bin), ...args], { cwd, env: { ...env, ...extra }, input, encoding: 'utf8' });
  outputs.push(r.stdout, r.stderr);
  return r;
};
const agent = (args, o) => run('agent-broker.mjs', ['vault', ...args], o);
const owner = (args, input, extra) => run('agent-broker-admin.mjs', ['vault', ...args], { input, extra });
const fillArgs = (name, chat = 'chat-food-scan') => ['fill', name, '--port', '9', '--chat', chat];
const requestId = (r) => r.stdout.match(/Request (R\d+)/)[1];

const repo = async (name) => {
  const d = path.join(await fs.realpath(dev), 'repos', name);
  await fs.mkdir(path.join(d, '.git'), { recursive: true });
  await fs.mkdir(path.join(d, 'src'), { recursive: true });
  return d;
};
const writeVault = (items) => fs.writeFile(path.join(lib.DIR.vault, 'fake.json'), JSON.stringify({ items }));
const ITEMS = [
  { id: 'i1', name: 'supabase', uris: ['https://supabase.com'], username: USER, password: PASS, totp: TOTP, notes: 'use the staging project' },
  { id: 'i2', name: 'github', uris: ['https://github.com'], username: USER, password: PASS, totp: '', notes: '' },
];
const readJson = async (p) => JSON.parse(await fs.readFile(p, 'utf8'));
const grantFiles = async () => (await fs.readdir(path.join(lib.DIR.vault, 'grants'))).sort();
const logLines = async () => (await fs.readFile(path.join(lib.DIR.log, 'broker.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l.slice(l.indexOf(' ') + 1)));

await lib.mkdirs();
await writeVault(ITEMS);
test.after(() => fs.rm(dev, { recursive: true, force: true }));

test('a missing yes makes a request and exits 3 with the exact approve line; asking again reuses it', async () => {
  const fitup = await repo('fitup');
  const r = agent(fillArgs('supabase'), { cwd: fitup });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /Not allowed yet\. Request R1 sent to Ken\./);
  assert.match(r.stdout, /sudo agent-vault allow R1\n/);
  const req = await readJson(path.join(lib.DIR.queue, 'R1.json'));
  assert.deepEqual({ kind: req.kind, login: req.login, status: req.status, chat: req.chat, project: req.project.name, folder: req.project.folder, use: req.use },
    { kind: 'vault', login: 'supabase', status: 'pending', chat: 'chat-food-scan', project: 'fitup', folder: fitup, use: 'type it into the sign-in page' });
  const again = agent(fillArgs('supabase'), { cwd: fitup });
  assert.equal(again.status, 3);
  assert.match(again.stdout, /Request R1 is already waiting/);
  assert.equal(requestId(agent(fillArgs('supabase', 'other-chat'), { cwd: fitup })), 'R2');
  const entries = await logLines();
  assert.ok(entries.some((e) => e.vault === 'ask' && e.request === 'R1' && e.chat === 'chat-food-scan' && e.login === 'supabase' && e.project === 'fitup'));
});

test('agents cannot use the owner verbs through the broker', () => {
  for (const verb of ['allow', 'revoke', 'add', 'update']) {
    const r = agent([verb, 'R1']);
    assert.equal(r.status, 2, verb);
    assert.match(r.stdout + r.stderr, /unknown vault verb/);
  }
});

test('a login that is not in the Agents space is refused before any request', async () => {
  const fitup = await repo('fitup');
  const r = agent(fillArgs('nope'), { cwd: fitup });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /failed: vault: no login is named "nope"/);
  assert.ok(r.stdout.includes(`sudo agent-vault add nope --site <website> --for ${await fs.realpath(fitup)}\n`), r.stdout);
});

test('allow shows the real request from the broker record, then asks; "n" says no and the agent must ask again', async () => {
  const fitup = await repo('fitup');
  const r = owner(['allow', 'R1'], 'abc\nn\n');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`Request R1\n  Login    supabase\n  Project  fitup\n  Folder   ${fitup}\n  Chat     chat-foo`), r.stdout);
  assert.match(r.stdout, /\n {2}Use {6}type it into the sign-in page\n/);
  assert.match(r.stdout, /\? 1 once {2}2 two hours {2}3 always {2}n no, or a length like 30m 3h 7d 1w: /);
  assert.match(r.stdout, /Not understood\./); // "abc" is asked again
  assert.equal((await readJson(path.join(lib.DIR.queue, 'R1.json'))).status, 'denied');
  const next = agent(fillArgs('supabase'), { cwd: fitup });
  assert.equal(next.status, 3);
  assert.match(next.stdout, /Request R3 sent/);
  assert.ok((await logLines()).some((e) => e.vault === 'deny' && e.request === 'R1'));
});

test('allow takes a length 30m 3h 7d 1w with its exact end time; bad lengths are asked again; 1w is 7 days', async () => {
  const fitup = await repo('fitup');
  const cases = { '30m': 30 * 60e3, '3h': 3 * 3600e3, '7d': 7 * 86400e3, '1w': 7 * 86400e3 };
  for (const [text, ms] of Object.entries(cases)) {
    const id = requestId(agent(fillArgs('github', `chat-${text}`), { cwd: fitup }));
    const before = Date.now();
    const r = owner(['allow', id], `0m\n9999d\n1y\n${text}\n\n`); // zero, over a year and "1y" are refused; Enter saves
    assert.equal(r.status, 0, r.stderr);
    assert.equal((r.stdout.match(/Not understood/g) ?? []).length, 3, r.stdout);
    assert.match(r.stdout, /Ends {2}\w{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    const g = (await vault.report()).live.find((x) => x.login === 'github' && x.kind === 'timed');
    assert.ok(g, r.stdout);
    const grant = await readJson(path.join(lib.DIR.vault, 'grants', `${g.id}.json`));
    assert.ok(Math.abs(Date.parse(grant.until) - (before + ms)) < 15000, `${text}: ${grant.until}`);
    assert.match(r.stdout, /\+ fitup may use github until /);
    assert.match(r.stdout, /# Undo: sudo agent-vault revoke github/);
    assert.equal(owner(['revoke', 'github']).status, 0);
  }
});

test('declining the end-time confirmation asks the length again', async () => {
  const fitup = await repo('fitup');
  const id = requestId(agent(fillArgs('github', 'chat-confirm'), { cwd: fitup }));
  const r = owner(['allow', id], '2h\nn\n3h\ny\n');
  assert.equal(r.status, 0, r.stderr);
  const live = (await vault.report()).live.filter((g) => g.login === 'github');
  assert.equal(live.length, 1);
  const grant = await readJson(path.join(lib.DIR.vault, 'grants', `${live[0].id}.json`));
  assert.ok(Math.abs(Date.parse(grant.until) - (Date.now() + 3 * 3600e3)) < 15000);
  owner(['revoke', 'github']);
});

test('every vault event refreshes the control room file: counts and names, warn while a yes is waiting, never a value', async () => {
  const fitup = await repo('fitup');
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-status-'));
  const writer = path.join(out, 'writer.py');
  await fs.writeFile(writer, 'import json, os, sys\nopen(os.path.join(os.environ["OMEN_STATUS_DIR"], "call.json"), "w").write(json.dumps(sys.argv[1:]))\n');
  const extra = { AGENT_VAULT_STATUS_DIR: out, AGENT_VAULT_STATUS_WRITER: writer };
  const call = async () => JSON.parse(await fs.readFile(path.join(out, 'call.json'), 'utf8'));
  const arg = (a, k) => a[a.indexOf(k) + 1];
  const id = requestId(run('agent-broker.mjs', ['vault', ...fillArgs('github', 'chat-status')], { cwd: fitup, extra }));
  let a = await call();
  assert.equal(arg(a, '--job'), 'agent-vault');
  assert.equal(arg(a, '--category'), 'host');
  assert.equal(arg(a, '--service'), 'vault');
  assert.equal(arg(a, '--result'), 'warn');
  assert.match(arg(a, "--summary"), new RegExp(`\\d+ waiting \\([^)]*${id} github for fitup`));
  assert.equal(owner(['allow', id], '3\n', extra).status, 0);
  a = await call();
  assert.ok(!arg(a, "--summary").includes(`${id} github`));
  assert.match(arg(a, "--summary"), /1 live \(github fitup always\)/);
  assert.ok(a.includes('live=1'));
  for (const v of VALUES) assert.ok(!JSON.stringify(a).includes(v), `status holds a value: ${v}`);
  owner(['revoke', 'github'], undefined, extra);
  assert.match(arg(await call(), '--summary'), /no live yes/);
});

test('menu choice 2 is two hours with no second question; 3 is always', async () => {
  const fitup = await repo('fitup');
  const id = requestId(agent(fillArgs('github', 'chat-menu'), { cwd: fitup }));
  const r = owner(['allow', id], '2\n');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /Save this\?/);
  const live = (await vault.report()).live.filter((g) => g.login === 'github');
  assert.equal(live.length, 1);
  const grant = await readJson(path.join(lib.DIR.vault, 'grants', `${live[0].id}.json`));
  assert.equal(grant.kind, 'timed');
  assert.ok(Math.abs(Date.parse(grant.until) - (Date.now() + 2 * 3600e3)) < 15000);
  owner(['revoke', 'github']);
  const id2 = requestId(agent(fillArgs('github', 'chat-menu3'), { cwd: fitup }));
  assert.equal(owner(['allow', id2], '3\n').status, 0);
  assert.equal((await vault.report()).live.find((g) => g.login === 'github').kind, 'always');
  owner(['revoke', 'github']);
});

test('the length is never taken from the command line, and allow/add need a person at a terminal', async () => {
  const fitup = await repo('fitup');
  const id = requestId(agent(fillArgs('github', 'chat-cli'), { cwd: fitup }));
  const extra = owner(['allow', id, 'always'], '2\n');
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /the length is asked, never typed on the command line/);
  const piped = owner(['allow', id], '2\n', { AGENT_VAULT_FORCE_TTY: '1' });
  assert.equal(piped.status, 2);
  assert.match(piped.stderr, /owner's command: run it yourself in a terminal/);
  const piped2 = owner(['add', 'x'], 'a\n', { AGENT_VAULT_FORCE_TTY: '1' });
  assert.equal(piped2.status, 2);
  assert.equal((await readJson(path.join(lib.DIR.queue, `${id}.json`))).status, 'pending');
});

test('one yes covers the project folder (all its chats, subfolders), not another folder', async () => {
  const fitup = await repo('fitup');
  const home = await repo('homelab');
  const id = requestId(agent(fillArgs('github', 'chat-scope'), { cwd: fitup }));
  assert.equal(owner(['allow', id], '3\n').status, 0);
  assert.equal(agent(fillArgs('github', 'a-different-chat'), { cwd: fitup }).status, 1, 'same project, other chat: covered');
  assert.equal(agent(fillArgs('github', 'chat-scope'), { cwd: path.join(fitup, 'src') }).status, 1, 'subfolder of the project: covered');
  const other = agent(fillArgs('github', 'chat-scope'), { cwd: home });
  assert.equal(other.status, 3, 'another folder must ask');
  assert.match(other.stdout, /sudo agent-vault allow R\d+/);
  assert.equal(agent(fillArgs('supabase', 'chat-scope'), { cwd: fitup }).status, 3, 'another login must ask');
  owner(['revoke', 'all']);
});

test('a registered broker project is one project for all its folders', async () => {
  const shop = await repo('shop');
  await lib.saveProject('shopproj', { stack: null, paths: [shop] });
  const scope = await vault.scopeOf(path.join(shop, 'src'));
  assert.equal(scope.key, 'project:shopproj');
  assert.equal(scope.name, 'shopproj');
});

test('once is spent exactly once, even with several callers at the same moment', async () => {
  const folder = await repo('onceland');
  const scope = await vault.scopeOf(folder);
  const id = requestId(agent(fillArgs('github', 'chat-once'), { cwd: folder }));
  assert.equal(owner(['allow', id], '1\n').status, 0);
  const g = (await vault.report()).live.find((x) => x.kind === 'once' && x.projectKey === scope.key);
  assert.ok(g);
  const grant = await readJson(path.join(lib.DIR.vault, 'grants', `${g.id}.json`));
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => vault.consume(grant, `chat-${i}`)));
  assert.equal(results.filter(Boolean).length, 1, JSON.stringify(results));
  assert.ok((await grantFiles()).includes(`${g.id}.spent`));
  assert.equal((await vault.report()).live.some((x) => x.id === g.id), false, 'a spent once is no longer live');
  assert.equal(agent(fillArgs('github', 'chat-once'), { cwd: folder }).status, 3, 'after the once, the next fill asks');
});

test('the end time is checked on every use: an expired yes asks again, and a yes that ends in a moment is refused after it', async () => {
  const folder = await repo('expiring');
  const scope = await vault.scopeOf(folder);
  await fs.mkdir(path.join(lib.DIR.vault, 'grants'), { recursive: true });
  const mk = async (n, until) => {
    const body = { id: `G${n}`, login: 'github', project: scope, kind: 'timed', until, createdAt: new Date().toISOString(), allowedBy: 'k', request: 'R0' };
    await fs.writeFile(path.join(lib.DIR.vault, 'grants', `G${n}.json`), JSON.stringify(body));
    return body;
  };
  await mk(901, new Date(Date.now() - 1000).toISOString());
  assert.equal(agent(fillArgs('github', 'chat-exp'), { cwd: folder }).status, 3, 'expired: asks again');
  const soon = await mk(902, new Date(Date.now() + 400).toISOString());
  assert.equal(await vault.consume(soon, 'c'), true);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await vault.consume(soon, 'c'), false);
  assert.equal(agent(fillArgs('github', 'chat-exp'), { cwd: folder }).status, 3);
  assert.equal((await vault.report()).live.some((g) => g.id === 'G901' || g.id === 'G902'), false);
});

test('grants lists live yeses and waiting requests, and revoke ends yeses at once', async () => {
  const fitup = await repo('grantsland');
  const home = await repo('grants-home');
  const a = requestId(agent(fillArgs('supabase', 'chat-a'), { cwd: fitup }));
  assert.equal(owner(['allow', a], '2h\ny\n').status, 0);
  const b = requestId(agent(fillArgs('github', 'chat-b'), { cwd: home }));
  assert.equal(owner(['allow', b], '1\n').status, 0);
  const w = requestId(agent(fillArgs('supabase', 'chat-waiting-x'), { cwd: home }));
  const g = agent(['grants']);
  assert.equal(g.status, 0, g.stderr);
  assert.match(g.stdout, /supabase +grantsland +until (\d\d:\d\d|\w{3} )/);
  assert.match(g.stdout, /github +grants-home +once, unused/);
  assert.match(g.stdout, new RegExp(`waiting +${w} supabase for grants-home \\(chat chat-wai`));
  const json = JSON.parse(agent(['grants', '--json']).stdout);
  assert.ok(json.waiting.some((x) => x.id === w));
  assert.equal(json.live.find((x) => x.project === 'grantsland').kind, 'timed');

  const rv = owner(['revoke', 'supabase', '--project', fitup]);
  assert.equal(rv.status, 0, rv.stderr);
  assert.match(rv.stdout, /Taken back: supabase for grantsland\. It must ask again\./);
  assert.equal(agent(fillArgs('supabase', 'chat-a'), { cwd: fitup }).status, 3);
  assert.equal(agent(fillArgs('github', 'chat-b'), { cwd: home }).status, 1, 'github for the other project is still allowed');
  assert.match(owner(['revoke', 'supabase', '--project', fitup]).stdout, /Nothing to take back/);
  owner(['revoke', 'all']);
  assert.equal(agent(fillArgs('github', 'chat-b'), { cwd: home }).status, 3);
  const entries = await logLines();
  assert.ok(entries.some((e) => e.vault === 'revoke' && e.login === 'supabase' && e.project === 'grantsland'));
  assert.ok(entries.some((e) => e.vault === 'allow' && e.request === a && e.kind === 'timed' && e.chat === 'chat-a' && e.project === 'grantsland'));
});

test('allowing one request answers the other waiting asks of the same login and project', async () => {
  const d = await repo('twins');
  const one = requestId(agent(fillArgs('github', 'twin-1'), { cwd: d }));
  const two = requestId(agent(fillArgs('github', 'twin-2'), { cwd: d }));
  assert.notEqual(one, two);
  assert.equal(owner(['allow', one], '30m\n\n').status, 0);
  assert.equal((await readJson(path.join(lib.DIR.queue, `${two}.json`))).status, 'allowed');
  assert.equal(owner(['allow', two], '1\n').status, 2, 'already answered');
  owner(['revoke', 'all']);
});

test('the broker queue sees login requests: pending lists them, approve is allow, reject is no', async () => {
  const d = await repo('queueland');
  const one = requestId(agent(fillArgs('supabase', 'q-1'), { cwd: d }));
  const two = requestId(agent(fillArgs('github', 'q-2'), { cwd: d }));
  const pending = run('agent-broker-admin.mjs', ['pending']).stdout;
  assert.match(pending, new RegExp(`${one} {2}queueland .*\\n {2}login supabase, chat q-1: sudo agent-vault allow ${one}`));
  assert.equal(run('agent-broker-admin.mjs', ['approve', one], { input: '1\n' }).status, 0);
  assert.equal(run('agent-broker-admin.mjs', ['reject', two]).status, 0);
  assert.equal((await readJson(path.join(lib.DIR.queue, `${one}.json`))).status, 'allowed');
  assert.equal((await readJson(path.join(lib.DIR.queue, `${two}.json`))).status, 'denied');
  assert.doesNotMatch(run('agent-broker-admin.mjs', ['pending']).stdout, new RegExp(`^${one} `, 'm'));
  assert.match(run('agent-broker.mjs', ['result', one], { cwd: d }).stdout, /"status": "allowed"/);
  owner(['revoke', 'all']);
});

test('list shows names, site, notes and yes/no per field; never a value', () => {
  const r = agent(['list']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /github +github\.com +user yes {2}password yes {2}2FA no/);
  assert.match(r.stdout, /supabase +supabase\.com +user yes {2}password yes {2}2FA yes\n\s+note: use the staging project/);
  assert.match(r.stdout, /2 logins in the Agents space/);
});

test('an agent suggests a website; it is added only on the owner\'s yes, and a use still needs its own yes', async () => {
  const fitup = await repo('fitup');
  const add = owner(['add', 'nosite'], '\nu@example.test\nnosite-Passw0rd-Zz1!\n\n\n');
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /No website yet: an agent suggests one/);
  const stored = async () => JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.find((i) => i.name === 'nosite');
  assert.deepEqual((await stored()).uris, []);
  assert.match(agent(fillArgs('nosite', 'chat-site'), { cwd: fitup }).stdout, /Request R\d+/); // a use request, waiting
  const useId = requestId(agent(fillArgs('nosite', 'chat-site'), { cwd: fitup }));

  assert.match(agent(['site', 'nosite', 'vercel.app'], { cwd: fitup }).stderr, /not a site a login can be tied to/);
  const ask = agent(['site', 'nosite', 'forum.example.test', '--chat', 'chat-site'], { cwd: fitup });
  assert.equal(ask.status, 3, ask.stderr);
  const id = requestId(ask);
  assert.notEqual(id, useId);
  assert.match(agent(['site', 'nosite', 'https://forum.example.test/'], { cwd: fitup }).stdout, new RegExp(`Request ${id} for this website is already waiting`));
  assert.match(agent(['grants']).stdout, new RegExp(`${id} website forum\\.example\\.test for nosite`));

  const yes = owner(['allow', id], 'maybe\ny\n');
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.stdout, /Add +https:\/\/forum\.example\.test/);
  assert.match(yes.stdout, /\+ Added https:\/\/forum\.example\.test to "nosite"\.\n# Agents still need your yes to use the login\./);
  const after = await stored();
  assert.deepEqual(after.uris, ['https://forum.example.test']);
  assert.equal(after.password, 'nosite-Passw0rd-Zz1!');
  assert.match(agent(['grants']).stdout, new RegExp(`${useId} nosite for fitup`), 'the use request is still waiting');
  assert.equal(agent(['site', 'nosite', 'forum.example.test'], { cwd: fitup }).status, 0);

  const other = requestId(agent(['site', 'nosite', 'evil.example.test'], { cwd: fitup }));
  assert.match(owner(['allow', other], 'n\n').stdout, /The website was not added/);
  assert.deepEqual((await stored()).uris, ['https://forum.example.test']);
});

// ---- add: the fake vault, then the real backend's command lines against a stand-in bw ----------------------------

test('add stores site, username, password, 2FA key and visible notes; the same name asks before replacing', async () => {
  const r = owner(['add', 'gitlab'], 'gitlab.com\nken@example.test\nadd-Passw0rd-Zz1!\nJBSWY3DPEHPK3PXP\nuse the work account\nlog in with the EU region\n\nstray line after the notes\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Websites \(several ok, separated by spaces; blank = an agent suggests one\): Username: Password \(hidden\): 2FA key \(hidden, blank = none\): /);
  assert.match(r.stdout, /Notes are NOT secret/);
  assert.match(r.stdout, /\+ Saved "gitlab" in the Agents space\.\n# No project has a yes yet\. The first agent that needs it asks you \(allow\)\.\n$/);
  const stored = JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.find((i) => i.name === 'gitlab');
  assert.deepEqual({ ...stored, id: undefined }, { id: undefined, name: 'gitlab', uris: ['https://gitlab.com'], username: 'ken@example.test', password: 'add-Passw0rd-Zz1!', totp: 'JBSWY3DPEHPK3PXP', notes: 'use the work account\nlog in with the EU region' });
  assert.match(agent(['list']).stdout, /note: use the work account\n +note: log in with the EU region\n/);

  const two = owner(['add', 'xda'], 'xda-developers.com, forum.xda-developers.com xda-developers.com\nu@example.test\nxda-Passw0rd-Zz1!\n\n\n');
  assert.equal(two.status, 0, two.stderr);
  const xda = JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.find((i) => i.name === 'xda');
  assert.deepEqual(xda.uris, ['https://xda-developers.com', 'https://forum.xda-developers.com']);
  assert.match(agent(['list']).stdout, /xda +xda-developers\.com +user yes.*\n +also: forum\.xda-developers\.com\n/);
  const { siteMatches } = await import('../bin/vault-fill.mjs');
  assert.ok(siteMatches('https://forum.xda-developers.com/login', xda.uris));
  assert.ok(!siteMatches('https://xda-developers.evil.test/login', xda.uris));
  assert.match(owner(['add', 'bad3'], 'good.example.test vercel.app\nu\nhunter2-long\n\n\n').stderr, /"vercel\.app" is not a site/);

  const pre = owner(['add', 'pre', '--site', 'pre.example.test', '--site', 'eu.pre.example.test'], 'u@example.test\npre-Passw0rd-Zz1!\n\n\n');
  assert.equal(pre.status, 0, pre.stderr);
  assert.match(pre.stdout, /Websites: pre\.example\.test eu\.pre\.example\.test\nUsername: /);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.find((i) => i.name === 'pre').uris, ['https://pre.example.test', 'https://eu.pre.example.test']);
  assert.match(owner(['add', 'pre2', '--site', 'github.io'], '').stderr, /"github\.io" is not a site/);

  const no = owner(['add', 'gitlab'], 'gitlab.com\nken2@example.test\nnew-Passw0rd-Zz1!\n\n\nn\n');
  assert.match(no.stdout, /"gitlab" already exists in the Agents space\. Replace it\? \[y\/N\]: Left as it was\./);
  assert.equal(JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.find((i) => i.name === 'gitlab').username, 'ken@example.test', 'a no leaves it as it was');
  const yes = owner(['add', 'gitlab'], 'gitlab.com\nken2@example.test\nnew-Passw0rd-Zz1!\n\n\ny\n');
  assert.match(yes.stdout, /\+ Replaced "gitlab"/);
  const after = JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.filter((i) => i.name === 'gitlab');
  assert.equal(after.length, 1);
  assert.equal(after[0].username, 'ken2@example.test');
  assert.equal(after[0].totp, '');
});

// ---- add --for: the add command is the yes (Q915-Q920) -----------------------------------------------------------

const ADD_PW = 'add-Passw0rd-Zz1!';
const grantsOf = async () => Promise.all((await grantFiles()).filter((f) => /^G\d+\.json$/.test(f)).map((f) => readJson(path.join(lib.DIR.vault, 'grants', f))));
const inVault = async (name) => JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.some((i) => i.name === name);

test('add --for with 1 saves the login and makes a once yes for that folder: the next fill does not ask', async () => {
  const folder = await repo('addonce');
  const scope = await vault.scopeOf(folder);
  const r = owner(['add', 'addonce-login', '--for', folder], `addonce.example.test\nu@example.test\n${ADD_PW}\n\n\n1\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.indexOf('Notes (visible') < r.stdout.indexOf(`Project  addonce  (${folder})`), 'the project and the length are asked last');
  assert.ok(r.stdout.indexOf(`Project  addonce  (${folder})`) < r.stdout.indexOf('? 1 once  2 two hours  3 always'));
  assert.match(r.stdout, /\+ Saved "addonce-login"\. addonce may use it once\.\n# Undo: sudo agent-vault revoke addonce-login\n$/);
  assert.equal(await inVault('addonce-login'), true);
  const g = (await grantsOf()).find((x) => x.login === 'addonce-login');
  assert.ok(g);
  assert.deepEqual({ kind: g.kind, key: g.project.key, name: g.project.name, folder: g.project.folder, via: g.via, request: g.request, allowedBy: typeof g.allowedBy, until: g.until },
    { kind: 'once', key: scope.key, name: 'addonce', folder, via: 'add', request: undefined, allowedBy: 'string', until: undefined });
  assert.equal(agent(fillArgs('addonce-login'), { cwd: folder }).status, 1, 'covered by the yes: goes on to look for a browser');
  assert.equal(agent(fillArgs('addonce-login'), { cwd: await repo('addother') }).status, 3, 'another project still asks');
  const entry = (await logLines()).find((e) => e.vault === 'allow' && e.via === 'add' && e.login === 'addonce-login');
  assert.ok(entry && entry.grant === g.id && entry.kind === 'once' && entry.project === 'addonce');
});

test('add --for with n saves the login and makes no yes; the first fill asks', async () => {
  const folder = await repo('addno');
  const r = owner(['add', 'addno-login', '--for', folder], `addno.example.test\nu@example.test\n${ADD_PW}\n\n\nn\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\+ Saved "addno-login"\. You said no: addno has no yes yet\. The first agent that needs it asks you \(allow\)\.\n$/);
  assert.equal(await inVault('addno-login'), true);
  assert.equal((await grantsOf()).some((g) => g.login === 'addno-login'), false);
  assert.equal(agent(fillArgs('addno-login'), { cwd: folder }).status, 3);
});

test('add --for with a typed length asks the end-time confirm and writes until; always has no end', async () => {
  const folder = await repo('addweek');
  const before = Date.now();
  const r = owner(['add', 'addweek-login', '--for', folder], `addweek.example.test\nu@example.test\n${ADD_PW}\n\n\n7d\nn\n3h\n\n`); // a no at the confirm asks the length again
  assert.equal(r.status, 0, r.stderr);
  assert.equal((r.stdout.match(/Save this\? \[Y\/n\]/g) ?? []).length, 2, r.stdout);
  assert.match(r.stdout, /Ends {2}\w{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  const g = (await grantsOf()).find((x) => x.login === 'addweek-login');
  assert.equal(g.kind, 'timed');
  assert.ok(Math.abs(Date.parse(g.until) - (before + 3 * 3600e3)) < 15000, g.until);
  assert.match(r.stdout, /\+ Saved "addweek-login"\. addweek may use it until /);

  const forever = await repo('addforever');
  const a = owner(['add', 'addforever-login', '--for', forever], `addforever.example.test\nu@example.test\n${ADD_PW}\n\n\n3\n`);
  assert.match(a.stdout, /\+ Saved "addforever-login"\. addforever may use it\. No end time\.\n# Undo/);
  assert.equal((await grantsOf()).find((x) => x.login === 'addforever-login').kind, 'always');
});

test('add --for a folder that does not exist fails before any question; nothing is saved', async () => {
  const before = await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8');
  const grantsBefore = (await grantFiles()).length;
  const r = owner(['add', 'addmissing', '--for', path.join(dev, 'no-such-folder')], `x.example.test\nu\n${ADD_PW}\n\n\n1\n`);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not a folder on this machine/);
  assert.doesNotMatch(r.stdout, /Websites|Username|\? 1 once/);
  assert.equal(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8'), before);
  assert.equal((await grantFiles()).length, grantsBefore);
});

test('add without --for makes no yes at all', async () => {
  const folder = await repo('addplain');
  const before = (await grantFiles()).length;
  const r = owner(['add', 'addplain-login'], `addplain.example.test\nu@example.test\n${ADD_PW}\n\n\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /\? 1 once/);
  assert.equal((await grantFiles()).length, before);
  assert.equal(agent(fillArgs('addplain-login'), { cwd: folder }).status, 3);
});

test('replacing a login keeps its live yeses; a waiting ask for it in that project is answered by the add', async () => {
  const folder = await repo('addkeep');
  const first = owner(['add', 'addkeep-login', '--for', folder], `addkeep.example.test\nu@example.test\n${ADD_PW}\n\n\n3\n`);
  assert.equal(first.status, 0, first.stderr);
  const replaced = owner(['add', 'addkeep-login'], `addkeep.example.test\nu2@example.test\n${ADD_PW}\n\n\ny\n`);
  assert.match(replaced.stdout, /\+ Replaced "addkeep-login" in the Agents space\./);
  assert.equal((await grantsOf()).filter((g) => g.login === 'addkeep-login').length, 1);
  assert.equal(agent(fillArgs('addkeep-login'), { cwd: folder }).status, 1, 'the yes survived the replace');

  const waiting = await repo('addwait');
  assert.equal(owner(['add', 'addwait-login'], `addwait.example.test\nu@example.test\n${ADD_PW}\n\n\n`).status, 0);
  const id = requestId(agent(fillArgs('addwait-login', 'chat-wait'), { cwd: waiting }));
  const other = requestId(agent(fillArgs('addwait-login', 'chat-wait2'), { cwd: await repo('addwait2') }));
  const r = owner(['add', 'addwait-login', '--for', waiting], `addwait.example.test\nu@example.test\n${ADD_PW}\n\n\ny\n2\n`);
  assert.equal(r.status, 0, r.stderr);
  const req = await readJson(path.join(lib.DIR.queue, `${id}.json`));
  const g = (await grantsOf()).find((x) => x.login === 'addwait-login');
  assert.deepEqual({ status: req.status, grant: req.grant }, { status: 'allowed', grant: g.id });
  assert.equal((await readJson(path.join(lib.DIR.queue, `${other}.json`))).status, 'pending', 'another project keeps waiting');
  assert.equal(agent(fillArgs('addwait-login', 'chat-wait'), { cwd: waiting }).status, 1);
});

// ---- update: change some parts of a saved login, keep the rest -----------------------------------------------------

const itemOf = async (name) => JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8')).items.find((i) => i.name === name);

test('update --totp adds only the 2FA key: username, password, sites, notes and the live yes stay', async () => {
  const folder = await repo('upd');
  assert.equal(owner(['add', 'upd-login', '--for', folder], `upd.example.test\nu@example.test\n${ADD_PW}\n\nkeep this note\n\n3\n`).status, 0);
  const before = await itemOf('upd-login');
  const r = owner(['update', 'upd-login', '--totp'], 'JBSWY3DPEHPK3PXP\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2FA key \(hidden; none yet; Enter = keep, - = remove\): /);
  assert.doesNotMatch(r.stdout, /Username|Password|Websites|Notes/);
  assert.match(r.stdout, /\+ Updated "upd-login": 2FA key\. Its yeses stay as they were\.\n$/);
  assert.deepEqual(await itemOf('upd-login'), { ...before, totp: 'JBSWY3DPEHPK3PXP' });
  assert.equal(agent(fillArgs('upd-login'), { cwd: folder }).status, 1, 'the yes is still there (fill gets past the yes, no browser)');
  assert.ok((await logLines()).some((e) => e.vault === 'update' && e.login === 'upd-login' && e.parts.join() === '2FA key'));
  assert.ok(!JSON.stringify(await logLines()).includes('JBSWY3DPEHPK3PXP'), 'the key is never logged');
});

test('update with no flag asks every part and Enter keeps each; - removes the 2FA key or the notes; bad input saves nothing', async () => {
  assert.equal(owner(['add', 'upd2-login'], `upd2.example.test\nu@example.test\n${ADD_PW}\nJBSWY3DPEHPK3PXP\nold note\n\n`).status, 0);
  const before = await itemOf('upd2-login');
  const keep = owner(['update', 'upd2-login'], '\n\n\n\n\n');
  assert.equal(keep.status, 0, keep.stderr);
  assert.match(keep.stdout, /Websites now: https:\/\/upd2\.example\.test[\s\S]*Username \(saved; Enter = keep\): Password \(hidden; Enter = keep\): 2FA key \(hidden; one is saved[\s\S]*Notes now: old note/);
  assert.match(keep.stdout, /Nothing changed: "upd2-login" is as it was\./);
  assert.deepEqual(await itemOf('upd2-login'), before);

  const r = owner(['update', 'upd2-login'], `upd2.example.test www.upd2.example.test\n\nnew-Passw0rd-Zz2!\n-\n-\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\+ Updated "upd2-login": websites, password, 2FA key removed, notes removed\./);
  assert.deepEqual(await itemOf('upd2-login'), { ...before, uris: ['https://upd2.example.test', 'https://www.upd2.example.test'], password: 'new-Passw0rd-Zz2!', totp: '', notes: '' });

  const now = await itemOf('upd2-login');
  assert.match(owner(['update', 'upd2-login', '--totp'], '1111-not-base32-!\n').stderr, /the 2FA key is not usable/);
  assert.match(owner(['update', 'upd2-login', '--sites'], 'vercel.app\n').stderr, /"vercel\.app" is not a site/);
  assert.deepEqual(await itemOf('upd2-login'), now);
  assert.match(owner(['update', 'no-such-login', '--totp'], 'JBSWY3DPEHPK3PXP\n').stderr, /no login is named "no-such-login"/);
});

test('add refuses an empty password and a 2FA key that is not base32, and saves nothing', async () => {
  const before = await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8');
  assert.match(owner(['add', 'bad1'], 'x.com\nu\n\n\n\n').stderr, /the password is empty/);
  assert.match(owner(['add', 'bad2'], 'x.com\nu\nhunter2-long\n1111-not-base32-!\n\n').stderr, /the 2FA key is not usable/);
  assert.equal(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8'), before);
});

test('the real backend: values reach bw on stdin and in the environment only, never in its arguments', async () => {
  const stubDir = path.join(dev, 'bw-stub');
  await fs.mkdir(stubDir, { recursive: true });
  const stub = path.join(stubDir, 'bw');
  await fs.writeFile(stub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.BITWARDENCLI_APPDATA_DIR;
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'state.json');
const st = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { server: null, in: false, items: [] };
const args = process.argv.slice(2).filter((a) => a !== '--nointeraction');
if (fs.existsSync(path.join(dir, 'slow'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
fs.appendFileSync(path.join(dir, 'argv.log'), JSON.stringify({ args, pw: Boolean(process.env.BW_AGENT_PW), session: Boolean(process.env.BW_SESSION) }) + '\\n');
const save = () => fs.writeFileSync(file, JSON.stringify(st));
const stdin = () => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } };
const [cmd, a, b] = args;
if (cmd === 'status') console.log(JSON.stringify({ serverUrl: st.server, status: st.in ? 'locked' : 'unauthenticated' }));
else if (cmd === 'config') { st.server = b; save(); }
else if (cmd === 'login' || cmd === 'unlock') { if (!process.env.BW_AGENT_PW) { console.error('no password'); process.exit(1); } st.in = true; save(); console.log('SESSION-KEY-123'); }
else if (cmd === 'logout') { st.in = false; save(); }
else if (cmd === 'sync') {}
else if (cmd === 'list' && a === 'organizations') console.log(JSON.stringify([{ id: 'org1', name: 'Agents' }]));
else if (cmd === 'list' && a === 'org-collections') console.log(JSON.stringify([{ id: 'col1', name: 'Default collection' }]));
else if (cmd === 'list' && a === 'items') console.log(JSON.stringify(st.items));
else if (cmd === 'create' && a === 'item') { const it = JSON.parse(Buffer.from(stdin().trim(), 'base64').toString()); it.id = 'item-' + (st.items.length + 1); st.items.push(it); save(); }
else if (cmd === 'edit' && a === 'item') { const it = JSON.parse(Buffer.from(stdin().trim(), 'base64').toString()); st.items = st.items.map((x) => (x.id === b ? { ...it, id: b } : x)); save(); }
else { console.error('stub: unsupported ' + cmd); process.exit(1); }
`, { mode: 0o755 });
  const bwEnv = { AGENT_VAULT_BACKEND: 'bw', AGENT_VAULT_BW: stub };
  await fs.writeFile(path.join(lib.DIR.vault, 'robot.json'), JSON.stringify({ email: 'robot@example.test', password: 'ROBOT-master-Pw-77!', server: 'https://vault.example.test' }), { mode: 0o600 });
  const fitup = await repo('bwland');

  const secrets = ['bw-Passw0rd-Aa1!', 'bw.user@example.test', 'KRSXG5CTMVRXEZLU'];
  const add = owner(['add', 'dummy-bw'], `dummy.test\n${secrets[1]}\n${secrets[0]}\n${secrets[2]}\nnote for agents\n`, bwEnv);
  assert.equal(add.status, 0, add.stderr + add.stdout);
  assert.match(add.stdout, /Saved "dummy-bw"/);
  const list = agent(['list'], { extra: bwEnv });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /dummy-bw +dummy\.test +user yes {2}password yes {2}2FA yes\n\s+note: note for agents/);
  const replace = owner(['add', 'dummy-bw'], `dummy.test\n${secrets[1]}\n${secrets[0]}\n\n\ny\n`, bwEnv);
  assert.match(replace.stdout, /Replaced "dummy-bw"/);
  assert.equal(agent(fillArgs('dummy-bw', 'bw-chat'), { cwd: fitup, extra: bwEnv }).status, 3, 'a request through the real backend path');

  const argv = await fs.readFile(path.join(lib.DIR.vault, 'bw', 'argv.log'), 'utf8');
  assert.ok(argv.includes('"create"') && argv.includes('"edit"'), 'bw was driven');
  for (const v of [...secrets, 'ROBOT-master-Pw-77!', 'SESSION-KEY-123']) assert.ok(!argv.includes(v), `a value is in bw's arguments: ${v}`);
  assert.ok(argv.includes('"pw":true'), 'the master password went in the environment of login/unlock');
  const state = JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'bw', 'state.json'), 'utf8'));
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].login.password, secrets[0], 'the item reached bw through stdin');
  assert.equal(state.items[0].organizationId, 'org1');
  assert.deepEqual(state.items[0].collectionIds, ['col1']);
  // The vault is read while the owner types; Ctrl-C at a question (a real terminal: `script` gives one) must not
  // leave the bw lock behind, or agents wait for it to go stale.
  await fs.writeFile(path.join(lib.DIR.vault, 'bw', 'slow'), '');
  const cmd = [process.execPath, path.join(BIN, 'agent-broker-admin.mjs'), 'vault', 'add', 'quitter'].map((a) => `'${a}'`).join(' ');
  const term = spawn('script', ['-qec', cmd, '/dev/null'], { env: { ...env, ...bwEnv } });
  let shown = '';
  term.stdout.on('data', (d) => { shown += d; if (/Username: $/.test(shown)) term.stdin.write('\x03'); });
  term.stdin.write('quit.test\n');
  const status = await new Promise((r) => term.on('close', r));
  assert.equal(status, 130, shown);
  await assert.rejects(fs.stat(path.join(lib.DIR.vault, 'bw.lock')), 'the bw lock was freed on exit');
  await fs.rm(path.join(lib.DIR.vault, 'bw', 'slow'));
  await fs.rm(path.join(lib.DIR.vault, 'robot.json'));
});

// ---- the wrapper ---------------------------------------------------------------------------------------------------

test('the agent-vault wrapper sends agent verbs to the broker with the chat id and owner verbs to admin with the user name', async () => {
  const stubs = path.join(dev, 'wrap');
  await fs.mkdir(stubs, { recursive: true });
  for (const n of ['broker', 'admin']) await fs.writeFile(path.join(stubs, n), `#!/bin/bash\necho "${n}: $*"\n`, { mode: 0o755 });
  const w = (args, extra = {}) => spawnSync('bash', [WRAPPER, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, AGENT_BROKER_DEV_ROOT: dev, AGENT_BROKER_DEV_BROKER: path.join(stubs, 'broker'), AGENT_BROKER_DEV_ADMIN: path.join(stubs, 'admin'), ...extra } });
  assert.equal(w(['fill', 'supabase', '--port', '9222'], { PASEO_AGENT_ID: 'abc-123' }).stdout, 'broker: vault fill supabase --port 9222 --chat abc-123\n');
  assert.equal(w(['fill', 'supabase', '--port', '9222'], { PASEO_AGENT_ID: 'bad id; rm' }).stdout, 'broker: vault fill supabase --port 9222\n', 'a chat id that is not a plain token is dropped');
  assert.equal(w(['list']).stdout, 'broker: vault list\n');
  assert.equal(w(['grants', '--json']).stdout, 'broker: vault grants --json\n');
  assert.equal(w(['allow', 'R7'], { SUDO_USER: 'ken' }).stdout, 'admin: vault allow R7 --by ken\n');
  assert.equal(w(['revoke', 'all', '--project', '/x'], { SUDO_USER: 'ken' }).stdout, 'admin: vault revoke all --project /x --by ken\n');
  assert.equal(w(['add', 'github'], { SUDO_USER: 'ken' }).stdout, 'admin: vault add github --by ken\n');
  assert.equal(w(['wat']).status, 2);
  assert.equal(w(['help']).status, 0);
});

// ---- no value anywhere --------------------------------------------------------------------------------------------

test('consume: a revoke or an end time that races a use wins, before and after the once is spent', async () => {
  const folder = await repo('raceland');
  const scope = await vault.scopeOf(folder);
  await fs.mkdir(path.join(lib.DIR.vault, 'grants'), { recursive: true });
  const mk = async (n, extra) => {
    const body = { id: `G${n}`, login: 'github', project: scope, kind: 'once', createdAt: new Date().toISOString(), allowedBy: 'k', request: 'R0', ...extra };
    await fs.writeFile(path.join(lib.DIR.vault, 'grants', `G${n}.json`), JSON.stringify(body));
    return body;
  };
  const mark = (n, what) => fs.writeFile(path.join(lib.DIR.vault, 'grants', `G${n}.${what}`), '{}\n');
  // revoked before the use: refused, and the once is not even spent
  const a = await mk(951, {});
  await mark(951, 'ended');
  assert.equal(await vault.consume(a, 'c'), false);
  assert.equal((await grantFiles()).includes('G951.spent'), false);
  // an end time already past: refused, not spent
  const b = await mk(952, { until: new Date(Date.now() - 1000).toISOString() });
  assert.equal(await vault.consume(b, 'c'), false);
  assert.equal((await grantFiles()).includes('G952.spent'), false);
  // a revoke that lands between the spend and the second look: still refused
  const c = await mk(953, {});
  assert.equal(await vault.consume(c, 'c', Date.now(), () => mark(953, 'ended')), false);
  // an end time that passes in the same gap: refused
  const d = await mk(954, { kind: 'timed', until: new Date(Date.now() + 300).toISOString() });
  assert.equal(await vault.consume(d, 'c', Date.now(), () => new Promise((r) => setTimeout(r, 500))), false);
  // and the plain case still works
  const e = await mk(955, {});
  assert.equal(await vault.consume(e, 'c'), true);
});

test('fill with no live yes does not open the vault for a request that is already waiting; a new request opens it once', async () => {
  const folder = await repo('closedvault');
  const first = agent(fillArgs('supabase', 'chat-closed'), { cwd: folder });
  assert.equal(first.status, 3, first.stdout + first.stderr);
  const file = path.join(lib.DIR.vault, 'fake.json');
  await fs.rename(file, `${file}.away`); // no vault at all: any attempt to read it would show as a failure
  try {
    const again = agent(fillArgs('SUPABASE', 'chat-closed'), { cwd: folder });
    assert.equal(again.status, 3, again.stdout + again.stderr);
    assert.match(again.stdout, /already waiting/);
    const other = agent(fillArgs('supabase', 'chat-closed-2'), { cwd: folder });
    assert.equal(other.status, 1, 'a new request needs the vault to check the name');
    assert.match(other.stdout, /failed: /);
  } finally {
    await fs.rename(`${file}.away`, file);
  }
});

test('allow stops when the request was answered while the owner was deciding; nothing is written', async () => {
  const folder = await repo('answered');
  const id = requestId(agent(fillArgs('github', 'chat-answered'), { cwd: folder }));
  const before = await grantFiles();
  const p = spawn(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), 'vault', 'allow', id], { cwd: dev, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((r) => p.on('close', r));
  for (let i = 0; i < 100 && !out.includes('? 1 once'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(out.includes('? 1 once'), out);
  const file = path.join(lib.DIR.queue, `${id}.json`);
  await fs.writeFile(file, `${JSON.stringify({ ...(await readJson(file)), status: 'denied' }, null, 2)}\n`); // answered elsewhere
  p.stdin.end('3\n');
  const code = await done;
  outputs.push(out, err);
  assert.notEqual(code, 0);
  assert.match(err, /already answered \(denied\)/);
  assert.deepEqual(await grantFiles(), before, 'no grant was written');
  assert.equal((await readJson(file)).status, 'denied');
});

test('add refuses a bare top-level name and names shared by many owners; a full site name is saved', async () => {
  const before = await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8');
  for (const site of ['com', 'vercel.app', 'https://github.io/x', 'netlify.app', 'pages.dev', 'herokuapp.com', 'co.uk', 'com.au']) {
    const r = owner(['add', 'sharedname'], `${site}\nu\nsuffix-Passw0rd-Kk3!\n\n\n`);
    assert.notEqual(r.status, 0, site);
    assert.match(r.stderr, /not a site a login can be tied to/, site);
  }
  assert.equal(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8'), before, 'nothing saved');
  const ok = owner(['add', 'ownapp'], 'myapp.vercel.app\nu\nsuffix-Passw0rd-Kk3!\n\n\n');
  assert.equal(ok.status, 0, ok.stderr);
});

test('no output of any verb, no log line and no queue, grant, use or bw-call file holds a stored value', async () => {
  const seen = outputs.join('\n');
  for (const v of VALUES) assert.ok(!seen.includes(v), `a verb printed ${v}`);
  const files = [];
  const walk = async (d) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (!['fake.json', 'state.json', 'robot.json'].includes(e.name)) files.push(p);
    }
  };
  await walk(path.join(dev, 'home'));
  assert.ok(files.length > 10);
  for (const f of files) {
    const text = await fs.readFile(f, 'utf8').catch(() => '');
    for (const v of VALUES) assert.ok(!text.includes(v), `${f} holds ${v}`);
  }
  assert.ok((await logLines()).length > 10);
});

test('durations: only <n>m|h|d|w, at most a year; 1w is 7 days', () => {
  assert.equal(vault.parseDuration('30m'), 30 * 60e3);
  assert.equal(vault.parseDuration('1w'), 7 * 86400e3);
  assert.equal(vault.parseDuration(' 3H '), 3 * 3600e3);
  for (const bad of ['', '0m', '1y', '5', 'h', '-3h', '1.5h', '3 h', '400d', '99999w', 'once', '3hours']) assert.equal(vault.parseDuration(bad), null, bad);
});
