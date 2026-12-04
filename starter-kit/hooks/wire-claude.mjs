// Adds the kit's hooks to Claude Code's settings, keeping everything else in the file.
//   node wire-claude.mjs <settings.json> <hook command>
// Safe to run again: the kit's old entries (any command under /starter-kit/hooks/) are replaced,
// never doubled. A settings file that is not valid JSON is left alone (exit 1).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [file, command] = process.argv.slice(2);
if (!file || !command) {
	console.error("usage: node wire-claude.mjs <settings.json> <hook command>");
	process.exit(2);
}
let settings = {};
if (existsSync(file)) {
	try {
		settings = JSON.parse(readFileSync(file, "utf8") || "{}");
	} catch {
		console.error(`${file} is not valid JSON; left as it is`);
		process.exit(1);
	}
}
const ours = h => typeof h?.command === "string" && h.command.includes("/starter-kit/hooks/");
const hooks = (settings.hooks ??= {});
// Event → matcher. SessionStart only after a compaction; the others match every time.
const wanted = { UserPromptSubmit: undefined, Stop: undefined, SessionStart: "compact" };
for (const [event, matcher] of Object.entries(wanted)) {
	const groups = (hooks[event] ?? [])
		.map(g => ({ ...g, hooks: (g.hooks ?? []).filter(h => !ours(h)) }))
		.filter(g => g.hooks.length);
	groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout: 5 }] });
	hooks[event] = groups;
}
mkdirSync(dirname(file), { recursive: true });
writeFileSync(`${file}.tmp`, `${JSON.stringify(settings, null, 2)}\n`);
renameSync(`${file}.tmp`, file);
