// OMP extension for the home-changes hook. install.sh links it as
// ~/.omp/agent/extensions/home-changes.js. Main chat only (OMP's own subagents share the chat's
// Paseo id and must not eat its changes).
//   input        → the human's message: the board changes go in a hidden message for that turn
//   agent_end    → the turn is over: absorb the agent's own writes
//   session_compact → after a compaction: a hidden note naming the linked cards, next turn
// Silent on any error. Logic: lib.mjs.
import { handle } from "./lib.mjs";

export default function homeChanges(pi) {
	let pending = "";
	const main = ctx => ctx?.agent?.kind !== "sub";
	const note = content => ({ customType: "home-changes", content, display: false, attribution: "agent" });

	pi.on("input", async (e, ctx) => {
		pending = "";
		if (!main(ctx) || typeof e?.text !== "string") return;
		pending = await handle("prompt", { prompt: e.text });
	});

	pi.on("before_agent_start", async (_e, ctx) => {
		if (!main(ctx) || !pending) return;
		const content = pending;
		pending = "";
		return { message: note(content) };
	});

	pi.on("agent_end", async (e, ctx) => {
		if (e?.willContinue || !main(ctx)) return;
		await handle("stop");
	});

	pi.on("session_compact", async (_e, ctx) => {
		if (!main(ctx)) return;
		const content = await handle("compact");
		if (content) pi.sendMessage(note(content), { deliverAs: "nextTurn" });
	});
}
