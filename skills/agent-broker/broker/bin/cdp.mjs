// A small Chrome DevTools Protocol client for the vault: talks to a browser on 127.0.0.1 only, over Node's own
// WebSocket (no browser library to install). It evaluates page scripts, types text, presses keys and clicks.
// Nothing here logs what is typed; errors are fixed strings, never the page's or the browser's own text (those can
// quote a typed value).
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class CdpError extends Error {}

/** The open pages of the browser on `port`: [{ id, url, title, ws }]. Refuses a debugger address that is not that loopback port. */
export async function listPages(port) {
  let list;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('bad status');
    list = await res.json();
  } catch {
    throw new CdpError(`no browser answers on 127.0.0.1:${port}`);
  }
  const pages = [];
  for (const t of Array.isArray(list) ? list : []) {
    if (t?.type !== 'page' || typeof t.webSocketDebuggerUrl !== 'string') continue;
    let u;
    try { u = new URL(t.webSocketDebuggerUrl); } catch { continue; }
    if (u.protocol !== 'ws:' || !LOOPBACK.has(u.hostname) || Number(u.port) !== Number(port)) continue;
    pages.push({ id: String(t.id), url: String(t.url ?? ''), title: String(t.title ?? ''), ws: t.webSocketDebuggerUrl });
  }
  return pages;
}

export class Page {
  #ws;
  #id = 0;
  #pending = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      const p = m.id !== undefined ? this.#pending.get(m.id) : null;
      if (!p) return;
      this.#pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new CdpError('the browser refused a command'));
      else p.resolve(m.result ?? {});
    });
    const gone = () => {
      for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(new CdpError('the browser connection closed')); }
      this.#pending.clear();
    };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }

  static connect(wsUrl, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch { /* already gone */ } reject(new CdpError('cannot connect to the page')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new Page(ws)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new CdpError('cannot connect to the page')); }, { once: true });
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new CdpError('the browser did not answer')); }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try { this.#ws.send(JSON.stringify({ id, method, params })); } catch { clearTimeout(timer); this.#pending.delete(id); reject(new CdpError('the browser connection closed')); }
    });
  }

  /** Runs a JS expression in the page and returns its value (JSON-able). A page script error is a fixed message. */
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new CdpError('a page script failed');
    return r.result?.value;
  }

  insertText(text) { return this.send('Input.insertText', { text }); }

  async press(key) {
    const k = { Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 } }[key];
    if (!k) throw new CdpError(`unknown key ${key}`);
    await this.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...k });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
  }

  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  navigate(url) { return this.send('Page.navigate', { url }); }

  close() { try { this.#ws.close(); } catch { /* already closed */ } }
}
