// Home "what changed" hook. The human edits cards in Home (done, due, title, comments, delete) while
// an agent works. On the human's next message this tells the agent what changed on its chat's cards:
// ask Home, compare with the copy saved at the last look, print at most 8 lines, nothing when nothing
// changed. A chat's cards are the ones linked to it, plus the other cards of its Home project (its
// `project=` label, else the repo its folder sits in); on those project cards only a human's changes
// count, so a chat linked to no card still hears about its project.
//   prompt   diff against the saved copy, print the lines, save the new copy; also one line per linked
//            card that is late or due today (once per card per day)
//   stop     save the copy again so the agent's own writes never echo next time. A field is absorbed
//            only when every write to it since the last look was the agent token's (the card's
//            `changes` list says who wrote what); a field the human touched during the turn stays
//            unseen until the next message, so it is not lost. The agent's own comments and deletes
//            are absorbed the same way.
//   compact  one line naming the linked cards and their status; saves the copy of the linked cards
// First run for a chat: the copy is saved silently. A project card met later is told from that first
// run on (`base`). Home down, slow (2 s in all), token missing: prints nothing, saves nothing, never
// blocks. Copy: $XDG_STATE_HOME/starter-kit/home-changes/<chat>.json.
// Which cards a chat hears about is decided in one place, chatCards() below.
// Plain JavaScript on purpose: it runs under Node 22+ (Claude Code hooks) and inside OMP (Bun).

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const MAX_LINES = 8;
const MAX_CARDS = 12;
const MAX_PROJECT_CARDS = 60;
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// The `by` Home writes for the agent token (install.sh makes it with the name "agent").
const AGENT_BY = "agent";
// The card fields the hook reports, by their names in the card's `changes` list.
const FIELDS = ["status", "due", "title", "priority", "project", "notes"];
export const HEAD = "Home board changes for this chat:";

/** Home's settings file that install.sh writes (~/.config/task-board/env, KEY='value' lines). */
function homeEnv() {
	try {
		const text = readFileSync(join(homedir(), ".config", "task-board", "env"), "utf8");
		return Object.fromEntries([...text.matchAll(/^(\w+)='?([^'\n]*)'?$/gm)].map(m => [m[1], m[2]]));
	} catch {
		return {};
	}
}

/** Home's API address: $TB_API, else the port install.sh wrote to ~/.config/task-board/env. */
function apiFromConfig(env) {
	return env.TB_PORT ? `http://127.0.0.1:${env.TB_PORT}/api/v1` : "http://127.0.0.1:9830/api/v1";
}

/** `cwd`: the folder the hook was told the chat works in (Claude Code's payload); Paseo's own
 *  PASEO_AGENT_CWD wins. `paseoBin`: the paseo command, to read the chat's labels ("" = none). */
export function optsFromEnv(agent, cwd = "") {
	const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	const env = homeEnv();
	const t = new Date();
	const pad = n => String(n).padStart(2, "0");
	return {
		agent,
		api: process.env.TB_API || apiFromConfig(env),
		tokenFile: process.env.TB_TOKEN_FILE || join(homedir(), ".config", "task-board", "agent.token"),
		stateDir: join(state, "starter-kit", "home-changes"),
		today: process.env.HOME_CHANGES_TODAY || `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`,
		timeoutMs: Number(process.env.HOME_CHANGES_TIMEOUT_MS) || 2000,
		cwd: process.env.PASEO_AGENT_CWD || cwd || process.cwd(),
		paseoBin: process.env.TB_PASEO_BIN ?? env.TB_PASEO_BIN ?? "",
		paseoHome: env.PASEO_HOME || process.env.PASEO_HOME || "",
	};
}

const now = o => (o.now ? o.now() : Date.now());

/** True for a message another agent sent into this chat (Paseo marks those); false for the human's. */
export function isAgentInput(prompt) {
	if (/^\s*<paseo-system\b[^>]*\bkind="agent-(?:message|notification)"/.test(prompt)) return true;
	const body = prompt.replace(/<(system-[\w-]+)\b[^>]*>[\s\S]*?<\/\1>/g, "");
	return /<paseo-message\b[^>]*\bkind="agent-(?:message|notification)"[^>]*\/>\s*$/.test(body);
}

const stateFile = o => join(o.stateDir, `${o.agent.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

function load(o) {
	try {
		const s = JSON.parse(readFileSync(stateFile(o), "utf8"));
		if (s?.v !== 2 || !s.cards || typeof s.cards !== "object") return null;
		// `base`: when this chat took its first look. Missing in a copy from before project cards: the
		// next look sets it, and the project cards met on that look are only saved.
		return { v: 2, cards: s.cards, nudged: s.nudged ?? {}, ...(typeof s.base === "number" ? { base: s.base } : {}) };
	} catch {
		return null;
	}
}

function save(o, s) {
	try {
		const f = stateFile(o);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(`${f}.tmp`, JSON.stringify({ v: 2, ...s }));
		renameSync(`${f}.tmp`, f);
	} catch {}
}

// The saved copy of a card: the reported fields, the comments seen, and the time of the last write
// seen (`at`, from the card's `changes` list). A project card (`ctx`) keeps no comment ids: its
// comments up to `at` count as seen.
const savedOf = c => ({
	key: c.key,
	...Object.fromEntries(FIELDS.map(f => [f, c[f]])),
	rev: c.rev,
	at: c.at,
	seen: c.ctx ? null : c.comments.map(x => x.id),
	...(c.ctx ? { ctx: 1 } : {}),
});

const norm = s => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The repo a folder sits in: the name of the folder that holds `.git` (for a git worktree, its main
 *  repo's folder). "" outside a git repo. */
export function repoOf(cwd) {
	for (let dir = cwd; dir; ) {
		const g = join(dir, ".git");
		try {
			if (statSync(g).isDirectory()) return basename(dir);
			const to = /^gitdir:\s*(.+)$/m.exec(readFileSync(g, "utf8"))?.[1]?.trim();
			const main = to && /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(resolve(dir, to))?.[1];
			return basename(main || dir);
		} catch {}
		const up = dirname(dir);
		if (up === dir) break;
		dir = up;
	}
	return "";
}

/** Home's project id for this chat, or "" (none). The chat's `project=` label first, matched against
 *  a project's id, name, spoken name and aliases (case and punctuation ignored); else its folder: a
 *  project whose `workspace.cwd` holds it or is the same repo, else a project named like the repo.
 *  Zero or several matches: "". */
export function projectFor(projects, labels, cwd) {
	const live = projects.filter(p => p && !p.archived);
	const names = p => [p.id, p.name, p.spoken, ...(p.aliases ?? [])].map(norm).filter(Boolean);
	const one = hits => (hits.length === 1 ? hits[0].id : "");
	const label = norm(labels.project);
	const byLabel = label ? one(live.filter(p => names(p).includes(label))) : "";
	if (byLabel || !cwd) return byLabel;
	const repo = repoOf(cwd);
	const byWorkspace = one(
		live.filter(p => {
			const w = p.workspace?.cwd;
			return !!w && (cwd === w || cwd.startsWith(`${w}/`) || (!!repo && basename(w) === repo));
		}),
	);
	if (byWorkspace || !repo) return byWorkspace;
	return one(live.filter(p => names(p).includes(norm(repo))));
}

/** This chat's Paseo labels, from `paseo ls --json` (the paseo command install.sh wrote to Home's
 *  env file as TB_PASEO_BIN; about 0.1-0.3 s, beside Home's calls). undefined when it cannot run in
 *  time or does not list this chat. */
function chatLabels(o) {
	if (!o.paseoBin) return Promise.resolve(undefined);
	const env = { ...process.env, ...(o.paseoHome ? { PASEO_HOME: o.paseoHome } : {}) };
	return new Promise(done => {
		execFile(o.paseoBin, ["ls", "-g", "--background", "--json"], { env, timeout: o.timeoutMs, maxBuffer: 64 << 20 }, (err, out) => {
			if (err) return done(undefined);
			try {
				const me = JSON.parse(out).find(a => a?.id === o.agent);
				done(me ? (me.labels ?? {}) : undefined);
			} catch {
				done(undefined);
			}
		});
	});
}

/** The cards this chat hears about, from Home's task list. `linked`: Home's own match (labels
 *  project=/task=, GET /agents byTask), a paseo://…/agent/<id> line in the card's Links, or the card's
 *  `from` (proposed by this chat). `inProject`: the cards of the chat's Home project, suggestions left
 *  out (those are agents' proposals); on these only a human's changes are told. */
function chatCards(o, list, byTask, project) {
	const link = new RegExp(`/agent/${o.agent.replace(/[^\w-]/g, "")}(?![\\w-])`);
	const linked = list.filter(t => byTask[t.id]?.some(a => a.agentId === o.agent) || t.from === o.agent || link.test(String(t.notes ?? "")));
	const inProject = project ? list.filter(t => t.project === project && t.status !== "suggested") : [];
	return { linked, inProject };
}

/** Ask Home for this chat's cards (plus every card in `known`, to see deleted and archived ones).
 *  `withProject`: also find the chat's project (the prompt does; stop and compact keep the project
 *  cards met before). `base`: the chat's first look, for project cards new to it.
 *  Throws when Home does not answer in time: the caller then prints and saves nothing. */
export async function look(o, known, { withProject = false, base } = {}) {
	const token = readFileSync(o.tokenFile, "utf8").replace(/\s+/g, "");
	if (!token) throw new Error("no token");
	const signal = AbortSignal.timeout(o.timeoutMs);
	const get = async path => {
		const r = await fetch(o.api + path, { headers: { authorization: `Bearer ${token}` }, signal });
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
		return r.json();
	};
	const [agents, tasks, projects, labels] = await Promise.all([
		get("/agents"),
		get("/tasks"),
		withProject ? get("/projects").catch(() => null) : null,
		withProject ? chatLabels(o) : undefined,
	]);
	const list = Array.isArray(tasks) ? tasks : [];
	const live = new Map(list.map(t => [t.id, t]));
	// null = not known this time (not asked; or Paseo gave no labels and the folder names none).
	const project = Array.isArray(projects) ? projectFor(projects, labels ?? {}, o.cwd ?? "") || (labels ? "" : null) : null;
	const { linked, inProject } = chatCards(o, list, agents?.byTask ?? {}, project);
	const newest1st = (a, b) => (live.get(b)?.updated ?? 0) - (live.get(a)?.updated ?? 0);
	// The chat's own cards (linked now, or met as linked before), newest first, at most MAX_CARDS.
	const mine = [...new Set([...linked.map(t => t.id), ...Object.keys(known).filter(id => !known[id].ctx)])].sort(newest1st).slice(0, MAX_CARDS);
	const taken = new Set(mine);
	// Project cards: the project's now, plus the ones met before that are still in it (all of them
	// while the project is not known). Past MAX_PROJECT_CARDS: the ones met before are carried as saved.
	const metBefore = Object.keys(known).filter(id => known[id].ctx && live.has(id) && (project === null || live.get(id).project === project));
	const ctxAll = [...new Set([...inProject.map(t => t.id), ...metBefore])].filter(id => !taken.has(id)).sort(newest1st);
	const ctx = new Set(ctxAll.slice(0, MAX_PROJECT_CARDS));
	const carry = ctxAll.slice(MAX_PROJECT_CARDS).filter(id => known[id]);

	// Cards removed from the board (deleted or archived), newest first, matched by key.
	const goneIds = [...mine.filter(id => !live.has(id)), ...Object.keys(known).filter(id => known[id].ctx && !live.has(id))];
	const removed = goneIds.length ? await get("/deleted") : [];
	const gone = goneIds.map(id => {
		const old = known[id];
		const r = (Array.isArray(removed) ? removed : []).find(x => x.key === old?.key);
		return { id, key: old?.key ?? id, how: r?.how === "archived" ? "archived" : "deleted", by: String(r?.by ?? ""), project: String(r?.project ?? ""), ctx: !!old?.ctx };
	});

	const cards = new Map();
	await Promise.all(
		[...mine.filter(id => live.has(id)), ...ctx].map(async id => {
			const t = live.get(id);
			const old = known[id];
			const isCtx = ctx.has(id);
			const changes = (Array.isArray(t.changes) ? t.changes : []).map(x => ({ at: Number(x.at) || 0, by: String(x.by ?? ""), fields: Array.isArray(x.fields) ? x.fields : [] }));
			// Comments: a linked card's when it changed (a new comment raises rev) or is new to us; a
			// project card's only when a human commented since the last look (since `base` if new).
			const since = old?.at ?? base;
			const need = isCtx
				? withProject && since !== undefined && changes.some(x => x.at > since && x.by !== AGENT_BY && x.fields.includes("comments"))
				: !old || old.rev !== t.rev || !old.seen;
			const detail = need ? await get(`/tasks/${id}`) : null;
			const comments = (detail?.comments ?? []).map(c => ({ id: String(c.id), by: String(c.by ?? ""), text: String(c.text ?? ""), at: Number(c.at) || 0 }));
			cards.set(id, {
				key: t.key,
				title: String(t.title ?? ""),
				status: t.status,
				priority: t.priority,
				due: t.due ?? null,
				project: t.project,
				notes: String(t.notes ?? ""),
				rev: t.rev ?? 0,
				updated: t.updated ?? 0,
				at: changes.length ? changes[changes.length - 1].at : 0,
				changes,
				ctx: isCtx,
				comments: detail ? comments : (old?.seen ?? []).map(cid => ({ id: cid, by: "", text: "", at: 0 })),
			});
		}),
	);
	return { cards, gone, project, carry };
}

const clip = (s, n) => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const day = d => {
	const t = new Date(`${d}T00:00:00Z`);
	return Number.isNaN(t.getTime()) ? d : `${DAY[t.getUTCDay()]} ${d}`;
};

/** Who wrote `field` since the saved copy, from the card's `changes` list (newest last). */
const writers = (old, c, field) => c.changes.filter(x => x.at > (old.at ?? 0) && x.fields.includes(field)).map(x => x.by);

/** The lines for what changed on one card since `old`. `human`: only a human's writes and comments
 *  (a project card's; the caller hides the other fields). */
function diffCard(old, c, human = false) {
	const out = [];
	const by = f => {
		const w = writers(old, c, f).filter(b => !human || b !== AGENT_BY);
		return w.length ? ` by ${w[w.length - 1]}` : "";
	};
	if (c.status !== old.status) out.push(c.status === "done" ? `${c.key} marked done${by("status")}` : `${c.key} moved to ${c.status}${by("status")}`);
	if (c.due !== old.due) out.push(c.due ? `${c.key} due moved to ${day(c.due)}${by("due")}` : `${c.key} due date removed${by("due")}`);
	if (c.title !== old.title) out.push(`${c.key} title changed: "${clip(c.title, 60)}"${by("title")}`);
	if (c.priority !== old.priority) out.push(`${c.key} priority now ${c.priority}${by("priority")}`);
	if (c.project !== old.project) out.push(`${c.key} moved to project ${c.project}${by("project")}`);
	if (c.notes !== old.notes) out.push(`${c.key} notes edited${by("notes")}`);
	const seen = x => (old.seen ? old.seen.includes(x.id) : x.at <= (old.at ?? 0));
	const fresh = c.comments.filter(x => !seen(x) && (!human || x.by !== AGENT_BY));
	if (fresh.length) {
		const last = fresh[fresh.length - 1];
		const who = [...new Set(fresh.map(x => x.by).filter(Boolean))].join(", ");
		const n = fresh.length === 1 ? "1 new comment" : `${fresh.length} new comments`;
		out.push(`${n} on ${c.key}${who ? ` (${who})` : ""}: ${clip(last.text, 60)}`);
	}
	return out;
}

/** A project card (in the chat's project, not linked to it): only what a human (anyone but the agent
 *  key) changed since the last look. A card met for the first time is told from the chat's first look
 *  (`base`): added or restored by a human since then, else the fields a human changed since then. */
function projectLines(old, c, base) {
	const from = old ?? (base === undefined ? null : { ...savedOf(c), at: base, seen: null });
	if (!from) return [];
	const human = f => writers(from, c, f).filter(b => b !== AGENT_BY);
	if (!old) {
		for (const [f, verb] of [["created", "added"], ["restored", "restored"]]) {
			const w = human(f);
			if (w.length) return [`card ${c.key} ${verb} by ${w[w.length - 1]}: "${clip(c.title, 60)}"`];
		}
	}
	// Diff against a copy where a field no human wrote reads as it is now (no line), and on a card new
	// to this chat a field a human wrote reads as unknown (a line with its value now).
	const view = { ...from };
	for (const f of FIELDS) view[f] = human(f).length ? (old ? from[f] : undefined) : c[f];
	return diffCard(view, c, true);
}

/** The saved copy after the agent's turn: take the fields only the agent wrote since `old`, keep
 *  the rest as they were, so a change by anyone else still shows on the next message. */
function absorb(old, c) {
	const mine = f => {
		const w = writers(old, c, f);
		return w.length > 0 && w.every(b => b === AGENT_BY);
	};
	const own = c.comments.filter(x => x.by === AGENT_BY).map(x => x.id);
	const next = { ...old, seen: old.seen ? [...new Set([...old.seen, ...own])] : null };
	for (const f of FIELDS) if (mine(f)) next[f] = c[f];
	const others = c.changes.some(x => x.at > (old.at ?? 0) && x.by !== AGENT_BY);
	// `at` and `rev` move on only when every write since the last look was the agent's. Otherwise the
	// next message still needs the older writes to say who changed what, and the old `rev` makes it
	// read the comments again (someone else may have commented).
	if (!others) Object.assign(next, { at: c.at, rev: c.rev });
	if (c.ctx) next.ctx = 1;
	else delete next.ctx;
	return next;
}

/** A linked card that is late or due today, once per card per day. */
function lateLines(cur, nudged, today) {
	const out = [];
	for (const [id, c] of cur) {
		if (c.ctx || !c.due || c.status === "done" || c.status === "suggested" || c.due > today || nudged[id] === today) continue;
		nudged[id] = today;
		out.push(c.due === today ? `${c.key} is due today` : `${c.key} is late: was due ${day(c.due)}`);
	}
	return out;
}

const cap = (lines, head, project) => {
	if (!lines.length) return "";
	const room = MAX_LINES - 1;
	const where = project ? `this chat's cards and project ${project}` : "the linked cards";
	const shown = lines.length > room ? [...lines.slice(0, room - 1), `+${lines.length - (room - 1)} more: read ${where} in Home`] : lines;
	return `${[head, ...shown].join("\n")}\n`;
};

function pruneNudged(n, cards) {
	return Object.fromEntries(Object.entries(n).filter(([id]) => id in cards));
}

const goneLine = g => {
	const by = g.by ? ` by ${g.by}` : "";
	return g.how === "deleted" ? `card ${g.key} deleted${by}: do not re-create it` : `card ${g.key} archived on the board${by}`;
};

/** The human's message arrived. Returns the text to show the agent ("" = nothing). */
export async function onPrompt(o) {
	const state = load(o);
	const l = await look(o, state?.cards ?? {}, { withProject: true, base: state?.base });
	if (!state) {
		save(o, { cards: Object.fromEntries([...l.cards].map(([id, c]) => [id, savedOf(c)])), nudged: {}, base: now(o) });
		return "";
	}
	// A project card's removal is told only when a human did it, in this chat's project.
	const told = g => !g.ctx || (g.by && g.by !== AGENT_BY && (l.project === null || g.project === l.project));
	const lines = l.gone.filter(told).map(goneLine);
	const cards = {};
	for (const [id, c] of l.cards) {
		const old = state.cards[id];
		if (c.ctx) lines.push(...projectLines(old, c, state.base));
		else if (old) lines.push(...diffCard(old, c));
		cards[id] = savedOf(c);
	}
	for (const id of l.carry) cards[id] = state.cards[id];
	lines.push(...lateLines(l.cards, state.nudged, o.today));
	save(o, { cards, nudged: pruneNudged(state.nudged, cards), base: state.base ?? now(o) });
	return cap(lines, HEAD, l.project);
}

/** The agent's turn ended: absorb its own writes, leave everyone else's for the next message. */
export async function onStop(o) {
	const state = load(o);
	if (!state) return; // the first look happens on the first human message
	const l = await look(o, state.cards);
	const cards = { ...state.cards };
	for (const g of l.gone) if (g.by === AGENT_BY) delete cards[g.id];
	for (const [id, c] of l.cards) cards[id] = state.cards[id] ? absorb(state.cards[id], c) : savedOf(c);
	save(o, { cards, nudged: state.nudged, base: state.base });
}

/** After a compaction: name the linked cards and where they stand. Saves the linked cards' copy (the
 *  line names them); project cards and removed cards keep their copy, so their changes still show. */
export async function onCompact(o) {
	const state = load(o);
	const l = await look(o, state?.cards ?? {});
	const mine = [...l.cards].filter(([, c]) => !c.ctx);
	const cards = { ...(state?.cards ?? {}), ...Object.fromEntries(mine.map(([id, c]) => [id, savedOf(c)])) };
	save(o, { cards, nudged: state ? pruneNudged(state.nudged, cards) : {}, base: state ? state.base : now(o) });
	if (!mine.length) return "";
	const parts = mine.map(([, c]) => `${c.key} ${c.status}${c.due && c.status !== "done" ? ` (due ${day(c.due)})` : ""}: ${clip(c.title, 50)}`);
	return `Home cards linked to this chat: ${parts.join("; ")}.\n`;
}

/** One event with the 2 s cap: never throws, never waits longer than the budget. "" = print nothing.
 *  `event` is "prompt" (needs `prompt`), "stop" or "compact". `cwd`: the chat's folder, when the
 *  caller knows it (Claude Code's payload). */
export async function handle(event, { agent = process.env.PASEO_AGENT_ID ?? "", prompt = "", cwd = "" } = {}) {
	if (!agent) return ""; // not a Paseo chat
	try {
		const o = optsFromEnv(agent, cwd);
		return await Promise.race([
			(async () => {
				if (event === "prompt") return typeof prompt === "string" && !isAgentInput(prompt) ? await onPrompt(o) : "";
				if (event === "compact") return await onCompact(o);
				if (event === "stop") await onStop(o);
				return "";
			})().catch(() => ""),
			new Promise(r => setTimeout(() => r(""), o.timeoutMs + 500).unref?.()),
		]);
	} catch {
		return "";
	}
}
