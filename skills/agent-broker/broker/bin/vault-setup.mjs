#!/usr/bin/env node
// One-time agent-vault setup steps, run as _deployer by vault/setup.sh (never by agents). Each phase prints step names
// and ok/failed only: the robot's master password goes from a random generator into vault/robot.json (0600) and into
// the sign-up page, and nowhere else. Port of the Fretz scripts make_agent_account.py, make_fretz_org.py, confirm_ken.py,
// driving a headless Chrome over cdp.mjs instead of Playwright.
//   vault-setup.mjs status     --email KEN                       one JSON line: how far the robot got
//   vault-setup.mjs make-robot --server URL --email ROBOT        sign-up page (sign-ups must be on): makes the account
//   vault-setup.mjs make-org   --email KEN                       the robot makes the "Agents" org and invites Ken as Owner
//   vault-setup.mjs invite     --email KEN                       only the invite (org exists, Ken is not in it)
//   vault-setup.mjs confirm    --email KEN                       confirms Ken's membership (idempotent)
// UNVERIFIED against the live Vaultwarden web vault: the page steps follow the Fretz scripts (2026-11-30); on a failure
// the phase saves screenshots to ~/tmp/setup-shots/ and prints the labels (never values) of what is on the page.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Page, listPages } from './cdp.mjs';
import { DIR, UsageError, parseArgs } from './lib.mjs';
import { ORG_NAME, loadRobot, robotFile, setupProbe, withVault } from './vault-backend.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => process.stdout.write(`${line}\n`);
const stepFail = (msg) => { throw new UsageError(msg); };

// ---- A headless Chrome ---------------------------------------------------------------------------------------------

const CHROMES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
async function findChrome() {
  for (const c of [process.env.AGENT_VAULT_CHROME, ...CHROMES].filter(Boolean)) {
    if (await fs.access(c, fs.constants.X_OK).then(() => true, () => false)) return c;
  }
  return stepFail('no Chrome found (install google-chrome or chromium, or set AGENT_VAULT_CHROME)');
}

/** Runs fn(web) with a fresh headless Chrome and one page; always closes and removes its profile. */
async function withBrowser(fn) {
  await fs.mkdir(DIR.tmp, { recursive: true, mode: 0o700 });
  const profile = await fs.mkdtemp(path.join(DIR.tmp, 'setup-chrome-'));
  // --password-store=basic: without it Chrome may wait on the desktop keyring and never load the page (2026-12-22).
  const proc = spawn(await findChrome(), ['--headless=new', '--no-sandbox', '--disable-gpu', '--password-store=basic', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1300,1000', 'about:blank'], {
    stdio: 'ignore',
    env: { PATH: '/usr/bin:/bin', HOME: profile },
  });
  try {
    let port = 0;
    for (let i = 0; i < 200 && !port; i++) {
      port = Number((await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]) || 0;
      if (!port) await sleep(100);
    }
    if (!port) stepFail('Chrome did not start');
    const target = (await listPages(port))[0];
    const page = await Page.connect(target.ws);
    try {
      return await fn(new Web(page));
    } finally {
      page.close();
    }
  } finally {
    proc.kill('SIGKILL');
    await sleep(300);
    await fs.rm(profile, { recursive: true, force: true });
  }
}

// Page functions: shown() = visible; all take a CSS selector and an optional text pattern for buttons.
const FIND = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const textOf = (el) => (el.innerText || el.getAttribute('aria-label') || (el.tagName === 'INPUT' && /^(submit|button)$/.test(el.type) ? el.value : '') || '').trim();
  return {
    all: (sel, re) => [...document.querySelectorAll(sel)].filter((el) => shown(el) && (!re || new RegExp(re, 'i').test(textOf(el)))),
    textOf,
  };
})()`;

class Web {
  constructor(page) { this.page = page; this.shots = 0; }

  async goto(url) { await this.page.navigate(url); await sleep(800); }
  count(sel, re) { return this.page.eval(`${FIND}.all(${JSON.stringify(sel)}, ${JSON.stringify(re ?? null)}).length`); }
  href() { return this.page.eval('location.href'); }

  async waitFor(sel, { re, n = 1, ms = 30000, what } = {}) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if ((await this.count(sel, re).catch(() => 0)) >= n) return;
      await sleep(300);
    }
    return stepFail(`timed out waiting for ${what ?? sel}`);
  }

  async waitUrl(re, ms = 30000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const m = String(await this.href().catch(() => '')).match(re);
      if (m) return m;
      await sleep(300);
    }
    return stepFail(`timed out waiting for the page ${re}`);
  }

  /** Types `value` into the nth shown element matching `sel` (value goes to Chrome, never into a page script). */
  async type(sel, value, nth = 0) {
    const ok = await this.page.eval(`(() => { const el = ${FIND}.all(${JSON.stringify(sel)})[${nth}]; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.focus(); if (el.select) el.select(); return true; })()`);
    if (!ok) stepFail(`no field ${sel}`);
    await this.page.insertText(value);
    if ((await this.page.eval(`${FIND}.all(${JSON.stringify(sel)})[${nth}].value.length`)) === 0) stepFail(`the field ${sel} did not take the text`);
  }

  async click(sel, re, nth = 0) {
    const at = await this.page.eval(`(() => { const el = ${FIND}.all(${JSON.stringify(sel)}, ${JSON.stringify(re ?? null)})[${nth}]; if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    if (!at) stepFail(`nothing to click: ${sel}${re ? ` /${re}/` : ''}`);
    await this.page.click(at.x, at.y);
  }

  /** Failure help: a screenshot, and the labels (never values) of what is on the page. */
  async dump(tag) {
    const dir = path.join(DIR.tmp, 'setup-shots');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      const shot = await this.page.send('Page.captureScreenshot', { format: 'png' });
      await fs.writeFile(path.join(dir, `${tag}.png`), Buffer.from(shot.data, 'base64'), { mode: 0o600 });
      say(`  screenshot: ${path.join(dir, `${tag}.png`)} (the form fields show dots)`);
    } catch { /* no screenshot */ }
    // Only attributes: tag, type, id, name, formcontrolname. Never .value, never text (a field's text can be its value).
    const labels = await this.page.eval(`${FIND}.all('input, button, select').map((e) => [e.tagName.toLowerCase(), e.getAttribute('type') || '', 'id=' + (e.id || ''), 'name=' + (e.getAttribute('name') || ''), 'fc=' + (e.getAttribute('formcontrolname') || '')].join(' '))`).catch(() => []);
    say(`  page ${String(await this.href().catch(() => '?')).split('#')[1] ?? '?'}`);
    for (const l of labels.slice(0, 30)) say(`    ${l}`);
  }
}

// ---- Phases --------------------------------------------------------------------------------------------------------

async function status(email) {
  say(JSON.stringify(await setupProbe(email)));
}

async function makeRobot(server, email) {
  let robot;
  try {
    robot = JSON.parse(await fs.readFile(robotFile(), 'utf8'));
    say('robot file exists from an earlier run: reusing its password (the account was not made yet)');
  } catch {
    // The password is saved BEFORE the account exists, so a crash never leaves an account nobody can open.
    await fs.mkdir(DIR.vault, { recursive: true, mode: 0o700 });
    robot = { email, password: crypto.randomBytes(32).toString('base64url'), server };
    const fh = await fs.open(robotFile(), 'wx', 0o600);
    try { await fh.writeFile(`${JSON.stringify(robot)}\n`); } finally { await fh.close(); }
    say('robot file written (0600, owner _deployer), password never printed');
  }
  await withBrowser(async (web) => {
    try {
      say('sign-up page');
      await web.goto(`${robot.server}/#/signup`);
      await web.waitFor('#register-start_form_input_email', { what: 'the sign-up page' });
      await web.type('#register-start_form_input_email', robot.email);
      await web.type('#register-start_form_input_name', 'Agent vault robot');
      await web.click('button[type=submit]');
      say('master password page');
      await web.waitFor('input[type=password]', { n: 2, what: 'the two password fields' });
      await web.type('input[type=password]', robot.password, 0);
      await web.type('input[type=password]', robot.password, 1);
      await web.click('button', '^\\s*create account\\s*$');
      say('creating the account (the browser makes the keys, a few seconds)');
      await sleep(8000);
      const url = String(await web.href());
      if (/signup|finish-signup/.test(url)) stepFail(`still on the sign-up page (${url.split('#')[1]})`);
      say('ok: the robot account was made');
    } catch (e) {
      await web.dump('make-robot').catch(() => {});
      throw e;
    }
  });
}

async function webLogin(web, robot) {
  say('robot signs in on the web page');
  await web.goto(`${robot.server}/#/login`);
  await web.waitFor('input[type=email]', { what: 'the sign-in page' });
  await web.type('input[type=email]', robot.email);
  await web.click('button', '^\\s*continue\\s*$');
  await web.waitFor('#masterPassword', { what: 'the master password box' });
  await web.type('#masterPassword', robot.password);
  await web.click('button[type=submit]', 'log in');
  const end = Date.now() + 60000;
  while (Date.now() < end && /\/login/.test(String(await web.href()))) await sleep(500);
  if (/\/login/.test(String(await web.href()))) stepFail('the robot could not sign in on the web page');
  await sleep(3000);
}

async function invite(web, robot, org, ken) {
  say(`inviting ${ken} as Owner`);
  await web.goto(`${robot.server}/#/organizations/${org}/members`);
  await sleep(5000);
  await web.click('button', 'invite member');
  await web.waitFor('#emails', { what: 'the invite box' });
  await web.type('#emails', ken);
  await web.click("[role=dialog] input[id$='-search'], dialog input[id$='-search'], input[id$='-search']"); // the role picker
  await web.page.insertText('Owner');
  await sleep(300);
  await web.page.press('Enter');
  await sleep(300);
  await web.click('[role=dialog] button[type=submit], dialog button[type=submit], button[type=submit]', '^\\s*invite\\s*$');
  await sleep(5000);
}

async function makeOrg(ken) {
  const robot = await loadRobot();
  await withBrowser(async (web) => {
    try {
      await webLogin(web, robot);
      say(`making the "${ORG_NAME}" organization`);
      await web.goto(`${robot.server}/#/create-organization`);
      await web.waitFor('input[formcontrolname=name]', { what: 'the new organization page' });
      await web.type('input[formcontrolname=name]', ORG_NAME);
      await web.type('input[formcontrolname=billingEmail]', robot.email);
      await web.click('button[type=submit]', 'submit');
      const org = (await web.waitUrl(/\/organizations\/([0-9a-f-]{36})/, 60000))[1];
      say(`ok: organization ${ORG_NAME} ${org}`);
      await invite(web, robot, org, ken);
    } catch (e) {
      await web.dump('make-org').catch(() => {});
      throw e;
    }
  });
}

async function inviteOnly(ken) {
  const robot = await loadRobot();
  const { orgId } = await setupProbe(ken);
  if (!orgId) stepFail(`the robot does not see exactly one ${ORG_NAME} organization`);
  await withBrowser(async (web) => {
    try {
      await webLogin(web, robot);
      await invite(web, robot, orgId, ken);
    } catch (e) {
      await web.dump('invite').catch(() => {});
      throw e;
    }
  });
}

async function confirm(ken) {
  const result = await withVault((v) => v.confirmOwner(ken));
  if (result === 'missing') stepFail(`${ken} is not a member of ${ORG_NAME} yet (run the setup again, it will invite)`);
  if (result === 'invited') stepFail(`${ken} has not accepted the invite yet: open the Bitwarden app once, then run the setup again`);
  say(`ok: ${ken} is ${result === 'confirmed' ? 'now confirmed as Owner' : 'already confirmed'} in ${ORG_NAME}`);
}

async function main() {
  const [phase, ...rest] = process.argv.slice(2);
  const { opts } = parseArgs(rest, { email: 'string', server: 'string' });
  if (!opts.email || !/^[^\s@]+@[^\s@]+$/.test(opts.email)) stepFail('--email is needed');
  switch (phase) {
    case 'status': return status(opts.email);
    case 'make-robot':
      // https only; a plain-http address on this machine only in the tests (AGENT_BROKER_DEV_ROOT)
      if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(opts.server ?? '') && !(process.env.AGENT_BROKER_DEV_ROOT && /^http:\/\/127\.0\.0\.1:\d+$/.test(opts.server ?? ''))) stepFail('--server https://host[:port] is needed');
      return makeRobot(opts.server, opts.email);
    case 'make-org': return makeOrg(opts.email);
    case 'invite': return inviteOnly(opts.email);
    case 'confirm': return confirm(opts.email);
    default: return stepFail('usage: vault-setup.mjs status|make-robot|make-org|invite|confirm (run by vault/setup.sh)');
  }
}

main().then(() => process.exit(0), (e) => {
  process.stderr.write(`vault-setup: ${e instanceof UsageError ? e.message : 'unexpected error'}\n`);
  process.exit(e instanceof UsageError ? 2 : 1);
});
