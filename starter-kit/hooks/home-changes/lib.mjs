// Home "what changed" hook. The human edits cards in Home (done, due, title, comments, delete) while
// an agent works. On the human's next message this tells the agent what changed on the cards linked
// to its chat: ask Home, compare with the copy saved at the last look, print at most 8 lines,
// nothing when nothing changed.
//   prompt   diff against the saved copy, print the lines, save the new copy; also one line per card
//            that is late or due today (once per card per day)
//   stop     save the copy again so the agent's own writes never echo next time. A field is absorbed
//            only when every write to it since the last look was the agent token's (the card's
//            `changes` list says who wrote what); a field the human touched during the turn stays
//            unseen until the next message, so it is not lost. The agent's own comments and deletes
//            are absorbed the same way.
//   compact  one line naming the linked cards and their status; saves the copy
// First run for a chat: the copy is saved silently. Home down, slow (2 s in all), token missing:
// prints nothing, saves nothing, never blocks. Copy: $XDG_STATE_HOME/starter-kit/home-changes/<chat>.json.
// Which cards a chat hears about is decided in one place, chatCards() below.
// Plain JavaScript on purpose: it runs under Node 22+ (Claude Code hooks) and inside OMP (Bun).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAX_LINES = 8;
const MAX_CARDS = 12;
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// The `by` Home writes for the agent token (install.sh makes it with the name "agent").
const AGENT_BY = "agent";
// The card fields the hook reports, by their names in the card's `changes` list.
const FIELDS = ["status", "due", "title", "priority", "project", "notes"];
export const HEAD = "Home board changes on cards linked to this chat:";

/** Home's API address: $TB_API, else the port install.sh wrote to ~/.config/task-board/env. */
function apiFromConfig() {
	try {
		const env = readFileSync(join(homedir(), ".config", "task-board", "env"), "utf8");
		const port = /^TB_PORT='?(\d+)'?$/m.exec(env)?.[1];
		if (port) return `http://127.0.0.1:${port}/api/v1`;
	} catch {}
	return "http://127.0.0.1:9830/api/v1";
}

export function optsFromEnv(agent) {
	const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	const t = new Date();
	const pad = n => String(n).padStart(2, "0");
	return {
		agent,
		api: process.env.TB_API || apiFromConfig(),
		tokenFile: process.env.TB_TOKEN_FILE || join(homedir(), ".config", "task-board", "agent.token"),
		stateDir: join(state, "starter-kit", "home-changes"),
		today: process.env.HOME_CHANGES_TODAY || `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`,
		timeoutMs: Number(process.env.HOME_CHANGES_TIMEOUT_MS) || 2000,
	};
}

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
		return s?.v === 2 && s.cards && typeof s.cards === "object" ? { v: 2, cards: s.cards, nudged: s.nudged ?? {} } : null;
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
// seen (`at`, from the card's `changes` list).
const savedOf = c => ({
	key: c.key,
	...Object.fromEntries(FIELDS.map(f => [f, c[f]])),
	rev: c.rev,
	at: c.at,
	seen: c.comments.map(x => x.id),
});

/** The cards this chat hears about, from Home's task list: Home's own match (labels project=/task=,
 *  GET /agents byTask), a paseo://…/agent/<id> line in the card's Links, or the card's `from`
 *  (proposed by this chat). To widen it (say, every card of the chat's project), change only this. */
function chatCards(o, list, byTask) {
	const link = new RegExp(`/agent/${o.agent.replace(/[^\w-]/g, "")}(?![\\w-])`);
	return list.filter(t => byTask[t.id]?.some(a => a.agentId === o.agent) || t.from === o.agent || link.test(String(t.notes ?? "")));
}

/** Ask Home for this chat's cards (plus every card in `known`, to see deleted and archived ones).
 *  Throws when Home does not answer in time: the caller then prints and saves nothing. */
export async function look(o, known) {
	const token = readFileSync(o.tokenFile, "utf8").replace(/\s+/g, "");
	if (!token) throw new Error("no token");
	const signal = AbortSignal.timeout(o.timeoutMs);
	const get = async path => {
		const r = await fetch(o.api + path, { headers: { authorization: `Bearer ${token}` }, signal });
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
		return r.json();
	};
	const anyKnownGone = list => Object.keys(known).some(id => !list.some(t => t.id === id));
	const [agents, tasks] = await Promise.all([get("/agents"), get("/tasks")]);
	const list = Array.isArray(tasks) ? tasks : [];
	// Cards removed from the board (deleted or archived), newest first, matched by key.
	const removed = anyKnownGone(list) ? await get("/deleted") : [];
	const live = new Map(list.map(t => [t.id, t]));
	const linked = chatCards(o, list, agents?.byTask ?? {});
	const ids = new Set([...linked.map(t => t.id), ...Object.keys(known)]);
	// Newest cards first, at most MAX_CARDS.
	const order = [...ids].sort((a, b) => (live.get(b)?.updated ?? 0) - (live.get(a)?.updated ?? 0)).slice(0, MAX_CARDS);

	const cards = new Map();
	const gone = [];
	await Promise.all(
		order.map(async id => {
			const t = live.get(id);
			const old = known[id];
			if (!t) {
				const r = (Array.isArray(removed) ? removed : []).find(x => x.key === old?.key);
				gone.push({ id, key: old?.key ?? id, how: r?.how === "archived" ? "archived" : "deleted", by: String(r?.by ?? "") });
				return;
			}
			// Comments only when the card changed (a new comment raises rev) or is new to us.
			const detail = !old || old.rev !== t.rev ? await get(`/tasks/${id}`) : null;
			const comments = (detail?.comments ?? []).map(c => ({ id: String(c.id), by: String(c.by ?? ""), text: String(c.text ?? "") }));
			const changes = (Array.isArray(t.changes) ? t.changes : []).map(x => ({ at: Number(x.at) || 0, by: String(x.by ?? ""), fields: Array.isArray(x.fields) ? x.fields : [] }));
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
				comments: detail ? comments : (old?.seen ?? []).map(cid => ({ id: cid, by: "", text: "" })),
			});
		}),
	);
	return { cards, gone };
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

/** The lines for what changed on one card since `old`. */
function diffCard(old, c) {
	const out = [];
	const by = f => {
		const w = writers(old, c, f);
		return w.length ? ` by ${w[w.length - 1]}` : "";
	};
	if (c.status !== old.status) out.push(c.status === "done" ? `${c.key} marked done${by("status")}` : `${c.key} moved to ${c.status}${by("status")}`);
	if (c.due !== old.due) out.push(c.due ? `${c.key} due moved to ${day(c.due)}${by("due")}` : `${c.key} due date removed${by("due")}`);
	if (c.title !== old.title) out.push(`${c.key} title changed: "${clip(c.title, 60)}"${by("title")}`);
	if (c.priority !== old.priority) out.push(`${c.key} priority now ${c.priority}${by("priority")}`);
	if (c.project !== old.project) out.push(`${c.key} moved to project ${c.project}${by("project")}`);
	if (c.notes !== old.notes) out.push(`${c.key} notes edited${by("notes")}`);
	const fresh = c.comments.filter(x => !old.seen.includes(x.id));
	if (fresh.length) {
		const last = fresh[fresh.length - 1];
		const who = [...new Set(fresh.map(x => x.by).filter(Boolean))].join(", ");
		const n = fresh.length === 1 ? "1 new comment" : `${fresh.length} new comments`;
		out.push(`${n} on ${c.key}${who ? ` (${who})` : ""}: ${clip(last.text, 60)}`);
	}
	return out;
}

/** The saved copy after the agent's turn: take the fields only the agent wrote since `old`, keep
 *  the rest as they were, so a change by anyone else still shows on the next message. */
function absorb(old, c) {
	const mine = f => {
		const w = writers(old, c, f);
		return w.length > 0 && w.every(b => b === AGENT_BY);
	};
	const next = { ...old, seen: [...new Set([...old.seen, ...c.comments.filter(x => x.by === AGENT_BY).map(x => x.id)])] };
	for (const f of FIELDS) if (mine(f)) next[f] = c[f];
	const others = c.changes.some(x => x.at > (old.at ?? 0) && x.by !== AGENT_BY);
	// `at` and `rev` move on only when every write since the last look was the agent's. Otherwise the
	// next message still needs the older writes to say who changed what, and the old `rev` makes it
	// read the comments again (someone else may have commented).
	if (!others) Object.assign(next, { at: c.at, rev: c.rev });
	return next;
}

/** A linked card that is late or due today, once per card per day. */
function lateLines(cur, nudged, today) {
	const out = [];
	for (const [id, c] of cur) {
		if (!c.due || c.status === "done" || c.status === "suggested" || c.due > today || nudged[id] === today) continue;
		nudged[id] = today;
		out.push(c.due === today ? `${c.key} is due today` : `${c.key} is late: was due ${day(c.due)}`);
	}
	return out;
}

const cap = (lines, head) => {
	if (!lines.length) return "";
	const room = MAX_LINES - 1;
	const shown = lines.length > room ? [...lines.slice(0, room - 1), `+${lines.length - (room - 1)} more: read the linked cards in Home`] : lines;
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
	const l = await look(o, state?.cards ?? {});
	if (!state) {
		save(o, { cards: Object.fromEntries([...l.cards].map(([id, c]) => [id, savedOf(c)])), nudged: {} });
		return "";
	}
	const lines = l.gone.map(goneLine);
	const cards = {};
	for (const [id, c] of l.cards) {
		const old = state.cards[id];
		if (old) lines.push(...diffCard(old, c));
		cards[id] = savedOf(c);
	}
	lines.push(...lateLines(l.cards, state.nudged, o.today));
	save(o, { cards, nudged: pruneNudged(state.nudged, cards) });
	return cap(lines, HEAD);
}

/** The agent's turn ended: absorb its own writes, leave everyone else's for the next message. */
export async function onStop(o) {
	const state = load(o);
	if (!state) return; // the first look happens on the first human message
	const l = await look(o, state.cards);
	const cards = { ...state.cards };
	for (const g of l.gone) if (g.by === AGENT_BY) delete cards[g.id];
	for (const [id, c] of l.cards) cards[id] = state.cards[id] ? absorb(state.cards[id], c) : savedOf(c);
	save(o, { cards, nudged: state.nudged });
}

/** After a compaction: name the linked cards and where they stand. */
export async function onCompact(o) {
	const state = load(o);
	const l = await look(o, state?.cards ?? {});
	const cards = Object.fromEntries([...l.cards].map(([id, c]) => [id, savedOf(c)]));
	save(o, { cards, nudged: state ? pruneNudged(state.nudged, cards) : {} });
	if (!l.cards.size) return "";
	const parts = [...l.cards.values()].map(c => `${c.key} ${c.status}${c.due && c.status !== "done" ? ` (due ${day(c.due)})` : ""}: ${clip(c.title, 50)}`);
	return `Home cards linked to this chat: ${parts.join("; ")}.\n`;
}

/** One event with the 2 s cap: never throws, never waits longer than the budget. "" = print nothing.
 *  `event` is "prompt" (needs `prompt`), "stop" or "compact". */
export async function handle(event, { agent = process.env.PASEO_AGENT_ID ?? "", prompt = "" } = {}) {
	if (!agent) return ""; // not a Paseo chat
	try {
		const o = optsFromEnv(agent);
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
