import type { RpcInput } from '@getpaseo/plugin';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { addRpc, commentRpc, Comment, detailRpc, dismissRpc, Project, setStatusRpc, Task, TaskDetail, updateRpc } from '../shared/tasks';

// Every handler is one call to this machine's task server (docs/API.md), with the plugin's own
// `paseo-tasks` token: the server takes its writes as the owner's. The token is read from its file
// on each call and never logged.

const TIMEOUT_MS = 15_000;
const DEFAULT_HOME_URL = 'http://127.0.0.1:9831';

const apiBase = () => (process.env.TB_API || 'http://127.0.0.1:9830/api/v1').replace(/\/+$/, '');

/** A refused call. `currentRev` is set on a 409: the rev the task has now. */
export class HomeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly currentRev?: number,
  ) {
    super(message);
  }
}

const refusal = z.object({ error: z.string().optional(), current: z.object({ rev: z.number() }).optional() });

/** The plugin's own token (`paseo-tasks.token`); the agent token only while that file is missing. */
async function token(): Promise<string> {
  const dir = join(homedir(), '.config', 'task-board');
  const files = process.env.TB_TOKEN_FILE ? [process.env.TB_TOKEN_FILE] : [join(dir, 'paseo-tasks.token'), join(dir, 'agent.token')];
  for (const file of files) {
    try {
      return (await readFile(file, 'utf8')).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new HomeError(`Cannot read the task server token (${file}): ${error instanceof Error ? error.message : String(error)}`, 0);
      }
    }
  }
  throw new HomeError(`No task server token on this machine (${files.join(' or ')}). Make one with Home's server/token.js.`, 0);
}

/** True when this machine's task server is the Machine's: it serves the Machine tabs, the Mac copy does not. */
export async function isMachineCopy(): Promise<boolean> {
  const machine = await request<{ enabled?: boolean }>('GET', '/machine');
  return machine.enabled === true;
}

// A read-only copy of Home (one that syncs another machine's data folder) must not write, so
// writes need the Machine tabs or TB_WRITES=on. TB_WRITES=on|off overrides the check.
async function writesHere(): Promise<boolean> {
  const forced = process.env.TB_WRITES;
  if (forced === 'on') return true;
  if (forced === 'off') return false;
  return isMachineCopy();
}

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (method !== 'GET' && !(await writesHere())) {
    throw new HomeError("This copy of Home is read-only here. Set TB_WRITES=on in the Paseo daemon's environment to allow changes.", 0);
  }
  return request<T>(method, path, body);
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${await token()}` };
  // The server wants this header on every write, DELETE included (docs/API.md).
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort.signal,
    });
  } catch (error) {
    const why = abort.signal.aborted ? `no answer in ${TIMEOUT_MS / 1000}s` : error instanceof Error ? error.message : String(error);
    throw new HomeError(`Home's task server did not answer (${apiBase()}): ${why}`, 0);
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // A non-JSON answer keeps data null; the status below says what went wrong.
  }
  if (response.ok) return data as T;
  const answer = refusal.safeParse(data ?? {});
  const why = answer.success ? answer.data : {};
  if (response.status === 409 && why.current) {
    throw new HomeError(
      'Someone changed this task in Home while you had it open. Their changes are loaded and yours are kept; check and save again.',
      409,
      why.current.rev,
    );
  }
  throw new HomeError(why.error ? `Home: ${why.error}` : `Home answered ${response.status}`, response.status);
}

export const homeUrl = () => process.env.TB_HOME_URL || DEFAULT_HOME_URL;

export async function snapshot() {
  const statuses = 'suggested,backlog,todo,progress,review';
  const [projects, tasks] = await Promise.all([call<Project[]>('GET', '/projects'), call<Task[]>('GET', `/tasks?status=${statuses}`)]);
  return { projects, tasks, homeUrl: homeUrl() };
}

export const detail = ({ id }: RpcInput<typeof detailRpc>) => call<TaskDetail>('GET', `/tasks/${encodeURIComponent(id)}`);

export const update = ({ id, ...fields }: RpcInput<typeof updateRpc>) => call<Task>('PATCH', `/tasks/${encodeURIComponent(id)}`, fields);

/** A quick status change applies to the task as it is now, so an edit made elsewhere never blocks it. */
export async function setStatus({ id, status }: RpcInput<typeof setStatusRpc>): Promise<Task> {
  const path = `/tasks/${encodeURIComponent(id)}`;
  const task = await call<Task>('GET', path);
  try {
    return await call<Task>('PATCH', path, { rev: task.rev, status });
  } catch (error) {
    if (!(error instanceof HomeError) || error.currentRev === undefined) throw error;
    return await call<Task>('PATCH', path, { rev: error.currentRev, status });
  }
}

export const add = ({ project, title, due }: RpcInput<typeof addRpc>) =>
  call<Task>('POST', `/projects/${encodeURIComponent(project)}/tasks`, { title, status: 'todo', ...(due ? { due } : {}) });

export const dismiss = ({ id }: RpcInput<typeof dismissRpc>) => call<{ deleted: string }>('DELETE', `/tasks/${encodeURIComponent(id)}`);

export const comment = ({ id, text }: RpcInput<typeof commentRpc>) => call<Comment>('POST', `/tasks/${encodeURIComponent(id)}/comments`, { text });
