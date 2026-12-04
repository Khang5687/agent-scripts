/* Make (or replace) an API token. Prints only where the raw token went, never the token.
   Usage: node server/token.js <name> <preset: agent|voice|owner|owner-app> <output file>
   The output file gets the raw token on one line, mode 0600. The server keeps only its hash.
   `owner-app` = an app acting for the owner (the Paseo Tasks plugin: name `paseo-tasks`). */
import { writeFile, mkdir, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { addToken } from './auth.js';

const [name, preset, out] = process.argv.slice(2);
if (!name || !preset || !out) {
  console.error('usage: node server/token.js <name> <agent|voice|owner|owner-app> <output file>');
  process.exit(2);
}
const tokensFile = process.env.TB_TOKENS_FILE || join(homedir(), '.config/task-board/tokens.json');
await mkdir(dirname(tokensFile), { recursive: true, mode: 0o700 });
await mkdir(dirname(out), { recursive: true, mode: 0o700 });
const raw = await addToken(tokensFile, name, preset);
await writeFile(out, raw + '\n', { mode: 0o600 });
await chmod(out, 0o600);
console.log(`token "${name}" (${preset}) written to ${out}; hash stored in ${tokensFile}`);
