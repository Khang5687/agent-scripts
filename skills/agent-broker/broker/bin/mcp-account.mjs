// agent-broker mcp, account servers: an MCP server that needs one of the owner's accounts (today cloudflare-api, key
// CLOUDFLARE_API_TOKEN) is turned on for a project only after the owner's yes. The yes is the same one agent-vault uses:
// one password, then the length menu (askLength in vault.mjs; the one copy of that question).
// Runs as _deployer, the owner of the stack tokens and of the grants (agents reach it through `agent-broker mcp-status` and
// `mcp-header`; the owner through `agent-broker-admin mcp-allow` / `mcp-revoke`). No value is ever printed here.
//
// Files (0600, in _deployer's private folders):
//   mcp/grants/M<n>.json   a yes: server + project (key, name, folder) + timed | always. A marker beside it, M<n>.ended,
//                          appears when the owner takes it back. `once` is not offered: a server connects again and again.
//   log/broker.log         every allow, revoke and header call (audit; names and results, no value)
// The token itself stays in the project's account stack (stack-secrets); the header command (agent-broker.mjs mcp-header)
// reads it at connect time and only while a live yes exists for that project.
import path from 'node:path';
import { DIR, UsageError, audit, effectiveStack, fail, loadStackSecrets, parseArgs, resolveProject } from './lib.mjs';
import { askLength, exists, fmtWhen, needTerminal, newRecord, out, prompter, readRecords } from './vault.mjs';
import { loadCatalog } from './mcp.mjs';
import fs from 'node:fs/promises';

const grantsDir = () => path.join(DIR.mcp, 'grants');
const asOwner = (raw) => (/^[A-Za-z0-9._-]{1,32}$/.test(raw ?? '') ? raw : 'owner');

/** The catalog record of an account server; a free server or an unknown name stops the call. */
export async function accountServer(name) {
  const catalog = await loadCatalog();
  if (!name || !Object.hasOwn(catalog, name)) fail(`unknown MCP server: ${name ?? '(missing)'} (catalog: ${Object.keys(catalog).join(', ')})`);
  if (catalog[name].account === 'none') fail(`${name} needs no account, so there is nothing to allow: an agent turns it on itself (agent-broker mcp add ${name})`);
  return catalog[name];
}

/**
 * { key, name, folder, stack } of the registered project the folder belongs to (the same key agent-vault uses), or a
 * UsageError. An account server needs a registered project: its stack is where the token lives.
 */
export async function mcpScope(cwd) {
  const P = await resolveProject(cwd, undefined, undefined, { registeredOnly: true });
  return { key: `project:${P.name}`, name: P.name, folder: P.project.paths[0] ?? P.root, stack: (await effectiveStack(P.project)) ?? null };
}

// ---- Grants ------------------------------------------------------------------------------------------------------

const allGrants = () => readRecords(grantsDir(), /^M\d+\.json$/);

async function grantState(g, now) {
  if (await exists(path.join(grantsDir(), `${g.id}.ended`))) return 'ended';
  if (g.until && Date.parse(g.until) <= now) return 'expired';
  return 'live';
}

/** The project's live yes for a server, or null. When several are live the one that lasts longest. */
export async function liveGrant(server, projectKey, now = Date.now()) {
  const live = [];
  for (const g of await allGrants()) if (g.server === server && g.project.key === projectKey && (await grantState(g, now)) === 'live') live.push(g);
  live.sort((a, b) => (b.until ? Date.parse(b.until) : Infinity) - (a.until ? Date.parse(a.until) : Infinity));
  return live[0] ?? null;
}

/** { state: live | expired | taken-back | none, text } for the list, from what the project has had. */
async function grantInfo(server, projectKey, now) {
  const live = await liveGrant(server, projectKey, now);
  if (live) return { state: 'live', text: live.until ? `until ${fmtWhen(live.until, new Date(now))}` : 'no end time' };
  const last = (await allGrants()).filter((g) => g.server === server && g.project.key === projectKey).at(-1);
  if (!last) return { state: 'none', text: 'no yes yet' };
  return (await grantState(last, now)) === 'ended' ? { state: 'taken-back', text: 'taken back' } : { state: 'expired', text: `ended ${fmtWhen(last.until, new Date(now))}` };
}

/**
 * What `agent-broker mcp add|list` needs to know about this folder, with no value in it:
 * { registered, why?, project, folder, stack, servers: { <name>: { key, hasKey, grant: { state, text } } } }.
 */
export async function mcpStatus(cwd, now = Date.now()) {
  let scope;
  try {
    scope = await mcpScope(cwd);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    return { registered: false, why: e.message, servers: {} };
  }
  const secrets = scope.stack ? await loadStackSecrets(scope.stack).catch(() => ({})) : {};
  const servers = {};
  for (const [name, s] of Object.entries(await loadCatalog())) {
    if (s.account === 'none') continue;
    servers[name] = { key: s.account, hasKey: s.account in secrets, grant: await grantInfo(name, scope.key, now) };
  }
  return { registered: true, project: scope.name, folder: scope.folder, stack: scope.stack, servers };
}

// ---- The owner's verbs: mcp-allow, mcp-revoke (run with sudo; a person at a terminal) ----------------------------------

/**
 * sudo agent-broker-admin mcp-allow <server> --for <project folder>
 * Asks for the account token first when the project's stack has none, then how long the yes lasts; saving the token in
 * this run is part of the same yes (one password; decision one-password-broker-too). `storeToken(stack, key, value)` is the
 * admin's own stack save (it also copies a shared stack to the other machine) and `assertLocalStack(stack)` its check that
 * this machine may change the stack (one that follows the Mac may not: asked before the token is typed). A `n` still keeps a
 * token typed in this run, as agent-vault add keeps a saved login, but writes no yes.
 */
export async function allowMcp(args, { storeToken, assertLocalStack }) {
  const { opts, positional } = parseArgs(args, { for: 'string', by: 'string' });
  if (positional.length !== 1 || opts.for === undefined) fail('usage: sudo agent-broker-admin mcp-allow <server> --for <project folder>   (the token, if the stack has none, and the length are asked, never typed on the command line)');
  const name = positional[0];
  const server = await accountServer(name);
  if (!(await fs.stat(opts.for).catch(() => null))?.isDirectory()) fail(`--for ${opts.for}: not a folder on this machine`);
  let scope;
  try {
    scope = await mcpScope(opts.for);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    fail(`${e.message} An account server needs the project's account stack: register the folder first (agent-broker init --stack <stack>, run in it).`);
  }
  if (!scope.stack) fail(`project ${scope.name} has no account stack, so there is nowhere to keep the ${server.account} token (agent-broker stacks lists the stacks; the owner's wizard changes a project's stack)`);
  needTerminal('sudo agent-broker-admin mcp-allow ...');
  const key = server.account;
  const hasToken = key in (await loadStackSecrets(scope.stack).catch(() => ({})));
  const by = asOwner(opts.by);
  const p = prompter();
  try {
    out(`  Project  ${scope.name}  (${scope.folder})`);
    out(`  Server   ${name}  (${key} in account stack ${scope.stack}${hasToken ? ', already stored' : ', none stored yet'})`);
    let token = '';
    if (!hasToken) {
      await assertLocalStack(scope.stack);
      token = (await p.ask(`Value for ${key} (hidden, paste then Enter): `, true)).trim();
      if (!token) fail(`the ${key} value is empty; nothing was changed`);
    }
    const yes = await askLength(p, { once: false });
    if (token) await storeToken(scope.stack, key, token);
    if (!yes) {
      await audit({ mcp: 'deny', server: name, project: scope.name, by, tokenSaved: Boolean(token) });
      out(`+ ${token ? `Saved ${key}. ` : ''}You said no: ${scope.name} has no yes for ${name}. The agent must ask again.`);
      return 0;
    }
    const now = new Date();
    const id = await newRecord(grantsDir(), 'M', { server: name, project: { key: scope.key, name: scope.name, folder: scope.folder }, kind: yes.kind, ...(yes.until && { until: yes.until }), createdAt: now.toISOString(), allowedBy: by, via: token ? 'token' : 'allow' });
    await audit({ mcp: 'allow', server: name, grant: id, project: scope.name, kind: yes.kind, until: yes.until, by, tokenSaved: Boolean(token) });
    const what = `${scope.name} may use ${name}`;
    out(`+ ${token ? `Saved ${key}. ` : ''}${yes.kind === 'always' ? `${what}. No end time.` : `${what} until ${fmtWhen(yes.until, now)}.`}`);
    out(`# The agent can now run: agent-broker mcp add ${name}`);
    out(`# Undo: sudo agent-broker-admin mcp-revoke ${name} --for ${scope.folder}`);
    return 0;
  } finally {
    p.close();
  }
}

/** sudo agent-broker-admin mcp-revoke <server>|all [--for <project folder>]: ends the live yeses that match, now. */
export async function revokeMcp(args) {
  const { opts, positional } = parseArgs(args, { for: 'string', by: 'string' });
  if (positional.length !== 1) fail('usage: sudo agent-broker-admin mcp-revoke <server>|all [--for <project folder>]');
  const what = positional[0] === 'all' ? null : (await accountServer(positional[0]), positional[0]);
  let key = null;
  if (opts.for !== undefined) {
    if (!(await fs.stat(opts.for).catch(() => null))?.isDirectory()) fail(`--for ${opts.for}: not a folder on this machine`);
    key = (await mcpScope(opts.for)).key;
  }
  const by = asOwner(opts.by);
  const now = Date.now();
  const done = [];
  for (const g of await allGrants()) {
    if ((what && g.server !== what) || (key && g.project.key !== key) || (await grantState(g, now)) !== 'live') continue;
    await fs.writeFile(path.join(grantsDir(), `${g.id}.ended`), `${JSON.stringify({ at: new Date(now).toISOString(), by })}\n`, { flag: 'a', mode: 0o600 });
    await audit({ mcp: 'revoke', server: g.server, grant: g.id, project: g.project.name, by });
    done.push(g);
  }
  if (!done.length) { out('Nothing to take back: no live yes matches.'); return 0; }
  for (const g of done) out(`+ Taken back: ${g.server} for ${g.project.name}. The header command refuses it from now on; the agent must ask again.`);
  return 0;
}
