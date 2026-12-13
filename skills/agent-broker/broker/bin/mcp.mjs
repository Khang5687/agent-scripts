// agent-broker mcp: one catalog of MCP servers (mcp-catalog.json); each project turns on only the ones it needs.
//   mcp list          every catalog server, and whether this project folder has it on
//   mcp add <name>    writes the server into the project's root .mcp.json (OMP and Claude Code both read that file)
//   mcp rm <name>     removes that one entry
// Free servers (account: none) only. A server that needs an account is listed, and `add` refuses it: account servers
// need the owner's yes and are built later (part 2).
// Runs as the CALLER, like write-block.mjs: the _deployer user cannot write in the owner's folders, and free servers
// need no stored value. The wrapper /usr/local/bin/agent-broker runs it; `agent-broker.mjs mcp ...` calls the same code.
// Entries the broker did not write stay as they are: the file is read, one key of `mcpServers` changes, and it is
// written back; an entry that differs from the catalog is never overwritten by `add`.
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { UsageError, fail, gitRoot } from './lib.mjs';

const FILE = '.mcp.json';

export async function loadCatalog() {
  const { servers } = JSON.parse(await fs.readFile(path.join(import.meta.dirname, 'mcp-catalog.json'), 'utf8'));
  return servers;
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

function entryOf(catalog, name) {
  if (!name) fail(`which server? One of: ${Object.keys(catalog).join(', ')}`);
  return Object.hasOwn(catalog, name) ? catalog[name] : fail(`unknown MCP server: ${name} (catalog: ${Object.keys(catalog).join(', ')})`);
}

/** Runs `mcp <action> [name]` in the git top level of cwd. Returns the lines to print. */
export async function mcp(cwd, args) {
  const [action, name, ...extra] = args;
  if (!['list', 'add', 'rm'].includes(action ?? '')) fail('usage: agent-broker mcp list | add <name> | rm <name>');
  if (extra.length || (action === 'list' && name !== undefined)) fail(`unexpected arguments: ${[...(action === 'list' && name ? [name] : []), ...extra].join(' ')}`);
  const root = (await gitRoot(cwd)) ?? fail(`${cwd} is not inside a git repository: MCP servers are set per project folder (the git top level)`);
  const file = path.join(root, FILE);
  const catalog = await loadCatalog();
  const data = await readConfig(file);
  const servers = data?.mcpServers ?? {};

  if (action === 'list') {
    const width = Math.max(...Object.keys(catalog).map((n) => n.length));
    const lines = [`MCP servers for ${root} (${FILE}${data ? '' : ' does not exist yet'}):`];
    for (const [n, s] of Object.entries(catalog)) {
      const on = Object.hasOwn(servers, n);
      const state = on ? (isDeepStrictEqual(servers[n], s.config) ? 'on ' : 'on*') : 'off';
      const note = s.account === 'none' ? '' : ` [needs an account (${s.account}); not built yet, add refuses it]`;
      lines.push(`  ${n.padEnd(width)}  ${state}  ${s.purpose}${note}`);
    }
    if (Object.entries(catalog).some(([n, s]) => Object.hasOwn(servers, n) && !isDeepStrictEqual(servers[n], s.config))) {
      lines.push('  on* = the entry in the file differs from the catalog (written by hand or an older catalog); the broker leaves it alone');
    }
    return lines;
  }

  const server = entryOf(catalog, name);
  if (action === 'add') {
    if (server.account !== 'none') {
      fail(`${name} needs an account (${server.account}). Account servers need the owner's yes and are not built yet; nothing was changed`);
    }
    if (Object.hasOwn(servers, name)) {
      if (isDeepStrictEqual(servers[name], server.config)) return [`${name} is already on in ${file}`];
      fail(`${file} already has a different "${name}" entry (written by hand?); the broker does not overwrite it. Remove it yourself or run: agent-broker mcp rm ${name}`);
    }
    await write(file, { ...data, mcpServers: { ...servers, [name]: server.config } });
    return [`${name} is on: wrote it into ${file}`, 'OMP starts it on first use. Claude Code asks once to approve the project file.'];
  }

  // rm
  if (!Object.hasOwn(servers, name)) return [`${name} is not in ${file}: nothing to remove`];
  const { [name]: _gone, ...rest } = servers;
  // Nothing but an empty list left: the file holds nothing anyone wrote, so it goes. Any other key or entry keeps it.
  if (!Object.keys(rest).length && Object.keys(data).every((k) => k === 'mcpServers')) {
    await fs.rm(file);
    return [`${name} is off: removed it, and ${file} too (nothing else was in it)`];
  }
  await write(file, { ...data, mcpServers: rest });
  return [`${name} is off: removed it from ${file}`];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  mcp(process.cwd(), process.argv.slice(2)).then(
    (lines) => { for (const l of lines) console.log(l); },
    (e) => {
      process.stderr.write(`agent-broker: ${e instanceof UsageError ? e.message : `internal error: ${e?.message ?? e}`}\n`);
      process.exitCode = e instanceof UsageError ? 2 : 1;
    },
  );
}
