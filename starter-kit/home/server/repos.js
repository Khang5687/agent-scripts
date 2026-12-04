/* =====================================================================
   REPOS: where a task's `<repo>:<path>` link opens. Each folder in the git dir (default ~/git)
   whose origin is on GitHub maps its folder name to its GitHub page; the folder name is what
   agents write (e.g. wedding-invite → github.com/<owner>/thelink-events). Read only, cached.
   ===================================================================== */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const TTL_MS = 10 * 60 * 1000;

/* git@github.com:o/r(.git), https://github.com/o/r(.git), ssh://git@github.com/o/r → https://github.com/o/r */
export function githubUrl(remote) {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(remote || '').trim());
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}

/* The origin url from a .git/config text, or null. */
export function originOf(config) {
  let inOrigin = false;
  for (const line of String(config).split('\n')) {
    const s = line.trim();
    if (s.startsWith('[')) inOrigin = /^\[remote\s+"origin"\]$/.test(s);
    else if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/.exec(s);
      if (m) return m[1].trim();
    }
  }
  return null;
}

export class Repos {
  constructor(gitDir) {
    this.gitDir = gitDir;
    this.cache = null;
    this.at = 0;
  }

  async map() {
    if (this.cache && Date.now() - this.at < TTL_MS) return this.cache;
    const repos = {};
    const owners = {};
    const names = await readdir(this.gitDir).catch(() => []);
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const cfg = await readFile(join(this.gitDir, n, '.git', 'config'), 'utf8').catch(() => null);
      const url = cfg && githubUrl(originOf(cfg));
      if (!url) continue;
      repos[n] = url;
      const o = url.split('/')[3];
      owners[o] = (owners[o] || 0) + 1;
    }
    // For repos not cloned here (only on the other machine): guess the most common owner.
    const owner = Object.entries(owners).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    this.cache = { repos, owner };
    this.at = Date.now();
    return this.cache;
  }
}
