// agent-broker mcp: one catalog of MCP servers (mcp-catalog.json); each project turns on only the ones it needs.
//   mcp list          every catalog server, and whether this project folder has it on
//   mcp add <name>    writes the server into the project's root .mcp.json (OMP and Claude Code both read that file)
//   mcp rm <name>     removes that one entry
// Free servers (account: none) an agent turns on by itself. A server that needs an account (cloudflare-api) is written only
// while the owner's yes is live for this project: with no yes, `add` changes nothing, prints the one command the owner runs
// (sudo agent-broker-admin mcp-allow <name> --for <folder>: token if needed, then how long) and exits 3. The entry never holds
// the token: its header is a broker command that OMP / Claude Code run when they connect (agent-broker.mjs mcp-header).
// Runs as the CALLER, like write-block.mjs: the _deployer user cannot write in the owner's folders. What only _deployer can
// read (is this folder a registered project, does its stack hold the token, is there a yes) comes from `agent-broker mcp-status`
// (mcp-account.mjs), no value in it. The wrapper /usr/local/bin/agent-broker runs this file; `agent-broker.mjs mcp ...` calls the
// same code with the status read in-process (tests, and a dev root).
// Entries the broker did not write stay as they are: the file is read, one key of `mcpServers` changes, and it is
// written back; an entry that differs from what the broker would write is never overwritten by `add`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { UsageError, fail, gitRoot } from './lib.mjs';

const FILE = '.mcp.json';
export const WAITING = 3; // exit code: no yes yet (the same code agent-vault uses)
export const BROKER_BIN = '/usr/local/bin/agent-broker';

export async function loadCatalog() {
  const { servers } = JSON.parse(await fs.readFile(path.join(import.meta.dirname, 'mcp-catalog.json'), 'utf8'));
  return servers;
}

/**
 * The entry written into .mcp.json for a catalog server. A free server is its catalog config. An account server gets its
 * Authorization header at connect time from a broker command, in the two forms the two clients read:
 *   headers.<Name>   "!<command>"   OMP runs it (10 s) and uses its trimmed stdout as the header value ("Bearer <token>")
 *   headersHelper    "<command> --json"   Claude Code runs it and merges its JSON stdout over `headers` (so it wins there)
 * Each client ignores the field it does not know. The command prints nothing without a live yes for the project.
 */
export function entryFor(name, server) {
  if (server.account === 'none') return server.config;
  const command = `${BROKER_BIN} mcp-header ${name}`;
  return { ...server.config, headers: { [server.header.name]: `!${command}` }, headersHelper: `${command} --json` };
}

/** The project's .mcp.json as an object, or null when the file is missing. A file that is not JSON stops the call. */
async function readConfig(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return fail(`${file} is not valid JSON (${e.message}); fix it by hand, nothing was changed`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(`${file} is not a JSON object; fix it by hand, nothing was changed`);
  if (data.mcpServers !== undefined && (typeof data.mcpServers !== 'object' || data.mcpServers === null || Array.isArray(data.mcpServers))) {
    fail(`${file}: "mcpServers" is not an object; fix it by hand, nothing was changed`);
  }
  return data;
}

const write = (file, data) => fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
const shq = (s) => (/^[\w./@+:=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

function entryOf(catalog, name) {
  if (!name) fail(`which server? One of: ${Object.keys(catalog).join(', ')}`);
  return Object.hasOwn(catalog, name) ? catalog[name] : fail(`unknown MCP server: ${name} (catalog: ${Object.keys(catalog).join(', ')})`);
}

/** The broker's answer about this folder, or { unreachable: why }. `status` is async () => object (see mcp-account.mjs mcpStatus). */
async function askStatus(status) {
  if (!status) return { unreachable: 'no broker to ask' };
  try {
    return await status();
  } catch (e) {
    return { unreachable: e?.message ?? String(e) };
  }
}

function accountNote(name, s, st) {
  if (st.unreachable) return ` [needs an account (${s.account}); the broker did not answer, so its state is unknown]`;
  if (!st.registered) return ` [needs an account (${s.account}); this folder is not a registered broker project]`;
  const a = st.servers[name];
  return ` [account ${s.account}: ${a.hasKey ? 'token stored' : 'no token yet'} in stack ${st.stack ?? '(none)'}; the owner's yes: ${a.grant.text}]`;
}

/**
 * Runs `mcp <action> [name]` in the git top level of cwd. Returns { lines, code }: the lines to print and the exit code
 * (0, or 3 = an account server is waiting for the owner's yes or a setup step). `status` answers for account servers.
 */
export async function mcp(cwd, args, { status } = {}) {
  const [action, name, ...extra] = args;
  if (!['list', 'add', 'rm'].includes(action ?? '')) fail('usage: agent-broker mcp list | add <name> | rm <name>');
  if (extra.length || (action === 'list' && name !== undefined)) fail(`unexpected arguments: ${[...(action === 'list' && name ? [name] : []), ...extra].join(' ')}`);
  const root = (await gitRoot(cwd)) ?? fail(`${cwd} is not inside a git repository: MCP servers are set per project folder (the git top level)`);
  const file = path.join(root, FILE);
  const catalog = await loadCatalog();
  const data = await readConfig(file);
  const servers = data?.mcpServers ?? {};
  const done = (...lines) => ({ lines, code: 0 });
  const waiting = (...lines) => ({ lines, code: WAITING });

  if (action === 'list') {
    const width = Math.max(...Object.keys(catalog).map((n) => n.length));
    const st = await askStatus(status);
    const lines = [`MCP servers for ${root} (${FILE}${data ? '' : ' does not exist yet'}):`];
    for (const [n, s] of Object.entries(catalog)) {
      const on = Object.hasOwn(servers, n);
      const state = on ? (isDeepStrictEqual(servers[n], entryFor(n, s)) ? 'on ' : 'on*') : 'off';
      lines.push(`  ${n.padEnd(width)}  ${state}  ${s.purpose}${s.account === 'none' ? '' : accountNote(n, s, st)}`);
    }
    if (Object.entries(catalog).some(([n, s]) => Object.hasOwn(servers, n) && !isDeepStrictEqual(servers[n], entryFor(n, s)))) {
      lines.push('  on* = the entry in the file differs from what the broker would write (written by hand or an older catalog); the broker leaves it alone');
    }
    return done(...lines);
  }

  const server = entryOf(catalog, name);
  if (action === 'add') {
    if (server.account !== 'none') {
      const st = await askStatus(status);
      if (st.unreachable) fail(`${name} needs an account (${server.account}) and the broker did not answer (${st.unreachable}), so its state is unknown; nothing was changed`);
      if (!st.registered) {
        return waiting(
          `${name} needs an account (${server.account}), and ${root} is not a registered broker project, so it has no account stack. Nothing was changed.`,
          'Ask Ken which account stack this project uses (agent-broker stacks lists them), then run in the folder:  agent-broker init --stack <stack>',
          `Then run again:  agent-broker mcp add ${name}`,
        );
      }
      if (!st.stack) return waiting(`project ${st.project} has no account stack, so there is nowhere to keep the ${server.account} token. Nothing was changed.`, 'Ask Ken: the owner\'s wizard gives a project its stack.');
      const a = st.servers[name];
      if (a.grant.state !== 'live') {
        return waiting(
          `${name} needs Ken's yes for project ${st.project} (${a.grant.text}). Nothing was changed.`,
          ...(a.hasKey ? [] : [`Stack ${st.stack} has no ${server.account} token yet: the same command asks for it first (one password in all).`]),
          `Ask Ken to run:  sudo agent-broker-admin mcp-allow ${name} --for ${shq(root)}`,
          `Keep working; when Ken says it is done, run again:  agent-broker mcp add ${name}`,
        );
      }
      if (!a.hasKey) {
        return waiting(
          `Ken said yes to ${name} for ${st.project}, but stack ${st.stack} has no ${server.account} token now. Nothing was changed.`,
          `Ask Ken to run:  sudo agent-broker-admin set-stack ${st.stack} ${server.account}`,
        );
      }
    }
    const want = entryFor(name, server);
    if (Object.hasOwn(servers, name)) {
      if (isDeepStrictEqual(servers[name], want)) return done(`${name} is already on in ${file}`);
      fail(`${file} already has a different "${name}" entry (written by hand?); the broker does not overwrite it. Remove it yourself or run: agent-broker mcp rm ${name}`);
    }
    await write(file, { ...data, mcpServers: { ...servers, [name]: want } });
    return done(
      `${name} is on: wrote it into ${file}`,
      ...(server.account === 'none'
        ? ['OMP starts it on first use. Claude Code asks once to approve the project file.']
        : [`The token is not in the file: OMP and Claude Code run \`agent-broker mcp-header ${name}\` when they connect; it prints nothing once Ken's yes ends.`,
          'Reconnect the server to pick it up (OMP: /mcp reload). Claude Code asks once to approve the file and to trust the folder before it runs the header command.']),
    );
  }

  // rm
  if (!Object.hasOwn(servers, name)) return done(`${name} is not in ${file}: nothing to remove`);
  const { [name]: _gone, ...rest } = servers;
  const yesNote = server.account === 'none' ? [] : [`Ken's yes for ${name} stays until it ends; he takes it back with:  sudo agent-broker-admin mcp-revoke ${name} --for ${shq(root)}`];
  // Nothing but an empty list left: the file holds nothing anyone wrote, so it goes. Any other key or entry keeps it.
  if (!Object.keys(rest).length && Object.keys(data).every((k) => k === 'mcpServers')) {
    await fs.rm(file);
    return done(`${name} is off: removed it, and ${file} too (nothing else was in it)`, ...yesNote);
  }
  await write(file, { ...data, mcpServers: rest });
  return done(`${name} is off: removed it from ${file}`, ...yesNote);
}

/** The status call for the standalone run (the wrapper): one broker call as _deployer, no password (sudo rule). */
function brokerStatus(cwd) {
  const dev = process.env.AGENT_BROKER_DEV_ROOT && process.env.AGENT_BROKER_DEV_BROKER;
  const [cmd, ...pre] = dev ? [dev] : ['/usr/bin/sudo', '-n', '-u', '_deployer', '/opt/agent-broker/bin/agent-broker.mjs'];
  const r = spawnSync(cmd, [...pre, 'mcp-status'], { cwd, encoding: 'utf8', timeout: 20000 });
  if (r.error || r.status !== 0) throw new Error((r.error?.message ?? r.stderr.trim().split('\n')[0]) || `exit ${r.status}`);
  return JSON.parse(r.stdout);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  mcp(process.cwd(), process.argv.slice(2), { status: async () => brokerStatus(process.cwd()) }).then(
    ({ lines, code }) => { for (const l of lines) console.log(l); process.exitCode = code; },
    (e) => {
      process.stderr.write(`agent-broker: ${e instanceof UsageError ? e.message : `internal error: ${e?.message ?? e}`}\n`);
      process.exitCode = e instanceof UsageError ? 2 : 1;
    },
  );
}
