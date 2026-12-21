// The fill engine: types a login into the sign-in page of a browser on 127.0.0.1:<port>. Port of Fretz autofill.py
// (fretz-hq/scripts/omen/vault/), with 1Password's three rules: fill only when the page host matches the login's site,
// submit at once, clear the fields when sign-in fails. 2 tries per field at most (a wrong password must not lock an
// account). The result is { ok, step, reason, path }: never a value, a screenshot, a trace or page HTML. Page errors are
// fixed strings (cdp.mjs), so a library message cannot quote what was typed.
import { CdpError, Page, listPages } from './cdp.mjs';
import { code as totpCode, parseKey, secondsLeft } from './totp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Which pages a login may be typed into ---------------------------------------------------------------------

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Names that are shared by many unrelated owners (hosting platforms, two-part country suffixes). A login for one of
 * them would match every stranger's site on it, so such an entry matches nothing and `add` refuses it. A fixed, small
 * list on purpose: anything missing here is still caught by the "needs a dot" rule for plain top-level names.
 */
export const PUBLIC_SUFFIXES = [
  'vercel.app', 'github.io', 'netlify.app', 'pages.dev', 'herokuapp.com', 'workers.dev', 'web.app', 'firebaseapp.com',
  'appspot.com', 'azurewebsites.net', 'onrender.com', 'fly.dev', 'surge.sh', 'glitch.me', 'ngrok.io', 'ngrok-free.app',
  'trycloudflare.com', 'amazonaws.com', 'cloudfront.net', 'blogspot.com', 'repl.co', 'replit.app', 'gitlab.io', 'codeberg.page',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.kr', 'co.in', 'com.br',
  'com.vn', 'com.cn', 'com.sg', 'com.hk', 'com.tw', 'com.mx', 'co.za',
];

/**
 * The host and, for this machine's own names, the port of a login's website entry ("github.com",
 * "https://github.com/login", "http://localhost:8080"), or null when the entry can match nothing.
 * Page-side code too (its source is copied into the page): it may use only LOCAL and PUBLIC_SUFFIXES.
 */
function siteHost(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const scheme = text.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme && !/^https?$/i.test(scheme[1])) return null; // androidapp:// and the like
  let u;
  try { u = new URL(scheme ? text : `https://${text}`); } catch { return null; }
  const h = u.hostname.toLowerCase();
  // A bare word such as "com" would match a whole top-level domain.
  if (!h || !(h.includes('.') || LOCAL.has(h) || h.startsWith('['))) return null;
  if (PUBLIC_SUFFIXES.includes(h)) return null;
  return { host: h, port: LOCAL.has(h) ? u.port : '' };
}

/** Is this website entry one `add` may save? (false: no usable host, or a name shared by many owners) */
export function siteEntryUsable(raw) {
  return siteHost(raw) !== null;
}

/**
 * May the login (website entries `uris`) be typed into the page at `pageUrl`? The page must be https (http only for
 * this machine's own names), its host the entry's host or a subdomain of it, and for localhost the port the entry's.
 * Page-side code too: it may use only LOCAL, PUBLIC_SUFFIXES and siteHost.
 */
export function siteMatches(pageUrl, uris) {
  let u;
  try { u = new URL(pageUrl); } catch { return false; }
  const local = LOCAL.has(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) return false;
  const host = u.hostname.toLowerCase();
  return (uris ?? []).some((raw) => {
    const e = siteHost(raw);
    return e !== null && (host === e.host || host.endsWith(`.${e.host}`)) && (!local || u.port === e.port);
  });
}

/** The site rule as page-side source, bound to this login's entries. */
const ruleSource = (uris) => `const LOCAL = new Set(${JSON.stringify([...LOCAL])}); const PUBLIC_SUFFIXES = ${JSON.stringify(PUBLIC_SUFFIXES)};
${siteHost.toString()}
${siteMatches.toString()}
const URIS = ${JSON.stringify(uris ?? [])};`;

// ---- Page side ---------------------------------------------------------------------------------------------------

/**
 * Runs inside the page (its source is sent as text, so it may use nothing from this module). Returns the helpers the
 * engine calls: probe() what is visible, focus(kind), clear(), submit(kind). The field selectors are Fretz's, plus
 * the common ones.
 */
function pageLib() {
  const SEL = {
    user: '#ap_email, #ap_email_login, input[name=email]:not([type=hidden]), #login_id, #account_email, #username, '
      + "input[name='login[username]'], input[type=email], input[autocomplete=username], input[name=username i], input[name=login], "
      + 'input[name=user], #user, #login_field, '
      + '#Ecom_User_ID, input[name=Ecom_User_ID]', // NetIQ Access Manager (RMIT myApps)
    pass: "#ap_password, #password, #account_password, #login, input[name='login[password]'], input[type=password]",
    otp: '#auth-mfa-otpcode, input[name=otpCode], #mfa_totp, #account_tfa_code, input[name=tfa_code], '
      + '#idTxtBx_SAOTCC_OTC, input[name=otc], ' // Microsoft (login.microsoftonline.com) authenticator-app code
      + 'input[autocomplete=one-time-code], input[name*=otp i], input[name*=totp i], input[id*=otp i]',
    submit: '#signInSubmit, #continue, #auth-signin-button, #nextbtn, #idSubmit_SAOTCC_Continue, #idSIButton9, button.action-login, '
      + 'button[type=submit], input[type=submit]',
  };
  // Microsoft: the account asks for an Authenticator push first; these lead to "Use a verification code" instead.
  const OTHER_WAY = ['[data-value="PhoneAppOTP"]', '#signInAnotherWay'];
  const OTHER_WORDS = /^(use a verification code( from my mobile app)?|sign in another way|other ways to sign in|i can'?t use my microsoft authenticator app right now)$/i;
  // Boxes a sign-in page uses to say why it refused (NetIQ's yellow box, Microsoft's #passwordError, ...).
  const NOTICE = '[role=alert], [aria-live=assertive], [aria-live=polite], .alert, .error, .errors, .warning, .notice, '
    + '.notification, .message, .messages, .invalid-feedback, .help-block, [class*=error i], [class*=alert i], '
    + '[class*=warn i], [id*=error i], [id*=alert i], [id*=message i]';
  const center = (el) => {
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };
  const TEXT_TYPES = new Set(['', 'text', 'email', 'tel', 'search', 'url', 'number', 'password']);
  const shown = (el) => {
    try {
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 10) return false;
      if (r.left + window.scrollX < 0 || r.top + window.scrollY < 0) return false; // parked off screen
      return true;
    } catch { return false; }
  };
  const usable = (el) => !el.disabled && !el.readOnly && el.type !== 'hidden' && TEXT_TYPES.has(el.type) && shown(el);
  const pick = (kind) => {
    const list = document.querySelectorAll(SEL[kind]);
    for (let i = 0; i < Math.min(list.length, 8); i++) {
      if (usable(list[i])) return list[i];
    }
    return kind === 'user' ? userNextToPassword() : null;
  };
  // A sign-in form whose username box has a name no list knows (2026-12-21: NetIQ's Ecom_User_ID stayed empty and
  // only the password went in): the last shown text box before the shown password box in the same form.
  const userNextToPassword = () => {
    const pass = pick('pass');
    if (!pass || !pass.form) return null;
    let found = null;
    for (const el of pass.form.querySelectorAll('input')) {
      if (el === pass) break;
      if (['', 'text', 'email', 'tel'].includes(el.type) && usable(el)) found = el;
    }
    return found;
  };
  const pickButton = (el) => {
    const scopes = [];
    if (el && el.form) scopes.push(el.form);
    scopes.push(document);
    for (const scope of scopes) {
      const list = scope.querySelectorAll(SEL.submit);
      for (let i = 0; i < Math.min(list.length, 8); i++) {
        const b = list[i];
        if (!b.disabled && shown(b)) return b;
      }
    }
    return null;
  };
  const state = (el) => (el ? { empty: !el.value } : null);
  const visibleText = () => ((document.body && document.body.innerText) || '').slice(0, 30000);
  const blocker = () => {
    const t = visibleText();
    if (/captcha|i'?m not a robot|verify (that )?you('| a)re (a )?human|prove you('| a)re (a )?human|security check/i.test(t)) return 'captcha';
    for (const f of document.querySelectorAll('iframe')) {
      const src = (f.getAttribute('src') || '').toLowerCase();
      if (/recaptcha|hcaptcha|turnstile|challenges\.cloudflare/.test(src)) {
        const r = f.getBoundingClientRect();
        if (r.width >= 200 && r.height >= 100 && shown(f)) return 'captcha';
      }
    }
    if (/approve (this |the )?(sign[- ]?in|login|request)|check your phone|on your (phone|mobile)\b.*\b(approve|tap)|push notification|open your authenticator app/i.test(t)) return 'phone approval';
    if (/text message|\bsms\b|(sent|texted) (you )?(a )?(code|text)|code (was )?(sent|texted) to/i.test(t)) return 'SMS code';
    return null;
  };
  // The visible text of those boxes (innerText: never a field's value), at most 4, each at most 200 characters.
  const notices = () => {
    const got = [];
    const list = document.querySelectorAll(NOTICE);
    for (let i = 0; i < Math.min(list.length, 80) && got.length < 4; i++) {
      const el = list[i];
      if (el.querySelector('input, select, textarea') || !shown(el)) continue; // a box around the fields, or hidden
      const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (t.length < 3 || t.length > 200 || got.some((g) => g.includes(t))) continue;
      for (let j = got.length - 1; j >= 0; j--) if (t.includes(got[j])) got.splice(j, 1); // keep the outer box's text once
      got.push(t);
    }
    return got;
  };
  const setNative = (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  return {
    probe: () => ({ href: location.href, user: state(pick('user')), pass: state(pick('pass')), otp: state(pick('otp')), blocker: blocker(), notices: notices() }),
    // focus, length and set re-check the page's site in the same call, so a page that moved to another host after
    // the last check gets nothing: 'moved' (focus, set) or -2 (length). The engine then stops and types nothing more.
    focus: (kind) => {
      if (!siteMatches(location.href, URIS)) return 'moved';
      const el = pick(kind);
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (el.select) el.select();
      return true;
    },
    length: (kind) => { if (!siteMatches(location.href, URIS)) return -2; const el = pick(kind); return el ? el.value.length : -1; },
    set: (kind, value) => { if (!siteMatches(location.href, URIS)) return 'moved'; const el = pick(kind); if (!el) return false; setNative(el, value); return true; },
    clear: () => {
      let n = 0;
      for (const kind of ['user', 'pass', 'otp']) { // shown or not: a field the page hid after the submit still holds the value
        const list = document.querySelectorAll(SEL[kind]);
        for (let i = 0; i < Math.min(list.length, 8); i++) {
          const el = list[i];
          if (el.value && TEXT_TYPES.has(el.type)) { setNative(el, ''); n++; } // disabled or read-only too: the page may have locked it
        }
      }
      return n;
    },
    button: (kind) => {
      const b = pickButton(pick(kind));
      return b ? center(b) : null;
    },
    // Where to click to get a code box instead of a phone push (Microsoft), or null. Clicks only on the login's site.
    otherWay: () => {
      if (!siteMatches(location.href, URIS)) return null;
      for (const sel of OTHER_WAY) {
        const el = document.querySelector(sel);
        if (el && shown(el)) return center(el);
      }
      const list = document.querySelectorAll('a, button, [role=button], [role=link]');
      for (let i = 0; i < Math.min(list.length, 200); i++) {
        if (OTHER_WORDS.test((list[i].innerText || '').trim()) && shown(list[i])) return center(list[i]);
      }
      return null;
    },
    // Microsoft's "Stay signed in?" page: where its Yes button is, or null.
    staySignedIn: () => {
      if (!siteMatches(location.href, URIS) || !/stay signed in\?/i.test(visibleText())) return null;
      for (const sel of ['#idSIButton9', 'button[data-testid=primaryButton]']) {
        const el = document.querySelector(sel);
        if (el && !el.disabled && shown(el)) return center(el);
      }
      return null;
    },
  };
}
/** The page-side helpers for a login with these website entries, as source for Runtime.evaluate. */
export const pageLibSource = (uris) => `(() => { ${ruleSource(uris)}\nreturn (${pageLib.toString()})(); })()`;

// ---- The engine --------------------------------------------------------------------------------------------------

const urlPath = (href) => { try { return new URL(href).pathname.slice(0, 80); } catch { return '?'; } };

/**
 * login = { username, password, totp, uris: [website entries] }.
 * Returns { ok, step, reason?, path? } where step is the last step reached ("username", "password", "2FA code", ...).
 * opts: timeoutMs (whole fill), settleMs (how long a typed field may stay as it is before sign-in counts as failed),
 * pollMs, scrub (text -> text, applied to the page path and the step), authorize (async () => boolean: called once the
 * page is known to match the site and before anything is typed; false = stop, result has denied: true).
 */
export async function fillLogin(port, login, opts = {}) {
  const { timeoutMs = 60000, settleMs = 12000, pollMs = 400, scrub = (t) => t, authorize } = opts;
  const uris = login.uris ?? [];
  const LIB = pageLibSource(uris);
  const call = (expr) => `${LIB}.${expr}`;
  let pages;
  try {
    pages = await listPages(port);
  } catch (e) {
    return { ok: false, step: 'start', reason: e.message };
  }
  if (!pages.length) return { ok: false, step: 'start', reason: 'no page is open in that browser' };
  const target = pages.find((p) => siteMatches(p.url, uris));
  if (!target) {
    let host = '?';
    try { host = new URL(pages[0].url).hostname || '?'; } catch { /* keep ? */ }
    return { ok: false, step: 'start', reason: `wrong site: the open page is on ${scrub(host)}, not the site of this login; nothing typed` };
  }

  const tries = { user: 0, pass: 0, otp: 0, other: 0, stay: 0 };
  const typed = new Set();
  let step = 'start';
  let lastSubmit = 0;
  let quiet = 0;
  let blockedFor = 0;
  let transient = 0;
  let href = target.url;
  let page;
  const result = (ok, reason) => ({ ok, step, ...(reason && { reason }), path: scrub(urlPath(href)) });
  // What the page's notice boxes said after something was typed (only boxes that were not there before typing): a
  // page may show "Your password has expired." for a second and then the plain form again, so the last one is kept.
  let baseline = null;
  let notice = null;
  const codes = new Set(); // 2FA codes typed: hidden from the notice like the login's own values
  const hide = (text) => {
    let t = scrub(text);
    for (const v of [login.username, login.password, login.totp, ...codes]) {
      if (typeof v === 'string' && v.length >= 3) t = t.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[secret]');
    }
    return t;
  };
  const fail = async (reason) => {
    if (typed.size) await page.eval(call('clear()')).catch(() => {}); // rule 3: leave no typed value behind
    return result(false, notice ? `${reason}; the page said: "${hide(notice)}"` : reason);
  };

  try {
    page = await Page.connect(target.ws);
  } catch (e) {
    return { ok: false, step: 'start', reason: e.message };
  }
  // The caller's yes is spent here: the page is the right site, and nothing has been typed yet.
  if (authorize && !(await authorize())) {
    page.close();
    return { ok: false, step: 'start', denied: true, reason: 'the yes is no longer there' };
  }
  // Every value is typed only after the page itself said, in the same call that focuses the field, that it is still on
  // the login's site; a page that moved gets nothing (MOVED stops the fill).
  const MOVED = Symbol('moved');
  const type = async (kind, value) => {
    const focused = await page.eval(call(`focus(${JSON.stringify(kind)})`));
    if (focused === 'moved') throw MOVED;
    if (!focused) return false;
    await page.insertText(value);
    const len = await page.eval(call(`length(${JSON.stringify(kind)})`));
    if (len === -2) throw MOVED;
    if (len === 0 && (await page.eval(call(`set(${JSON.stringify(kind)}, ${JSON.stringify(value)})`))) === 'moved') throw MOVED; // a field that ignores typing events
    return true;
  };
  /** Clicks a page step (no value typed) found by the page-side helper `fn`; false when the page has none. */
  const clickStep = async (fn, name) => {
    const at = await page.eval(call(`${fn}()`));
    if (!at) return false;
    step = name;
    await page.click(at.x, at.y);
    lastSubmit = Date.now();
    quiet = 0;
    blockedFor = 0;
    await sleep(500);
    return true;
  };
  const submit = async (kind) => {
    const at = await page.eval(call(`button(${JSON.stringify(kind)})`));
    if (at) await page.click(at.x, at.y);
    else await page.press('Enter');
    lastSubmit = Date.now();
    await sleep(250);
  };

  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  try {
    while (Date.now() < deadline) {
      await sleep(pollMs);
      let s;
      try {
        s = await page.eval(call('probe()'));
        transient = 0;
      } catch (e) {
        if (!(e instanceof CdpError) || ++transient > 25) return await fail('the page stopped answering');
        continue; // the page is navigating
      }
      href = s.href;
      if (baseline === null) baseline = new Set(s.notices);
      else if (typed.size) {
        const fresh = s.notices.filter((t) => !baseline.has(t));
        if (fresh.length) notice = fresh.join(' / ').slice(0, 240);
      }
      if (!siteMatches(href, uris)) {
        // After the password went in, a sign-in that lands on another site (single sign-on) has done its job.
        if (typed.has('password')) return result(true);
        return await fail('the page moved to another site before sign-in; nothing more typed');
      }

      const both = s.user?.empty && s.pass?.empty && tries.user < 2 && tries.pass < 2;
      if (s.otp?.empty && tries.otp < 2) {
        if (!login.totp) return await fail('the site asks for a 2FA code, but this login has no authenticator key (SMS, phone or e-mail 2FA)');
        let key;
        try { key = parseKey(login.totp); } catch (e) { return await fail(e.message); }
        if (secondsLeft(key) < 3) await sleep((secondsLeft(key) + 1) * 1000); // do not type a code that dies mid-submit
        tries.otp++;
        step = '2FA code';
        const otp = totpCode(key);
        codes.add(otp);
        if (!(await type('otp', otp))) continue;
        typed.add('otp');
        await submit('otp');
        continue;
      }
      if (both) {
        // One combined form: both boxes, one submit (separate submits would send an empty password).
        tries.user++;
        tries.pass++;
        step = 'username and password';
        if (!(await type('user', login.username ?? '')) || !(await type('pass', login.password ?? ''))) continue;
        typed.add('user');
        typed.add('password');
        await submit('pass');
        continue;
      }
      if (s.user?.empty && tries.user < 2) {
        tries.user++;
        step = 'username';
        if (!(await type('user', login.username ?? ''))) continue;
        typed.add('user');
        await submit('user');
        continue;
      }
      if (s.pass?.empty && tries.pass < 2) {
        tries.pass++;
        step = 'password';
        if (!(await type('pass', login.password ?? ''))) continue;
        typed.add('password');
        await submit('pass');
        continue;
      }

      // Nothing to type this round.
      const fields = [s.user, s.pass, s.otp].filter(Boolean);
      if (!fields.length) {
        if (typed.has('password')) {
          // A phone push the login can skip (it has an authenticator key), then Microsoft's "Stay signed in?" (Yes).
          if (login.totp && tries.other < 3 && (await clickStep('otherWay', 'other way to sign in'))) { tries.other++; continue; }
          if (tries.stay < 2 && (await clickStep('staySignedIn', 'stay signed in'))) { tries.stay++; continue; }
        }
        if (s.blocker) {
          if (++blockedFor >= 2) return await fail(`stopped at ${s.blocker}: a person must finish this step`);
        } else blockedFor = 0;
        if (!typed.size) {
          if (Date.now() - started > 10000) return await fail('no sign-in form on this page (already signed in?)');
          continue;
        }
        if (!s.blocker && ++quiet >= 3) {
          return typed.has('password') ? result(true) : await fail(`the site asked for something else after ${step} (e-mail link, passkey or approval)`);
        }
        continue;
      }
      quiet = 0;
      if (fields.every((f) => f.empty)) return await fail(`sign-in failed: the page asked for it again after ${step}`);
      if (Date.now() - lastSubmit > settleMs) return await fail(`sign-in did not go through after ${step}`);
    }
    return await fail(`timed out after ${step}`);
  } catch (e) {
    if (typeof e === 'symbol') return await fail('the page moved to another site while typing; nothing more typed');
    return await fail(e instanceof CdpError ? e.message : 'the fill stopped on an unexpected error');
  } finally {
    page.close();
  }
}
