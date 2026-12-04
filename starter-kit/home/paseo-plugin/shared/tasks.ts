import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

// Home's tasks as the task server API sends them (docs/API.md), plus the plain rules both the
// screen and the 08:00 message use. Status and priority stay plain strings on the wire, so a new
// value on the server never breaks the whole list.

export const STATUS_LABELS: Record<string, string> = {
  suggested: 'Suggested',
  backlog: 'Backlog',
  todo: 'To do',
  progress: 'Doing',
  review: 'Review',
  done: 'Done',
};
/** The order the edit screen offers statuses in. */
export const STATUSES = ['backlog', 'todo', 'progress', 'review', 'done'] as const;
export const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export const PRIORITY_LABELS: Record<string, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low', none: 'None' };

/** Statuses a project lists, in the owner's order (Q160: late or due today first, then To do, then Doing). */
const LISTED = ['todo', 'progress', 'review'];

const projectSchema = z.object({
  id: z.string(),
  key: z.string().nullish(),
  name: z.string(),
  spoken: z.string().nullish(),
  aliases: z.array(z.string()).nullish(),
  status: z.string().nullish(),
  archived: z.boolean().nullish(),
  workspace: z.object({ serverId: z.string(), cwd: z.string() }).nullish(),
});

const taskSchema = z.object({
  id: z.string(),
  key: z.string().nullish(),
  project: z.string(),
  title: z.string(),
  status: z.string(),
  priority: z.string(),
  notes: z.string(),
  due: z.string().nullable(),
  updated: z.number(),
  from: z.string().nullish(),
  rev: z.number(),
});

const commentSchema = z.object({ id: z.string(), by: z.string(), text: z.string(), at: z.number() });

const detailSchema = taskSchema.extend({ comments: z.array(commentSchema) });

export type Project = z.infer<typeof projectSchema>;
export type Task = z.infer<typeof taskSchema>;
export type Comment = z.infer<typeof commentSchema>;
export type TaskDetail = z.infer<typeof detailSchema>;

const snapshotSchema = z.object({
  projects: z.array(projectSchema),
  /** Every task that is not done. */
  tasks: z.array(taskSchema),
  /** Home's web page, for "Open in Home". */
  homeUrl: z.string(),
});

export type Snapshot = z.infer<typeof snapshotSchema>;

export const snapshotRpc = defineRpc({ name: 'tasks.snapshot', input: z.object({}), output: snapshotSchema });

export const detailRpc = defineRpc({ name: 'tasks.detail', input: z.object({ id: z.string() }), output: detailSchema });

export const updateRpc = defineRpc({
  name: 'tasks.update',
  input: z.object({
    id: z.string(),
    /** The rev the edit started from; a newer task on the server refuses the save. */
    rev: z.number(),
    title: z.string().optional(),
    status: z.string().optional(),
    priority: z.string().optional(),
    notes: z.string().optional(),
    due: z.string().nullable().optional(),
  }),
  output: taskSchema,
});

/** Quick actions (tick done, Add a suggested card): only the status, on the task as it is now. */
export const setStatusRpc = defineRpc({
  name: 'tasks.set-status',
  input: z.object({ id: z.string(), status: z.string() }),
  output: taskSchema,
});

export const addRpc = defineRpc({
  name: 'tasks.add',
  input: z.object({ project: z.string(), title: z.string(), due: z.string().nullable().optional() }),
  output: taskSchema,
});

/** Dismiss on a suggested card deletes it, as on Home. */
export const dismissRpc = defineRpc({ name: 'tasks.dismiss', input: z.object({ id: z.string() }), output: z.object({ deleted: z.string() }) });

export const commentRpc = defineRpc({
  name: 'tasks.comment',
  input: z.object({ id: z.string(), text: z.string() }),
  output: commentSchema,
});

// ---------- dates ----------

/** "YYYY-MM-DD" of `date` in the local time zone of whoever runs this. */
export function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export type DueState = 'late' | 'today' | null;

/** Late or due today, the way Home's board counts it: done and suggested cards never count. */
export function dueState(task: Pick<Task, 'due' | 'status'>, today: string): DueState {
  if (!task.due || task.status === 'done' || task.status === 'suggested') return null;
  if (task.due < today) return 'late';
  return task.due === today ? 'today' : null;
}

/** "Mon 3 Dec" style label, or "today" / "yesterday" / "tomorrow". */
export function dueLabel(due: string, today: string): string {
  const day = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  const diff = Math.round((day(due) - day(today)) / 86_400_000);
  if (diff === 0) return 'today';
  if (diff === -1) return 'yesterday';
  if (diff === 1) return 'tomorrow';
  if (diff < 0) return `${-diff} days late`;
  const date = new Date(day(due));
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]}`;
}

// ---------- notes and links ----------

/** The notes text without its trailing "Links:" block, and the block's lines (docs/API.md). */
export function splitNotes(notes: string): { body: string; links: string[] } {
  const lines = notes.split('\n');
  let mark = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === 'Links:') {
      mark = i;
      break;
    }
  }
  if (mark < 0) return { body: notes.trim(), links: [] };
  return {
    body: lines.slice(0, mark).join('\n').trim(),
    links: lines
      .slice(mark + 1)
      .map(line => line.trim())
      .filter(Boolean),
  };
}

/** Notes text with the links block put back last, one link per line. */
export function joinNotes(body: string, links: string[]): string {
  const kept = links.map(link => link.trim()).filter(Boolean);
  const text = body.trim();
  if (!kept.length) return text;
  return `${text ? `${text}\n\n` : ''}Links:\n${kept.join('\n')}`;
}

// ---------- the edit sheet's draft ----------

/** What the edit sheet holds: the editable fields, notes split into text and links. */
export interface Draft {
  title: string;
  status: string;
  priority: string;
  due: string;
  body: string;
  links: string[];
}

export function draftOf(task: Pick<Task, 'title' | 'status' | 'priority' | 'due' | 'notes'>): Draft {
  const { body, links } = splitNotes(task.notes);
  return { title: task.title, status: task.status, priority: task.priority, due: task.due ?? '', body, links };
}

/**
 * A newer copy of the task arrived while the sheet was open (a comment, a reload, a refused save).
 * Fields you changed keep your value; every other field takes the newer copy's, so a save never
 * sends back someone else's old value.
 */
export function rebaseDraft(draft: Draft, oldBase: Draft, next: Draft): Draft {
  const keep = <K extends keyof Draft>(key: K): Draft[K] => (JSON.stringify(draft[key]) === JSON.stringify(oldBase[key]) ? next[key] : draft[key]);
  return { title: keep('title'), status: keep('status'), priority: keep('priority'), due: keep('due'), body: keep('body'), links: keep('links') };
}

// ---------- what the Tasks screen shows ----------

export interface ProjectGroup {
  project: Project;
  /** Late or due today (shown first), then To do, Doing, Review. */
  tasks: Task[];
  suggested: Task[];
  /** Backlog tasks, counted only: they live in Home. */
  backlog: number;
}

export interface TasksView {
  late: Task[];
  dueToday: Task[];
  suggested: Task[];
  groups: ProjectGroup[];
}

const byDueThenUpdated = (a: Task, b: Task) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || b.updated - a.updated;

function projectTasks(project: Project, tasks: Task[], today: string, withToday: boolean): ProjectGroup {
  const own = tasks.filter(task => task.project === project.id);
  const urgent = withToday ? own.filter(task => dueState(task, today)).sort(byDueThenUpdated) : [];
  const listed = LISTED.flatMap(status => own.filter(task => task.status === status && (withToday ? !dueState(task, today) : true)).sort(byDueThenUpdated));
  return {
    project,
    tasks: [...urgent, ...listed],
    suggested: withToday ? own.filter(task => task.status === 'suggested').sort(byDueThenUpdated) : [],
    backlog: own.filter(task => task.status === 'backlog' && (withToday ? !dueState(task, today) : true)).length,
  };
}

/**
 * All (`projectId` null): Today first (late, due today, suggested cards), then every project's other
 * tasks. One project: only its tasks, late or due today first, its suggested cards with them
 *.
 */
export function buildView(projects: Project[], tasks: Task[], today: string, projectId: string | null): TasksView {
  const open = tasks.filter(task => task.status !== 'done');
  const live = projects.filter(project => !project.archived);
  if (projectId) {
    const project = live.find(item => item.id === projectId);
    if (!project) return { late: [], dueToday: [], suggested: [], groups: [] };
    return { late: [], dueToday: [], suggested: [], groups: [projectTasks(project, open, today, true)] };
  }
  const late = open.filter(task => dueState(task, today) === 'late').sort(byDueThenUpdated);
  const dueToday = open.filter(task => dueState(task, today) === 'today').sort(byDueThenUpdated);
  const suggested = open.filter(task => task.status === 'suggested').sort((a, b) => b.updated - a.updated);
  const groups = live
    .map(project => projectTasks(project, open, today, false))
    .map(group => ({ ...group, tasks: group.tasks.filter(task => !dueState(task, today)) }))
    .filter(group => group.tasks.length || group.backlog);
  return { late, dueToday, suggested, groups };
}

/** Late plus due-today tasks: the count on the Tasks row. */
export function attentionCount(tasks: Task[], today: string): { late: number; today: number } {
  let late = 0;
  let dueToday = 0;
  for (const task of tasks) {
    const state = dueState(task, today);
    if (state === 'late') late++;
    else if (state === 'today') dueToday++;
  }
  return { late, today: dueToday };
}

// ---------- which Home project a chat belongs to ----------

/**
 * The Home project of a chat: its `project=` label (Home's id, name, spoken name or alias), else the
 * project whose Paseo workspace (`workspace.serverId` + `cwd`) holds the chat's folder.
 */
export function matchProject(projects: Project[], chat: { label?: string | null; hostId: string; cwd: string }): string | null {
  const live = projects.filter(project => !project.archived);
  const label = chat.label?.trim().toLowerCase();
  if (label) {
    const named = live.find(project =>
      [project.id, project.name, project.spoken, ...(project.aliases ?? [])].some(word => word?.trim().toLowerCase() === label),
    );
    if (named) return named.id;
  }
  const inside = (root: string) => chat.cwd === root || chat.cwd.startsWith(root.endsWith('/') ? root : `${root}/`);
  const placed = live
    .filter(project => project.workspace && project.workspace.serverId === chat.hostId && inside(project.workspace.cwd))
    .sort((a, b) => b.workspace!.cwd.length - a.workspace!.cwd.length);
  return placed[0]?.id ?? null;
}

// ---------- the 08:00 message ----------

/** Title and body of the morning message, or null when nothing is late or due today. */
export function morningMessage(projects: Project[], tasks: Task[], today: string): { title: string; body: string } | null {
  const late = tasks.filter(task => dueState(task, today) === 'late').sort(byDueThenUpdated);
  const dueToday = tasks.filter(task => dueState(task, today) === 'today').sort(byDueThenUpdated);
  if (!late.length && !dueToday.length) return null;
  const name = (id: string) => projects.find(project => project.id === id)?.name ?? id;
  const parts = [late.length ? `${late.length} late` : '', dueToday.length ? `${dueToday.length} due today` : ''].filter(Boolean);
  const lines = [...late.map(task => `Late: ${task.title} (${name(task.project)})`), ...dueToday.map(task => `${task.title} (${name(task.project)})`)];
  return { title: `Today: ${parts.join(', ')}`, body: lines.join('\n') };
}
