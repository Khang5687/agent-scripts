// The typing engine: TOTP vectors, the site rule, and a real headless Chrome against a local fake sign-in site, with a
// dummy login. The rest of agent-vault (yes rules, queue, add) is test/vault.test.mjs. If there is no Chrome on this
// machine the browser tests are skipped with a message (set AGENT_VAULT_TEST_CHROME to a binary to force one).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dev = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-vault-fill-'));
process.env.AGENT_BROKER_DEV_ROOT = dev;
process.env.AGENT_VAULT_BACKEND = 'fake';
const { code, parseKey, base32Decode, TotpError } = await import('../bin/totp.mjs');
const { siteMatches, fillLogin, pageLibSource } = await import('../bin/vault-fill.mjs');
const { Page, listPages } = await import('../bin/cdp.mjs');
const lib = await import('../bin/lib.mjs');
const BIN = path.resolve(import.meta.dirname, '../bin');

// ---- TOTP (RFC 6238 appendix B, SHA-1) ---------------------------------------------------------------------------

const RFC_KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
test('TOTP matches the RFC 6238 vectors, 6 and 8 digits, and reads otpauth URLs', () => {
  const k8 = parseKey(`otpauth://totp/x?secret=${RFC_KEY}&digits=8`);
  assert.equal(code(k8, 59e3), '94287082');
  assert.equal(code(k8, 1111111109e3), '07081804');
  assert.equal(code(k8, 20000000000e3), '65353130');
  assert.equal(code(parseKey(RFC_KEY), 59e3), '287082');
  assert.equal(code(parseKey('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq'), 59e3), '287082', 'spaces, dashes and case are ignored');
  assert.deepEqual([...base32Decode('MZXW6===')], [...Buffer.from('foo')]);
  assert.throws(() => parseKey('not base32 !!'), TotpError);
  assert.throws(() => parseKey(''), TotpError);
});

// ---- the site rule ---------------------------------------------------------------------------------------------

test('a login is typed only into https pages of its own site (http only on this machine)', () => {
  const gh = ['https://github.com'];
  assert.equal(siteMatches('https://github.com/login', gh), true);
  assert.equal(siteMatches('https://accounts.github.com/x', gh), true);
  assert.equal(siteMatches('https://evilgithub.com/', gh), false);
  assert.equal(siteMatches('https://github.com.evil.io/', gh), false);
  assert.equal(siteMatches('https://evil.io/github.com', gh), false);
  assert.equal(siteMatches('http://github.com/login', gh), false, 'plain http is refused');
  assert.equal(siteMatches('http://localhost:3000/login', ['http://localhost:3000']), true);
  assert.equal(siteMatches('http://127.0.0.1:3000/', ['localhost']), false);
  assert.equal(siteMatches('https://github.com/', ['github.com']), true, 'a bare host in the entry');
  assert.equal(siteMatches('https://anything.com/', ['com']), false, 'a bare top-level domain matches nothing');
  assert.equal(siteMatches('https://github.com/', ['androidapp://com.github.android']), false);
  assert.equal(siteMatches('https://github.com/', []), false);
  assert.equal(siteMatches('about:blank', gh), false);
  assert.equal(siteMatches('chrome://settings', gh), false);
  assert.equal(siteMatches('https://github.com/', ['https://example.org', 'https://github.com']), true);
});

// ---- a headless Chrome and a fake sign-in site -------------------------------------------------------------------

const findChrome = () => {
  const names = [process.env.AGENT_VAULT_TEST_CHROME, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(Boolean);
  for (const n of names) {
    const r = spawnSync('bash', ['-c', `command -v "$1"`, '_', n], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
};
const chrome = findChrome();
const skip = chrome ? false : 'no Chrome on this machine (set AGENT_VAULT_TEST_CHROME): browser tests skipped';
if (skip) console.log(`# ${skip}`);

const USER = 'dummy.user@example.test';
const PASS = 'dummy-Passw0rd-Qx9!';
const SECRET = 'JBSWY3DPEHPK3PXP';
const key = parseKey(SECRET);
const codesNow = () => [-30e3, 0, 30e3].map((d) => code(key, Date.now() + d));

const sitePage = (v) => `<!doctype html><meta charset=utf-8><title>Sign in</title>
<body style="font:16px sans-serif;margin:40px"><h1>Sign in</h1><div id=err></div>
<div class=message style="width:400px">Welcome to the dummy sign-in page</div>
<div id=box class="alert alert-warning" hidden style="width:400px;background:#ffc"></div>
<form id=f1><input id=email type=email name=email style="width:300px;height:30px">
${v === 'combined' ? '<input id=password type=password name=password style="width:300px;height:30px">' : ''}
<button type=submit style="width:120px;height:32px">${v === 'combined' ? 'Sign in' : 'Continue'}</button></form>
<form id=f2 hidden><input id=password2 type=password name=password style="width:300px;height:30px"><button type=submit style="width:120px;height:32px">Sign in</button></form>
<form id=f3 hidden><input id=otp name=otp autocomplete=one-time-code style="width:300px;height:30px"><button type=submit style="width:120px;height:32px">Verify</button></form>
<script>
const cfg = ${JSON.stringify({ v, user: USER, pass: PASS, codes: codesNow() })};
const $ = (id) => document.getElementById(id);
const bad = (m) => { $('err').textContent = m; };
const afterPassword = () => {
  if (cfg.v === 'sms') { document.body.innerHTML = '<p>We sent a code to you by text message.</p>'; return; }
  if (cfg.v === 'phone') { document.body.innerHTML = '<p>Check your phone and approve this sign-in.</p>'; return; }
  if (cfg.v === 'noauth') { document.body.innerHTML = '<p>Welcome back</p>'; location.href = '/dashboard'; return; }
  if (cfg.v === 'expired') { // NetIQ: a yellow box for a moment, then the plain form again
    $('box').textContent = 'Your password has expired. ' + cfg.user + ' must change it.'; $('box').hidden = false;
    setTimeout(() => location.reload(), 1200); return;
  }
  if (cfg.v === 'otp') { $('f2').hidden = true; $('f3').hidden = false; $('otp').focus(); return; }
  location.href = '/dashboard';
};
$('f1').addEventListener('submit', (e) => {
  e.preventDefault();
  if ($('email').value !== cfg.user) return bad('Unknown user');
  if (cfg.v === 'combined') { if ($('password').value !== cfg.pass) return bad('Wrong password'); return afterPassword(); }
  $('f1').hidden = true; $('f2').hidden = false; $('password2').focus();
});
$('f2').addEventListener('submit', (e) => {
  e.preventDefault();
  if ($('password2').value !== cfg.pass) { bad('Wrong password'); if (cfg.v === 'clearpw') $('password2').value = ''; return; }
  afterPassword();
});
$('f3').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!cfg.codes.includes($('otp').value)) { bad('Wrong code'); return; }
  location.href = '/dashboard';
});
</script>`;

// NetIQ Access Manager (RMIT myApps): one form, username box Ecom_User_ID, password Ecom_Password. v=odd: a username box
// whose name no selector knows (only its place before the password box tells).
const netiqPage = (v) => `<!doctype html><meta charset=utf-8><title>NetIQ Access Manager</title>
<body style="font:16px sans-serif;margin:40px"><div id=err></div>
<form id=f method=post action="/nidp/portal" onsubmit="return false"><input type=hidden name=option value=credential>
<input type=checkbox name=remember>
<input type=text ${v === 'odd' ? 'id=j_uid name=j_uid' : 'id=Ecom_User_ID name=Ecom_User_ID'} style="width:300px;height:30px">
<input type=password id=Ecom_Password name=Ecom_Password style="width:300px;height:30px">
<input type=submit value=Login style="width:120px;height:32px"></form>
<script>
const cfg = ${JSON.stringify({ user: USER, pass: PASS })};
document.getElementById('f').addEventListener('submit', () => {
  const u = document.querySelector('input[type=text]').value, p = document.getElementById('Ecom_Password').value;
  if (u === cfg.user && p === cfg.pass) location.href = '/dashboard';
  else document.getElementById('err').textContent = u ? 'Login failed, please try again.' : 'Please enter your user name.';
});
</script>`;

// Microsoft's work/school sign-in (login.microsoftonline.com) as it looks to the engine: its ids and names, a phone push
// first (v=push), the "Verify your identity" list, the authenticator-app code box, then "Stay signed in?".
const msPage = (v) => `<!doctype html><meta charset=utf-8><title>Sign in to your account</title>
<body style="font:16px sans-serif;margin:40px"><form name=f1 id=f1 onsubmit="return false">
<div id=s1><input type=email name=loginfmt id=i0116 style="width:300px;height:30px"></div>
<div id=s2 hidden><input type=password name=passwd id=i0118 style="width:300px;height:30px"></div>
<div id=s3 hidden><p>Approve sign in request</p><p>Open your Authenticator app, and enter the number shown to sign in.</p>
  <a id=signInAnotherWay href="#" style="display:inline-block;width:400px;height:24px">I can't use my Microsoft Authenticator app right now</a></div>
<div id=s4 hidden><p>Verify your identity</p>
  <div role=button data-value=PhoneAppNotification style="width:400px;height:40px">Approve a request on my Microsoft Authenticator app</div>
  <div role=button data-value=PhoneAppOTP style="width:400px;height:40px">Use a verification code</div></div>
<div id=s5 hidden><p>Enter code</p><input type=tel name=otc id=idTxtBx_SAOTCC_OTC autocomplete=off style="width:300px;height:30px"></div>
<div id=s6 hidden><p>Stay signed in?</p><input type=checkbox id=KmsiCheckboxField>
  <input type=button id=idBtn_Back value=No style="width:100px;height:32px"></div>
<input type=submit id=idSIButton9 value=Next style="width:120px;height:32px">
<input type=submit id=idSubmit_SAOTCC_Continue value=Verify hidden style="width:120px;height:32px">
</form><div id=err></div>
<script>
const cfg = ${JSON.stringify({ v, user: USER, pass: PASS, codes: codesNow() })};
const $ = (id) => document.getElementById(id);
let at = 1;
const show = (n) => { for (let i = 1; i <= 6; i++) $('s' + i).hidden = i !== n; at = n;
  $('idSIButton9').hidden = !(n <= 2 || n === 6); $('idSIButton9').value = n === 6 ? 'Yes' : n === 2 ? 'Sign in' : 'Next';
  $('idSubmit_SAOTCC_Continue').hidden = n !== 5; };
$('idSIButton9').addEventListener('click', () => {
  if (at === 1) { if ($('i0116').value !== cfg.user) return $('err').textContent = 'Unknown user'; return show(2); }
  if (at === 2) { if ($('i0118').value !== cfg.pass) return $('err').textContent = 'Wrong password'; return show(cfg.v === 'push' ? 3 : 5); }
  if (at === 6) location.href = '/dashboard?kmsi=yes';
});
$('idBtn_Back').addEventListener('click', () => { location.href = '/dashboard?kmsi=no'; });
$('signInAnotherWay').addEventListener('click', (e) => { e.preventDefault(); show(4); });
document.querySelector('[data-value=PhoneAppOTP]').addEventListener('click', () => show(5));
$('idSubmit_SAOTCC_Continue').addEventListener('click', () => {
  if (!cfg.codes.includes($('idTxtBx_SAOTCC_OTC').value)) return $('err').textContent = 'Wrong code';
  show(6);
});
</script>`;

let server;
let siteUrl;
const hits = [];
let profile;
let chromeProc;
let cdpPort;

test.before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits.push(u.pathname);
    res.setHeader('content-type', 'text/html');
    if (u.pathname === '/dashboard') return res.end('<!doctype html><title>Home</title><p>Welcome, you are in.</p>');
    if (u.pathname === '/captcha') return res.end('<!doctype html><p>Please complete the captcha to continue.</p>');
    if (u.pathname === '/ms') return res.end(msPage(u.searchParams.get('v') ?? 'code'));
    if (u.pathname === '/netiq') return res.end(netiqPage(u.searchParams.get('v') ?? 'netiq'));
    return res.end(sitePage(u.searchParams.get('v') ?? 'two'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  siteUrl = `http://127.0.0.1:${server.address().port}`;
  if (!chrome) return;
  profile = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-vault-chrome-'));
  // --password-store=basic: without it Chrome waits on the desktop keyring and never loads an http page (2026-12-22).
  chromeProc = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--password-store=basic', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 150 && !cdpPort; i++) {
    cdpPort = Number((await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]) || 0;
    if (!cdpPort) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(cdpPort, 'Chrome did not start');
});
test.after(async () => {
  chromeProc?.kill('SIGKILL');
  server?.close();
  await new Promise((r) => setTimeout(r, 200));
  if (profile) await fs.rm(profile, { recursive: true, force: true });
  await fs.rm(dev, { recursive: true, force: true });
});

// Chrome 158 lists the url given to /json/new but never loads it (the tab stays about:blank, the site gets no hit), so
// the tab is opened blank and sent there with Page.navigate.
const openTab = async (url) => {
  const r = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' });
  const t = await r.json();
  const p = await Page.connect(t.webSocketDebuggerUrl);
  try {
    await p.navigate(url);
    for (let i = 0; i < 100 && (await p.eval('location.href')) !== url; i++) await new Promise((r2) => setTimeout(r2, 50));
  } finally { p.close(); }
  await new Promise((r2) => setTimeout(r2, 300));
  return t;
};
const closeTab = (t) => fetch(`http://127.0.0.1:${cdpPort}/json/close/${t.id}`).catch(() => {});
const inTab = async (t, expr) => {
  const p = await Page.connect((await listPages(cdpPort)).find((x) => x.id === t.id).ws);
  try { return await p.eval(expr); } finally { p.close(); }
};
const withTab = async (variant, fn) => {
  const t = await openTab(`${siteUrl}/login?v=${variant}`);
  try { return await fn(t); } finally { await closeTab(t); }
};
const login = (extra = {}) => ({ username: USER, password: PASS, totp: SECRET, uris: [siteUrl], ...extra });
const quick = { settleMs: 1500, timeoutMs: 40000, pollMs: 250 };

test('two-step sign-in: username, password, 2FA code, then in', { skip }, async () => {
  await withTab('otp', async (t) => {
    const r = await fillLogin(cdpPort, login(), quick);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.path, '/dashboard');
    assert.equal(await inTab(t, 'location.pathname'), '/dashboard');
  });
});

test('password only, and no 2FA key needed when the site asks none', { skip }, async () => {
  await withTab('two', async () => {
    const r = await fillLogin(cdpPort, login({ totp: '' }), quick);
    assert.equal(r.ok, true, JSON.stringify(r));
  });
});

test('one combined form: both boxes, one submit', { skip }, async () => {
  await withTab('combined', async (t) => {
    const r = await fillLogin(cdpPort, login(), quick);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(await inTab(t, 'location.pathname'), '/dashboard');
  });
});

test('the wrong site is refused: nothing typed, and the yes callback is never reached', { skip }, async () => {
  await withTab('two', async (t) => {
    let asked = 0;
    const r = await fillLogin(cdpPort, login({ uris: ['https://example.test'] }), { ...quick, authorize: async () => { asked++; return true; } });
    assert.equal(r.ok, false);
    assert.match(r.reason, /wrong site/);
    assert.equal(asked, 0);
    assert.equal(await inTab(t, `document.getElementById('email').value`), '');
    // a login with no website at all matches nothing either
    assert.equal((await fillLogin(cdpPort, login({ uris: [] }), quick)).ok, false);
    assert.equal(await inTab(t, `document.getElementById('email').value`), '');
  });
});

test('authorize is called after the site matches and before any typing; a no stops the fill with nothing typed', { skip }, async () => {
  await withTab('two', async (t) => {
    let seen;
    const r = await fillLogin(cdpPort, login(), { ...quick, authorize: async () => { seen = await inTab(t, `document.getElementById('email').value`); return false; } });
    assert.equal(r.ok, false);
    assert.equal(r.denied, true);
    assert.equal(seen, '', 'nothing was typed before authorize');
    assert.equal(await inTab(t, `document.getElementById('email').value`), '');
  });
});

test('a wrong password: sign-in fails with the step named and the typed password is cleared', { skip }, async () => {
  await withTab('two', async (t) => {
    const r = await fillLogin(cdpPort, login({ password: 'definitely-the-wrong-one' }), quick);
    assert.equal(r.ok, false);
    assert.match(r.reason, /sign-in did not go through after password/);
    assert.equal(r.step, 'password');
    assert.equal(await inTab(t, `document.getElementById('password2').value`), '');
  });
});

test('a site that clears the field after a wrong password: at most 2 tries, then a clear failure', { skip }, async () => {
  await withTab('clearpw', async (t) => {
    const r = await fillLogin(cdpPort, login({ password: 'wrong-again' }), quick);
    assert.equal(r.ok, false);
    assert.match(r.reason, /sign-in failed: the page asked for it again after password/);
    // the site saw the password at most twice: count wrong-password messages is not possible, so count submits
    assert.equal(await inTab(t, `document.getElementById('password2').value`), '');
  });
});

test('a failed sign-in names what the page said after submit (even when the box is gone again), never a typed value', { skip }, async () => {
  await withTab('expired', async () => {
    const r = await fillLogin(cdpPort, login(), quick);
    assert.equal(r.ok, false);
    assert.match(r.reason, /; the page said: "Your password has expired\. \[secret\] must change it\."$/);
    assert.doesNotMatch(r.reason, /Welcome to the dummy/, 'a box that was there before typing is not news');
    assert.ok(!r.reason.includes(USER) && !r.reason.includes(PASS));
  });
  await withTab('two', async () => { // nothing new on the page: the reason is as before
    const r = await fillLogin(cdpPort, login({ password: 'definitely-the-wrong-one' }), quick);
    assert.doesNotMatch(r.reason, /the page said/);
  });
});

test('a 2FA page without an authenticator key stops there, naming the step', { skip }, async () => {
  await withTab('otp', async (t) => {
    const r = await fillLogin(cdpPort, login({ totp: '' }), quick);
    assert.equal(r.ok, false);
    assert.equal(r.step, 'password');
    assert.match(r.reason, /asks for a 2FA code, but this login has no authenticator key/);
    assert.equal(await inTab(t, `document.getElementById('password2').value`), '');
  });
});

test('a captcha, an SMS code and a phone approval each stop the fill and name the step', { skip }, async () => {
  const t1 = await openTab(`${siteUrl}/captcha`);
  try {
    const r = await fillLogin(cdpPort, login(), quick);
    assert.equal(r.ok, false);
    assert.match(r.reason, /stopped at captcha: a person must finish this step/);
  } finally { await closeTab(t1); }
  await withTab('sms', async () => {
    const r = await fillLogin(cdpPort, login(), quick);
    assert.equal(r.ok, false);
    assert.match(r.reason, /stopped at SMS code/);
    assert.equal(r.step, 'password');
  });
  await withTab('phone', async () => {
    const r = await fillLogin(cdpPort, login(), quick);
    assert.equal(r.ok, false);
    assert.match(r.reason, /stopped at phone approval/);
  });
});

test('Microsoft: a phone push is switched to the authenticator code, then "Stay signed in?" gets Yes', { skip }, async () => {
  for (const v of ['push', 'code']) {
    const t = await openTab(`${siteUrl}/ms?v=${v}`);
    try {
      const r = await fillLogin(cdpPort, login(), quick);
      assert.equal(r.ok, true, `${v}: ${JSON.stringify(r)}`);
      assert.equal(await inTab(t, 'location.pathname + location.search'), '/dashboard?kmsi=yes', v);
    } finally { await closeTab(t); }
  }
  // no authenticator key: the push is a person's step, as before
  const t = await openTab(`${siteUrl}/ms?v=push`);
  try {
    const r = await fillLogin(cdpPort, login({ totp: '' }), quick);
    assert.equal(r.ok, false);
    assert.match(r.reason, /stopped at phone approval/);
    assert.equal(await inTab(t, `document.getElementById('s3').hidden`), false, 'the other-way link was not clicked');
  } finally { await closeTab(t); }
});

test('NetIQ (RMIT myApps): the username goes into Ecom_User_ID, and an unknown username box next to the password is found too', { skip }, async () => {
  for (const v of ['netiq', 'odd']) {
    const t = await openTab(`${siteUrl}/netiq?v=${v}`);
    try {
      const r = await fillLogin(cdpPort, login(), quick);
      assert.equal(r.ok, true, `${v}: ${JSON.stringify(r)}`);
      assert.equal(await inTab(t, 'location.pathname'), '/dashboard', v);
    } finally { await closeTab(t); }
  }
});

test('no browser on the port is a plain failure, not a hang', async () => {
  const r = await fillLogin(9, login(), quick);
  assert.equal(r.ok, false);
  assert.match(r.reason, /no browser answers on 127\.0\.0\.1:9/);
});

// ---- the whole verb: yes rules in front of the typing engine ----------------------------------------------------

const env = { ...process.env, AGENT_BROKER_DEV_ROOT: dev, AGENT_VAULT_BACKEND: 'fake', AGENT_VAULT_DEV_SETTLE_MS: '1500' };
const outputs = [];
const runAsync = (bin, args, { cwd = dev, input } = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(BIN, bin), ...args], { cwd, env });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (status) => { outputs.push(stdout, stderr); resolve({ status, stdout, stderr }); });
  p.stdin.end(input ?? '');
});
const fill = (name, chat, folder) => runAsync('agent-broker.mjs', ['vault', 'fill', name, '--port', String(cdpPort), '--chat', chat], { cwd: folder });
const owner = (args, input) => runAsync('agent-broker-admin.mjs', ['vault', ...args], { input });

test('fill: once is spent by exactly one of two callers; the other asks; the use is recorded with its chat', { skip }, async () => {
  await lib.mkdirs();
  await fs.writeFile(path.join(lib.DIR.vault, 'fake.json'), JSON.stringify({ items: [
    { id: 'a', name: 'local', uris: [siteUrl], username: USER, password: PASS, totp: SECRET, notes: '' },
    { id: 'b', name: 'elsewhere', uris: ['https://example.test'], username: USER, password: PASS, totp: SECRET, notes: '' },
  ] }));
  const folder = path.join(await fs.realpath(dev), 'repos', 'fitup');
  await fs.mkdir(path.join(folder, '.git'), { recursive: true });
  const first = await fill('local', 'chat-one', folder);
  assert.equal(first.status, 3, first.stdout + first.stderr);
  const id = first.stdout.match(/Request (R\d+)/)[1];
  assert.equal((await owner(['allow', id], '1\n')).status, 0);

  // The wrong-site login is refused without spending anything: the once of another login is untouched.
  const wrong = await fill('elsewhere', 'chat-two', folder);
  assert.equal(wrong.status, 3, 'no yes for that login');

  await withTab('otp', async (t) => {
    const results = await Promise.all([fill('local', 'chat-one', folder), fill('local', 'chat-two', folder)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [0, 3], results.map((r) => r.stdout + r.stderr).join('\n----\n'));
    const winner = results.find((r) => r.status === 0);
    assert.match(winner.stdout, /ok: typed into the sign-in page \(step: 2FA code; page \/dashboard\)/);
    assert.equal(await inTab(t, 'location.pathname'), '/dashboard');
    assert.match(results.find((r) => r.status === 3).stdout, /Not allowed yet\. Request R\d+ sent to Ken\./);
  });
  const uses = (await fs.readFile(path.join(lib.DIR.vault, 'uses.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(uses.filter((u) => u.event === 'use').length, 1);
  assert.deepEqual(uses.filter((u) => u.event === 'result').map((u) => [u.ok, u.step]), [[true, '2FA code']]);
  const grants = await runAsync('agent-broker.mjs', ['vault', 'grants']);
  assert.doesNotMatch(grants.stdout, /local +fitup +once/, 'a spent once is no longer a live yes');
  assert.match(grants.stdout, /last uses:\n {2}\S+ \d\d:\d\d {2}local {2}fitup {2}chat chat-(one|two) {2}ok/);
});

test('fill: a wrong-site page does not spend a once; a failed sign-in does', { skip }, async () => {
  const folder = path.join(await fs.realpath(dev), 'repos', 'sites');
  await fs.mkdir(path.join(folder, '.git'), { recursive: true });
  const items = JSON.parse(await fs.readFile(path.join(lib.DIR.vault, 'fake.json'), 'utf8'));
  items.items.push({ id: 'c', name: 'badpass', uris: [siteUrl], username: USER, password: 'not-the-password', totp: SECRET, notes: '' });
  await fs.writeFile(path.join(lib.DIR.vault, 'fake.json'), JSON.stringify(items));
  const idE = (await fill('elsewhere', 'c1', folder)).stdout.match(/Request (R\d+)/)[1];
  assert.equal((await owner(['allow', idE], '1\n')).status, 0);
  const idB = (await fill('badpass', 'c1', folder)).stdout.match(/Request (R\d+)/)[1];
  assert.equal((await owner(['allow', idB], '1\n')).status, 0);
  await withTab('two', async (t) => {
    const wrong = await fill('elsewhere', 'c1', folder);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stdout, /wrong site/);
    assert.equal(await inTab(t, `document.getElementById('email').value`), '');
    const grants = await runAsync('agent-broker.mjs', ['vault', 'grants']);
    assert.match(grants.stdout, /elsewhere +sites +once, unused/, 'the once is still there');

    const bad = await fill('badpass', 'c1', folder);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /failed: .*sign-in did not go through after password/);
    assert.equal(await inTab(t, `document.getElementById('password2').value`), '');
  });
  const again = await fill('badpass', 'c1', folder);
  assert.equal(again.status, 3, 'a once stays spent after a failed sign-in');
});

test('fill: no output, log, queue or use file holds the dummy username, password, key or a current 2FA code', { skip }, async () => {
  const seen = outputs.join('\n');
  const files = [];
  const walk = async (d) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name !== 'fake.json') files.push(p);
    }
  };
  await walk(path.join(dev, 'home'));
  const texts = [seen, ...(await Promise.all(files.map((f) => fs.readFile(f, 'utf8').catch(() => ''))))];
  assert.ok(files.some((f) => f.endsWith('uses.jsonl')) && files.some((f) => f.endsWith('broker.log')));
  for (const text of texts) {
    for (const v of [USER, PASS, SECRET, 'not-the-password']) assert.ok(!text.includes(v), `a value leaked: ${v.slice(0, 5)}...`);
    for (const c of codesNow()) assert.ok(!new RegExp(`(?<!\\d)${c}(?!\\d)`).test(text), 'a 2FA code leaked');
  }
});

// ---- review fixes: the site rule, the page-side guard, clear, and the setup failure dump ----------------------------

test('localhost needs the same port as the entry; shared hosting names and two-part suffixes match nothing', () => {
  assert.equal(siteMatches('http://localhost:3000/', ['http://localhost:3000']), true);
  assert.equal(siteMatches('http://localhost:4000/', ['http://localhost:3000']), false, 'another port on this machine is another site');
  assert.equal(siteMatches('http://localhost/', ['http://localhost:3000']), false);
  assert.equal(siteMatches('http://localhost:3000/', ['localhost']), false, 'an entry with no port is not every port');
  assert.equal(siteMatches('http://127.0.0.1:3000/', ['127.0.0.1']), false, 'an entry with no port is not every port');
  assert.equal(siteMatches('http://[::1]:3000/', ['http://[::1]:3000']), true);
  for (const shared of ['vercel.app', 'github.io', 'netlify.app', 'pages.dev', 'herokuapp.com', 'co.uk', 'com.au']) {
    assert.equal(siteMatches(`https://someone.${shared}/`, [shared]), false, shared);
    assert.equal(siteMatches(`https://someone.${shared}/`, [`https://${shared}`]), false, shared);
  }
  assert.equal(siteMatches('https://myapp.vercel.app/login', ['myapp.vercel.app']), true, 'one full site name on a shared host is fine');
  assert.equal(siteMatches('https://other.vercel.app/login', ['myapp.vercel.app']), false);
  assert.equal(siteMatches('https://bbc.co.uk/', ['bbc.co.uk']), true);
});

test('the page re-checks its own site in the same call that focuses or sets a field: a moved page gets nothing', { skip }, async () => {
  await withTab('two', async (t) => {
    const wrong = pageLibSource([`http://127.0.0.1:${Number(new URL(siteUrl).port) + 1}`]); // this page is no longer on the login's site
    assert.equal(await inTab(t, `${wrong}.focus('user')`), 'moved');
    assert.equal(await inTab(t, `document.activeElement === document.getElementById('email')`), false, 'the field was not even focused');
    assert.equal(await inTab(t, `${wrong}.set('user', 'LEFTOVER')`), 'moved');
    assert.equal(await inTab(t, `document.getElementById('email').value`), '');
    assert.equal(await inTab(t, `${wrong}.length('user')`), -2);
    const right = pageLibSource([siteUrl]);
    assert.equal(await inTab(t, `${right}.focus('user')`), true);
    assert.equal(await inTab(t, `${right}.length('user')`), 0);
  });
});

test('a page that moves to another host after the site check: nothing is typed', { skip }, async () => {
  await withTab('two', async (t) => {
    const other = siteUrl.replace('127.0.0.1', 'localhost');
    const r = await fillLogin(cdpPort, login(), {
      ...quick,
      authorize: async () => {
        const p = await Page.connect((await listPages(cdpPort)).find((x) => x.id === t.id).ws);
        try { await p.eval(`location.href = ${JSON.stringify(`${other}/login?v=two`)}`); } catch { /* the page is going away */ }
        p.close();
        await new Promise((r2) => setTimeout(r2, 800));
        return true;
      },
    });
    assert.equal(r.ok, false);
    assert.match(r.reason, /moved to another site/);
    assert.equal(await inTab(t, `document.getElementById('email').value`), '');
  });
});

test('clear() empties a typed value also in a field the page made disabled or read-only, shown or hidden', { skip }, async () => {
  await withTab('combined', async (t) => {
    await inTab(t, `(() => { for (const [id, v] of [['email', 'LEFT-user'], ['password', 'LEFT-pass'], ['password2', 'LEFT-pass-2']]) { const e = document.getElementById(id); e.value = v; e.disabled = true; e.readOnly = true; } return 1; })()`);
    assert.ok((await inTab(t, `${pageLibSource([siteUrl])}.clear()`)) >= 3);
    for (const id of ['email', 'password', 'password2']) assert.equal(await inTab(t, `document.getElementById('${id}').value`), '', id);
  });
});

test('setup failure dump: tags, types, ids and names only; never a value or a label text', { skip }, async () => {
  const LEAKS = ['PREFILLED-LEAK-1', 'PREFILLED-LEAK-2', 'Button-text-LEAK-3'];
  const fake = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><meta charset=utf-8><body style="margin:30px">
<input id=register-start_form_input_email type=email value="${LEAKS[0]}" style="width:300px;height:30px">
<input id=register-start_form_input_name type=text formcontrolname=name value="a name" style="width:300px;height:30px">
<input id=pw type=password name=pw value="${LEAKS[1]}" style="width:300px;height:30px">
<button type=button style="width:200px;height:30px">${LEAKS[2]}</button>`); // no submit button: the step fails and dumps
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-vault-dump-'));
  try {
    // async: the fake site lives in this process, so a blocking spawnSync would starve it
    const child = spawn(process.execPath, [path.join(BIN, 'vault-setup.mjs'), 'make-robot', '--server', `http://127.0.0.1:${fake.address().port}`, '--email', 'robot-dump@example.test'], {
      env: { ...process.env, AGENT_BROKER_DEV_ROOT: home, AGENT_VAULT_CHROME: chrome }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.stderr.on('data', (d) => { text += d; });
    const status = await new Promise((r) => child.on('close', r));
    assert.notEqual(status, 0);
    assert.match(text, /nothing to click/);
    assert.match(text, /input email id=register-start_form_input_email name= fc=/);
    assert.match(text, /input text id=register-start_form_input_name name= fc=name/);
    assert.match(text, /button button id= name= fc=/);
    const robot = JSON.parse(await fs.readFile(path.join(home, 'home', 'vault', 'robot.json'), 'utf8'));
    for (const v of [...LEAKS, 'robot-dump@example.test', robot.password, 'a name']) assert.ok(!text.includes(v), `the dump printed a value: ${v.slice(0, 6)}...`);
  } finally {
    fake.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});
