/* Who is calling, and what may they do.
   - Board (phone / PC) arrives through Tailscale Serve on the unix socket: identity is the
     Tailscale-User-Login header, which must be in TB_ALLOWED_LOGINS. Acts as member `owner`.
   - Agents and a voice assistant call 127.0.0.1 with `Authorization: Bearer <token>`. Tokens are stored
     as sha256 hashes in tokens.json with a name (= the `by` on their writes) and scopes.
   - An app that acts for the owner (the Paseo Tasks plugin, token `paseo-tasks`) has a token from
     preset `owner-app`: its writes are the owner's (`by` = `owner`, the instant line fires). */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';

/* `projects` = edit a project's board name too; `names` = only its spoken name and aliases
   (a voice assistant renames by voice). */
export const ALL_SCOPES = ['read', 'add', 'update', 'comment', 'delete', 'projects', 'names', 'board'];
export const PRESETS = {
  owner: { scopes: ALL_SCOPES, readAddOnly: [] },
  agent: { scopes: ['read', 'add', 'update', 'comment', 'delete', 'projects', 'names'], readAddOnly: [] },
  voice: { scopes: ['read', 'add', 'update', 'comment', 'names'], readAddOnly: [] },
  'owner-app': { scopes: ['read', 'add', 'update', 'comment', 'delete'], readAddOnly: [], owner: true },
};

const sha = s => createHash('sha256').update(s).digest('hex');

export async function loadTokens(path) {
  try {
    const j = JSON.parse(await readFile(path, 'utf8'));
    return Array.isArray(j.tokens) ? j.tokens : [];
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

export async function addToken(path, name, preset) {
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(name)) throw new Error('token name: lowercase a-z0-9-, 2-32 chars');
  const p = PRESETS[preset];
  if (!p) throw new Error(`preset must be one of ${Object.keys(PRESETS).join(', ')}`);
  const tokens = (await loadTokens(path)).filter(t => t.name !== name);
  const raw = 'tb_' + randomBytes(24).toString('base64url');
  tokens.push({
    name,
    hash: sha(raw),
    scopes: p.scopes,
    readAddOnly: p.readAddOnly,
    ...(p.owner ? { owner: true } : {}),
    created: new Date().toISOString(),
  });
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify({ tokens }, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, path);
  return raw;
}

export function tokenCaller(tokens, header) {
  const m = /^Bearer\s+(\S+)$/i.exec(header || '');
  if (!m) return null;
  const h = Buffer.from(sha(m[1]), 'hex');
  for (const t of tokens) {
    const th = Buffer.from(String(t.hash || ''), 'hex');
    if (th.length === h.length && timingSafeEqual(th, h)) {
      const caller = { name: t.name, scopes: new Set(t.scopes || []), readAddOnly: new Set(t.readAddOnly || []) };
      return t.owner === true ? { ...caller, name: 'owner', owner: true, token: t.name } : caller;
    }
  }
  return null;
}

/* The board (Tailscale Serve login or the open local port). `owner` marks the owner's own writes:
   a token named "owner" is still a token. */
export function ownerCaller() {
  return { name: 'owner', owner: true, scopes: new Set(PRESETS.owner.scopes), readAddOnly: new Set() };
}

/* Throws 403 unless the caller may do `scope` on `projectId`. */
export function need(caller, scope, projectId) {
  if (!caller.scopes.has(scope)) throw Object.assign(new Error(`not allowed: ${scope}`), { status: 403 });
  if (projectId && caller.readAddOnly.has(projectId) && !['read', 'add', 'comment', 'names'].includes(scope)) {
    throw Object.assign(new Error(`not allowed: ${scope} on project ${projectId} (read and add only)`), { status: 403 });
  }
}
