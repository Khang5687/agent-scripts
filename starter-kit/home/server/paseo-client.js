/* A connection to a Paseo daemon, made the way the `paseo` CLI makes it, but only through the
   packages' published entry points: `@getpaseo/client/node/lean` (the client the CLI itself uses)
   and `@getpaseo/server/daemon-files` (where the local daemon listens, its local credential). The
   CLI now ships as a bundle, so its own files (dist/utils/client.js) are not there to import.

   The packages are resolved from the CLI install (TB_PASEO_CLI, default: the one `which paseo`
   finds), so Home talks to the daemon with the same build the daemon runs. */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CONNECT_TIMEOUT_MS = 15000;

function cliDir(env) {
  if (env.TB_PASEO_CLI) return env.TB_PASEO_CLI;
  const bin = execFileSync('which', ['paseo'], { encoding: 'utf8' }).trim();
  return dirname(dirname(realpathSync(bin)));
}

let pkgs;
async function load(env) {
  if (pkgs) return pkgs;
  const dir = cliDir(env);
  const req = createRequire(join(dir, 'package.json'));
  const from = m => import(pathToFileURL(req.resolve(m)).href);
  const [lean, files] = await Promise.all([from('@getpaseo/client/node/lean'), from('@getpaseo/server/daemon-files')]);
  const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
  pkgs = { lean, files, version };
  return pkgs;
}

/* Which daemon, by the CLI's rules: the host's `target` (a `paseo --host` value); else PASEO_HOST;
   else the local daemon of PASEO_HOME (default ~/.paseo). Both env vars set is an error, as in the CLI. */
export function selectTarget(target, env = process.env) {
  if (target) return { kind: 'endpoint', host: target };
  if (env.PASEO_HOME && env.PASEO_HOST) throw new Error('PASEO_HOME and PASEO_HOST are both set; choose one');
  if (env.PASEO_HOST) return { kind: 'endpoint', host: env.PASEO_HOST };
  return { kind: 'instance' };
}

/* Home's own client id, kept in its state folder (the daemon tells clients apart by it). */
async function clientId(stateDir) {
  const file = join(stateDir, 'paseo-client-id');
  const saved = (await readFile(file, 'utf8').catch(() => '')).trim();
  if (saved) return saved;
  const id = `cid_${randomUUID().replace(/-/g, '')}`;
  await mkdir(stateDir, { recursive: true });
  await writeFile(file, id + '\n', { mode: 0o600 });
  return id;
}

/* A connected client (fetchAgents, fetchAgentTimeline, sendAgentMessage, close). */
export async function connectDaemon({ target, stateDir, env = process.env, timeout = CONNECT_TIMEOUT_MS }) {
  const { lean, files, version } = await load(env);
  const sel = selectTarget(target, env);
  const home = files.resolvePaseoHome(env);
  const host = sel.kind === 'endpoint' ? sel.host : (await files.waitForDaemonReady(home, { timeoutMs: timeout })).listen;
  // A password in the address or PASEO_PASSWORD wins; else the local credential the daemon wrote.
  const password = lean.parseHostTarget(host).password || env.PASEO_PASSWORD || undefined;
  const client = lean.createLeanHostClient(host, {
    clientId: await clientId(stateDir),
    clientType: 'cli',
    appVersion: version,
    ...(password ? { password } : { localCredential: () => files.readLocalCredentialForTarget(home, host) ?? undefined }),
    connectTimeoutMs: timeout,
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
    return client;
  } catch (e) {
    await client.close().catch(() => {});
    throw new Error(`Cannot connect to daemon at ${sel.kind === 'endpoint' ? host : `home ${home}`}: ${e?.message || e}`);
  }
}
