// Claude Code entry for the home-changes hook (wired in ~/.claude/settings.json by install.sh):
//   UserPromptSubmit           → the human's message: print the board changes as context
//   Stop                       → absorb the agent's own writes (prints nothing)
//   SessionStart, source compact → after a compaction: name the linked cards
// Silent on any error, and exits 0 always, so the chat is never blocked. Logic: lib.mjs.
import { handle } from "./lib.mjs";

let raw = "";
try {
	for await (const chunk of process.stdin) raw += chunk;
	const p = JSON.parse(raw);
	const name = p.hook_event_name;
	let out = "";
	if (name === "UserPromptSubmit") out = await handle("prompt", { prompt: p.prompt, cwd: typeof p.cwd === "string" ? p.cwd : "" });
	else if (name === "Stop") await handle("stop");
	else if (name === "SessionStart" && p.source === "compact") out = await handle("compact");
	if (out) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: out } }));
} catch {}
process.exit(0);
