// One-time codes (RFC 6238) from an authenticator key: a plain base32 key or an otpauth:// link, the two forms the
// Bitwarden "Authenticator key" field takes. Used by the fill engine; the key and the code never leave this process.
import { createHmac } from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const HASH = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' };

export class TotpError extends Error {}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  if (!clean || /[^A-Z2-7]/.test(clean)) throw new TotpError('the authenticator key is not base32');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** { secret: Buffer, period, digits, algorithm } from a base32 key or an otpauth://totp/... link. */
export function parseKey(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new TotpError('no authenticator key');
  if (/^steam:\/\//i.test(raw)) throw new TotpError('Steam codes are not supported');
  let secret = raw;
  let period = 30;
  let digits = 6;
  let algorithm = 'sha1';
  if (/^otpauth:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { throw new TotpError('the authenticator link is malformed'); }
    if (u.hostname.toLowerCase() !== 'totp') throw new TotpError('only time-based (totp) keys are supported');
    secret = u.searchParams.get('secret') ?? '';
    const p = Number(u.searchParams.get('period') ?? 30);
    const d = Number(u.searchParams.get('digits') ?? 6);
    const a = (u.searchParams.get('algorithm') ?? 'SHA1').toUpperCase();
    if (!Number.isInteger(p) || p < 1 || p > 300) throw new TotpError('the authenticator period is not usable');
    if (![6, 7, 8].includes(d)) throw new TotpError('the authenticator digit count is not usable');
    if (!HASH[a]) throw new TotpError('the authenticator algorithm is not supported');
    period = p;
    digits = d;
    algorithm = HASH[a];
  }
  return { secret: base32Decode(secret), period, digits, algorithm };
}

export function code(key, nowMs = Date.now()) {
  const { secret, period, digits, algorithm } = typeof key === 'string' ? parseKey(key) : key;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / period)));
  const h = createHmac(algorithm, secret).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}

/** Seconds the current code stays valid. */
export function secondsLeft(key, nowMs = Date.now()) {
  const { period } = typeof key === 'string' ? parseKey(key) : key;
  return period - (Math.floor(nowMs / 1000) % period);
}
