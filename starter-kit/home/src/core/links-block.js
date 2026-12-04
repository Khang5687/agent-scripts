/* ---------- the "Links:" block at the end of a task's notes (HTML in the board, text in the API) ----------
   Agents add lines through the task API: a line "Links:", then one link per line, last in the
   notes. Pure (no DOM), so the server-side tests can import it. */
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const toText = html =>
  String(html || '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, m => ENT[m]);

const OPEN = '<(?:p|div)(?:\\s[^>]*)?>';
// "Links:" alone on a line: after a paragraph/div start or a line break, before a break or the end.
const MARK = new RegExp(`(${OPEN}|<br\\s*\\/?>|^)\\s*Links:\\s*(?=<br\\s*\\/?>|<\\/p>|<\\/div>|$)`, 'gi');
const EMPTY_TAIL = new RegExp(`${OPEN}\\s*(?:<\\/p>|<\\/div>)?\\s*$`, 'i');

const memo = new Map();
/* {body, links}: the notes HTML without the block, and its lines (blank lines dropped). */
export function splitDesc(html) {
  const h = String(html || '');
  if (memo.has(h)) return memo.get(h);
  let last = null;
  for (const m of h.matchAll(MARK)) last = m;
  let out;
  if (!last) out = { body: h, links: [] };
  else {
    let body = h.slice(0, last.index);
    // Cut inside a paragraph (after a <br>): close it; drop a paragraph left empty.
    if (/^<br/i.test(last[1]) && body.search(/<p(?:\s[^>]*)?>(?![\s\S]*<\/p>)/i) >= 0) body += '</p>';
    body = body.replace(EMPTY_TAIL, '');
    const links = toText(h.slice(last.index + last[0].length))
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean);
    out = { body, links };
  }
  if (memo.size > 500) memo.clear();
  memo.set(h, out);
  return out;
}

/* The notes HTML with the block put back last, one link per line. */
export function joinDesc(body, links) {
  if (!links.length) return body;
  return `${body}<p>Links:<br>${links.map(escHtml).join('<br>')}</p>`;
}

export const linkCount = t => splitDesc(t.desc).links.length;
