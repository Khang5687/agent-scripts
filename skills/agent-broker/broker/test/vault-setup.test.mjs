// vault/setup.sh with stand-ins for sudo and docker: the order of steps, "re-running is a no-op", and above all that
// Vaultwarden sign-ups end up OFF on every way out (normal end, a failing step, a killed script, an old override file).
// The real page steps (vault-setup.mjs against a live Vaultwarden) are not tested here: they are unverified until Ken's run.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SETUP = path.resolve(import.meta.dirname, '../vault/setup.sh');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-vault-setup-'));
test.after(() => fs.rm(tmp, { recursive: true, force: true }));

const exe = (file, text) => fs.writeFile(file, text, { mode: 0o755 });

/** A world: a stack folder, a fake installed broker, and stand-ins that log every call to calls.log. */
async function world(name) {
  const d = path.join(tmp, name);
  const w = { d, stack: path.join(d, 'stack'), root: path.join(d, 'root'), calls: path.join(d, 'calls.log'), state: path.join(d, 'state'), log: path.join(d, 'setup.log'), bin: path.join(d, 'bin') };
  await fs.mkdir(w.stack, { recursive: true });
  await fs.mkdir(path.join(w.root, 'bin'), { recursive: true });
  await fs.mkdir(w.bin, { recursive: true });
  await fs.writeFile(path.join(w.stack, 'compose.yaml'), 'services: {}\n');
  await exe(path.join(w.root, 'bin/vault-setup.mjs'), '#!/bin/true\n');
  await fs.writeFile(w.state, 'robot=none\norgs=0\nken=null\n');
  await exe(path.join(w.bin, 'curl'), '#!/bin/bash\nexit 0\n');
  // docker compose stand-in: records whether the override file existed at each call; printenv answers from it.
  await exe(path.join(d, 'compose'), `#!/bin/bash
if [ "$1" = up ]; then
  if [ -f compose.override.yaml ]; then echo "compose up: sign-ups ON" >>"${w.calls}"; else echo "compose up: sign-ups OFF" >>"${w.calls}"; fi
elif [ "$1" = exec ]; then
  if [ -f compose.override.yaml ]; then echo true; else echo false; fi
fi
`);
  // The vault-setup.mjs stand-in: a tiny state machine; FAIL=<phase> makes that phase fail, HANG=<phase> makes it sleep.
  await exe(path.join(d, 'helper'), `#!/bin/bash
phase=$1
echo "helper $phase" >>"${w.calls}"
[ "\${FAIL:-}" = "$phase" ] && { echo "vault-setup: it broke" >&2; exit 2; }
[ "\${HANG:-}" = "$phase" ] && { sleep 30; exit 0; }
get() { sed -n "s/^$1=//p" "${w.state}"; }
set_() { sed -i "s/^$1=.*/$1=$2/" "${w.state}"; }
case $phase in
  status)
    r=$(get robot); o=$(get orgs); k=$(get ken)
    if [ "$r" = works ]; then printf '{"robot":"works","orgs":%s,"orgId":null,"ken":%s}\\n' "$o" "$( [ "$k" = null ] && echo null || echo "\\"$k\\"")"; else printf '{"robot":"%s"}\\n' "$r"; fi ;;
  make-robot) [ -f "${w.stack}/compose.override.yaml" ] || echo "make-robot ran with sign-ups OFF" >>"${w.calls}"; set_ robot works ;;
  make-org) set_ orgs 1; set_ ken invited ;;
  invite) set_ ken invited ;;
  confirm) echo "ok: confirmed"; set_ ken confirmed ;;
esac
`);
  return w;
}
const env = (w, extra = {}) => ({
  PATH: `${w.bin}:${process.env.PATH}`, HOME: w.d, AGENT_VAULT_SETUP_TEST: '1', AGENT_VAULT_TEST_ROOT: w.root, AGENT_VAULT_TEST_LOG: w.log,
  AGENT_VAULT_TEST_HELPER: path.join(w.d, 'helper'), AGENT_VAULT_TEST_COMPOSE: path.join(w.d, 'compose'), AGENT_VAULT_STACK: w.stack,
  AGENT_VAULT_SERVER: 'https://vault.example.test:8222', AGENT_VAULT_OWNER_EMAIL: 'owner@example.test', AGENT_VAULT_WATCHDOG_S: '2', ...extra,
});
// The script refuses an old log, so a second run in the same world starts with the log removed (as Ken would).
const run = (w, args = [], extra = {}) => {
  if (!args.includes('--keep-log')) spawnSync('rm', ['-f', w.log]);
  return spawnSync('bash', [SETUP, ...args.filter((a) => a !== '--keep-log')], { env: env(w, extra), encoding: 'utf8' });
};
const calls = async (w) => (await fs.readFile(w.calls, 'utf8').catch(() => '')).split('\n').filter(Boolean);
const exists = (p) => fs.access(p).then(() => true, () => false);

test('dry run prints the plan and touches nothing', async () => {
  const w = await world('dry');
  const r = run(w, ['--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dry run: nothing is touched/);
  assert.match(r.stdout, /sign-ups ON for at most 60 s/);
  assert.match(r.stdout, /invites owner@example\.test as Owner/);
  assert.deepEqual(await calls(w), []);
  assert.equal(await exists(w.log), false, 'no log file');
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), false);
});

test('a first run: sign-ups on only around make-robot, then off; org, invite, confirm; no password anywhere', async () => {
  const w = await world('fresh');
  const r = run(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(await calls(w), [
    'helper status', 'compose up: sign-ups ON', 'helper make-robot', 'compose up: sign-ups OFF', 'helper status',
    'helper make-org', 'helper status', 'helper confirm',
  ]);
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), false, 'the override file is gone');
  assert.match(r.stdout, /sign-ups are off again/);
  assert.match(r.stdout, /look for the organization "Agents"/);
  assert.match(await fs.readFile(w.log, 'utf8'), /sign-ups are off again/);
});

test('running it again is a no-op: no sign-ups, no restart, nothing remade', async () => {
  const w = await world('again');
  assert.equal(run(w).status, 0);
  await fs.writeFile(w.calls, '');
  const r = run(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(await calls(w), ['helper status', 'helper confirm']);
  assert.match(r.stdout, /already made, nothing to do/);
  assert.match(r.stdout, /already there, nothing to do/);
});

test('Ken missing from an existing org: only the invite and the confirm run', async () => {
  const w = await world('invite');
  await fs.writeFile(w.state, 'robot=works\norgs=1\nken=missing\n');
  const r = run(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(await calls(w), ['helper status', 'helper invite', 'helper confirm']);
});

test('a failing step still turns sign-ups off, and the next run continues', async () => {
  const w = await world('fail');
  const r = run(w, [], { FAIL: 'make-robot' });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /making the robot account failed/);
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), false);
  const c = await calls(w);
  assert.equal(c.at(-1), 'compose up: sign-ups OFF', c.join(' | '));
  assert.ok(!c.includes('helper make-org'));
  assert.equal(run(w).status, 0, 'the second run finishes the job');
});

test('Ctrl-C or TERM in the middle turns sign-ups off too', async () => {
  const w = await world('term');
  const p = spawn('bash', [SETUP], { env: env(w, { HANG: 'make-robot', AGENT_VAULT_WATCHDOG_S: '60' }), stdio: 'ignore', detached: true });
  const done = new Promise((r) => p.on('close', r));
  for (let i = 0; i < 100 && !(await calls(w)).includes('helper make-robot'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok((await calls(w)).includes('helper make-robot'));
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), true, 'sign-ups are on while it runs');
  process.kill(-p.pid, 'SIGTERM'); // the whole group, as a terminal's Ctrl-C would (bash waits for a running child before it handles a signal)
  await done;
  try { process.kill(-p.pid, 'SIGKILL'); } catch { /* nothing left */ }
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), false);
  assert.equal((await calls(w)).at(-1), 'compose up: sign-ups OFF');
});

test('if the script itself is killed (SIGKILL), the 60 s watchdog still turns sign-ups off', async () => {
  const w = await world('kill');
  const p = spawn('bash', [SETUP], { env: env(w, { HANG: 'make-robot', AGENT_VAULT_WATCHDOG_S: '2' }), stdio: 'ignore', detached: true });
  for (let i = 0; i < 100 && !(await calls(w)).includes('helper make-robot'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), true);
  process.kill(p.pid, 'SIGKILL'); // only the script: its watchdog child lives on
  // The override file goes first and the restart ("sign-ups OFF") follows: wait for the restart line, not the file.
  for (let i = 0; i < 100 && (await calls(w)).at(-1) !== 'compose up: sign-ups OFF'; i++) await new Promise((r) => setTimeout(r, 100));
  try { process.kill(-p.pid, 'SIGKILL'); } catch { /* nothing left */ }
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), false, 'the watchdog removed the override');
  assert.equal((await calls(w)).at(-1), 'compose up: sign-ups OFF');
});

test('an override file that is not ours is never touched or removed', async () => {
  const w = await world('foreign');
  const file = path.join(w.stack, 'compose.override.yaml');
  await fs.writeFile(file, '# the owner\'s own file\n');
  const r = run(w);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /already exists/);
  assert.equal(await fs.readFile(file, 'utf8'), '# the owner\'s own file\n');
  assert.ok(!(await calls(w)).some((c) => c.startsWith('compose up')));
});

test('a robot that cannot sign in after making it stops the setup with its state', async () => {
  const w = await world('badrobot');
  await fs.writeFile(w.state, 'robot=saved\norgs=0\nken=null\n');
  // make-robot "works" but the state stays saved
  const h = (await fs.readFile(path.join(w.d, 'helper'), 'utf8')).replace('set_ robot works ;;', ':;;');
  await exe(path.join(w.d, 'helper'), h);
  const r = run(w);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /the robot cannot sign in with the new account/);
  assert.equal(await exists(path.join(w.stack, 'compose.override.yaml')), false);
});

test('the log is made fresh and private; an old log or a link is refused, nothing else is touched', async () => {
  const w = await world('oldlog');
  assert.equal(run(w).status, 0);
  const st = await fs.stat(w.log);
  assert.equal(st.mode & 0o777, 0o600, 'the log is mode 0600');
  await fs.writeFile(w.calls, '');
  const again = run(w, ['--keep-log']);
  assert.notEqual(again.status, 0);
  assert.match(again.stdout + again.stderr, /already exists.*remove it/);
  assert.deepEqual(await calls(w), [], 'a refused run does nothing');
  await fs.rm(w.log);
  await fs.symlink(path.join(w.d, 'elsewhere'), w.log);
  const link = run(w, ['--keep-log']);
  assert.notEqual(link.status, 0);
  assert.equal(await exists(path.join(w.d, 'elsewhere')), false, 'the link was not followed');
});

test('the server and the owner email are not built in: from the environment, else the run stops', async () => {
  const w = await world('noenv');
  for (const [name, text] of [['AGENT_VAULT_SERVER', /Vaultwarden address.*is not set/], ['AGENT_VAULT_OWNER_EMAIL', /your email.*is not set/]]) {
    const r = run(w, [], { [name]: '' });
    assert.notEqual(r.status, 0, name);
    assert.match(r.stdout + r.stderr, text);
  }
  assert.deepEqual(await calls(w), []);
  const bad = run(w, [], { AGENT_VAULT_SERVER: 'http://vault.example.test' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /looks wrong/);
  const src = await fs.readFile(SETUP, 'utf8');
  assert.ok(!/@gmail|ts\.net/.test(src), 'no real address or tailnet name in the script');
});

test('sign-ups ON and OFF take one lock: while another holder has it, OFF waits (no overlap with the watchdog)', async () => {
  const w = await world('lock');
  const lock = `${w.log}.lock`;
  const holder = spawn('bash', ['-c', `exec 9>"${lock}"; flock 9; echo held; sleep 3`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => holder.stdout.once('data', r));
  const t0 = Date.now();
  const r = run(w, ['--keep-log'], { AGENT_VAULT_ROBOT_TIMEOUT_S: '5' });
  const took = Date.now() - t0;
  holder.kill('SIGKILL');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(took >= 2000, `the run waited for the lock (${took} ms)`);
});

test('the override file arrives whole: marker first, never a half-written file', async () => {
  const w = await world('whole');
  // The compose stand-in reads the override at every call and records its first line.
  await exe(path.join(w.d, 'compose'), `#!/bin/bash
if [ "$1" = up ]; then
  if [ -f compose.override.yaml ]; then head -n 1 compose.override.yaml >>"${w.calls}"; echo "compose up: sign-ups ON" >>"${w.calls}"; else echo "compose up: sign-ups OFF" >>"${w.calls}"; fi
elif [ "$1" = exec ]; then
  if [ -f compose.override.yaml ]; then echo true; else echo false; fi
fi
`);
  assert.equal(run(w).status, 0);
  const c = await calls(w);
  const i = c.indexOf('compose up: sign-ups ON');
  assert.match(c[i - 1], /^# agent-vault setup \(temporary/);
  assert.deepEqual((await fs.readdir(w.stack)).sort(), ['compose.yaml'], 'no temp file is left behind');
});
