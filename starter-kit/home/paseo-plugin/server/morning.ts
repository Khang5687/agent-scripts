import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { localDay, morningMessage } from '../shared/tasks';
import { isMachineCopy, snapshot } from './home';

// One message a day at 08:00 listing what is late or due today. Only the Machine's copy of
// Home sends it, so a Mac that runs the same plugin never sends a second one. TB_MORNING=on|off
// overrides that. The day it last sent is kept on disk, so a plugin reload never sends twice.

const CHECK_MS = 60_000;
const SEND_HOUR = 8;
/** Minutes after 08:00 a send may still happen, for a daemon that was restarting at 08:00. */
const WINDOW_MIN = 30;

export interface MorningNote {
  title: string;
  body: string;
  key: string;
  open: { type: 'screen'; screenId: string };
}

const statePath = () => join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'paseo-tasks-plugin', 'morning.json');

async function lastSentDay(): Promise<string | null> {
  try {
    return z.object({ day: z.string() }).parse(JSON.parse(await readFile(statePath(), 'utf8'))).day;
  } catch {
    return null;
  }
}

async function saveSentDay(day: string): Promise<void> {
  const path = statePath();
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(`${path}.${process.pid}.tmp`, JSON.stringify({ day, at: Date.now() }));
  await rename(`${path}.${process.pid}.tmp`, path);
}

/** Only the Machine's copy of Home sends, unless TB_MORNING says otherwise. */
async function sendsHere(): Promise<boolean> {
  const forced = process.env.TB_MORNING;
  if (forced === 'on') return true;
  if (forced === 'off') return false;
  return isMachineCopy();
}

/** Sends today's message once when it is due. Returns what happened, for the log. */
export async function tick(send: (note: MorningNote) => Promise<unknown>, now: Date): Promise<string> {
  const minutes = (now.getHours() - SEND_HOUR) * 60 + now.getMinutes();
  if (minutes < 0 || minutes >= WINDOW_MIN) return 'not 08:00';
  const today = localDay(now);
  if ((await lastSentDay()) === today) return 'already sent today';
  if (!(await sendsHere())) return 'not the Machine copy';
  const { projects, tasks } = await snapshot();
  const message = morningMessage(projects, tasks, today);
  // Mark the day first: a failed send is not retried every minute into a second message.
  await saveSentDay(today);
  if (!message) return 'nothing late or due today';
  await send({ ...message, key: `morning:${today}`, open: { type: 'screen', screenId: 'tasks' } });
  return 'sent';
}

export function startMorning(send: (note: MorningNote) => Promise<unknown>): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    tick(send, new Date())
      .then(result => {
        if (result === 'sent' || result === 'nothing late or due today') console.log(`[tasks] morning message: ${result}`);
      })
      .catch((error: unknown) => console.error(`[tasks] morning message failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        running = false;
      });
  }, CHECK_MS);
  return () => clearInterval(timer);
}
