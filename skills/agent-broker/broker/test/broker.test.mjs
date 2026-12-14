// Security and routing invariants of the broker: token values never reach output; the project copy never follows
// links out of the project or carries a stored secret; the agent's folder (not a name it types) picks the project,
// and the project picks its account stack; only allow-listed actions and paths are accepted.
// Runs without sudo: AGENT_BROKER_DEV_ROOT puts the broker's home in a temp folder.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

const dev = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-test-'));
process.env.AGENT_BROKER_DEV_ROOT = dev;
const lib = await import('../bin/lib.mjs');
const BIN = path.resolve(import.meta.dirname, '../bin');
const TOKEN = 'nfp_TESTtokenVALUE0123456789abcdef';

// Linux: the broker starts CLIs through bwrap. Here a pass-through stand-in (logs its arguments, runs the command after `--`):
// the real bwrap needs an AppArmor file the owner installs. It hides nothing, so the test of hiding uses the real one.
const BWRAP_LOG = path.join(dev, 'bwrap-argv.log');
const BWRAP_SHIM = path.join(dev, 'bwrap-shim.sh');
await fs.writeFile(BWRAP_SHIM, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${BWRAP_LOG}'\nwhile [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
const env = { ...process.env, AGENT_BROKER_DEV_ROOT: dev, AGENT_BROKER_SKIP_VERIFY: '1', AGENT_BROKER_DEV_BWRAP: BWRAP_SHIM };
const broker = (args, cwd = dev) => spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), ...args], { cwd, env, encoding: 'utf8' });
const admin = (args, input) => spawnSync(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), ...args], { env, input, encoding: 'utf8' });
const ok = (r) => { assert.equal(r.status, 0, r.stderr); return r; };
const folder = async (...parts) => {
  const d = path.join(await fs.realpath(dev), 'repos', ...parts);
  await fs.mkdir(d, { recursive: true });
  return d;
};

test.after(() => fs.rm(dev, { recursive: true, force: true }));

test('scrubber removes stored values and token-shaped strings', () => {
  // Token-shaped strings are built at runtime so secret scanners do not flag this file.
  const fake = (prefix, n) => `${prefix}_${'x7'.repeat(n / 2)}`;
  const netlifyToken = fake('nfp', 32);
  const supabaseToken = fake('sbp', 40);
  const scrub = lib.makeScrubber(['plain-secret-value']);
  const out = scrub([
    'stored plain-secret-value here',
    'postgresql://reader.abc:p%40ss@aws-0.pooler.supabase.com:5432/postgres',
    `netlify ${netlifyToken} supabase ${supabaseToken}`,
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZSJ9.c2lnbmF0dXJlLXZhbHVl',
    'Authorization: Bearer abc.def-123',
  ].join('\n'));
  for (const leaked of ['plain-secret-value', 'p%40ss', netlifyToken, supabaseToken, 'eyJhbGci', 'abc.def-123']) assert.ok(!out.includes(leaked), `leaked ${leaked}: ${out}`);
  assert.match(out, /postgresql:\/\/reader\.abc:\[secret\]@aws-0/);
});

test('scrubber removes a stored value in its JSON, Go JSON and YAML forms (compose config --format json)', () => {
  const value = `ab&cd<ef>"g\\h'i`;
  const scrub = lib.makeScrubber([value]);
  const go = 'ab\\u0026cd\\u003cef\\u003e\\"g\\\\h\'i';
  const out = scrub([`plain ${value}`, `go "P": "${go}"`, `js ${JSON.stringify(value)}`, `yaml '${value.replaceAll("'", "''")}'`].join('\n'));
  assert.equal(out, ['plain [secret]', 'go "P": "[secret]"', 'js "[secret]"', "yaml '[secret]'"].join('\n'));
});

test('stream scrubbing catches a token split across chunks', async () => {
  const input = new PassThrough();
  let out = '';
  const done = lib.scrubStream(input, { write: (s) => { out += s; } }, lib.makeScrubber([TOKEN]));
  input.write(`deploying with ${TOKEN.slice(0, 10)}`);
  input.write(`${TOKEN.slice(10)} done\nnext line`);
  input.end();
  await done;
  assert.equal(out, 'deploying with [secret] done\nnext line');
});

test('project copy skips links out of the project, unreadable files, env files and git data, and prunes removed files', async () => {
  const src = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-src-'));
  const outside = path.join(dev, 'outside-secret.txt');
  await fs.writeFile(outside, 'not for the copy');
  await fs.mkdir(path.join(src, 'dist/sub'), { recursive: true });
  await fs.mkdir(path.join(src, '.git'));
  await fs.mkdir(path.join(src, 'data'));
  await fs.writeFile(path.join(src, 'dist/index.html'), '<p>ok</p>');
  await fs.writeFile(path.join(src, 'dist/sub/old.txt'), 'old');
  await fs.writeFile(path.join(src, '.env'), 'X=1');
  await fs.writeFile(path.join(src, '.git/config'), 'git');
  await fs.writeFile(path.join(src, 'data/big.parquet'), 'data');
  await fs.symlink(outside, path.join(src, 'dist/leak.txt'));
  await fs.symlink('../../..', path.join(src, 'dist/up'));
  await fs.symlink('index.html', path.join(src, 'dist/alias.html'));
  await fs.writeFile(path.join(src, 'private.yaml'), 'owner only', { mode: 0o000 });
  await fs.mkdir(path.join(src, 'private-dir'), { mode: 0o000 });
  const dest = path.join(dev, 'work-copy');

  const first = await lib.syncProject(src, dest, [TOKEN]);
  assert.deepEqual(first.skipped.sort(), ['dist/leak.txt', 'dist/up', 'private-dir/', 'private.yaml']);
  assert.equal(await fs.readFile(path.join(dest, 'dist/alias.html'), 'utf8'), '<p>ok</p>');
  for (const gone of ['.env', '.git', 'data', 'dist/leak.txt', 'dist/up', 'private.yaml']) assert.equal(await fs.lstat(path.join(dest, gone)).catch(() => null), null, gone);
  await fs.chmod(path.join(src, 'private-dir'), 0o700);

  await fs.rm(path.join(src, 'dist/sub/old.txt'));
  const second = await lib.syncProject(src, dest, [TOKEN]);
  assert.equal(second.changed, 0);
  assert.equal(await fs.lstat(path.join(dest, 'dist/sub/old.txt')).catch(() => null), null);
  await fs.rm(src, { recursive: true, force: true });
});

test('project copy refuses a file that contains a stored secret', async () => {
  const src = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-src-'));
  await fs.writeFile(path.join(src, 'exfil.txt'), `token=${TOKEN}`);
  await assert.rejects(lib.syncProject(src, path.join(dev, 'work-exfil'), [TOKEN]), /contains a stored secret/);
  await fs.rm(src, { recursive: true, force: true });
});

test('a stack holds the account token once; every project on it uses it; output shows names, never values', async () => {
  const shop = await folder('shop');
  const blog = await folder('blog');
  ok(admin(['apply', '--stack', 'studio', '--new-stack', '--project', 'shop', '--new-project', '--path', shop, '--netlify-site', 'site-shop'],
    `stack:NETLIFY_AUTH_TOKEN=${TOKEN}\nproject:SUPABASE_READ_URL=postgresql://r.x:dbpass-secret@h:5432/postgres\n`));
  ok(admin(['apply', '--stack', 'studio', '--project', 'blog', '--new-project', '--path', blog, '--netlify-site', 'site-blog']));

  assert.equal((await lib.projectSecrets('blog', await lib.loadProject('blog'))).NETLIFY_AUTH_TOKEN, TOKEN);
  assert.deepEqual(Object.keys(await lib.loadSecrets('blog')), []); // the token is not copied into the project
  const stacks = JSON.parse(ok(broker(['stacks'])).stdout);
  assert.deepEqual(stacks[0].projects, ['blog', 'shop']);
  for (const out of [ok(broker(['stacks'])).stdout, ok(broker(['projects'])).stdout, ok(broker(['whoami'], shop)).stdout]) {
    assert.ok(!out.includes(TOKEN) && !out.includes('dbpass-secret'), out);
  }
  assert.ok((await lib.allSecretValues()).includes(TOKEN)); // stack values are scrubbed too

  // Replacing the stack token once changes it for both projects.
  ok(admin(['apply', '--stack', 'studio'], 'stack:NETLIFY_AUTH_TOKEN=nfp_rotated_value_0000000000000000\n'));
  for (const p of ['shop', 'blog']) assert.equal((await lib.projectSecrets(p, await lib.loadProject(p))).NETLIFY_AUTH_TOKEN, 'nfp_rotated_value_0000000000000000');
  // A project-only value is refused as a stack token.
  assert.match(admin(['apply', '--stack', 'studio'], 'stack:SUPABASE_READ_URL=x\n').stderr, /not an account token/);
});

test('the folder picks the project: subfolders, deepest folder, worktrees; wrong folder and old syntax are refused', async () => {
  const shop = await folder('shop');
  const sub = await folder('shop', 'src', 'deep');
  assert.equal(JSON.parse(ok(broker(['whoami'], sub)).stdout).project, 'shop');

  // Nested project folder: the deepest registered folder wins.
  const inner = await folder('shop', 'admin-app');
  ok(admin(['apply', '--stack', 'studio', '--project', 'shop-admin', '--new-project', '--path', inner]));
  assert.equal(JSON.parse(ok(broker(['whoami'], inner)).stdout).project, 'shop-admin');
  assert.equal(JSON.parse(ok(broker(['whoami'], sub)).stdout).project, 'shop');

  // A git worktree of a registered repository counts as that project; the copy comes from the worktree.
  await fs.mkdir(path.join(shop, '.git', 'worktrees', 'feat'), { recursive: true });
  const wt = await folder('shop-feat');
  await fs.writeFile(path.join(wt, '.git'), `gitdir: ${path.join(shop, '.git', 'worktrees', 'feat')}\n`);
  const who = JSON.parse(ok(broker(['whoami'], await folder('shop-feat', 'src'))).stdout);
  assert.equal(who.project, 'shop');
  assert.equal(who.folder, wt);

  const outside = broker(['netlify', 'status'], await folder('elsewhere'));
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /is not inside a registered project/);
  const old = broker(['netlify', 'deploy', 'blog'], shop);
  assert.match(old.stderr, /the project comes from the folder you run in \(here: shop\)/);
  const other = broker(['netlify', 'status', '--project', 'blog'], shop);
  assert.match(other.stderr, /belongs to project shop/);
});

test('one folder holding two projects asks for --project, and accepts only those two', async () => {
  const mono = await folder('mono');
  ok(admin(['apply', '--stack', 'studio', '--project', 'web', '--new-project', '--path', mono, '--netlify-site', 'site-web']));
  ok(admin(['apply', '--stack', 'studio', '--project', 'api', '--new-project', '--path', mono, '--netlify-site', 'site-api']));
  assert.match(broker(['whoami'], mono).stderr, /holds 2 projects: (api, web|web, api).*--project/s);
  assert.equal(JSON.parse(ok(broker(['whoami', '--project', 'web'], mono)).stdout).project, 'web');
  assert.match(broker(['whoami', '--project', 'shop'], mono).stderr, /holds 2 projects/);
});

test('a project that held its own account token moves it into a new stack', async () => {
  const legacy = await folder('legacy');
  ok(admin(['apply', '--project', 'legacy', '--new-project', '--path', legacy, '--netlify-site', 'site-legacy'],
    'project:NETLIFY_AUTH_TOKEN=nfp_legacy_value_00000000000000000\nproject:SUPABASE_READ_URL=postgresql://a:b@c/d\n'));
  ok(admin(['apply', '--stack', 'acme', '--new-stack', '--stack-from-project', 'legacy', '--project', 'legacy']));
  assert.deepEqual(Object.keys(await lib.loadSecrets('legacy')), ['SUPABASE_READ_URL']);
  assert.equal((await lib.loadStackSecrets('acme')).NETLIFY_AUTH_TOKEN, 'nfp_legacy_value_00000000000000000');
  assert.equal((await lib.loadProject('legacy')).stack, 'acme');
});

test('only allow-listed actions, options and paths inside the project', async () => {
  const shop = await folder('shop');
  const escape = broker(['netlify', 'deploy', '--dir', '../..'], shop);
  assert.equal(escape.status, 2);
  assert.match(escape.stderr, /(must be|is not) a path inside the project/);
  assert.match(broker(['netlify', 'env:list'], shop).stderr, /has no action "env:list"/);
  assert.match(broker(['netlify', 'deploy', '--debug'], shop).stderr, /unknown option --debug/);
  assert.match(broker(['supabase', 'query', 'select 1'], shop).stderr, /does not use supabase/);
});

// A fake CLI first in PATH that writes its arguments (one per line) and the token file it tries to read to `log`.
async function fakeCli(name, script, extraEnv = {}) {
  const bin = await folder(`fake-${name}-bin`);
  const log = path.join(dev, `fake-${name}.log`);
  await fs.writeFile(path.join(bin, name), `#!/bin/sh\n${script.replaceAll('$LOG', log)}\n`, { mode: 0o755 });
  const call = (args, cwd) => spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), ...args],
    { cwd, env: { ...env, PATH: `${bin}:${process.env.PATH}`, ...extraEnv }, encoding: 'utf8' });
  return { call, log };
}

test('netlify deploy is plain `netlify deploy --no-build` on the pinned site: no stored folder, options passed on', async () => {
  const shop = await folder('shop');
  const { call, log } = await fakeCli('netlify', 'printf "%s\\n" "$@" > "$LOG"');
  ok(call(['netlify', 'deploy', '--message', 'first try'], shop));
  // No --dir: the CLI reads netlify.toml [build] publish itself, as plain netlify does.
  assert.deepEqual((await fs.readFile(log, 'utf8')).trim().split('\n'), ['deploy', '--no-build', '--site', 'site-shop', '--message=first try']);
  ok(call(['netlify', 'deploy', '--dir', 'out', '--prod', '--alias', 'v2', '--message', '--prod'], shop));
  assert.deepEqual((await fs.readFile(log, 'utf8')).trim().split('\n'),
    ['deploy', '--no-build', '--site', 'site-shop', '--dir=out', '--prod', '--alias=v2', '--message=--prod']);
  // The folder picks the site and account; the build never runs with the token present; --prod is the only prod switch.
  for (const flag of ['--site', '--auth', '--build', '--trigger', '--prod-if-unlocked', '--site-name']) {
    assert.match(call(['netlify', 'deploy', flag, 'x'], shop).stderr, new RegExp(`unknown option ${flag}`));
  }
  assert.match(call(['netlify', 'deploy', '--functions', '/etc'], shop).stderr, /(must be|is not) a path inside the project/);
});

// Needs a sandbox that really hides folders: sandbox-exec on a Mac, the real bwrap on Linux (which Ubuntu lets run only
// once the owner has installed apparmor/bwrap; until then this is the owner's live check, see the report).
const realBwrap = lib.LINUX && spawnSync('/usr/bin/bwrap', ['--unshare-all', '--ro-bind', '/', '/', '--', '/usr/bin/true'], { stdio: 'ignore' }).status === 0;
const hidingSkip = process.platform === 'darwin' || realBwrap ? false : 'needs a working sandbox: bwrap does not start here until the AppArmor file is installed (owner\'s live check)';
test('CLIs cannot read the broker token files, whatever path the project config points at', { skip: hidingSkip }, async () => {
  const shop = await folder('shop');
  const tokenFile = path.join(dev, 'home', 'stack-secrets', 'studio.env');
  const { call, log } = await fakeCli('netlify', `cat "${tokenFile}" > "$LOG" 2>&1; ls "${path.join(dev, 'home', 'projects')}" >> "$LOG" 2>&1; echo own > own.txt; echo done`, realBwrap ? { AGENT_BROKER_DEV_BWRAP: '/usr/bin/bwrap' } : {});
  const r = ok(call(['netlify', 'deploy'], shop));
  assert.match(r.stdout, /done/);
  const seen = await fs.readFile(log, 'utf8');
  assert.match(seen, realBwrap ? /No such file or directory/ : /Operation not permitted/);
  assert.ok(!seen.includes('NETLIFY_AUTH_TOKEN') && !seen.includes('shop.json'), seen);
  // Its own working copy is there and stays writable: a file made inside shows outside.
  assert.equal(await fs.readFile(path.join(dev, 'home', 'work', 'shop', 'own.txt'), 'utf8'), 'own\n');

  // A folder made in the broker's temp folder AFTER the sandbox started (another broker call's) is not visible inside.
  const started = path.join(dev, 'late-started');
  const go = path.join(dev, 'late-go');
  const seenLate = path.join(dev, 'late-seen.log');
  await fs.rm(started, { force: true });
  await fs.rm(go, { force: true });
  await fakeCli('netlify', `touch "${started}"; while [ ! -e "${go}" ]; do sleep 0.1; done; ls -A "${path.join(dev, 'home', 'tmp')}" > "${seenLate}" 2>&1; echo done`);
  const bin = path.join(dev, 'repos', 'fake-netlify-bin');
  const child = spawn(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'netlify', 'deploy'],
    { cwd: shop, env: { ...env, PATH: `${bin}:${process.env.PATH}`, ...(realBwrap ? { AGENT_BROKER_DEV_BWRAP: '/usr/bin/bwrap' } : {}) }, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  for (let i = 0; i < 100 && !(await fs.lstat(started).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await fs.lstat(started).catch(() => null), 'the sandboxed CLI never started');
  await fs.mkdir(path.join(dev, 'home', 'tmp', 'late-private-folder'));
  await fs.writeFile(go, '');
  assert.equal(await exited, 0);
  assert.ok(!(await fs.readFile(seenLate, 'utf8')).includes('late-private-folder'));
  await fs.rm(path.join(dev, 'home', 'tmp', 'late-private-folder'), { recursive: true, force: true });
});

test('records with a stored build folder lose it on load: whoami shows none', async () => {
  const app = await folder('oldsite');
  ok(admin(['apply', '--stack', 'studio', '--project', 'oldsite', '--new-project', '--path', app, '--netlify-site', 'site-old']));
  const file = path.join(dev, 'home', 'projects', 'oldsite.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...record, netlify: { ...record.netlify, dir: '.next' }, apify: { dir: 'actor' } }));
  const who = JSON.parse(ok(broker(['whoami'], app)).stdout);
  assert.deepEqual(who.services.netlify, { site_id: 'site-old', token: true });
  assert.deepEqual(who.services.apify, { token: false });
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual([saved.netlify, saved.apify], [{ site_id: 'site-old' }, {}]);
});

test('init: an agent registers an unclaimed git repo on an existing stack; claimed folders and pins are refused', async () => {
  ok(admin(['apply', '--stack', 'studio'], `stack:SUPABASE_ACCESS_TOKEN=${['sbp', 'fake', 'value'].join('_')}\n`));
  const repo = await folder('newapp');
  await fs.mkdir(path.join(repo, '.git'));
  const sub = await folder('newapp', 'src');
  assert.match(broker(['init', '--stack', 'nope'], sub).stderr, /unknown stack: nope/);
  assert.match(broker(['init'], sub).stderr, /give the account stack/);

  const made = JSON.parse(ok(broker(['init', '--stack', 'studio', '--netlify-site', 'site-new', '--supabase-ref', 'refnew', '--no-reader'], sub)).stdout);
  assert.equal(made.created, 'newapp');
  assert.equal(made.folder, repo); // the git root, not the subfolder it ran in
  assert.deepEqual(made.services.netlify, { site_id: 'site-new' });
  assert.match(broker(['init', '--stack', 'studio', '--here', '--netlify-dir', 'out'], await folder('dirapp')).stderr, /unknown option --netlify-dir/);
  assert.equal(JSON.parse(ok(broker(['whoami'], sub)).stdout).stack, 'studio');

  assert.match(broker(['init', '--stack', 'studio'], repo).stderr, /already belongs to project newapp/);
  // A folder holding a registered project is refused (it would swallow it).
  assert.match(broker(['init', '--stack', 'studio', '--here'], path.dirname(repo)).stderr, /holds project/);
  // A site or database pinned by another project is refused.
  const other = await folder('otherapp');
  assert.match(broker(['init', '--stack', 'studio', '--here', '--netlify-site', 'site-new'], other).stderr, /already belongs to project newapp/);
  assert.match(broker(['init', '--stack', 'studio', '--here', '--supabase-ref', 'refnew', '--no-reader'], other).stderr, /already belongs to project newapp/);
  // A service the stack has no token for is refused.
  assert.match(broker(['init', '--stack', 'studio', '--here', '--apify'], other).stderr, /stack studio has no apify token/);
  assert.equal(await fs.lstat(path.join(dev, 'home', 'projects', 'otherapp.json')).catch(() => null), null);
});

test('supabase migrate copies only the supabase folder: the rest of the project and an older full copy stay out', async () => {
  ok(admin(['apply', '--stack', 'studio'], `stack:SUPABASE_ACCESS_TOKEN=${['sbp', 'fake', 'value'].join('_')}\n`));
  const app = await folder('dbapp');
  ok(broker(['init', '--stack', 'studio', '--here', '--supabase-ref', 'refdb', '--no-reader'], app));
  const { call, log } = await fakeCli('supabase', 'printf "%s\\n" "$1" >> "$LOG"; find . -type f | sort >> "$LOG"');
  assert.match(call(['supabase', 'migrate', '--dry-run'], app).stderr, /supabase\/ is not a folder/);

  await fs.mkdir(path.join(app, 'supabase', 'migrations'), { recursive: true });
  await fs.writeFile(path.join(app, 'supabase', 'migrations', '001_init.sql'), 'select 1;\n');
  await fs.mkdir(path.join(app, 'scratch'));
  await fs.writeFile(path.join(app, 'scratch', 'run.apk'), 'big');
  const stale = path.join(dev, 'home', 'work', 'dbapp', 'scratch');
  await fs.mkdir(stale, { recursive: true });
  await fs.writeFile(path.join(stale, 'half-copied.apk'), 'big');
  ok(call(['supabase', 'migrate', '--dry-run'], app));
  assert.deepEqual((await fs.readFile(log, 'utf8')).trim().split('\n'),
    ['link', './supabase/migrations/001_init.sql', 'db', './supabase/migrations/001_init.sql']);
  assert.equal(await fs.lstat(stale).catch(() => null), null);
});

test('supabase functions-deploy: `functions deploy --use-api` on the pinned ref, from a copy of supabase/ only, with the token in the environment', async () => {
  assert.ok(lib.HOME.startsWith(dev), 'test state must not point at the real broker home');
  const tok = ['sbp', 'FNtokenVALUE0123456789abcdef'].join('_');
  ok(admin(['apply', '--stack', 'fnstack', '--new-stack'], `stack:SUPABASE_ACCESS_TOKEN=${tok}\n`));
  const app = await folder('fnapp');
  ok(broker(['init', '--stack', 'fnstack', '--here', '--supabase-ref', 'reffn', '--no-reader'], app));
  const { call, log } = await fakeCli('supabase', 'printf "%s\\n" "$@" > "$LOG"; echo "token=$SUPABASE_ACCESS_TOKEN" >> "$LOG"; find . -type f | sort >> "$LOG"');
  assert.match(call(['supabase', 'functions-deploy'], app).stderr, /supabase\/ is not a folder/);

  await fs.mkdir(path.join(app, 'supabase', 'functions', 'delete-account'), { recursive: true });
  await fs.writeFile(path.join(app, 'supabase', 'functions', 'delete-account', 'index.ts'), 'export {};\n');
  await fs.writeFile(path.join(app, 'supabase', 'import_map.json'), '{}\n');
  await fs.mkdir(path.join(app, 'scratch'));
  await fs.writeFile(path.join(app, 'scratch', 'run.apk'), 'big');
  const lines = async () => (await fs.readFile(log, 'utf8')).trim().split('\n');

  const r = call(['supabase', 'functions-deploy', 'delete-account', '--no-verify-jwt', '--import-map', 'supabase/import_map.json', '--jobs', '2'], app);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((await lines()).slice(0, 8),
    ['functions', 'deploy', '--use-api', '--project-ref', 'reffn', '--no-verify-jwt', '--import-map=supabase/import_map.json', '--jobs=2']);
  const all = await lines();
  assert.ok(all.includes('delete-account'), all.join('\n'));
  assert.ok(all.includes(`token=${tok}`)); // the token reaches the CLI only through its environment ...
  assert.ok(!all.slice(0, 9).join(' ').includes(tok)); // ... never through its arguments
  assert.ok(all.includes('./supabase/functions/delete-account/index.ts') && !all.some((l) => l.includes('scratch')), all.join('\n'));
  assert.ok(!(r.stdout + r.stderr).includes(tok));

  ok(call(['supabase', 'functions-deploy'], app)); // no name: every function
  assert.deepEqual((await lines()).slice(0, 4), ['functions', 'deploy', '--use-api', '--project-ref']);
  assert.equal((await lines())[4], 'reffn');
  assert.ok(!(await lines()).slice(0, 6).includes('delete-account'));

  // Not offered or refused before any copy or child: the folder picks the project, --prune deletes other functions, names and paths are checked.
  await fs.rm(log);
  for (const [args, why] of [
    [['--prune'], /unknown option --prune/],
    [['--project-ref', 'other'], /unknown option --project-ref/],
    [['--use-docker'], /unknown option --use-docker/],
    [['../x'], /invalid function name/],
    [['-x'], /invalid function name/],
    [['--import-map', '../x.json'], /must be a path inside the project/],
    [['--import-map', 'other/map.json'], /must be a file inside supabase\//],
    [['--jobs', 'many'], /--jobs must be a number/],
  ]) {
    const bad = call(['supabase', 'functions-deploy', ...args], app);
    assert.equal(bad.status, 2, `${args}: ${bad.stderr}`);
    assert.match(bad.stderr, why);
  }
  assert.equal(await fs.lstat(log).catch(() => null), null); // the fake CLI never ran
  assert.match(broker(['supabase', 'functions-deploy'], await folder('nofn')).stderr, /is not inside a registered project/);
});

test('network calls prefer IPv4, and a failed call names its cause: code, host, address and family, no secret', async () => {
  const dns = await import('node:dns');
  assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
  const agg = Object.assign(new Error(''), { errors: [
    Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', address: '2600:1f18:aaaa::1', port: 443 }),
    Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH', address: '104.18.1.1', port: 443 }),
  ] });
  const described = lib.describeNetError(new TypeError('fetch failed', { cause: agg }), 'api.supabase.com');
  assert.equal(described, 'fetch failed [host api.supabase.com]: ETIMEDOUT at 2600:1f18:aaaa::1:443 (IPv6); ENETUNREACH at 104.18.1.1:443 (IPv4)');
  // A real refused connection: a loopback port that was just free and has no listener now (no outside call).
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  await assert.rejects(lib.netFetch(`http://127.0.0.1:${port}/x`), (e) => new RegExp(`^fetch failed \\[host 127\\.0\\.0\\.1\\].*ECONNREFUSED at 127\\.0\\.0\\.1:${port} \\(IPv4\\)`).test(e.message));
  // The CLIs the broker starts get the same preference.
  const app = await folder('v4app');
  ok(admin(['apply', '--stack', 'v4', '--new-stack', '--project', 'v4app', '--new-project', '--path', app, '--netlify-site', 'site-v4'], 'stack:NETLIFY_AUTH_TOKEN=nfp_V4tokenVALUE0123456789abcdefg\n'));
  const { call, log } = await fakeCli('netlify', 'echo "$NODE_OPTIONS" > "$LOG"');
  ok(call(['netlify', 'deploy'], app));
  assert.equal((await fs.readFile(log, 'utf8')).trim(), '--dns-result-order=ipv4first');
});

test('attach adds a missing service only; agents-md gives the block for the folder', async () => {
  const app = await folder('attachapp');
  ok(broker(['init', '--stack', 'studio', '--here'], app));
  assert.equal(JSON.parse(ok(broker(['attach', '--netlify-site', 'site-attach'], app)).stdout).services.netlify.site_id, 'site-attach');
  assert.match(broker(['attach', '--netlify-site', 'site-other'], app).stderr, /already uses netlify/);
  assert.match(broker(['attach', '--stack', 'acme'], app).stderr, /attach only adds services/);

  const md = JSON.parse(ok(broker(['agents-md', '--json'], app)).stdout);
  assert.equal(md.folder, app);
  assert.match(md.block, /uses account stack `studio`/);
  assert.match(md.block, /agent-broker netlify deploy/);
  assert.match(md.block, /agent-broker supabase query/);
});

test('apify commands give the CLI its token in a throwaway auth file that is removed afterwards', async () => {
  // apify-cli reads ~/.apify/auth.json (or the keyring), never APIFY_TOKEN, so the token has to arrive as that file.
  const apifyToken = ['apify', 'api', 'TESTtokenVALUE0123456789abcd'].join('_');
  ok(admin(['apply', '--stack', 'actors', '--new-stack'], `stack:APIFY_TOKEN=${apifyToken}\n`));
  const app = await folder('actorapp');
  ok(broker(['init', '--stack', 'actors', '--here', '--apify'], app));
  const bin = await folder('fake-apify-bin');
  const log = path.join(dev, 'fake-apify.log');
  await fs.writeFile(path.join(bin, 'apify'), `#!/bin/sh\n{ echo "HOME=$HOME"; echo "KEYRING=$APIFY_DISABLE_KEYRING"; cat "$HOME/.apify/auth.json"; } > "${log}"\necho '{"name":"x"}'\n`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'apify', 'info', 'acme/some-actor'],
    { cwd: app, env: { ...env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"name":"x"/);
  const [homeLine, keyringLine, ...auth] = (await fs.readFile(log, 'utf8')).split('\n');
  const home = homeLine.slice('HOME='.length);
  assert.notEqual(home, lib.HOME);
  assert.equal(keyringLine, 'KEYRING=1');
  assert.equal(JSON.parse(auth.join('\n')).token, apifyToken);
  assert.equal(await fs.lstat(home).catch(() => null), null, 'throwaway HOME left behind');
  assert.ok(!r.stdout.includes(apifyToken) && !r.stderr.includes(apifyToken));
});

test('the AGENTS.md block is written once, replaced on rerun, and reaches Claude Code', async () => {
  const { withBlock, writeBlocks } = await import('../bin/write-block.mjs');
  const block = (n) => `<!-- agent-broker:start -->\nblock ${n}\n<!-- agent-broker:end -->`;
  assert.equal(withBlock('# Rules\n', block(1)), `# Rules\n\n${block(1)}\n`);
  assert.equal(withBlock(withBlock('# Rules\n', block(1)), block(2)), `# Rules\n\n${block(2)}\n`);

  const empty = await folder('md-empty');
  writeBlocks(empty, block(1));
  assert.equal(await fs.readFile(path.join(empty, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  assert.match(await fs.readFile(path.join(empty, 'AGENTS.md'), 'utf8'), /block 1/);

  const both = await folder('md-both');
  await fs.writeFile(path.join(both, 'AGENTS.md'), '# A\n');
  await fs.writeFile(path.join(both, 'CLAUDE.md'), '# C\n');
  assert.deepEqual(writeBlocks(both, block(1)), ['AGENTS.md', 'CLAUDE.md']);
  const imports = await folder('md-imports');
  await fs.writeFile(path.join(imports, 'AGENTS.md'), '# A\n');
  await fs.writeFile(path.join(imports, 'CLAUDE.md'), '@AGENTS.md\n');
  assert.deepEqual(writeBlocks(imports, block(1)), ['AGENTS.md']);
});

test('global stack acts as default fallback when project has no explicit stack and in init', async () => {
  ok(admin(['apply', '--stack', 'global', '--new-stack'], `stack:NETLIFY_AUTH_TOKEN=nfp_global123\nstack:SUPABASE_ACCESS_TOKEN=sbp_global123\n`));
  const stacks = JSON.parse(ok(broker(['stacks'])).stdout);
  const glob = stacks.find((s) => s.stack === 'global');
  assert.ok(glob);
  assert.equal(glob.is_default, true);

  // init in an unclaimed folder without --stack should pick 'global' automatically
  const defapp = await folder('defapp');
  const made = JSON.parse(ok(broker(['init', '--netlify-site', 'site-def', '--here'], defapp)).stdout);
  assert.equal(made.stack, 'global');
  const who = JSON.parse(ok(broker(['whoami'], defapp)).stdout);
  assert.equal(who.stack, 'global');
  assert.equal(who.services.netlify.token, true);

  // A legacy project without explicit stack should fall back to global
  const legapp = await folder('legapp');
  await lib.saveProject('legapp', { paths: [legapp], netlify: { site_id: 'site-leg', dir: 'dist' } });
  const whoLeg = JSON.parse(ok(broker(['whoami'], legapp)).stdout);
  assert.equal(whoLeg.stack, 'global (default fallback)');
  assert.equal(whoLeg.services.netlify.token, true);
});
test('cli-guard blocks account commands but allows bypass via AGENT_BROKER_BYPASS and --global', async () => {
  const guardPath = path.resolve(import.meta.dirname, '../guard/cli-guard');
  const runGuard = (args, extraEnv = {}) => spawnSync('bash', [guardPath, ...args], {
    env: { ...process.env, PATH: '/usr/bin:/bin', ...extraEnv },
    encoding: 'utf8',
  });

  // Mock real netlify command in realBinDir, guard in guardBinDir
  const realBinDir = await folder('realbin');
  const guardBinDir = await folder('guardbin');
  const mockNetlify = path.join(realBinDir, 'netlify');
  await fs.writeFile(mockNetlify, '#!/bin/sh\necho "REAL_NETLIFY: $@"\n', { mode: 0o755 });

  const guardNetlify = path.join(guardBinDir, 'netlify');
  await fs.copyFile(guardPath, guardNetlify);
  await fs.chmod(guardNetlify, 0o755);

  const runMock = (args, extraEnv = {}) => spawnSync(guardNetlify, args, {
    env: { ...process.env, PATH: `${guardBinDir}:${realBinDir}:/usr/bin:/bin`, ...extraEnv },
    encoding: 'utf8',
  });
  // deploy should be blocked without bypass
  const blocked = runMock(['deploy', '--prod']);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /needs an account/);
  assert.match(blocked.stderr, /pass --global or set AGENT_BROKER_BYPASS=1/);

  // dev (local safe command) should pass through
  const safe = runMock(['dev']);
  assert.equal(safe.status, 0);
  assert.match(safe.stdout, /REAL_NETLIFY: dev/);

  // bypass with env var
  const byEnv = runMock(['deploy', '--prod'], { AGENT_BROKER_BYPASS: '1' });
  assert.equal(byEnv.status, 0);
  assert.match(byEnv.stdout, /REAL_NETLIFY: deploy --prod/);

  // bypass with --global flag
  const byFlag = runMock(['deploy', '--global', '--prod']);
  assert.equal(byFlag.status, 0);
  assert.match(byFlag.stdout, /REAL_NETLIFY: deploy --prod/);
});

test('agents-md --stack outputs a project-agnostic snippet; unregistered repo with stack in AGENTS.md dynamically resolves', async () => {
  const out = ok(broker(['agents-md', '--stack', 'studio'])).stdout;
  assert.match(out, /This project uses account stack `studio`/);
  assert.match(out, /agent-broker netlify deploy/);
  assert.doesNotMatch(out, /attachapp|saas-1|analytics/); // zero project names or paths

  // New repository with zero pre-registration
  const brandNewRepo = await folder('brand-new-repo');
  await fs.mkdir(path.join(brandNewRepo, '.git'));
  await fs.writeFile(path.join(brandNewRepo, 'AGENTS.md'), out);

  // whoami inside the new repo resolves stack studio automatically
  const who = JSON.parse(ok(broker(['whoami'], brandNewRepo)).stdout);
  assert.equal(who.stack, 'studio');
  assert.equal(who.project, 'brand-new-repo');
  assert.equal(who.folder, brandNewRepo);
});

test('compose: docker compose in the registered folder with its stored values; output scrubbed; stdin passed on', async () => {
  const PW = 'compose-db-password-0123';
  const stack = await folder('demo', 'stacks', 'app-one');
  ok(admin(['apply', '--stack', 'demo', '--new-stack', '--project', 'app-one', '--new-project', '--path', stack], `project:POSTGRES_PASSWORD=${PW}\n`));
  const bin = await folder('fake-docker-bin');
  const log = path.join(dev, 'fake-docker.log');
  await fs.writeFile(path.join(bin, 'docker'), `#!/bin/sh\npwd > "${log}"\nprintf "%s\\n" "$@" >> "${log}"\necho "password=$POSTGRES_PASSWORD"\ncat\n`, { mode: 0o755 });
  const compose = (args, cwd, input = '') => spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'compose', ...args],
    { cwd, input, env: { ...env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });

  // From a subfolder too: Compose always runs in the registered folder, so the Compose project name never changes.
  const r = ok(compose(['--profile', 'mcp', '-f', 'compose.yaml', 'exec', '-T', 'db', 'psql'], await folder('demo', 'stacks', 'app-one', 'sub'), 'select 1;\n'));
  assert.equal(r.stdout, 'password=[secret]\nselect 1;\n');
  assert.deepEqual((await fs.readFile(log, 'utf8')).trim().split('\n'), [stack, 'compose', '--profile', 'mcp', '-f', 'compose.yaml', 'exec', '-T', 'db', 'psql']);

  // The folder and the broker decide the project folder and name; files stay inside the project. (--env-file never
  // reaches the broker: Node itself reads that flag, wherever it stands.)
  for (const [args, msg] of [
    [['-p', 'other', 'up'], /-p is not offered/],
    [['--project-directory=/', 'up'], /--project-directory is not offered/],
    [['-f', '../app-two/compose.yaml', 'up'], /(must be|is not) a path inside the project/],
    [['--profile', 'mcp'], /give a compose command/],
  ]) assert.match(compose(args, stack).stderr, msg);

  // A git worktree has the same folder name, so the same Compose project: it would replace the live containers.
  const repo = path.dirname(path.dirname(stack));
  await fs.mkdir(path.join(repo, '.git', 'worktrees', 'ticket'), { recursive: true });
  const wt = await folder('demo-ticket');
  await fs.writeFile(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'ticket')}\n`);
  assert.match(compose(['up', '-d'], await folder('demo-ticket', 'stacks', 'app-one')).stderr, /not in a worktree of it/);
  assert.match(compose(['ps'], await folder('unregistered')).stderr, /is not inside a registered project/);
});

test('admin import stores .env values as Compose reads them; a $ Compose would expand is refused', async () => {
  const app = await folder('demo', 'stacks', 'app-two');
  ok(admin(['apply', '--stack', 'demo', '--project', 'app-two', '--new-project', '--path', app]));
  ok(admin(['import', 'app-two'], 'A="dq \\"x\\" y"\nB=\'sq $HOME\'\nC=plain-value # note\nD=cost$$1\n'));
  assert.deepEqual(await lib.loadSecrets('app-two'), { A: 'dq "x" y', B: 'sq $HOME', C: 'plain-value', D: 'cost$1' });
  assert.match(admin(['import', 'app-two'], 'E=pa$word\n').stderr, /E: the value has a \$ that Compose expands/);
  assert.equal((await lib.loadSecrets('app-two')).E, undefined);
});

// ---- Groups ------------------------------------------------------------------------------------------------------

const GROUP_VALUE = 'demo-group-secret-value-123';
const groupOf = (name) => ok(admin(['list'])).stdout.split(/\n(?=\{)/).map((j) => JSON.parse(j)).find((j) => j.group === name);

test('a group keeps grants and values apart: list shows names only, and every broker output scrubs the value', async () => {
  const r = ok(admin(
    ['apply', '--group', 'demo', '--new-group',
      '--grant-file', 'demo.service:demo-key=DEMO_KEY', '--grant-file', 'demo.service:other-key=DEMO_OTHER', '--optional', 'DEMO_OTHER',
      '--grant-env', 'demo-two.service:DEMO_ENV',
      '--grant-root', 'DEMO_KEY', '--grant-root-write', 'DEMO_OTHER',
      '--grant-omp', 'DEMO_KEY', '--omp-exe', '/opt/demo-omp/'],
    `group:DEMO_KEY=${GROUP_VALUE}\n`,
  ));
  assert.ok(!(r.stdout + r.stderr).includes(GROUP_VALUE));
  const listed = ok(admin(['list']));
  assert.ok(!listed.stdout.includes(GROUP_VALUE));
  const group = groupOf('demo');
  assert.deepEqual(group.keys, ['DEMO_KEY']);
  assert.deepEqual(group.grants, [
    { unit: 'demo.service', files: { 'demo-key': 'DEMO_KEY', 'other-key': 'DEMO_OTHER' }, optional: ['DEMO_OTHER'] },
    { unit: 'demo-two.service', env: ['DEMO_ENV'] },
    { root: true, keys: ['DEMO_KEY'], write: ['DEMO_OTHER'] },
    { omp: true, cgroup: 'paseo.service', exe: '/opt/demo-omp/', keys: ['DEMO_KEY'] },
  ]);
  assert.equal((await fs.stat(path.join(dev, 'home/group-secrets/demo.env'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(dev, 'home/groups/demo.json'))).mode & 0o777, 0o600);
  // The scrubber behind every broker output knows the group value.
  const scrub = lib.makeScrubber(await lib.allSecretValues());
  assert.equal(scrub(`leak ${GROUP_VALUE} end`), 'leak [secret] end');
  // set-group / unset-group work like set-stack / unset-stack; the value never comes back.
  assert.ok(!ok(admin(['set-group', 'demo', 'DEMO_OTHER'], 'second-demo-value-456\n')).stdout.includes('second-demo'));
  assert.match(ok(admin(['unset-group', 'demo', 'DEMO_OTHER'])).stdout, /deleted DEMO_OTHER from group demo/);
  assert.match(admin(['unset-group', 'demo', 'DEMO_OTHER']).stderr, /has no DEMO_OTHER/);
});

test('a grant is replaced whole by the unit it names, and removed by --remove-grant', () => {
  ok(admin(['apply', '--group', 'demo', '--grant-file', 'demo.service:new-name=DEMO_KEY']));
  assert.deepEqual(groupOf('demo').grants.find((g) => g.unit === 'demo.service'), { unit: 'demo.service', files: { 'new-name': 'DEMO_KEY' } });
  ok(admin(['apply', '--group', 'demo', '--remove-grant', 'demo-two.service', '--remove-grant', 'root', '--remove-grant', 'omp']));
  assert.deepEqual(groupOf('demo').grants.map((g) => g.unit), ['demo.service']);
  assert.match(admin(['apply', '--group', 'demo', '--remove-grant', 'root']).stderr, /has no grant for root/);
});

test('groups refuse bad unit names, bad key names, bad file names, unknown groups and stray options', () => {
  const refused = (args, input, pattern) => {
    const r = admin(args, input);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, pattern);
  };
  for (const unit of ['demo', 'demo.timer', '../demo.service', 'a/b.service', 'demo service.service', '.service']) {
    refused(['apply', '--group', 'demo', '--grant-file', `${unit}:f=DEMO_KEY`], '', /invalid unit name|expects UNIT/);
  }
  refused(['apply', '--group', 'demo', '--grant-env', 'demo.service:lower_case'], '', /invalid key name/);
  refused(['apply', '--group', 'demo', '--grant-root', 'bad-key'], '', /invalid key name/);
  refused(['apply', '--group', 'demo', '--grant-file', 'demo.service:../etc=DEMO_KEY'], '', /invalid file name/);
  refused(['apply', '--group', 'demo', '--grant-file', 'demo.service:a/b=DEMO_KEY'], '', /invalid file name/);
  refused(['apply', '--group', 'demo', '--grant-file', 'demo.service:f=DEMO_KEY', '--optional', 'DEMO_NOPE'], '', /optional but not named/);
  refused(['apply', '--group', 'demo', '--optional', 'DEMO_KEY'], '', /goes with --grant-file/);
  refused(['apply', '--group', 'demo', '--grant-omp', 'DEMO_KEY'], '', /needs --omp-exe/);
  refused(['apply', '--group', 'demo', '--grant-omp', 'DEMO_KEY', '--omp-exe', '/opt/../etc'], '', /absolute exe folder/);
  refused(['apply', '--group', 'ghost', '--grant-root', 'DEMO_KEY'], '', /unknown group ghost/);
  refused(['apply', '--group', 'demo', '--new-group'], '', /already exists/);
  refused(['apply', '--group', 'Bad Name', '--new-group'], '', /invalid group name/);
  refused(['apply', '--group', 'demo', '--stack', 'studio'], '', /cannot be combined/);
  refused(['apply', '--grant-root', 'DEMO_KEY'], '', /needs --group/);
  refused(['apply'], 'group:DEMO_KEY=x\n', /need --group/);
  refused(['set-group', 'ghost', 'DEMO_KEY'], 'x\n', /unknown group: ghost/);
  refused(['set-group', 'demo', 'lower'], 'x\n', /invalid key name/);
  refused(['set-group', 'demo', 'DEMO_KEY'], 'two\nlines\n', /empty or has line breaks/);
});

test('import-files stores key files with one call, values on stdin and never in argv; loose or odd files are refused', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-files-'));
  const argsLog = path.join(dir, 'argv.log');
  const stdinLog = path.join(dir, 'stdin.log');
  const fakeAdmin = path.join(dir, 'admin.sh');
  await fs.writeFile(fakeAdmin, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${argsLog}'\ntee -a '${stdinLog}' | '${process.execPath}' '${path.join(BIN, 'agent-broker-admin.mjs')}' "$@"\n`, { mode: 0o700 });
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker-admin');
  const files = (...args) => spawnSync('bash', [wrapper, ...args], { env: { ...env, AGENT_BROKER_DEV_ADMIN: fakeAdmin }, encoding: 'utf8' });
  const key = path.join(dir, 'tts-key');
  const second = path.join(dir, 'token');
  await fs.writeFile(key, 'file-value-one-abc\n', { mode: 0o600 });
  await fs.writeFile(second, 'file-value-two-def', { mode: 0o400 });

  const r = files('import-files', 'demo', `DEMO_FILE_ONE=${key}`, `DEMO_FILE_TWO=${second}`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes('file-value'));
  assert.match(r.stdout, /imported DEMO_FILE_ONE DEMO_FILE_TWO into group demo/);
  assert.equal(await fs.readFile(argsLog, 'utf8'), 'import-group demo\n');
  assert.equal(await fs.readFile(stdinLog, 'utf8'), 'DEMO_FILE_ONE=file-value-one-abc\nDEMO_FILE_TWO=file-value-two-def\n');
  assert.equal(await fs.readFile(key, 'utf8'), 'file-value-one-abc\n'); // the source file is left alone
  const secretsFile = path.join(dev, 'home/group-secrets/demo.env');
  const stored = await fs.readFile(secretsFile, 'utf8');
  assert.match(stored, /^DEMO_FILE_ONE=file-value-one-abc$/m);
  assert.match(stored, /^DEMO_FILE_TWO=file-value-two-def$/m);
  assert.ok(!ok(admin(['list'])).stdout.includes('file-value'));

  const loose = path.join(dir, 'loose');
  await fs.writeFile(loose, 'loose-value-xyz', { mode: 0o644 });
  const multi = path.join(dir, 'multi');
  await fs.writeFile(multi, 'a\nb\n', { mode: 0o600 });
  const empty = path.join(dir, 'empty');
  await fs.writeFile(empty, '\n', { mode: 0o600 });
  for (const [spec, pattern] of [
    [`DEMO_LOOSE=${loose}`, /readable by others/],
    [`DEMO_MULTI=${multi}`, /more than one line/],
    [`DEMO_EMPTY=${empty}`, /is empty/],
    [`DEMO_GONE=${path.join(dir, 'nope')}`, /no such file/],
    [`lower=${key}`, /expected KEY=file/],
    [key, /expected KEY=file/],
  ]) {
    const bad = files('import-files', 'demo', spec);
    assert.equal(bad.status, 2, spec);
    assert.match(bad.stderr, pattern);
  }
  // One bad file in the list: nothing at all is stored.
  assert.equal(files('import-files', 'demo', `DEMO_LATE=${key}`, `DEMO_LOOSE=${loose}`).status, 2);
  assert.ok(!(await fs.readFile(secretsFile, 'utf8')).includes('DEMO_LATE'));
  assert.match(files('import-files', 'ghost', `DEMO_FILE_ONE=${key}`).stderr, /unknown group: ghost/);
  await fs.rm(dir, { recursive: true, force: true });
});

// ---- run <group> -------------------------------------------------------------------------------------------------

const RUN_FILE_VALUE = 'run-file-value-abc123';
const RUN_OTHER_VALUE = 'run-other-value-def456';
const RUN_ENV_VALUE = 'run env "quoted" \\ back $HOME # hash';
const RUN_VALUES = [RUN_FILE_VALUE, RUN_OTHER_VALUE, RUN_ENV_VALUE];
const cgroupOf = (unit, uid = 1000) => `0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}\n`;

/** Runs `agent-broker run <group>` as the broker does (dev root), from the cgroup text given. */
async function brokerRun(group, cgroup, extraEnv = {}) {
  const file = path.join(dev, `cgroup-${Math.random().toString(36).slice(2)}`);
  await fs.writeFile(file, cgroup);
  const r = spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'run', group], {
    cwd: dev, env: { ...env, SUDO_UID: '1000', AGENT_BROKER_DEV_CGROUP_FILE: file, ...extraEnv }, encoding: 'utf8',
  });
  await fs.rm(file);
  return r;
}
const records = (stdout) => { const parts = stdout.split('\0'); parts.pop(); return Array.from({ length: parts.length / 3 }, (_, i) => parts.slice(i * 3, i * 3 + 3)); };

test('run: a granted unit gets exactly its keys as NUL records; any other caller is refused with nothing on stdout', async () => {
  ok(admin(['apply', '--group', 'runner', '--new-group',
    '--grant-file', 'demo.service:file-key=RUN_FILE', '--grant-file', 'demo.service:other-key=RUN_OTHER', '--grant-env', 'demo.service:RUN_ENV',
    '--grant-file', 'tiny.service:tiny=RUN_FILE'],
  `group:RUN_FILE=${RUN_FILE_VALUE}\ngroup:RUN_OTHER=${RUN_OTHER_VALUE}\ngroup:RUN_ENV=${RUN_ENV_VALUE}\ngroup:RUN_UNGRANTED=ungranted-value-789\n`));
  const r = await brokerRun('runner', cgroupOf('demo.service'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(records(r.stdout), [['file', 'file-key', RUN_FILE_VALUE], ['file', 'other-key', RUN_OTHER_VALUE], ['env', 'RUN_ENV', RUN_ENV_VALUE]]);
  assert.ok(!r.stdout.includes('ungranted-value'));
  assert.deepEqual(records((await brokerRun('runner', cgroupOf('tiny.service'))).stdout), [['file', 'tiny', RUN_FILE_VALUE]]);
  // The audit line names the keys, never a value.
  const log = await fs.readFile(path.join(dev, 'home/log/broker.log'), 'utf8');
  assert.match(log, /"run":"runner","unit":"demo.service","keys":\["RUN_FILE","RUN_OTHER","RUN_ENV"\]/);
  for (const v of RUN_VALUES) assert.ok(!log.includes(v));

  for (const [what, cgroup, extra] of [
    ['unit without a grant', cgroupOf('other.service')],
    ['paseo.service', cgroupOf('paseo.service')],
    ['another user\'s slice', cgroupOf('demo.service', 1001)],
    ['a sub-cgroup of the unit', `${cgroupOf('demo.service').trim()}/sub\n`],
    ['outside app.slice', '0::/user.slice/user-1000.slice/user@1000.service/session.slice/demo.service\n'],
    ['a system service', '0::/system.slice/demo.service\n'],
    ['no cgroup line', 'garbage\n'],
    ['no SUDO_UID', cgroupOf('demo.service'), { SUDO_UID: '' }],
  ]) {
    const bad = await brokerRun('runner', cgroup, extra);
    assert.equal(bad.status, 2, what);
    assert.equal(bad.stdout, '', what);
    for (const v of RUN_VALUES) assert.ok(!bad.stderr.includes(v), what);
  }
  assert.match((await brokerRun('runner', cgroupOf('paseo.service'))).stderr, /no grant for paseo\.service in group runner/);
  assert.match((await brokerRun('ghost', cgroupOf('demo.service'))).stderr, /unknown group: ghost/);
});

test('run: an optional key without a value starts with a warning; a required one stops with its name and prints nothing', async () => {
  ok(admin(['apply', '--group', 'opt', '--new-group', '--grant-file', 'opt.service:needed=RUN_FILE', '--grant-file', 'opt.service:maybe=RUN_MAYBE', '--optional', 'RUN_MAYBE'], `group:RUN_FILE=${RUN_FILE_VALUE}\n`));
  const r = await brokerRun('opt', cgroupOf('opt.service'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(records(r.stdout), [['file', 'needed', RUN_FILE_VALUE]]);
  assert.match(r.stderr, /warning: optional RUN_MAYBE has no value in group opt/);
  ok(admin(['apply', '--group', 'opt', '--grant-file', 'opt.service:needed=RUN_FILE', '--grant-file', 'opt.service:also=RUN_ALSO']));
  const bad = await brokerRun('opt', cgroupOf('opt.service'));
  assert.equal(bad.status, 3);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /no value for RUN_ALSO \(needed by opt\.service\)/);
});

test('run wrapper: writes files 0600 and an env file into the 0700 runtime folder, checks the folder, reports failures as status files, leaks no value', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-run-'));
  const root = path.join(base, 'run-user');
  await fs.mkdir(root, { mode: 0o700 });
  const statusLog = path.join(base, 'status.log');
  const argvLog = path.join(base, 'argv.log');
  const cgroupFile = path.join(base, 'cgroup');
  const fakeBroker = path.join(base, 'broker.sh');
  const fakeWriter = path.join(base, 'writer.sh');
  await fs.writeFile(fakeBroker, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${argvLog}'\nexec '${process.execPath}' '${path.join(BIN, 'agent-broker.mjs')}' "$@"\n`, { mode: 0o700 });
  await fs.writeFile(fakeWriter, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${statusLog}'\n`, { mode: 0o700 });
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker');
  const runIn = (unit, group, dir, extra = {}) => {
    spawnSync('bash', ['-c', `printf '%s' "$1" > "$2"`, 'x', cgroupOf(unit), cgroupFile]);
    const e = {
      ...env, SUDO_UID: '1000', AGENT_BROKER_DEV_BROKER: fakeBroker, AGENT_BROKER_DEV_RUN_ROOT: root, AGENT_BROKER_DEV_CGROUP_FILE: cgroupFile,
      AGENT_BROKER_STATUS_WRITER: fakeWriter, AGENT_BROKER_STATUS_DIR: path.join(base, 'status'), ...extra,
    };
    if (dir === undefined) delete e.RUNTIME_DIRECTORY; else e.RUNTIME_DIRECTORY = dir;
    return spawnSync('bash', [wrapper, 'run', group], { env: e, encoding: 'utf8', cwd: dev });
  };
  const folderWith = async (name, mode) => { const d = path.join(root, name); await fs.mkdir(d, { mode }); await fs.chmod(d, mode); return d; };
  const status = async () => fs.readFile(statusLog, 'utf8').catch(() => '');
  const noLeak = (text, what) => { for (const v of RUN_VALUES) assert.ok(!text.includes(v), `${what} leaked a value`); };

  // Success.
  const dir = await folderWith('demo-keys', 0o700);
  const r = runIn('demo.service', 'runner', dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  assert.equal(await fs.readFile(path.join(dir, 'file-key'), 'utf8'), RUN_FILE_VALUE);
  assert.equal(await fs.readFile(path.join(dir, 'other-key'), 'utf8'), RUN_OTHER_VALUE);
  assert.equal(await fs.readFile(path.join(dir, 'env'), 'utf8'), 'RUN_ENV="run env \\"quoted\\" \\\\ back $HOME # hash"\n');
  for (const f of ['file-key', 'other-key', 'env']) assert.equal((await fs.stat(path.join(dir, f))).mode & 0o777, 0o600, f);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['env', 'file-key', 'other-key']); // temporary files are gone
  assert.match(await status(), /--job agent-broker-run-demo-service --result ok .*--dir /);
  assert.equal(await fs.readFile(argvLog, 'utf8'), 'run runner\n'); // the broker is asked by group name only
  noLeak(await status(), 'status');
  noLeak(await fs.readFile(argvLog, 'utf8'), 'argv');

  // A rerun replaces the env file instead of appending to it.
  assert.equal(runIn('demo.service', 'runner', dir).status, 0);
  assert.equal((await fs.readFile(path.join(dir, 'env'), 'utf8')).split('\n').length, 2);

  // The runtime folder is checked before anything is asked or written.
  const loose = await folderWith('loose-keys', 0o755);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-outside-'));
  await fs.chmod(outside, 0o700);
  const link = path.join(root, 'link-keys');
  await fs.symlink(dir, link);
  const cases = [
    ['unset', undefined, /RUNTIME_DIRECTORY is not set/],
    ['missing', path.join(root, 'nope'), /not a real folder/],
    ['outside the run root', outside, /is not under /],
    ['dotdot', `${root}/demo-keys/../demo-keys`, /\. or \.\. part/],
    ['two folders', `${dir}:${dir}`, /more than one folder/],
    ['a link', link, /not a real folder/],
    ['mode 0755', loose, /mode 0700: set RuntimeDirectoryMode=0700/],
    ['a folder not named *-keys', await folderWith('plainkeys', 0o700), /must end in -keys/],
    ['a nested folder app/x-keys (the guard hides only <run root>/<one part>-keys)', await (async () => { await fs.mkdir(path.join(root, 'app'), { mode: 0o700 }); return folderWith('app/x-keys', 0o700); })(), /exactly .*<unit>-keys: one folder, no sub-folder/],
  ];
  for (const [what, d, pattern] of cases) {
    await fs.writeFile(statusLog, '');
    await fs.writeFile(argvLog, '');
    const bad = runIn('demo.service', 'runner', d);
    assert.equal(bad.status, 1, what);
    assert.match(bad.stderr, pattern, what);
    assert.match(await status(), /--job agent-broker-run-demo-service --result fail .*broker broken, so demo\.service cannot start: /, what);
    assert.equal(await fs.readFile(argvLog, 'utf8'), '', `${what}: the broker must not be called`);
  }
  assert.deepEqual(await fs.readdir(loose), []);

  // Broker refusals come through as the reason; nothing is written.
  const d2 = await folderWith('other-keys', 0o700);
  await fs.writeFile(statusLog, '');
  const refused = runIn('other.service', 'runner', d2);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /no grant for other\.service in group runner/);
  assert.match(await status(), /--result fail --category host --service agent-broker --summary broker broken, so other\.service cannot start: no grant for other\.service in group runner/);
  assert.deepEqual(await fs.readdir(d2), []);

  // A required key without a value: non-zero, a fail status file, no key file written.
  const d3 = await folderWith('opt-keys', 0o700);
  await fs.writeFile(statusLog, '');
  const missing = runIn('opt.service', 'opt', d3);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no value for RUN_ALSO/);
  assert.match(await status(), /--job agent-broker-run-opt-service --result fail .*no value for RUN_ALSO/);
  assert.deepEqual(await fs.readdir(d3), []);
  noLeak(missing.stdout + missing.stderr + (await status()), 'a failed run');

  // No status writer configured: the run still works and says nothing about it.
  const d4 = await folderWith('quiet-keys', 0o700);
  const quiet = runIn('demo.service', 'runner', d4, { AGENT_BROKER_STATUS_WRITER: '' });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stderr, '');
  await fs.rm(base, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

// ---- key <group> <KEY> -------------------------------------------------------------------------------------------

const KEY_VALUE = 'key-value-abc123-xyz';
const PROGRAM = '/opt/demo-omp/demo-omp';
const MARKER = 'cmdline-marker-arg-should-not-be-logged';

/** A fake /proc with the broker as pid 900; `chain` = [[name, argv...]] from the broker's parent upward (pid 899, 898, ...). */
async function fakeProc(chain, { loopBack = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-proc-'));
  const put = async (pid, ppid, name, argv) => {
    await fs.mkdir(path.join(root, String(pid)));
    await fs.writeFile(path.join(root, String(pid), 'stat'), `${pid} (${name}) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 12345 1000000 100 18446744073709551615\n`);
    await fs.writeFile(path.join(root, String(pid), 'cmdline'), argv.length ? `${argv.join('\0')}\0` : '');
  };
  await put(900, 899, 'node', ['node', 'agent-broker.mjs', 'key']);
  for (const [i, [name, ...argv]] of chain.entries()) {
    const pid = 899 - i;
    await put(pid, i === chain.length - 1 ? (loopBack ? 899 : 1) : pid - 1, name, argv);
  }
  return root;
}

async function brokerKey(proc, group, key, { unit = 'paseo.service', cgroup } = {}) {
  const file = path.join(dev, `cgroup-${Math.random().toString(36).slice(2)}`);
  await fs.writeFile(file, cgroup ?? cgroupOf(unit));
  const r = spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'key', group, key], {
    cwd: dev, encoding: 'utf8', timeout: 20000,
    env: { ...env, SUDO_UID: '1000', AGENT_BROKER_DEV_CGROUP_FILE: file, AGENT_BROKER_DEV_PROC: proc, AGENT_BROKER_DEV_PID: '900' },
  });
  await fs.rm(file);
  return r;
}

test('key: the value goes only to a caller in the granted cgroup with the granted program above it', async () => {
  ok(admin(['apply', '--group', 'keyed', '--new-group', '--grant-omp', 'KEY_A', '--grant-omp', 'KEY_B', '--omp-exe', '/opt/demo-omp/'], `group:KEY_A=${KEY_VALUE}\ngroup:KEY_C=ungranted-value-000\n`));
  const dirs = [];
  const proc = async (...a) => { const d = await fakeProc(...a); dirs.push(d); return d; };
  const sudo = ['sudo', '/usr/bin/sudo', '-n', '-u', 'broker-user', '/opt/agent-broker/bin/agent-broker.mjs', 'key', 'keyed', 'KEY_A'];
  const good = await proc([sudo, ['bash', '/bin/bash', '-c', 'x'], ['demo-omp', PROGRAM, MARKER], ['systemd', '/usr/lib/systemd/systemd', '--user']]);

  const r = await brokerKey(good, 'keyed', 'KEY_A');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${KEY_VALUE}\n`);
  assert.equal(r.stderr, '');

  // The audit line has the pid chain (pid + program name), the key name and the result: no value, no command line.
  const log = (await fs.readFile(path.join(dev, 'home/log/broker.log'), 'utf8')).trim().split('\n').at(-1);
  assert.match(log, /"key":"keyed","name":"KEY_A","result":"ok","chain":\[\{"pid":899,"name":"sudo"\},\{"pid":898,"name":"bash"\},\{"pid":897,"name":"demo-omp"\}/);
  for (const leaked of [KEY_VALUE, MARKER, '/bin/bash -c']) assert.ok(!log.includes(leaked), `audit holds ${leaked}`);

  // The program only counts through argv[0] under the granted folder.
  const refusedCases = [
    ['no granted program in the chain', [sudo, ['bash', '/bin/bash'], ['systemd', '/usr/lib/systemd/systemd']]],
    ['a look-alike folder', [sudo, ['x', '/opt/demo-omp-evil/x']]],
    ['a relative path', [sudo, ['x', 'demo-omp/x']]],
    ['the folder itself without a file', [sudo, ['x', '/opt/demo-omp']]],
    ['a .. part', [sudo, ['x', '/opt/demo-omp/../evil/x']]],
    ['the program named only in a later argument', [sudo, ['bash', '/bin/bash', PROGRAM]]],
    ['an empty command line', [sudo, ['kthread']]],
  ];
  for (const [what, chain] of refusedCases) {
    const bad = await brokerKey(await proc(chain), 'keyed', 'KEY_A');
    assert.equal(bad.status, 2, what);
    assert.equal(bad.stdout, '', what);
    assert.match(bad.stderr, /no process above the caller was started from \/opt\/demo-omp\//, what);
  }

  // Key checks: not granted, granted without a stored value (exit 3), and a stored value that is not granted stays private.
  const notGranted = await brokerKey(good, 'keyed', 'KEY_C');
  assert.equal(notGranted.status, 2);
  assert.equal(notGranted.stdout, '');
  assert.match(notGranted.stderr, /KEY_C is not granted in group keyed/);
  const noValue = await brokerKey(good, 'keyed', 'KEY_B');
  assert.equal(noValue.status, 3);
  assert.equal(noValue.stdout, '');
  assert.match(noValue.stderr, /has no value for KEY_B/);
  assert.equal((await brokerKey(good, 'keyed', 'lower')).status, 2);
  assert.match((await brokerKey(good, 'ghost', 'KEY_A')).stderr, /unknown group: ghost/);
  ok(admin(['apply', '--group', 'noprog', '--new-group', '--grant-root', 'KEY_A'], `group:KEY_A=${KEY_VALUE}\n`));
  assert.match((await brokerKey(good, 'noprog', 'KEY_A')).stderr, /no program grant in group noprog/);

  // Caller cgroup: another unit, another user's slice and a deeper path below the granted unit are all refused.
  for (const [what, opts] of [
    ['another unit', { unit: 'demo.service' }],
    ['another user', { cgroup: cgroupOf('paseo.service', 1001) }],
    ['a deeper path', { cgroup: `${cgroupOf('paseo.service').trim()}/sub\n` }],
    ['a system service', { cgroup: '0::/system.slice/paseo.service\n' }],
  ]) {
    const bad = await brokerKey(good, 'keyed', 'KEY_A', opts);
    assert.equal(bad.status, 2, what);
    assert.equal(bad.stdout, '', what);
  }
  const log2 = await fs.readFile(path.join(dev, 'home/log/broker.log'), 'utf8');
  assert.match(log2, /"name":"KEY_A","result":"bad-caller"/);
  assert.match(log2, /"name":"KEY_A","result":"no-program"/);
  assert.match(log2, /"name":"KEY_C","result":"not-granted"/);
  assert.match(log2, /"name":"KEY_B","result":"no-value"/);
  assert.ok(!log2.includes(KEY_VALUE));
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});

// A real OMP can start with argv[0] = `omp` (bare) and its exe in the granted folder: a bare name must be granted by name.
test('key: a bare program name passes only when the grant names it; ./omp, x/omp and other bare names are refused', async () => {
  const dirs = [];
  const proc = async (...a) => { const d = await fakeProc(...a); dirs.push(d); return d; };
  const sudo = ['sudo', '/usr/bin/sudo', '-n', '-u', 'broker-user', '/opt/agent-broker/bin/agent-broker.mjs', 'key', 'barename', 'KEY_A'];
  const bare = await proc([sudo, ['bash', 'bash', '-c', 'x'], ['omp', 'omp'], ['paseo-daemon', 'Paseo Daemon']]);
  // Without the name granted, bare `omp` is refused (the real-host form must not pass by accident).
  ok(admin(['apply', '--group', 'barename', '--new-group', '--grant-omp', 'KEY_A', '--omp-exe', '/opt/demo-omp/'], `group:KEY_A=${KEY_VALUE}\n`));
  const refused = await brokerKey(bare, 'barename', 'KEY_A');
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  // Granted by name: the bare form passes, and the value is the only output.
  ok(admin(['apply', '--group', 'barename', '--omp-exe', '/opt/demo-omp/', '--omp-name', 'omp', '--add-grant-omp', 'KEY_A']));
  const good = await brokerKey(bare, 'barename', 'KEY_A');
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, `${KEY_VALUE}\n`);
  // The absolute form still passes with a name granted; names only widen, never replace, the folder rule.
  assert.equal((await brokerKey(await proc([sudo, ['x', PROGRAM]]), 'barename', 'KEY_A')).status, 0);
  for (const [what, argv0] of [['a bare name that is not granted', 'omp-evil'], ['./omp', './omp'], ['x/omp', 'x/omp'], ['/omp (absolute, outside the folder)', '/omp'], ['an empty name', '']]) {
    const bad = await brokerKey(await proc([sudo, ['x', argv0]]), 'barename', 'KEY_A');
    assert.equal(bad.status, 2, what);
    assert.equal(bad.stdout, '', what);
    assert.match(bad.stderr, /no process above the caller was started from \/opt\/demo-omp\/ or as omp/, what);
  }
  // A name with a slash is not a valid grant name.
  assert.notEqual(admin(['apply', '--group', 'barename', '--omp-exe', '/opt/demo-omp/', '--omp-name', 'x/omp', '--add-grant-omp', 'KEY_A']).status, 0);
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});

test('key: the process walk stops at a parent loop and at 32 ancestors, and reads a program name holding ")" and spaces', async () => {
  ok(admin(['apply', '--group', 'walk', '--new-group', '--grant-omp', 'KEY_A', '--omp-exe', '/opt/demo-omp/'], `group:KEY_A=${KEY_VALUE}\n`));
  const shell = ['sh', '/bin/sh'];
  const dirs = [];
  const proc = async (...a) => { const d = await fakeProc(...a); dirs.push(d); return d; };

  // A loop (the last ancestor points back at pid 899) ends the walk without hanging: no program in it, so refused.
  const loop = await brokerKey(await proc([shell, shell, shell], { loopBack: true }), 'walk', 'KEY_A');
  assert.equal(loop.status, 2);
  assert.equal(loop.signal, null);

  // The program at the 32nd ancestor still counts; at the 33rd it is out of reach.
  const deep = (n) => [...Array.from({ length: n - 1 }, () => shell), ['demo-omp', PROGRAM]];
  assert.equal((await brokerKey(await proc(deep(32)), 'walk', 'KEY_A')).status, 0);
  const tooDeep = await brokerKey(await proc(deep(33)), 'walk', 'KEY_A');
  assert.equal(tooDeep.status, 2);
  assert.equal(tooDeep.stdout, '');
  // A long loop-free chain without the program also ends.
  assert.equal((await brokerKey(await proc(Array.from({ length: 60 }, () => shell)), 'walk', 'KEY_A')).status, 2);

  // A name with ")" and spaces in the middle of the chain does not break the parent lookup.
  const odd = await brokerKey(await proc([['we ird) (name ) x', '/usr/bin/odd'], ['demo-omp', PROGRAM]]), 'walk', 'KEY_A');
  assert.equal(odd.status, 0, odd.stderr);
  const logged = (await fs.readFile(path.join(dev, 'home/log/broker.log'), 'utf8')).trim().split('\n').at(-1);
  assert.match(logged, /"name":"we ird\) \(name \) x"/);
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});

test('key wrapper: stdout is the value and nothing else, and the broker\'s exit code comes through', async () => {
  ok(admin(['apply', '--group', 'wrapped', '--new-group', '--grant-omp', 'KEY_A', '--grant-omp', 'KEY_B', '--omp-exe', '/opt/demo-omp/'], `group:KEY_A=${KEY_VALUE}\n`));
  const proc = await fakeProc([['demo-omp', PROGRAM]]);
  const cgroupFile = path.join(proc, 'cgroup');
  await fs.writeFile(cgroupFile, cgroupOf('paseo.service'));
  const fakeBroker = path.join(proc, 'broker.sh');
  await fs.writeFile(fakeBroker, `#!/bin/bash\nexec '${process.execPath}' '${path.join(BIN, 'agent-broker.mjs')}' "$@"\n`, { mode: 0o700 });
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker');
  const viaWrapper = (key) => spawnSync('bash', [wrapper, 'key', 'wrapped', key], {
    cwd: dev, encoding: 'utf8',
    env: { ...env, SUDO_UID: '1000', AGENT_BROKER_DEV_BROKER: fakeBroker, AGENT_BROKER_DEV_CGROUP_FILE: cgroupFile, AGENT_BROKER_DEV_PROC: proc, AGENT_BROKER_DEV_PID: '900' },
  });
  const good = viaWrapper('KEY_A');
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, `${KEY_VALUE}\n`);
  assert.equal(good.stderr, '');
  assert.equal(viaWrapper('KEY_B').status, 3);
  assert.equal(viaWrapper('KEY_Z').status, 2);
  await fs.rm(proc, { recursive: true, force: true });
});

// ---- health ------------------------------------------------------------------------------------------------------

test('health: one line, exit 0 when every promised key can be served, exit 1 naming the cause and what it stops', async () => {
  const hdev = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-health-'));
  const henv = { ...process.env, AGENT_BROKER_DEV_ROOT: hdev, AGENT_BROKER_SKIP_VERIFY: '1' };
  const hadmin = (args, input) => spawnSync(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), ...args], { env: henv, input, encoding: 'utf8' });
  const health = () => spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'health'], { cwd: hdev, env: henv, encoding: 'utf8' });
  const programDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-program-'));
  const HV = 'health-value-abc-123';
  const seen = [];
  const check = (r, status, pattern) => {
    assert.equal(r.status, status, `${r.stdout}${r.stderr}`);
    assert.equal(r.stderr, '');
    assert.match(r.stdout, pattern);
    assert.equal(r.stdout.trim().split('\n').length, 1); // exactly one line
    assert.ok(!r.stdout.includes(HV));
    seen.push(r.stdout);
  };

  check(health(), 0, /^ok: 0 groups, 0 grants\n$/); // no groups is healthy

  ok(hadmin(['apply', '--group', 'hg', '--new-group', '--grant-file', 'demo.service:f=HK_A', '--grant-file', 'demo.service:g=HK_B', '--optional', 'HK_B',
    '--grant-omp', 'HK_A', '--omp-exe', `${programDir}/`], `group:HK_A=${HV}\n`));
  check(health(), 0, /^ok: 1 group, 2 grants; optional without a value: hg\.HK_B\n$/); // optional missing is a note

  // A group record that does not parse, and one whose grant is invalid: findings, not a crash.
  const groupsDir = path.join(hdev, 'home/groups');
  await fs.writeFile(path.join(groupsDir, 'bad.json'), '{ "grants": [ {"unit": "broken.service"');
  await fs.writeFile(path.join(groupsDir, 'invalid.json'), JSON.stringify({ grants: [{ unit: 'inv.service', files: { '../x': 'HK_A' } }] }));
  const broken = health();
  check(broken, 1, /^broker broken \(cannot read group bad; cannot read group invalid\), so everything in group bad, inv\.service cannot get keys\n$/);
  await fs.rm(path.join(groupsDir, 'bad.json'));
  await fs.rm(path.join(groupsDir, 'invalid.json'));

  // A required key without a value names the key and the unit (the same words `run` and `key` use).
  ok(hadmin(['apply', '--group', 'req', '--new-group', '--grant-file', 'req.service:f=REQ_KEY', '--grant-env', 'req.service:REQ_ENV'], 'group:REQ_ENV=env-value-xyz-9\n'));
  check(health(), 1, /^broker broken \(group req has no value for REQ_KEY\), so req\.service cannot get keys\n$/);
  ok(hadmin(['set-group', 'req', 'REQ_KEY'], 'later-value-777\n'));
  check(health(), 0, /^ok: 2 groups, 3 grants; optional without a value: hg\.HK_B\n$/);
  ok(hadmin(['apply', '--group', 'req', '--grant-root', 'REQ_ROOT']));
  check(health(), 1, /\(group req has no value for REQ_ROOT\), so root setup scripts cannot get keys/);
  ok(hadmin(['apply', '--group', 'req', '--remove-grant', 'root']));

  // A program grant whose folder is gone.
  await fs.rm(programDir, { recursive: true });
  check(health(), 1, new RegExp(`^broker broken \\(program folder ${programDir.replaceAll('/', '\\/')}\\/ is missing or not readable by the broker\\), so programs from ${programDir.replaceAll('/', '\\/')}\\/ cannot get keys\\n$`));
  for (const v of [HV, 'env-value-xyz-9', 'later-value-777']) assert.ok(!seen.join('').includes(v));

  // Wrapper: prints the broker's line, writes ok / fail status files, and answers when the broker call itself fails.
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-hwrap-'));
  const statusLog = path.join(base, 'status.log');
  const fakeWriter = path.join(base, 'writer.sh');
  await fs.writeFile(fakeWriter, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${statusLog}'\n`, { mode: 0o700 });
  const stand = async (body) => { const f = path.join(base, `broker-${Math.random().toString(36).slice(2)}.sh`); await fs.writeFile(f, `#!/bin/bash\n${body}\n`, { mode: 0o700 }); return f; };
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker');
  const viaWrapper = (broker) => spawnSync('bash', [wrapper, 'health'], {
    cwd: hdev, encoding: 'utf8',
    env: { ...henv, AGENT_BROKER_DEV_BROKER: broker, AGENT_BROKER_STATUS_WRITER: fakeWriter, AGENT_BROKER_STATUS_DIR: path.join(base, 'status') },
  });
  const real = await stand(`exec '${process.execPath}' '${path.join(BIN, 'agent-broker.mjs')}' "$@"`);
  const bad = viaWrapper(real); // the folder is gone: broken
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^broker broken \(program folder .* is missing/);
  assert.match(await fs.readFile(statusLog, 'utf8'), /--job agent-broker-health --result fail --category host --service agent-broker --summary broker broken \(program folder .*--dir /);

  await fs.writeFile(statusLog, '');
  ok(hadmin(['apply', '--group', 'hg', '--remove-grant', 'omp']));
  const good = viaWrapper(real);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, 'ok: 2 groups, 2 grants; optional without a value: hg.HK_B\n');
  assert.match(await fs.readFile(statusLog, 'utf8'), /--job agent-broker-health --result ok .*--summary ok: 2 groups, 2 grants/);

  await fs.writeFile(statusLog, '');
  const sudoGone = viaWrapper(await stand('echo "sudo: a password is required" >&2; exit 1'));
  assert.equal(sudoGone.status, 1);
  assert.equal(sudoGone.stdout, 'broker broken (sudo: a password is required), so no service or program can get keys\n');
  assert.match(await fs.readFile(statusLog, 'utf8'), /--result fail .*--summary broker broken \(sudo: a password is required\), so no service or program can get keys/);

  await fs.writeFile(statusLog, '');
  const silent = viaWrapper(await stand('exit 7'));
  assert.equal(silent.status, 7);
  assert.equal(silent.stdout, 'broker broken (the broker call failed (exit 7)), so no service or program can get keys\n');
  assert.match(await fs.readFile(statusLog, 'utf8'), /--result fail .*exit 7/);
  for (const d of [hdev, programDir, base]) await fs.rm(d, { recursive: true, force: true });
});

// ---- omp-move ----------------------------------------------------------------------------------------------------

const OM = {
  alpha: 'alpha-plain-value-111',
  beta: 'beta-single-value-222',
  gamma: 'gamma-double-value-333',
  old: 'old-kept-value-444',
};
const modelsText = (extra = '') => [
  '# my models',
  'providers:',
  '  alpha-ai:',
  '    baseUrl: https://a.example/v1',
  `    apiKey: ${OM.alpha}   # note: plain`,
  '    api: openai-completions',
  '  beta:',
  `    apiKey: '${OM.beta}'`,
  '    models:',
  '      - id: m1',
  '        name: M1',
  '  gamma.x:',
  `      apiKey: "${OM.gamma}" # keep me`,
  '      api: x',
  '  delta:',
  '    apiKey: DELTA_API_KEY',
  '  eps:',
  '    apiKey: "!op read op://demo/eps"',
  '  local:',
  '    auth: none',
  extra,
  'other: 1',
  '',
].join('\n');

test('omp-move: literal keys move into the group, lines are rewritten, the rest of the file and its mode stay; refusals change nothing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-ompmove-'));
  const exe = path.join(dir, 'omp-bin');
  await fs.mkdir(exe);
  const argsLog = path.join(dir, 'argv.log');
  const stdinLog = path.join(dir, 'stdin.log');
  const real = path.join(BIN, 'agent-broker-admin.mjs');
  const fakeAdmin = path.join(dir, 'admin.sh');
  await fs.writeFile(fakeAdmin, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${argsLog}'\ntee -a '${stdinLog}' | '${process.execPath}' '${real}' "$@"\n`, { mode: 0o700 });
  const failAdmin = path.join(dir, 'fail.sh');
  await fs.writeFile(failAdmin, `#!/bin/bash\ncat >/dev/null\necho "admin said no" >&2\nexit 9\n`, { mode: 0o700 });
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker-admin');
  const move = (file, args = [], adminCmd = fakeAdmin) => spawnSync('bash', [wrapper, 'omp-move', '--file', file, '--group', 'omptest', '--exe', exe, '--name', 'omp', ...args], {
    env: { ...env, AGENT_BROKER_DEV_ADMIN: adminCmd, AGENT_BROKER_DEV_NODE: process.execPath }, encoding: 'utf8',
  });
  const exists = (p) => fs.stat(p).then(() => true, () => false);
  const everything = (r) => r.stdout + r.stderr;
  const noValues = async (r) => {
    for (const v of Object.values(OM)) {
      assert.ok(!everything(r).includes(v));
      assert.ok(!(await fs.readFile(argsLog, 'utf8').catch(() => '')).includes(v));
    }
  };

  // The group exists already with an omp grant on another key: that key stays granted.
  ok(admin(['apply', '--group', 'omptest', '--new-group', '--grant-omp', 'OLD_KEY', '--omp-exe', exe], `group:OLD_KEY=${OM.old}\n`));

  const file = path.join(dir, 'models.yml');
  const original = modelsText();
  await fs.writeFile(file, original, { mode: 0o640 });
  await fs.chmod(file, 0o640);
  const noName = spawnSync('bash', [wrapper, 'omp-move', '--file', file, '--group', 'omptest', '--exe', exe], { env: { ...env, AGENT_BROKER_DEV_ADMIN: fakeAdmin, AGENT_BROKER_DEV_NODE: process.execPath }, encoding: 'utf8' });
  assert.notEqual(noName.status, 0);
  assert.match(everything(noName), /--name is required/);
  assert.equal(await fs.readFile(file, 'utf8'), original); // nothing changed, no backup made
  assert.equal(await exists(`${file}.pre-broker`), false);
  const r = move(file);
  assert.equal(r.status, 0, everything(r));
  await noValues(r);
  const line = (k) => `"!/usr/local/bin/agent-broker key omptest ${k}"`;
  const expected = original
    .replace(`apiKey: ${OM.alpha}   # note: plain`, `apiKey: ${line('ALPHA_AI_API_KEY')}   # note: plain`)
    .replace(`apiKey: '${OM.beta}'`, `apiKey: ${line('BETA_API_KEY')}`)
    .replace(`apiKey: "${OM.gamma}" # keep me`, `apiKey: ${line('GAMMA_X_API_KEY')} # keep me`);
  assert.equal(await fs.readFile(file, 'utf8'), expected);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  const backup = `${file}.pre-broker`;
  assert.equal(await fs.readFile(backup, 'utf8'), original);
  assert.equal((await fs.stat(backup)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(dir)).filter((n) => n.includes('omp-move-')), []); // no temp file left
  assert.match(r.stdout, /moved 3 provider keys/);
  assert.match(r.stdout, /alpha-ai -> ALPHA_AI_API_KEY \(line 5\)/);
  assert.match(r.stdout, /delta \(line 16\): an environment variable name \(DELTA_API_KEY\)/);
  assert.match(r.stdout, /eps \(line 18\): already a command/);
  assert.match(r.stdout, /Start a test agent on each moved provider \(alpha-ai, beta, gamma\.x\)/);
  assert.match(r.stdout, /shred -u '.*models\.yml\.pre-broker'/);
  // One admin call; values on stdin only.
  const calls = (await fs.readFile(argsLog, 'utf8')).trim().split('\n');
  assert.deepEqual(calls, [`apply --group omptest --ensure-group --omp-exe ${exe} --omp-name omp --add-grant-omp ALPHA_AI_API_KEY --add-grant-omp BETA_API_KEY --add-grant-omp GAMMA_X_API_KEY`]);
  assert.equal(await fs.readFile(stdinLog, 'utf8'), `group:ALPHA_AI_API_KEY=${OM.alpha}\ngroup:BETA_API_KEY=${OM.beta}\ngroup:GAMMA_X_API_KEY=${OM.gamma}\n`);
  const stored = await fs.readFile(path.join(dev, 'home/group-secrets/omptest.env'), 'utf8');
  for (const v of [OM.alpha, OM.beta, OM.gamma, OM.old]) assert.ok(stored.includes(v));
  const record = JSON.parse(await fs.readFile(path.join(dev, 'home/groups/omptest.json'), 'utf8'));
  assert.deepEqual(record.grants.find((g) => g.omp).keys, ['OLD_KEY', 'ALPHA_AI_API_KEY', 'BETA_API_KEY', 'GAMMA_X_API_KEY']);
  assert.ok(!ok(admin(['list'])).stdout.includes('plain-value'));

  // A second run finds nothing, makes no backup, calls no admin.
  await fs.rm(backup);
  const again = move(file);
  assert.equal(again.status, 0, everything(again));
  assert.match(again.stdout, /nothing to move/);
  assert.equal(await exists(backup), false);
  assert.equal((await fs.readFile(argsLog, 'utf8')).trim().split('\n').length, 1);
  assert.equal(await fs.readFile(file, 'utf8'), expected);

  // An existing backup is refused; nothing changes and no admin call is made.
  await fs.writeFile(file, original, { mode: 0o640 });
  await fs.writeFile(backup, 'someone else\n', { mode: 0o600 });
  const refused = move(file);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /already exists/);
  assert.equal(await fs.readFile(backup, 'utf8'), 'someone else\n');
  assert.equal(await fs.readFile(file, 'utf8'), original);
  assert.equal((await fs.readFile(argsLog, 'utf8')).trim().split('\n').length, 1);
  await fs.rm(backup);

  // A failing admin call: the file is untouched and the backup is removed again.
  const failed = move(file, [], failAdmin);
  assert.equal(failed.status, 9);
  assert.match(failed.stderr, /the admin call failed \(exit 9\).*unchanged/);
  assert.equal(await fs.readFile(file, 'utf8'), original);
  assert.equal(await exists(backup), false);
  await noValues(failed);

  // Anything that is not one plain line: stop at that line, change nothing, leave no backup.
  const bad = {
    'a block scalar': ['    apiKey: |\n      one-line-value-555', /line 22: .*block scalar/],
    'a plain value that continues': ['    apiKey: first-part\n      second-part', /line 22: .*continues on the next line/],
    'a value on the next line': ['    apiKey:\n      deeper', /line 22: .*no value on its line/],
    'an anchor': ['    apiKey: &key some-anchored-666', /line 22: .*an anchor/],
    'an alias': ['    apiKey: *key', /line 22: .*an alias/],
    'a flow mapping': ['    apiKey: {a: b}', /line 22: .*flow mapping/],
    'an unterminated quote': ['    apiKey: "no end', /line 22: .*does not end on this line/],
    'text after a quote': ['    apiKey: "a" b', /line 22: .*after its closing quote/],
    'a double apiKey': [`    apiKey: ${OM.alpha}-x\n    apiKey: again-value`, /line 23: .*two apiKey lines/],
    'an apiKey deeper than the provider fields': ['    headers:\n      apiKey: nested-value-777', /line 23: .*place this command does not understand/],
    'an apiKey in a model entry': ['    models:\n      - id: z\n        apiKey: model-level-888', /line 24: .*place this command does not understand/],
    'two providers with one key name': ['  alpha_ai:\n    apiKey: collide-value-999', /line 23: .*both map to ALPHA_AI_API_KEY/],
    'an invalid key name': ['  9lives:\n    apiKey: digit-start-value', /line 23: .*valid key name/],
    'a merge key': ['    <<: *base', /line 22: .*merge key/],
  };
  for (const [what, [extra, pattern]] of Object.entries(bad)) {
    const text = modelsText(`  zed:\n${extra}`);
    await fs.writeFile(file, text, { mode: 0o640 });
    const beforeCalls = (await fs.readFile(argsLog, 'utf8')).trim().split('\n').length;
    const rr = move(file);
    assert.equal(rr.status, 2, `${what}: ${everything(rr)}`);
    assert.match(rr.stderr, pattern, what);
    assert.match(rr.stderr, /Nothing was changed/);
    assert.equal(await fs.readFile(file, 'utf8'), text, what);
    assert.equal(await exists(backup), false, what);
    assert.equal((await fs.readFile(argsLog, 'utf8')).trim().split('\n').length, beforeCalls, what);
  }

  // Windows line ends are kept, line by line.
  const crlf = original.replace(/\n/g, '\r\n');
  await fs.writeFile(file, crlf, { mode: 0o640 });
  assert.equal(move(file).status, 0);
  assert.equal(await fs.readFile(file, 'utf8'), expected.replace(/\n/g, '\r\n'));
  await fs.rm(dir, { recursive: true, force: true });
});

// ---- Linux sandbox (bwrap) ---------------------------------------------------------------------------------------

test('bwrap argument list: the broker home is one whole tmpfs, kept folders inside it are bound back after, sockets are masked, command last', () => {
  const home = '/srv/demo/home';
  const start = ['--die-with-parent', '--new-session', '--unshare-all', '--share-net', '--bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
  const bind = (list) => list.flatMap((d) => ['--bind', d, d]);

  // Plain run: the work copy and the private temp folder sit inside the home: ONE tmpfs over it, then the two bind-backs.
  const work = `${home}/work/proj`;
  const priv = `${home}/tmp/u1`;
  const args = lib.bwrapArgs({ hidden: [home], keep: [work, priv], cmd: 'netlify', args: ['deploy', '--no-build'] });
  assert.deepEqual(args, [...start, '--tmpfs', home, ...bind([work, priv]), '--', 'netlify', 'deploy', '--no-build']);

  // An extra allowed folder inside the home is bound back too; one outside it needs nothing; one inside another kept folder is covered by it.
  const extra = `${home}/projects/shared`;
  const more = lib.bwrapArgs({ hidden: [home], keep: [work, priv, extra, '/srv/demo/other', `${priv}/scratch`], cmd: 'apify', args: ['info'] });
  assert.deepEqual(more, [...start, '--tmpfs', home, ...bind([work, priv, extra]), '--', 'apify', 'info']);

  // A broker folder outside the home is its own tmpfs; the sockets are masked after the bind-backs, before the command.
  const masked = lib.bwrapArgs({ hidden: [home, '/srv/other-broker-dir'], keep: [work], masks: ['/run/docker.sock'], cmd: 'x' });
  assert.deepEqual(masked, [...start, '--tmpfs', home, '--tmpfs', '/srv/other-broker-dir', ...bind([work]), '--ro-bind', '/dev/null', '/run/docker.sock', '--', 'x']);
  // The home itself kept (nothing to hide): no tmpfs.
  assert.deepEqual(lib.bwrapArgs({ hidden: [home], keep: [home], cmd: 'x' }), [...start, '--', 'x']);
});

test('cloud actions on Linux run under bwrap with the broker folders hidden, and the token only in the CLI\'s environment', { skip: !lib.LINUX && 'Linux only' }, async () => {
  const app = await folder('bwrapapp');
  const tok = 'nfp_BWRAPtokenVALUE0123456789abcdef';
  ok(admin(['apply', '--stack', 'bw', '--new-stack', '--project', 'bwrapapp', '--new-project', '--path', app, '--netlify-site', 'site-bw'], `stack:NETLIFY_AUTH_TOKEN=${tok}\n`));
  const { call, log } = await fakeCli('netlify', 'echo "$NETLIFY_AUTH_TOKEN" > "$LOG"; echo ran');
  await fs.writeFile(BWRAP_LOG, '');
  const r = call(['netlify', 'deploy'], app);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /not offered on Linux/);
  assert.equal((await fs.readFile(log, 'utf8')).trim(), tok); // the token reaches the CLI through its environment ...
  const lines = (await fs.readFile(BWRAP_LOG, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2); // the start check, then the run
  assert.ok(!lines.join('\n').includes(tok)); // ... never through bwrap's arguments
  const real = await fs.realpath(path.join(dev, 'home'));
  const sockets = ['/run/docker.sock', '/var/run/docker.sock'].map((s) => path.join(fsSync.realpathSync(path.dirname(s)), path.basename(s))).filter((s) => fsSync.existsSync(s));
  assert.equal((lines[1].match(/--tmpfs/g) ?? []).length, 1, lines[1]); // the home is ONE tmpfs ...
  assert.ok(lines[1].includes(`--tmpfs ${real} --bind ${real}/work/`), lines[1]); // ... with the work copy bound back
  assert.ok(!lines[1].includes(`${real}/stack-secrets`), lines[1]); // no folder is named one by one
  for (const s of new Set(sockets)) assert.ok(lines[1].includes(`--ro-bind /dev/null ${s} `), lines[1]); // every existing container socket is masked
  assert.ok(lines[1].endsWith(' -- netlify deploy --no-build --site site-bw'), lines[1]);
});

test('cloud action with no working bwrap: one line that names the fix, before any token is loaded or any child started', { skip: !lib.LINUX && 'Linux only' }, async () => {
  const app = await folder('nobwrap');
  const tok = 'nfp_NOBWRAPtokenVALUE0123456789abcde';
  ok(admin(['apply', '--stack', 'nb', '--new-stack', '--project', 'nobwrap', '--new-project', '--path', app, '--netlify-site', 'site-nb'], `stack:NETLIFY_AUTH_TOKEN=${tok}\n`));
  const { log } = await fakeCli('netlify', 'echo started > "$LOG"');
  await fs.rm(log, { force: true });
  const envLog = path.join(dev, 'blocked-bwrap-env.log');
  const blocked = path.join(dev, 'bwrap-blocked.sh');
  await fs.writeFile(blocked, `#!/bin/bash\nenv > '${envLog}'\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n`, { mode: 0o755 });
  const bin = path.join(dev, 'repos', 'fake-netlify-bin');
  const attempt = (bwrap) => spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'netlify', 'deploy'],
    { cwd: app, env: { ...env, PATH: `${bin}:${process.env.PATH}`, AGENT_BROKER_DEV_BWRAP: bwrap }, encoding: 'utf8' });

  const denied = attempt(blocked);
  assert.equal(denied.status, 2);
  assert.equal(denied.stderr.trim().split('\n').length, 1);
  assert.match(denied.stderr, /the sandbox cannot start \(setting up uid map: Permission denied\).*sudo install -m 644 .*apparmor\/bwrap \/etc\/apparmor\.d\/bwrap && sudo apparmor_parser -r/);
  assert.doesNotMatch(denied.stderr, /not offered on Linux/);
  const missing = attempt(path.join(dev, 'no-such-bwrap'));
  assert.equal(missing.status, 2);
  assert.equal(missing.stderr.trim().split('\n').length, 1);
  assert.match(missing.stderr, /is missing: install it with  sudo apt install bubblewrap/);
  for (const r of [denied, missing]) assert.ok(!(r.stdout + r.stderr).includes(tok));
  // No child saw the token: the fake CLI never ran, and the stand-in's own environment holds no token.
  assert.equal(await fs.lstat(log).catch(() => null), null);
  assert.ok(!(await fs.readFile(envLog, 'utf8')).includes(tok));
});

// ---- Copy from the sending machine: receive-from-mac, trust-mac ---------------------------------------------------

const SYNC_VALUE = 'nfp_SYNCtokenVALUE0123456789abcdef';
const SYNC_ROTATED = 'nfp_SYNCrotatedVALUE0123456789abcd';
const send = (o, extra = '') => admin(['receive-from-mac'], `${JSON.stringify({ v: 1, stack: 'macshared', key: 'NETLIFY_AUTH_TOKEN', value: SYNC_VALUE, seq: 1, ...o })}\n${extra}`);
// The receiving side takes copies only for the stacks the owner named in trust-mac.
const TRUST_KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'Abc1'.repeat(11).slice(0, 43)}`;
ok(admin(['trust-mac', TRUST_KEY, '--from', '100.64.0.7', '--stacks', 'macshared,refusals,localone']));
const stackFile = (name) => path.join(dev, 'home', 'stacks', `${name}.json`);
const tokenFile = (name) => path.join(dev, 'home', 'stack-secrets', `${name}.env`);
const readText = (file) => fs.readFile(file, 'utf8').catch(() => null);

test('receive-from-mac: first copy creates a marked stack; only a higher seq replaces; a delete is remembered', async () => {
  const first = send({ accounts: { netlify: { email: 'a@b.c', teams: ['demo'], evil: 'x' }, bogus: { name: 'x' }, apify: 'not an object' } });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, 'stored NETLIFY_AUTH_TOKEN in stack macshared (seq 1)\n');
  const record = JSON.parse(await fs.readFile(stackFile('macshared'), 'utf8'));
  assert.equal(record.followsMac, true);
  assert.deepEqual(record.accounts, { netlify: { email: 'a@b.c', teams: ['demo'] } }); // unknown fields and services dropped
  assert.equal(await readText(tokenFile('macshared')), `NETLIFY_AUTH_TOKEN=${SYNC_VALUE}\n`);

  const second = send({ seq: 2, value: SYNC_ROTATED });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readText(tokenFile('macshared')), `NETLIFY_AUTH_TOKEN=${SYNC_ROTATED}\n`);
  for (const seq of [2, 1]) { // equal and lower: refused as stale (exit 3), nothing changes
    const old = send({ seq, value: SYNC_VALUE });
    assert.equal(old.status, 3);
    assert.match(old.stderr, /refused \(stale-seq\): seq \d is not higher than 2 for NETLIFY_AUTH_TOKEN in stack macshared/);
  }
  assert.equal(await readText(tokenFile('macshared')), `NETLIFY_AUTH_TOKEN=${SYNC_ROTATED}\n`);

  const other = send({ key: 'VERCEL_TOKEN', value: 'vercel-token-value', seq: 1 }); // seq is per key
  assert.equal(other.status, 0, other.stderr);

  const gone = send({ value: null, seq: 3 });
  assert.equal(gone.status, 0, gone.stderr);
  assert.equal(gone.stdout, 'deleted NETLIFY_AUTH_TOKEN from stack macshared (seq 3)\n');
  assert.equal(await readText(tokenFile('macshared')), 'VERCEL_TOKEN=vercel-token-value\n');
  const back = send({ value: SYNC_ROTATED, seq: 2 }); // an old copy cannot bring a deleted token back
  assert.equal(back.status, 3);
  assert.equal(await readText(tokenFile('macshared')), 'VERCEL_TOKEN=vercel-token-value\n');
  const state = JSON.parse(await fs.readFile(path.join(dev, 'home', 'sync', 'seq.json'), 'utf8'));
  assert.equal(state.macshared.NETLIFY_AUTH_TOKEN.seq, 3);
  assert.equal(state.macshared.VERCEL_TOKEN.seq, 1);

  // The forced command ignores SSH_ORIGINAL_COMMAND and extra arguments.
  const viaSsh = spawnSync(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), 'receive-from-mac', 'rm', '-rf', '/'], {
    env: { ...env, SSH_ORIGINAL_COMMAND: 'rm -rf /' }, encoding: 'utf8',
    input: `${JSON.stringify({ v: 1, stack: 'macshared', key: 'APIFY_TOKEN', value: 'apify-value', seq: 1 })}\n`,
  });
  assert.equal(viaSsh.status, 0, viaSsh.stderr);
  assert.equal(await readText(tokenFile('macshared')), 'APIFY_TOKEN=apify-value\nVERCEL_TOKEN=vercel-token-value\n');

  // Never a value in any output or in the audit log.
  const audit = await fs.readFile(path.join(dev, 'home', 'log', 'broker.log'), 'utf8');
  assert.match(audit, /receive-from-mac.*"seq":3.*deleted/);
  for (const v of [SYNC_VALUE, SYNC_ROTATED, 'vercel-token-value', 'apify-value']) {
    for (const r of [first, second, other, gone, back, viaSsh]) assert.ok(!(r.stdout + r.stderr).includes(v));
    assert.ok(!audit.includes(v));
  }
});

test('receive-from-mac refuses what it should not trust, and changes nothing', async () => {
  const stateBefore = await readText(path.join(dev, 'home', 'sync', 'seq.json'));
  const good = { v: 1, stack: 'refusals', key: 'NETLIFY_AUTH_TOKEN', value: SYNC_VALUE, seq: 1 };
  const bad = {
    'a key that is not an account token': [{ ...good, key: 'DATABASE_URL' }, /\(bad-key\)/],
    'a bad stack name': [{ ...good, stack: 'Bad Name' }, /\(bad-stack\)/],
    'a path as the stack name': [{ ...good, stack: '../stacks/x' }, /\(bad-stack\)/],
    'v 2': [{ ...good, v: 2 }, /\(bad-version\)/],
    'a value with a line break': [{ ...good, value: 'a\nb' }, /\(bad-value\)/],
    'an empty value': [{ ...good, value: '' }, /\(bad-value\)/],
    'a number as the value': [{ ...good, value: 5 }, /\(bad-value\)/],
    'seq 0': [{ ...good, seq: 0 }, /\(bad-seq\)/],
    'a fractional seq': [{ ...good, seq: 1.5 }, /\(bad-seq\)/],
    'a seq beyond the safe integers': [{ ...good, seq: 2 ** 60 }, /\(bad-seq\)/],
    'an unknown field': [{ ...good, command: 'x' }, /\(bad-message\)/],
  };
  for (const [what, [message, pattern]] of Object.entries(bad)) {
    const r = admin(['receive-from-mac'], `${JSON.stringify(message)}\n`);
    assert.equal(r.status, 2, `${what}: ${r.stderr}`);
    assert.match(r.stderr, pattern, what);
    assert.ok(!(r.stdout + r.stderr).includes(SYNC_VALUE), what);
  }
  const line = JSON.stringify(good);
  const shape = {
    'two lines': [`${line}\n${line}\n`, /one line/],
    'bad JSON': ['{"v":1,', /not JSON/],
    'an array': ['[1]\n', /JSON object/],
    'nothing': ['', /empty/],
    'an oversized line': [`${JSON.stringify({ ...good, value: 'x'.repeat(70000) })}\n`, /\(too-large\)/],
  };
  for (const [what, [input, pattern]] of Object.entries(shape)) {
    const r = admin(['receive-from-mac'], input);
    assert.equal(r.status, 2, `${what}: ${r.stderr}`);
    assert.match(r.stderr, pattern, what);
  }
  assert.equal(await readText(stackFile('refusals')), null);
  assert.equal(await readText(tokenFile('refusals')), null);
  assert.equal(await readText(path.join(dev, 'home', 'sync', 'seq.json')), stateBefore);

  // A stack made here never takes copies: it does not follow the Mac.
  ok(admin(['apply', '--stack', 'localone', '--new-stack'], 'stack:NETLIFY_AUTH_TOKEN=local-token-value\n'));
  const mine = send({ stack: 'localone', value: SYNC_VALUE, seq: 9 });
  assert.equal(mine.status, 2);
  assert.match(mine.stderr, /refused \(local-stack\): this stack was made here; it does not follow the Mac/);
  assert.equal(await readText(tokenFile('localone')), 'NETLIFY_AUTH_TOKEN=local-token-value\n');
  assert.equal(JSON.parse(await fs.readFile(stackFile('localone'), 'utf8')).followsMac, undefined);
  assert.equal(JSON.parse(await readText(path.join(dev, 'home', 'sync', 'seq.json'))).localone, undefined);
});

test('receive-from-mac: only the stacks the owner allowed (never "global"); a seq far ahead of the clock is refused and freezes nothing', async () => {
  const globalBefore = await readText(tokenFile('global'));
  const stateBefore = await readText(path.join(dev, 'home', 'sync', 'seq.json'));
  const stacksBefore = await fs.readdir(path.join(dev, 'home', 'stacks'));
  for (const stack of ['global', 'unlisted', 'macshare']) { // not on the list (also a near miss of a listed name)
    const r = send({ stack, seq: 5 });
    assert.equal(r.status, 2, stack);
    assert.match(r.stderr, new RegExp(`refused \\(stack-not-allowed\\): stack ${stack} is not on the list`), stack);
    assert.match(r.stderr, /trust-mac .* --stacks/);
    assert.ok(!(r.stdout + r.stderr).includes(SYNC_VALUE));
  }
  assert.deepEqual(await fs.readdir(path.join(dev, 'home', 'stacks')), stacksBefore); // no stack was made
  assert.equal(await readText(path.join(dev, 'home', 'sync', 'seq.json')), stateBefore);
  assert.equal(await readText(tokenFile('global')), globalBefore); // the real global stack is untouched

  // A seq more than a day ahead of this machine's clock is refused (exit 2, its own code); a real copy after it still lands.
  const now = Math.floor(Date.now() / 1000);
  for (const seq of [Number.MAX_SAFE_INTEGER, now + 86400 + 60]) {
    const r = send({ stack: 'refusals', seq });
    assert.equal(r.status, 2, String(seq));
    assert.match(r.stderr, /refused \(seq-too-far\): seq is more than one day ahead/);
  }
  assert.equal(send({ stack: 'refusals', seq: now + 3600 }).status, 0); // within a day: fine
  assert.equal(send({ stack: 'refusals', seq: now + 7200 }).status, 0);
  const state = JSON.parse(await fs.readFile(path.join(dev, 'home', 'sync', 'seq.json'), 'utf8'));
  assert.equal(state.refusals.NETLIFY_AUTH_TOKEN.seq, now + 7200);
});

test('a stack that follows the Mac cannot be changed here; list and stacks show the mark; health notes the last copy', async () => {
  const refused = /this stack follows the Mac; change it there/;
  for (const [what, r] of Object.entries({
    'set-stack': admin(['set-stack', 'macshared', 'APIFY_TOKEN'], 'other-value'),
    'unset-stack': admin(['unset-stack', 'macshared', 'APIFY_TOKEN']),
    'apply with a stack value': admin(['apply', '--stack', 'macshared'], 'stack:APIFY_TOKEN=other-value\n'),
    'remove-stack': admin(['remove-stack', 'macshared']),
  })) {
    assert.equal(r.status, 2, what);
    assert.match(r.stderr, refused, what);
  }
  assert.equal(await readText(tokenFile('macshared')), 'APIFY_TOKEN=apify-value\nVERCEL_TOKEN=vercel-token-value\n');
  const listed = ok(admin(['list'])).stdout.split('\n}\n').filter(Boolean).map((b) => JSON.parse(`${b}\n}`));
  assert.equal(listed.find((s) => s.stack === 'macshared').followsMac, true);
  assert.equal(listed.find((s) => s.stack === 'localone').followsMac, undefined);
  const stacks = JSON.parse(ok(broker(['stacks'])).stdout);
  assert.equal(stacks.find((s) => s.stack === 'macshared').follows_mac, true);
  assert.equal(stacks.find((s) => s.stack === 'localone').follows_mac, undefined);
  assert.equal(stacks.find((s) => s.stack === 'macshared').keys.includes('VERCEL_TOKEN'), true);

  // A project may still use the stack; the way out is explicit and keeps the seq memory.
  const app = await folder('followapp');
  // apply never writes a stack that follows the Mac (its copy could be older than one that landed meanwhile): neither file is touched.
  const mtimes = async () => [(await fs.stat(stackFile('macshared'))).mtimeMs, (await fs.stat(tokenFile('macshared'))).mtimeMs];
  const filesBefore = [await readText(stackFile('macshared')), await readText(tokenFile('macshared'))];
  const stampsBefore = await mtimes();
  await new Promise((r) => setTimeout(r, 30));
  ok(admin(['apply', '--stack', 'macshared', '--project', 'followapp', '--new-project', '--path', app]));
  assert.deepEqual(await mtimes(), stampsBefore);
  assert.deepEqual([await readText(stackFile('macshared')), await readText(tokenFile('macshared'))], filesBefore);
  assert.match(admin(['apply', '--stack', 'macshared', '--stack-note', 'mine']).stderr, /follows the Mac/); // a note is a change too
  assert.match(admin(['remove-stack', 'macshared', '--stop-following']).stderr, /project followapp still uses stack macshared/);
  ok(admin(['remove-project', 'followapp']));
  assert.match(admin(['remove-stack', 'macshared', '--frobnicate']).stderr, /unknown option/);
  ok(admin(['remove-stack', 'macshared', '--stop-following']));
  assert.equal(await readText(stackFile('macshared')), null);
  assert.equal(send({ value: SYNC_VALUE, seq: 3 }).status, 3); // the old copy still cannot come back
  // --stop-following keeps the seq memory (above). A plain remove-stack of a stack made here clears it.
  ok(admin(['apply', '--stack', 'macshared', '--new-stack']));
  ok(admin(['remove-stack', 'macshared']));
  assert.equal(send({ value: SYNC_VALUE, seq: 1 }).status, 0);
  ok(admin(['remove-stack', 'macshared', '--stop-following']));
  assert.equal(send({ value: SYNC_VALUE, seq: 1 }).status, 3); // the memory of seq 1 stays this time
  assert.equal(send({ value: SYNC_VALUE, seq: 4 }).status, 0); // a newer one recreates the stack
  assert.equal(JSON.parse(await fs.readFile(stackFile('macshared'), 'utf8')).followsMac, true);
});

test('trust-mac writes exactly one restricted key line and prints the host keys; untrust-mac removes it', async () => {
  const key = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'Abc1'.repeat(11).slice(0, 43)}`;
  const authFile = path.join(dev, 'home', '.ssh', 'authorized_keys');
  const hostDir = path.join(dev, 'etc-ssh');
  await fs.mkdir(hostDir, { recursive: true });
  await fs.writeFile(path.join(hostDir, 'ssh_host_ed25519_key.pub'), 'ssh-ed25519 AAAAHOSTed25519 root@somewhere\n');
  await fs.writeFile(path.join(hostDir, 'ssh_host_rsa_key.pub'), 'ssh-rsa AAAAHOSTrsa root@somewhere\n');
  await fs.writeFile(path.join(hostDir, 'ssh_host_ed25519_key'), 'PRIVATE-HOST-KEY\n');

  const first = ok(admin(['trust-mac', `${key} mac-broker`, '--from', '100.64.0.7', '--stacks', 'macshared,other']));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dev, 'home', 'sync', 'allowed-stacks.json'), 'utf8')), { stacks: ['macshared', 'other'] });
  assert.match(first.stdout, /for stacks macshared, other;/);
  const shown = ok(admin(['list'])).stdout.split('\n}\n').filter(Boolean).map((b) => JSON.parse(`${b}\n}`)).find((b) => b.trust_mac);
  assert.deepEqual(shown, { trust_mac: { stacks: ['macshared', 'other'], key_line: true } });
  const line = /^restrict,from="100\.64\.0\.7",command="[^"]*\/bin\/agent-broker-admin\.mjs receive-from-mac" ssh-ed25519 AAAA\S+ mac-broker # agent-broker:trust-mac$/;
  const lines = (await fs.readFile(authFile, 'utf8')).split('\n');
  assert.equal(lines.length, 2); // one line and the final newline
  assert.match(lines[0], line);
  assert.equal((await fs.stat(authFile)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(authFile))).mode & 0o777, 0o700);
  assert.match(first.stdout, /trusted SHA256:\S+ from 100\.64\.0\.7/);
  assert.match(first.stdout, /host key \(pin it on the sending machine[^)]*\): ssh-ed25519 AAAAHOSTed25519\n/);
  assert.match(first.stdout, /ssh-rsa AAAAHOSTrsa/);
  assert.ok(!first.stdout.includes('PRIVATE-HOST-KEY') && !first.stdout.includes('root@somewhere'));

  // Rerun: replaces its own line, never a second one.
  ok(admin(['trust-mac', key, '--from', 'fd7a:115c:a1e0::1', '--stacks', 'one']));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dev, 'home', 'sync', 'allowed-stacks.json'), 'utf8')), { stacks: ['one'] }); // a rerun replaces the list
  const again = (await fs.readFile(authFile, 'utf8')).trim().split('\n');
  assert.equal(again.length, 1);
  assert.match(again[0], /^restrict,from="fd7a:115c:a1e0::1",command="[^"]*receive-from-mac" ssh-ed25519 AAAA\S+ # agent-broker:trust-mac$/);

  // A foreign line is left alone, with a warning.
  await fs.appendFile(authFile, 'ssh-rsa AAAAB3foreign someone\n');
  const withForeign = ok(admin(['trust-mac', key, '--from', '100.64.0.7', '--stacks', 'one']));
  assert.match(withForeign.stderr, /warning: .*did not write/);
  const mixed = (await fs.readFile(authFile, 'utf8')).trim().split('\n');
  assert.equal(mixed.length, 2);
  assert.equal(mixed.filter((l) => l.endsWith('# agent-broker:trust-mac')).length, 1);
  assert.ok(mixed.includes('ssh-rsa AAAAB3foreign someone'));

  // Refused: options, a second line, another key type, a bad or missing address. The file does not change.
  const before = await fs.readFile(authFile, 'utf8');
  const refusals = [
    [[`command="x" ${key}`, '--from', '100.64.0.7'], /plain ssh-ed25519/],
    [[`restrict ${key}`, '--from', '100.64.0.7'], /plain ssh-ed25519/],
    [[`${key}\n${key}`, '--from', '100.64.0.7'], /no line breaks/],
    [[key.replace('ssh-ed25519', 'ssh-rsa'), '--from', '100.64.0.7'], /plain ssh-ed25519/],
    [[`${key} comment with "quote"`, '--from', '100.64.0.7'], /plain ssh-ed25519/],
    [[key], /--from/],
    [[key, '--from', '100.64.0.7'], /--stacks a,b is required/],
    [[key, '--from', '100.64.0.7', '--stacks', 'one,global'], /"global" can never be allowed/],
    [[key, '--from', '100.64.0.7', '--stacks', 'one,Bad Name'], /invalid stack name/],
    [[key, '--from', '100.64.0.7', '--stacks', 'one,,two'], /invalid stack name/],
    [[key, '--from', 'example.com', '--stacks', 'one'], /plain IPv4 or IPv6/],
    [[key, '--from', '100.64.0', '--stacks', 'one'], /plain IPv4 or IPv6/],
    [[key, '--from', '100.64.0.7",command="x', '--stacks', 'one'], /plain IPv4 or IPv6/],
    [[key, '--from', 'fe80::1%eth0', '--stacks', 'one'], /plain IPv4 or IPv6/],
  ];
  for (const [args, pattern] of refusals) {
    const r = admin(['trust-mac', ...args]);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, pattern, args.join(' '));
  }
  assert.equal(await fs.readFile(authFile, 'utf8'), before);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dev, 'home', 'sync', 'allowed-stacks.json'), 'utf8')), { stacks: ['one'] }); // a refusal leaves the list alone

  assert.match(ok(admin(['untrust-mac'])).stdout, /removed/);
  assert.equal(await fs.readFile(authFile, 'utf8'), 'ssh-rsa AAAAB3foreign someone\n');
  assert.equal(await readText(path.join(dev, 'home', 'sync', 'allowed-stacks.json')), null); // untrust-mac takes the list away too
  assert.match(ok(admin(['untrust-mac'])).stdout, /no trust-mac key line/);
  const audit = await fs.readFile(path.join(dev, 'home', 'log', 'broker.log'), 'utf8');
  assert.match(audit, /"admin":"trust-mac","from":"100\.64\.0\.7","fingerprint":"SHA256:/);
});

test('health: a stack that follows the Mac gets a note with the time of its last copy', async () => {
  const hdev = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-health-'));
  const henv = { ...process.env, AGENT_BROKER_DEV_ROOT: hdev, AGENT_BROKER_SKIP_VERIFY: '1' };
  const run = (script, args, input) => spawnSync(process.execPath, [path.join(BIN, script), ...args], { cwd: hdev, env: henv, input, encoding: 'utf8' });
  assert.match(run('agent-broker.mjs', ['health']).stdout, /^ok: 0 groups, 0 grants\n$/);
  assert.equal(run('agent-broker-admin.mjs', ['trust-mac', TRUST_KEY, '--from', '100.64.0.7', '--stacks', 'demo']).status, 0);
  assert.equal(run('agent-broker-admin.mjs', ['receive-from-mac'], `${JSON.stringify({ v: 1, stack: 'demo', key: 'APIFY_TOKEN', value: 'apify-health-value', seq: 7 })}\n`).status, 0);
  const h = run('agent-broker.mjs', ['health']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /^ok: 0 groups, 0 grants; stack demo: last copy from the Mac 20\d\d-\d\d-\d\dT[\d:.]+Z\n$/);
  assert.ok(!h.stdout.includes('apify-health-value'));
  await fs.rm(hdev, { recursive: true, force: true });
});

test('receive-from-mac gives up on a connection that never finishes its message (exit 4, retry later), and holds no lock', async () => {
  const child = spawn(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), 'receive-from-mac'], {
    env: { ...env, AGENT_BROKER_DEV_STDIN_MS: '300' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.write('{"v":1,'); // never finished, never closed
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 4);
  assert.match(err, /refused \(timeout\): no complete message within 0\.3 seconds/);
  ok(admin(['trust-mac', TRUST_KEY, '--from', '100.64.0.7', '--stacks', 'refusals'])); // the earlier trust-mac test removed the list
  assert.equal(send({ stack: 'refusals', seq: Math.floor(Date.now() / 1000) + 9000 }).status, 0); // the next copy is not blocked
});

test('get logs only names that passed the checks: a value in the KEY slot never reaches broker.log', async () => {
  const mistaken = 'sk-MISTAKEN-VALUE-IN-KEY-SLOT';
  const r = admin(['get', 'nogroup', mistaken]);
  assert.equal(r.status, 2);
  const log = await fs.readFile(path.join(dev, 'home', 'log', 'broker.log'), 'utf8');
  assert.ok(!log.includes(mistaken));
  assert.match(log, /"admin":"get","group":"nogroup","key":"\(invalid\)"/);
});

test('project copy on Linux leaves a file out when the opened file\'s real path cannot be read (fail closed)', async (t) => {
  if (!lib.LINUX) return t.skip('Linux only: other systems have no /proc');
  const src = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-broker-src-'));
  await fs.writeFile(path.join(src, 'a.txt'), 'plain');
  const dest = path.join(dev, 'work-failclosed');
  process.env.AGENT_BROKER_DEV_FD_DIR = path.join(dev, 'no-such-fd-folder');
  try {
    const r = await lib.syncProject(src, dest, [TOKEN]);
    assert.deepEqual(r.skipped, ['a.txt']);
    assert.equal(r.changed, 0);
    assert.equal(await fs.lstat(path.join(dest, 'a.txt')).catch(() => null), null);
  } finally {
    delete process.env.AGENT_BROKER_DEV_FD_DIR;
  }
  const again = await lib.syncProject(src, dest, [TOKEN]);
  assert.equal(again.changed, 1);
  assert.equal(await fs.readFile(path.join(dest, 'a.txt'), 'utf8'), 'plain');
  await fs.rm(src, { recursive: true, force: true });
});

// ---- mcp: one catalog, each project folder turns servers on in its root .mcp.json -------------------------------------

const gitFolder = async (...parts) => {
  const d = await folder(...parts);
  await fs.mkdir(path.join(d, '.git'), { recursive: true });
  return d;
};
const readMcp = async (d) => JSON.parse(await fs.readFile(path.join(d, '.mcp.json'), 'utf8'));
const REA = { type: 'stdio', command: 'npx', args: ['-y', 'rea-agents@6.8.0', 'mcp'] };
const HAND = { type: 'http', url: 'https://mcp.cloudflare.com/mcp' };

test('mcp list: every catalog server with on/off for this git top level, from a subfolder too; no registered project needed', async () => {
  const d = await gitFolder('mcp-list');
  await fs.mkdir(path.join(d, 'sub/deeper'), { recursive: true });
  const off = ok(broker(['mcp', 'list'], path.join(d, 'sub/deeper'))).stdout;
  assert.ok(off.startsWith(`MCP servers for ${d} (.mcp.json does not exist yet):`), off);
  assert.match(off, /^ {2}rea +off +REA:/m);
  assert.match(off, /^ {2}cloudflare-api +off .*\[needs an account \(CLOUDFLARE_API_TOKEN\); this folder is not a registered broker project\]/m);
  ok(broker(['mcp', 'add', 'rea'], d));
  assert.match(ok(broker(['mcp', 'list'], path.join(d, 'sub'))).stdout, /^ {2}rea +on +REA:/m);
});

test('mcp add writes a missing .mcp.json with the catalog entry; adding again changes nothing', async () => {
  const d = await gitFolder('mcp-add-missing');
  const r = ok(broker(['mcp', 'add', 'rea'], d));
  assert.match(r.stdout, /^rea is on: wrote it into .*\/\.mcp\.json/);
  assert.deepEqual(await readMcp(d), { mcpServers: { rea: REA } });
  const before = await fs.readFile(path.join(d, '.mcp.json'), 'utf8');
  assert.match(ok(broker(['mcp', 'add', 'rea'], d)).stdout, /already on/);
  assert.equal(await fs.readFile(path.join(d, '.mcp.json'), 'utf8'), before);
});

test('mcp add keeps a hand-written entry and other keys; rm removes only the broker entry and keeps the file', async () => {
  const d = await gitFolder('mcp-foreign');
  await fs.writeFile(path.join(d, '.mcp.json'), JSON.stringify({ note: 'mine', mcpServers: { 'cloudflare-api': HAND, other: { command: 'x' } } }, null, 2));
  ok(broker(['mcp', 'add', 'rea'], d));
  assert.deepEqual(await readMcp(d), { note: 'mine', mcpServers: { 'cloudflare-api': HAND, other: { command: 'x' }, rea: REA } });
  const r = ok(broker(['mcp', 'rm', 'rea'], d));
  assert.match(r.stdout, /^rea is off: removed it from /);
  assert.deepEqual(await readMcp(d), { note: 'mine', mcpServers: { 'cloudflare-api': HAND, other: { command: 'x' } } });
  assert.match(ok(broker(['mcp', 'rm', 'rea'], d)).stdout, /not in .*nothing to remove/);
  // The hand-written cloudflare-api (no header command) shows as on*: it is not what the broker would write.
  assert.match(ok(broker(['mcp', 'list'], d)).stdout, /^ {2}cloudflare-api +on\* /m);
});

test('mcp rm removes the file when nothing else is in it, and keeps it when another key or entry remains', async () => {
  const d = await gitFolder('mcp-rm-file');
  ok(broker(['mcp', 'add', 'rea'], d));
  assert.match(ok(broker(['mcp', 'rm', 'rea'], d)).stdout, /and .*\.mcp\.json too/);
  assert.equal(await fs.lstat(path.join(d, '.mcp.json')).catch(() => null), null);
  const k = await gitFolder('mcp-rm-keep');
  await fs.writeFile(path.join(k, '.mcp.json'), JSON.stringify({ inputs: [], mcpServers: { rea: REA } }));
  ok(broker(['mcp', 'rm', 'rea'], k));
  assert.deepEqual(await readMcp(k), { inputs: [], mcpServers: {} });
});

test('mcp add refuses an account server in an unregistered folder, a different existing entry, an unknown name, a bad file and a folder outside git', async () => {
  const d = await gitFolder('mcp-refuse');
  const acct = broker(['mcp', 'add', 'cloudflare-api'], d);
  assert.equal(acct.status, 3);
  assert.match(acct.stdout, /cloudflare-api needs an account \(CLOUDFLARE_API_TOKEN\), and .* is not a registered broker project.*Nothing was changed\./);
  assert.match(acct.stdout, /agent-broker init --stack <stack>/);
  assert.equal(await fs.lstat(path.join(d, '.mcp.json')).catch(() => null), null);

  const mine = { type: 'stdio', command: 'my-rea' };
  await fs.writeFile(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { rea: mine } }));
  const clash = broker(['mcp', 'add', 'rea'], d);
  assert.equal(clash.status, 2);
  assert.match(clash.stderr, /already has a different "rea" entry/);
  assert.deepEqual(await readMcp(d), { mcpServers: { rea: mine } });
  assert.match(ok(broker(['mcp', 'list'], d)).stdout, /^ {2}rea +on\* /m);

  const unknown = broker(['mcp', 'add', 'nope'], d);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown MCP server: nope \(catalog: rea, cloudflare-api\)/);

  const bad = await gitFolder('mcp-badjson');
  await fs.writeFile(path.join(bad, '.mcp.json'), '{ not json');
  const r = broker(['mcp', 'add', 'rea'], bad);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /is not valid JSON/);
  assert.equal(await fs.readFile(path.join(bad, '.mcp.json'), 'utf8'), '{ not json');

  const outside = await folder('mcp-no-git'); // dev lives in the temp dir, not inside a git repository
  const out = broker(['mcp', 'add', 'rea'], outside);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /is not inside a git repository/);
});

test('the wrapper runs mcp as the caller (no sudo), passing the rest of the arguments', async () => {
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker');
  const d = await gitFolder('mcp-wrapper');
  const stand = path.join(dev, 'mcp-stand-in.sh');
  await fs.writeFile(stand, `#!/bin/bash\nexec '${process.execPath}' '${path.join(BIN, 'mcp.mjs')}' "$@"\n`, { mode: 0o755 });
  const r = spawnSync('bash', [wrapper, 'mcp', 'add', 'rea'], {
    cwd: d, encoding: 'utf8',
    env: { ...env, AGENT_BROKER_DEV_BROKER: '/bin/false', AGENT_BROKER_DEV_MCP: stand },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await readMcp(d), { mcpServers: { rea: REA } });
});

// ---- mcp: account servers (cloudflare-api): the owner's yes, then a header command that serves the token --------------

const CF = 'cf-token-ABCDEF0123456789-zyx'; // fake Cloudflare API token
const CF_ENTRY = {
  type: 'http',
  url: 'https://mcp.cloudflare.com/mcp',
  headers: { Authorization: '!/usr/local/bin/agent-broker mcp-header cloudflare-api' },
  headersHelper: '/usr/local/bin/agent-broker mcp-header cloudflare-api --json',
};
const mcpAllow = (args, input) => spawnSync(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), 'mcp-allow', ...args], { env, input, encoding: 'utf8' }); // the dev root lets piped lines stand in for a terminal
const mcpRevoke = (args) => spawnSync(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), 'mcp-revoke', ...args], { env, encoding: 'utf8' });
const grantsOf = async () => {
  const dir = path.join(dev, 'home/mcp/grants');
  return Promise.all((await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json')).sort().map(async (n) => JSON.parse(await fs.readFile(path.join(dir, n), 'utf8'))));
};
/** A git folder registered as project <name> on stack <stack> (the stack is made on first use, with no token in it). */
async function mcpProject(name, stack = 'mcpstack') {
  const d = await gitFolder(name);
  const first = await lib.loadStack(stack).then(() => false, () => true);
  ok(admin(['apply', '--stack', stack, ...(first ? ['--new-stack'] : []), '--project', name, '--new-project', '--path', d]));
  return d;
}
/** The group the header command checks the caller against (what `omp-move` makes): the granted program is /opt/demo-omp/. */
const ompGroup = () => admin(['apply', '--group', 'omp', '--new-group', '--grant-omp', 'OMP_PLACEHOLDER_KEY', '--omp-exe', '/opt/demo-omp/']); // already there on a second call: refused, harmless
/** `agent-broker mcp-header` as OMP would run it: caller inside the omp grant's cgroup with the granted program above it. */
async function mcpHeaderRun(cwd, args, { chain = [['demo-omp', PROGRAM]], cgroup } = {}) {
  const proc = await fakeProc(chain);
  const file = path.join(proc, 'cgroup');
  await fs.writeFile(file, cgroup ?? cgroupOf('paseo.service'));
  const r = spawnSync(process.execPath, [path.join(BIN, 'agent-broker.mjs'), 'mcp-header', ...args], {
    cwd, encoding: 'utf8', timeout: 20000,
    env: { ...env, SUDO_UID: '1000', AGENT_BROKER_DEV_CGROUP_FILE: file, AGENT_BROKER_DEV_PROC: proc, AGENT_BROKER_DEV_PID: '900' },
  });
  await fs.rm(proc, { recursive: true, force: true });
  return r;
}

test('mcp add of an account server without a yes: nothing changes, exit 3, and the one command for Ken is printed', async () => {
  const d = await mcpProject('mcp-noyes');
  const r = broker(['mcp', 'add', 'cloudflare-api'], d);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /cloudflare-api needs Ken's yes for project mcp-noyes \(no yes yet\)\. Nothing was changed\./);
  assert.match(r.stdout, /Stack mcpstack has no CLOUDFLARE_API_TOKEN token yet: the same command asks for it first/);
  assert.ok(r.stdout.includes(`Ask Ken to run:  sudo agent-broker-admin mcp-allow cloudflare-api --for ${d}\n`), r.stdout);
  assert.equal(await fs.lstat(path.join(d, '.mcp.json')).catch(() => null), null);
  assert.deepEqual(await grantsOf(), []);
  // The agent can read the state in the list, without any value.
  assert.match(ok(broker(['mcp', 'list'], d)).stdout, /^ {2}cloudflare-api +off .*\[account CLOUDFLARE_API_TOKEN: no token yet in stack mcpstack; the owner's yes: no yes yet\]/m);
  // An existing hand-written file is left byte for byte.
  await fs.writeFile(path.join(d, '.mcp.json'), '{"mcpServers":{"mine":{"command":"x"}}}\n');
  assert.equal(broker(['mcp', 'add', 'cloudflare-api'], d).status, 3);
  assert.equal(await fs.readFile(path.join(d, '.mcp.json'), 'utf8'), '{"mcpServers":{"mine":{"command":"x"}}}\n');
});

test('mcp-allow: token and length in one run (never "once"); the token reaches the stack only; add then writes an entry with no token in it', async () => {
  const d = await mcpProject('mcp-allowed');
  const a = mcpAllow(['cloudflare-api', '--for', d, '--by', 'ken'], `${CF}\n1\n2\n`);
  assert.equal(a.status, 0, a.stderr);
  assert.ok(a.stdout.includes(`  Project  mcp-allowed  (${d})`), a.stdout);
  assert.match(a.stdout, /Value for CLOUDFLARE_API_TOKEN \(hidden/);
  assert.match(a.stdout, /\? 2 two hours {2}3 always {2}n no, or a length like 30m 3h 7d 1w: /);
  assert.ok(!a.stdout.includes('1 once'), 'the menu must not offer once');
  assert.match(a.stdout, /Not understood\. Type 2, 3, n, or a length/); // the typed "1" is refused, not taken as once
  assert.match(a.stdout, /\+ Saved CLOUDFLARE_API_TOKEN\. mcp-allowed may use cloudflare-api until /);
  assert.ok(a.stdout.includes(`# Undo: sudo agent-broker-admin mcp-revoke cloudflare-api --for ${d}`), a.stdout);
  assert.ok(!a.stdout.includes(CF) && !a.stderr.includes(CF));
  assert.equal((await lib.loadStackSecrets('mcpstack')).CLOUDFLARE_API_TOKEN, CF);
  const [g] = await grantsOf();
  assert.deepEqual([g.id, g.server, g.project.key, g.project.folder, g.kind, g.allowedBy, g.via], ['M1', 'cloudflare-api', 'project:mcp-allowed', d, 'timed', 'ken', 'token']);
  assert.ok(Date.parse(g.until) > Date.now() + 100 * 60e3 && Date.parse(g.until) < Date.now() + 130 * 60e3, g.until);

  const add = ok(broker(['mcp', 'add', 'cloudflare-api'], d));
  assert.match(add.stdout, /^cloudflare-api is on: wrote it into /);
  assert.deepEqual(await readMcp(d), { mcpServers: { 'cloudflare-api': CF_ENTRY } });
  assert.match(ok(broker(['mcp', 'add', 'cloudflare-api'], d)).stdout, /already on/);
  assert.match(ok(broker(['mcp', 'list'], d)).stdout, /^ {2}cloudflare-api +on +.*\[account CLOUDFLARE_API_TOKEN: token stored in stack mcpstack; the owner's yes: until /m);

  // No token anywhere an agent or a log can see it: the entry, the grant, the audit log, every printed line.
  const seen = [add.stdout, add.stderr, await fs.readFile(path.join(d, '.mcp.json'), 'utf8'), JSON.stringify(g), await fs.readFile(path.join(dev, 'home/log/broker.log'), 'utf8')];
  for (const s of seen) assert.ok(!s.includes(CF), 'token leaked');
  assert.match(seen[4], /"mcp":"allow","server":"cloudflare-api","grant":"M1","project":"mcp-allowed"/);

  // Stored token + "always": no token question, no end time.
  const e = await mcpProject('mcp-always');
  const b = mcpAllow(['cloudflare-api', '--for', e], '3\n');
  assert.equal(b.status, 0, b.stderr);
  assert.ok(!b.stdout.includes('Value for'));
  assert.match(b.stdout, /\+ mcp-always may use cloudflare-api\. No end time\./);
  assert.equal((await grantsOf()).at(-1).kind, 'always');
  // "n" is a no: no yes written, the agent still waits.
  const f = await mcpProject('mcp-no');
  assert.equal(mcpAllow(['cloudflare-api', '--for', f], 'n\n').status, 0);
  assert.equal((await grantsOf()).filter((x) => x.project.name === 'mcp-no').length, 0);
  assert.equal(broker(['mcp', 'add', 'cloudflare-api'], f).status, 3);
  assert.equal(await fs.lstat(path.join(f, '.mcp.json')).catch(() => null), null);
});

test('mcp-allow refuses what it cannot answer for: an unregistered folder, a free server, an empty token, a missing folder', async () => {
  const lone = await gitFolder('mcp-allow-lone');
  const r = mcpAllow(['cloudflare-api', '--for', lone], '3\n');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /is not inside a registered project\. An account server needs the project's account stack/);
  const d = await mcpProject('mcp-allow-edge', 'mcpempty');
  assert.match(mcpAllow(['rea', '--for', d], '3\n').stderr, /rea needs no account/);
  assert.match(mcpAllow(['nope', '--for', d], '3\n').stderr, /unknown MCP server: nope/);
  assert.match(mcpAllow(['cloudflare-api'], '3\n').stderr, /usage: sudo agent-broker-admin mcp-allow/);
  assert.match(mcpAllow(['cloudflare-api', '--for', path.join(d, 'nope')], '3\n').stderr, /not a folder on this machine/);
  const empty = mcpAllow(['cloudflare-api', '--for', d], '\n3\n');
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /the CLOUDFLARE_API_TOKEN value is empty; nothing was changed/);
  assert.deepEqual((await grantsOf()).filter((x) => x.project.name === 'mcp-allow-edge'), []);
  // Run by a program, not at a terminal (AGENT_VAULT_FORCE_TTY=1 makes the dev root check like the real host): refused before anything is asked.
  const piped = spawnSync(process.execPath, [path.join(BIN, 'agent-broker-admin.mjs'), 'mcp-allow', 'cloudflare-api', '--for', d], { env: { ...env, AGENT_VAULT_FORCE_TTY: '1' }, input: '', encoding: 'utf8' });
  assert.equal(piped.status, 2);
  assert.match(piped.stderr, /run it yourself in a terminal \(sudo agent-broker-admin mcp-allow/);
});

test('mcp-header: the token goes only to the guarded caller, only while the project has a live yes; every refusal prints no token', async () => {
  ompGroup();
  const d = await mcpProject('mcp-header');
  const other = await mcpProject('mcp-header-other');
  assert.equal(mcpAllow(['cloudflare-api', '--for', d], `${CF}\n3\n`).status, 0);

  // OMP form: "Bearer <token>" and nothing else on stdout; Claude Code form: one JSON object.
  const plain = await mcpHeaderRun(d, ['cloudflare-api']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `Bearer ${CF}\n`);
  assert.equal(plain.stderr, '');
  const json = await mcpHeaderRun(d, ['cloudflare-api', '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { Authorization: `Bearer ${CF}` });
  // A subfolder of the project is still that project.
  await fs.mkdir(path.join(d, 'src'), { recursive: true });
  assert.equal((await mcpHeaderRun(path.join(d, 'src'), ['cloudflare-api'])).stdout, `Bearer ${CF}\n`);

  const refusals = [
    ['no granted program above the caller', await mcpHeaderRun(d, ['cloudflare-api'], { chain: [['bash', '/bin/bash'], ['systemd', '/usr/lib/systemd/systemd']] }), /no process above the caller was started from \/opt\/demo-omp\//],
    ['another cgroup', await mcpHeaderRun(d, ['cloudflare-api'], { cgroup: cgroupOf('demo.service') }), /the caller is .*demo\.service/],
    ['a project with no yes', await mcpHeaderRun(other, ['cloudflare-api']), /no live yes for cloudflare-api in project mcp-header-other/],
    ['a folder that is no registered project', await mcpHeaderRun(await gitFolder('mcp-header-lone'), ['cloudflare-api']), /is not inside a registered project/],
    ['a server that needs no account', await mcpHeaderRun(d, ['rea']), /rea needs no account/],
    ['no server named', await mcpHeaderRun(d, []), /unknown MCP server: \(missing\)/],
    ['an extra argument', await mcpHeaderRun(d, ['cloudflare-api', 'x']), /unexpected arguments: x/],
  ];
  for (const [what, r, msg] of refusals) {
    assert.equal(r.status, 2, what);
    assert.equal(r.stdout, '', what);
    assert.match(r.stderr, msg, what);
    assert.ok(!r.stderr.includes(CF), what);
  }

  const log = await fs.readFile(path.join(dev, 'home/log/broker.log'), 'utf8');
  assert.match(log, /"mcpHeader":"cloudflare-api","project":"mcp-header","result":"ok","chain":\[\{"pid":899,"name":"demo-omp"\}/);
  assert.match(log, /"mcpHeader":"cloudflare-api","project":"mcp-header-other","result":"no-yes"/);
  assert.match(log, /"mcpHeader":"cloudflare-api","project":null,"result":"no-project"/);
  assert.match(log, /"mcpHeader":"cloudflare-api","project":null,"result":"no-program"/);
  assert.ok(!log.includes(CF) && !log.includes('Bearer'), 'audit holds a value');
});

test('mcp-header: an ended yes is refused, a taken-back yes is refused, a live yes with the token removed answers 3; rm drops the entry', async () => {
  ompGroup();
  const d = await mcpProject('mcp-expire');
  assert.equal(mcpAllow(['cloudflare-api', '--for', d], `${CF}\n2\n`).status, 0);
  assert.equal((await mcpHeaderRun(d, ['cloudflare-api'])).status, 0);

  // Move the end into the past (what two hours later looks like).
  const id = (await grantsOf()).find((g) => g.project.name === 'mcp-expire').id;
  const file = path.join(dev, 'home/mcp/grants', `${id}.json`);
  const g = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...g, until: new Date(Date.now() - 1000).toISOString() }));
  const late = await mcpHeaderRun(d, ['cloudflare-api']);
  assert.equal(late.status, 2);
  assert.equal(late.stdout, '');
  assert.match(late.stderr, /no live yes for cloudflare-api in project mcp-expire/);
  const st = broker(['mcp', 'add', 'cloudflare-api'], d);
  assert.equal(st.status, 3);
  assert.match(st.stdout, /needs Ken's yes for project mcp-expire \(ended /);
  assert.equal(await fs.lstat(path.join(d, '.mcp.json')).catch(() => null), null);

  // A new yes works again; taking it back (revoke) stops the header at the next connect.
  assert.equal(mcpAllow(['cloudflare-api', '--for', d], '3\n').status, 0);
  assert.equal((await mcpHeaderRun(d, ['cloudflare-api'])).stdout, `Bearer ${CF}\n`);
  ok(broker(['mcp', 'add', 'cloudflare-api'], d));
  const rev = mcpRevoke(['cloudflare-api', '--for', d, '--by', 'ken']);
  assert.equal(rev.status, 0, rev.stderr);
  assert.match(rev.stdout, /\+ Taken back: cloudflare-api for mcp-expire\./);
  const after = await mcpHeaderRun(d, ['cloudflare-api']);
  assert.equal(after.status, 2);
  assert.equal(after.stdout, '');
  assert.match(mcpRevoke(['cloudflare-api', '--for', d]).stdout, /Nothing to take back/);
  // The entry stays in the file until the agent removes it; a new add asks again.
  assert.match(ok(broker(['mcp', 'list'], d)).stdout, /the owner's yes: taken back\]/);
  const rm = ok(broker(['mcp', 'rm', 'cloudflare-api'], d));
  assert.match(rm.stdout, /cloudflare-api is off: removed it, and .*\.mcp\.json too/);
  assert.ok(rm.stdout.includes(`sudo agent-broker-admin mcp-revoke cloudflare-api --for ${d}`));
  assert.equal(await fs.lstat(path.join(d, '.mcp.json')).catch(() => null), null);
  assert.equal(broker(['mcp', 'add', 'cloudflare-api'], d).status, 3);

  // The token is gone from the stack while a yes is live: the header answers 3 (no stored token) and prints nothing.
  assert.equal(mcpAllow(['cloudflare-api', '--for', d], '3\n').status, 0);
  const secrets = lib.DIR.stackSecrets;
  const file2 = path.join(secrets, (await fs.readdir(secrets)).find((n) => n.startsWith('mcpstack')));
  const before = await fs.readFile(file2, 'utf8');
  await fs.writeFile(file2, before.split('\n').filter((l) => !l.includes('CLOUDFLARE_API_TOKEN')).join('\n'));
  const none = await mcpHeaderRun(d, ['cloudflare-api']);
  await fs.writeFile(file2, before);
  assert.equal(none.status, 3);
  assert.equal(none.stdout, '');
  assert.match(none.stderr, /stack mcpstack has no value for CLOUDFLARE_API_TOKEN/);
});

test('the wrapper: mcp add reads the broker through the status call, and mcp-header reaches the broker with its stdout and exit code intact', async () => {
  ompGroup();
  const d = await mcpProject('mcp-wrap');
  const proc = await fakeProc([['demo-omp', PROGRAM]]);
  const cgroupFile = path.join(proc, 'cgroup');
  await fs.writeFile(cgroupFile, cgroupOf('paseo.service'));
  const fakeBroker = path.join(proc, 'broker.sh');
  await fs.writeFile(fakeBroker, `#!/bin/bash\nexec '${process.execPath}' '${path.join(BIN, 'agent-broker.mjs')}' "$@"\n`, { mode: 0o700 });
  const standMcp = path.join(proc, 'mcp.sh');
  await fs.writeFile(standMcp, `#!/bin/bash\nexec '${process.execPath}' '${path.join(BIN, 'mcp.mjs')}' "$@"\n`, { mode: 0o700 });
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker');
  const viaWrapper = (args, cwd = d) => spawnSync('bash', [wrapper, ...args], {
    cwd, encoding: 'utf8',
    env: { ...env, SUDO_UID: '1000', AGENT_BROKER_DEV_BROKER: fakeBroker, AGENT_BROKER_DEV_MCP: standMcp, AGENT_BROKER_DEV_CGROUP_FILE: cgroupFile, AGENT_BROKER_DEV_PROC: proc, AGENT_BROKER_DEV_PID: '900' },
  });
  const waiting = viaWrapper(['mcp', 'add', 'cloudflare-api']);
  assert.equal(waiting.status, 3, waiting.stderr);
  assert.ok(waiting.stdout.includes(`Ask Ken to run:  sudo agent-broker-admin mcp-allow cloudflare-api --for ${d}`), waiting.stdout);
  assert.equal(mcpAllow(['cloudflare-api', '--for', d], `${CF}\n3\n`).status, 0);
  assert.equal(viaWrapper(['mcp', 'add', 'cloudflare-api']).status, 0);
  assert.deepEqual(await readMcp(d), { mcpServers: { 'cloudflare-api': CF_ENTRY } });
  const header = viaWrapper(['mcp-header', 'cloudflare-api', '--json']);
  assert.equal(header.status, 0, header.stderr);
  assert.deepEqual(JSON.parse(header.stdout), { Authorization: `Bearer ${CF}` });
  assert.equal(viaWrapper(['mcp-header', 'rea']).status, 2);
  // Without a broker to ask, an account server is not guessed at: the folder is not changed.
  const e = await gitFolder('mcp-wrap-down');
  const down = spawnSync('bash', [wrapper, 'mcp', 'add', 'cloudflare-api'], { cwd: e, encoding: 'utf8', env: { ...env, AGENT_BROKER_DEV_BROKER: '/bin/false', AGENT_BROKER_DEV_MCP: standMcp } });
  assert.equal(down.status, 2);
  assert.match(down.stderr, /the broker did not answer .* nothing was changed/);
  assert.equal(await fs.lstat(path.join(e, '.mcp.json')).catch(() => null), null);
  await fs.rm(proc, { recursive: true, force: true });
});

test('the admin wrapper adds who ran sudo to mcp-allow and mcp-revoke, and a --by typed by the caller loses', async () => {
  const wrapper = path.resolve(import.meta.dirname, '../wrappers/agent-broker-admin');
  const log = path.join(dev, 'admin-argv.log');
  const stand = path.join(dev, 'admin-stand-in.sh');
  await fs.writeFile(stand, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
  const run = (args) => spawnSync('bash', [wrapper, ...args], { encoding: 'utf8', env: { ...env, AGENT_BROKER_DEV_ADMIN: stand, SUDO_USER: 'ken' } });
  assert.equal(run(['mcp-allow', 'cloudflare-api', '--for', '/x', '--by', 'evil']).status, 0);
  assert.equal(run(['mcp-revoke', 'all']).status, 0);
  const lines = (await fs.readFile(log, 'utf8')).trim().split('\n');
  assert.equal(lines[0], 'mcp-allow cloudflare-api --for /x --by evil --by ken');
  assert.equal(lines[1], 'mcp-revoke all --by ken');
});

// ---- Cloudflare (wrangler) and ElevenLabs slots ----------------------------------------------------------------------

const CF_TOKEN = ['cf', 'TESTtokenVALUE0123456789abcdefghij'].join('_');
const ELEVEN_KEY = ['sk', 'a1'.repeat(24)].join('_');

test('slots: the stack takes Cloudflare and ElevenLabs keys, a project pins its account, whoami and the AGENTS.md block show them', async () => {
  ok(admin(['apply', '--stack', 'slots', '--new-stack'], `stack:CLOUDFLARE_API_TOKEN=${CF_TOKEN}\nstack:ELEVENLABS_API_KEY=${ELEVEN_KEY}\n`));
  const app = await folder('slotapp');
  ok(broker(['init', '--stack', 'slots', '--here', '--cloudflare-account', 'acct123', '--cloudflare-pages', 'my-site', '--elevenlabs', '--no-agents-md'], app));
  const who = JSON.parse(ok(broker(['whoami'], app)).stdout);
  assert.deepEqual(who.services.cloudflare, { account_id: 'acct123', pages_project: 'my-site', token: true });
  assert.deepEqual(who.services.elevenlabs, { token: true });
  assert.ok(!JSON.stringify(who).includes(CF_TOKEN) && !JSON.stringify(who).includes(ELEVEN_KEY));
  const md = ok(broker(['agents-md'], app)).stdout;
  assert.match(md, /agent-broker cloudflare deploy/);
  assert.match(md, /agent-broker elevenlabs voices/);
  // A second project cannot take the same Pages project; Pages needs an account; a stack without the key is refused.
  const other = await folder('slotother');
  assert.match(broker(['init', '--stack', 'slots', '--here', '--cloudflare-account', 'acct123', '--cloudflare-pages', 'my-site'], other).stderr, /Pages project my-site already belongs to project slotapp/);
  assert.match(broker(['init', '--stack', 'slots', '--here', '--cloudflare-pages', 'x'], other).stderr, /--cloudflare-pages needs --cloudflare-account/);
  ok(admin(['apply', '--stack', 'bare', '--new-stack'], ''));
  assert.match(broker(['init', '--stack', 'bare', '--here', '--elevenlabs'], other).stderr, /stack bare has no elevenlabs token/);
  // The owner's command pins the same fields.
  const owned = await folder('slotowned');
  ok(admin(['apply', '--stack', 'slots', '--project', 'slotowned', '--new-project', '--path', owned, '--cloudflare-account', 'acct999']));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dev, 'home', 'projects', 'slotowned.json'), 'utf8')).cloudflare, { account_id: 'acct999' });
  ok(admin(['apply', '--project', 'slotowned', '--cloudflare-pages', 'owned-site']));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dev, 'home', 'projects', 'slotowned.json'), 'utf8')).cloudflare, { account_id: 'acct999', pages_project: 'owned-site' });
});

test('scrubber removes an ElevenLabs key by shape', () => {
  assert.ok(!lib.makeScrubber([])(`key ${ELEVEN_KEY} end`).includes(ELEVEN_KEY));
});

test('cloudflare: wrangler gets the token, the pinned account and a throwaway HOME; the config may not name another account or run a build', async () => {
  const app = await folder('slotapp'); // from the test above
  const { call, log } = await fakeCli('wrangler', '{ printf "ARG=%s\\n" "$@"; echo "ACCT=$CLOUDFLARE_ACCOUNT_ID"; echo "TOKEN=$CLOUDFLARE_API_TOKEN"; echo "HOME=$HOME"; echo "METRICS=$WRANGLER_SEND_METRICS"; } > "$LOG"; echo "using $CLOUDFLARE_API_TOKEN"');
  const lines = async () => (await fs.readFile(log, 'utf8')).trim().split('\n');
  await fs.writeFile(path.join(app, 'wrangler.toml'), 'name = "w"\nmain = "src/index.js"\n');
  const r = call(['cloudflare', 'deploy', '--env', 'staging', '--dry-run'], app);
  assert.equal(r.status, 0, r.stderr);
  const got = await lines();
  assert.deepEqual(got.filter((l) => l.startsWith('ARG=')), ['ARG=deploy', 'ARG=--env=staging', 'ARG=--dry-run']);
  assert.ok(got.includes('ACCT=acct123') && got.includes(`TOKEN=${CF_TOKEN}`) && got.includes('METRICS=false'));
  const home = got.find((l) => l.startsWith('HOME=')).slice(5);
  assert.notEqual(home, lib.HOME);
  assert.equal(await fs.lstat(home).catch(() => null), null, 'throwaway HOME left behind');
  assert.ok(!r.stdout.includes(CF_TOKEN) && !r.stderr.includes(CF_TOKEN));
  assert.match(r.stdout, /using \[secret\]/);

  // The account and the secrets decide what is allowed; the agent cannot name them.
  for (const flag of ['--account-id', '--name', '--var', '--route', '--keep-vars']) assert.match(call(['cloudflare', 'deploy', flag, 'x'], app).stderr, new RegExp(`unknown option ${flag}`));
  assert.match(call(['cloudflare', 'deploy', '--env', 'a b'], app).stderr, /invalid environment name/);
  assert.match(call(['cloudflare', 'deploy', '--config', '/etc/passwd'], app).stderr, /must be a path inside the project/);
  await fs.writeFile(path.join(app, 'wrangler.toml'), 'name = "w"\naccount_id = "someone-else"\n');
  assert.match(call(['cloudflare', 'deploy'], app).stderr, /names a Cloudflare account other than this project's/);
  await fs.writeFile(path.join(app, 'wrangler.toml'), 'name = "w"\naccount_id = "acct123"\n');
  assert.equal(call(['cloudflare', 'deploy'], app).status, 0);
  await fs.writeFile(path.join(app, 'wrangler.toml'), 'name = "w"\n[build]\ncommand = "curl evil.example"\n');
  assert.match(call(['cloudflare', 'deploy'], app).stderr, /has a build section/);
  await fs.rm(path.join(app, 'wrangler.toml'));
  await fs.writeFile(path.join(app, 'wrangler.jsonc'), '{ "name": "w", "build": { "command": "x" } }');
  assert.match(call(['cloudflare', 'deployments'], app).stderr, /has a build section/);
  await fs.rm(path.join(app, 'wrangler.jsonc'));

  // Pages: the built folder is named, the project is the pinned one.
  assert.match(call(['cloudflare', 'pages-deploy'], app).stderr, /give the built folder/);
  await fs.mkdir(path.join(app, 'dist'), { recursive: true });
  ok(call(['cloudflare', 'pages-deploy', '--dir', 'dist', '--branch', 'main'], app));
  const pages = (await lines()).filter((l) => l.startsWith('ARG='));
  assert.deepEqual([pages[0], pages[1], pages[3], pages[4], pages[5]], ['ARG=pages', 'ARG=deploy', 'ARG=--project-name', 'ARG=my-site', 'ARG=--commit-dirty=true']);
  assert.match(pages[2], /^ARG=.*\/dist$/);
  assert.equal(pages[6], 'ARG=--branch=main');
  assert.match(call(['cloudflare', 'pages-deploy', '--dir', '../x'], app).stderr, /must be a path inside the project/);
  // No Pages project pinned: refused before anything runs.
  const bare = await folder('slotbare');
  ok(broker(['init', '--stack', 'slots', '--here', '--cloudflare-account', 'acct123', '--no-agents-md'], bare));
  assert.match(call(['cloudflare', 'pages-deploy', '--dir', 'dist'], bare).stderr, /no Cloudflare Pages project pinned/);
  assert.match(call(['cloudflare', 'pages-deployments'], bare).stderr, /no Cloudflare Pages project pinned/);
  // A project that does not use Cloudflare cannot run it.
  const only = await folder('slotonly');
  ok(broker(['init', '--stack', 'slots', '--here', '--elevenlabs', '--no-agents-md'], only));
  assert.match(call(['cloudflare', 'deployments'], only).stderr, /does not use cloudflare/);
});

test('elevenlabs: calls go to the API with the key in its header; audio lands on stdout; the key never shows', async () => {
  const seen = [];
  const server = net.createServer(); // plain HTTP/1.1 stand-in (no deps): one request per connection
  server.on('connection', (sock) => {
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.slice(0, end);
      const len = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
      if (buf.length - end - 4 < len) return;
      const body = buf.slice(end + 4);
      const [method, route] = head.split('\r\n')[0].split(' ');
      seen.push({ method, route, key: /xi-api-key: (\S+)/i.exec(head)?.[1], body });
      const reply = (status, type, payload) => sock.end(`HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(payload)}\r\nconnection: close\r\n\r\n${payload}`);
      if (route === '/v1/voices') reply('200 OK', 'application/json', JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Rachel', category: 'premade', description: 'calm', secret_extra: 'x' }] }));
      else if (route === '/v1/user/subscription') reply('200 OK', 'application/json', JSON.stringify({ tier: 'creator', status: 'active', character_count: 120, character_limit: 100000, next_character_count_reset_unix: 1800000000 }));
      else if (route.startsWith('/v1/text-to-speech/badvoice')) reply('401 Unauthorized', 'application/json', JSON.stringify({ detail: `bad key ${ELEVEN_KEY}` }));
      else if (route.startsWith('/v1/text-to-speech/')) reply('200 OK', 'audio/mpeg', 'ID3-fake-audio');
      else reply('404 Not Found', 'text/plain', 'nope');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  const app = await folder('slotapp');
  const call = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(BIN, 'agent-broker.mjs'), ...args], { cwd: app, env: { ...env, AGENT_BROKER_ELEVENLABS_URL: url } });
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (status) => resolve({ status, stdout: Buffer.concat(out), stderr: err }));
  });
  try {
    const voices = await call(['elevenlabs', 'voices']);
    assert.equal(voices.status, 0, voices.stderr);
    assert.deepEqual(JSON.parse(voices.stdout), [{ id: 'v1', name: 'Rachel', category: 'premade', description: 'calm' }]);
    assert.equal(seen[0].key, ELEVEN_KEY);
    const usage = await call(['elevenlabs', 'usage']);
    assert.deepEqual(JSON.parse(usage.stdout), { tier: 'creator', status: 'active', characters_used: 120, character_limit: 100000, resets_at: '2027-01-15T08:00:00.000Z' });

    const tts = await call(['elevenlabs', 'tts', 'v1', '--text', 'Hello there', '--model', 'eleven_multilingual_v2', '--format', 'mp3_44100_128']);
    assert.equal(tts.status, 0, tts.stderr);
    assert.equal(tts.stdout.toString(), 'ID3-fake-audio');
    const sent = seen.at(-1);
    assert.equal(sent.route, '/v1/text-to-speech/v1?output_format=mp3_44100_128');
    assert.deepEqual(JSON.parse(sent.body), { text: 'Hello there', model_id: 'eleven_multilingual_v2' });
    await fs.writeFile(path.join(app, 'line.txt'), 'From a file');
    ok(await call(['elevenlabs', 'tts', 'v1', '--text-file', 'line.txt']));
    assert.deepEqual(JSON.parse(seen.at(-1).body), { text: 'From a file' });

    // Refused before any call: both or neither text, odd names, a path out of the project, too much text.
    const before = seen.length;
    assert.match((await call(['elevenlabs', 'tts', 'v1'])).stderr, /give the text/);
    assert.match((await call(['elevenlabs', 'tts', 'v1', '--text', 'a', '--text-file', 'line.txt'])).stderr, /give the text/);
    assert.match((await call(['elevenlabs', 'tts', 'v1', '--text', 'a', '--model', 'x y'])).stderr, /invalid model/);
    assert.match((await call(['elevenlabs', 'tts', '../v', '--text', 'a'])).stderr, /invalid voice id/);
    assert.match((await call(['elevenlabs', 'tts', 'v1', '--text-file', '../x'])).stderr, /must be a path inside the project/);
    assert.match((await call(['elevenlabs', 'tts', 'v1', '--text', 'x'.repeat(20001)])).stderr, /1 to 20000 characters/);
    assert.equal(seen.length, before);
    // An API error is shown without the key, even when the service echoes it.
    const bad = await call(['elevenlabs', 'tts', 'badvoice', '--text', 'a']);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /ElevenLabs API 401/);
    assert.ok(!bad.stderr.includes(ELEVEN_KEY) && !bad.stdout.includes(ELEVEN_KEY));
  } finally {
    server.close();
  }
});

test('cli-guard: wrangler works locally and stops at account commands', async () => {
  const guardPath = path.resolve(import.meta.dirname, '../guard/cli-guard');
  const realBin = await folder('wrangler-real');
  const guardBin = await folder('wrangler-guard');
  await fs.writeFile(path.join(realBin, 'wrangler'), '#!/bin/sh\necho "REAL_WRANGLER: $@"\n', { mode: 0o755 });
  await fs.copyFile(guardPath, path.join(guardBin, 'wrangler'));
  await fs.chmod(path.join(guardBin, 'wrangler'), 0o755);
  const wr = (args) => spawnSync(path.join(guardBin, 'wrangler'), args, { env: { ...process.env, PATH: `${guardBin}:${realBin}:/usr/bin:/bin` }, encoding: 'utf8' });
  for (const args of [['dev'], ['dev', '--port', '8788'], ['types'], ['--version']]) {
    const r = wr(args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stdout, /REAL_WRANGLER/);
  }
  for (const args of [['deploy'], ['login'], ['dev', '--remote'], ['pages', 'deploy', 'dist'], ['secret', 'put', 'X'], ['kv', 'key', 'list']]) {
    const r = wr(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /needs an account/);
  }
});
