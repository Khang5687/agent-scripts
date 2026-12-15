---
name: agent-broker
description: "Use for Netlify, Vercel, Supabase, Apify, Cloudflare (wrangler) or ElevenLabs work (deploys, logs, SQL, migrations, actors, Workers/Pages, text to speech), API tokens or .env secrets, Docker Compose secrets on a Linux homelab, adding a project/account, or turning an MCP server on for a project (agent-broker mcp; REA, Cloudflare). Website logins: the agent-vault skill."
---

# Agent broker

The owner has several logins per service. Tokens live only in the **broker** (user `_deployer`, unreadable to
agents). Two layers:

- **Account stack**: one login per service (e.g. stack `acme` = Acme's Netlify + Supabase; stack `global` = default fallback for general projects). Tokens stored once.
- **Project**: a folder, its stack, and the one site / database it may touch (pinned). Nothing else: build folders and
  other settings stay in the project's own files (`netlify.toml`, `vercel.json`, `.actor/`, `supabase/config.toml`),
  read by the real CLI on every call.

**The folder picks the project.** Run `agent-broker` from inside the project folder. Never name an account, site id or
project ref. `gh` is separate (one GitHub account, logged in normally, never touched or logged out by the broker).
## Use it

```sh
agent-broker whoami      # this folder's project, stack, site, database
agent-broker help        # every action
agent-broker <service> <action> [options]
```

- **Deploy**: build as yourself first, then `agent-broker netlify deploy --message "..."` (a draft). It runs
  `netlify deploy --no-build` on the pinned site: netlify.toml `publish` picks the folder, or pass `--dir out`;
  `--prod`, `--alias`, `--functions`, `--json` ... pass through (`agent-broker help`). Add `--prod` only when the owner
  asks (credits). Vercel: `mkdir -p .vercel && agent-broker vercel settings > .vercel/project.json`, `vercel build`,
  `agent-broker vercel deploy`.
- **Supabase**: `query "select ..."` is read-only; `migrate [--dry-run]` applies `supabase/migrations`;
  `functions-deploy [name...] [--no-verify-jwt] [--import-map supabase/F] [--jobs N]` deploys Edge Functions
  (`supabase/functions/<name>`) to the pinned project, all of them when no name is given. Both copy only the
  `supabase/` folder. `functions-deploy` bundles on Supabase's side (`--use-api`: no Docker in the sandbox) and does
  not offer `--prune` (it deletes the project's other functions: the owner's to run) or `--project-ref`. Secrets for
  functions are not set by the broker. Any other write is `admin-query "..."`, which waits: ask the owner to run
  `agent-broker-admin approve <id>`, then `agent-broker result <id>`.
- **Copies**: deploys and pushes (netlify, vercel, apify, cloudflare) copy the whole project folder, git-ignored files included
  (build output is often ignored), so a big ignored folder (test runs, APKs) makes them slow. The broker user reads
  your folders through your group: a worktree inside a private folder (`mktemp -d`, mode 700) is refused; use
  `mkdir` or `chmod 750`.
- **Apify**: `push [--dir <actor folder>]`, `info|builds|runs <actor>`, `logs <run-id>`, `call <actor> --input-file F`,
  `pull <actor> | tar -x`.
- **Cloudflare** (wrangler; needs `CLOUDFLARE_API_TOKEN` in the stack and `--cloudflare-account ID` on the project):
  build first, then `cloudflare deploy [--env E] [--config F] [--dry-run]` (Workers; `wrangler.jsonc|json|toml` in the
  folder), `deployments [--env E]`, and for Pages `pages-deploy --dir <built folder> [--branch B]` /
  `pages-deployments` (the Pages project is the project's pin, `--cloudflare-pages NAME`). wrangler runs in the sandbox
  with a throwaway HOME. The broker refuses a config that names another `account_id` or has a `[build]` section
  (wrangler would run that command with the token present: build yourself, then deploy). That is accident
  prevention: the token decides what a deploy can reach, so give the owner a token scoped to what the project needs.
  Not offered: `login`, `secret`, `kv`, `r2`, `d1`, `--var`, `--route`, `--name`; those are the owner's.
- **ElevenLabs** (needs `ELEVENLABS_API_KEY` in the stack and `--elevenlabs` on the project; plain REST calls, no CLI):
  `voices`, `usage` (characters used / limit), and `tts <voice-id> (--text T | --text-file F) [--model M] [--format F] > out.mp3`
  (audio on stdout, so redirect it; the text file is read from your project; up to 20000 characters). `tts` spends the
  owner's characters: run it only when asked.
- **Plain CLIs** (`netlify`, `supabase`, `apify`, `vercel`, `wrangler`) do local work only (`netlify dev`, `supabase start`,
  `vercel build`); account commands stop with a pointer here. For owner manual CLI work with personal global logins,
  pass `--global` (e.g. `netlify deploy --global`) or set `export AGENT_BROKER_BYPASS=1`.
- **Scripts that need a token while running** (nightly jobs, backups) run on GitHub Actions: `gh workflow run ...`.
- **Tokens stay unread**: `.env` secrets, token files, CLI configs, `~/Secrets/*.kdbx`. Never put one in a file,
  argument, log or reply.
- **Errors** "no ... token" or a missing action: stop and ask the owner to run the wizard. `--project NAME` exists
  only for a folder that holds two projects (the error names them).
- **`agent-broker-admin`** is the owner's: it makes a Touch ID prompt on their screen (Linux: a password prompt). Run it
  only when asked.

## MCP servers

`agent-broker mcp list | add <name> | rm <name>`: one catalog of MCP servers (`broker/bin/mcp-catalog.json`); each project turns on only what it needs.
Run it in the project folder (the git top level of the folder you are in; the folder need not be a registered broker project).

- `mcp list`: every catalog server, and `on` / `off` for this folder (`on*`: the entry in the file differs from the catalog, so the broker leaves it alone).
- `mcp add <name>`: writes the server into the project's root `.mcp.json` (`{"mcpServers": {...}}`; OMP and Claude Code both read it; OMP starts the server on first use, Claude Code asks once to approve the file). Free servers (`account: none`, today `rea`) you turn on yourself when the task needs them. Entries you or the owner wrote by hand stay untouched; `add` never overwrites a different entry of the same name.
- `mcp rm <name>`: removes that one entry. The file goes too only when nothing else is in it.
- It runs as you, not as the broker user (it only writes your project file; for an account server it asks the broker one question, below). Codex (`.codex/config.toml`) is not covered.

### Account servers (today `cloudflare-api`, key `CLOUDFLARE_API_TOKEN`)

The token is never in a file and never in your chat. The owner says yes once, with one sudo password, the way `agent-vault add --for` does.

**What you do** (the folder must be a registered broker project: its account stack is where the token lives; if it is not, ask Ken which stack, then `agent-broker init --stack <stack>`):

1. `agent-broker mcp add cloudflare-api`. With no live yes it changes nothing, prints a line `Ask Ken to run:  sudo agent-broker-admin mcp-allow cloudflare-api --for <folder>`, and **exits 3**. Give Ken that command as a numbered `C` command (the project-folder path is already in it) and keep working.
2. Ken runs it. It prints `Project <name> (<folder>)`, asks for the token (hidden) only if the stack has none, then for how long: `2 two hours`, `3 always`, `n` no, or a length (`30m 3h 7d 1w`). Saving the token in that run is part of the same yes. **There is no "once"** for an MCP server: it connects again and again, so a single use has no meaning; typing `1` is refused.
3. When Ken says it is done, run `mcp add cloudflare-api` again. It writes the entry and exits 0. `mcp list` shows `account CLOUDFLARE_API_TOKEN: token stored in stack <s>; the owner's yes: until <time>` (never a value).
4. When the time ends the header command prints nothing and the server stops connecting (401). `mcp add` then says `ended ...` and prints the same command again. `mcp rm cloudflare-api` removes the entry; it does not end Ken's yes. Ken ends it with `sudo agent-broker-admin mcp-revoke cloudflare-api --for <folder>` (or `mcp-revoke all`).

**The entry** (`.mcp.json`, one entry serves OMP and Claude Code; each ignores the field it does not read):

```json
"cloudflare-api": {
  "type": "http",
  "url": "https://mcp.cloudflare.com/mcp",
  "headers": { "Authorization": "!/usr/local/bin/agent-broker mcp-header cloudflare-api" },
  "headersHelper": "/usr/local/bin/agent-broker mcp-header cloudflare-api --json"
}
```

- OMP runs a header value that starts with `!` as a command in the project folder (10 s) and uses its stdout. Claude Code runs `headersHelper` (JSON on stdout, 10 s, on every connect and on 401/403) and lets it win over `headers`. Neither caches the answer in the file.
- `agent-broker mcp-header <server> [--json]` (runs as the broker user, like `key`) prints `Bearer <token>` (or `{"Authorization":"Bearer <token>"}`) only when **all** hold: the caller's cgroup is the one in group `omp`'s program grant and an ancestor process was started from that grant's folder or granted name (the same check as `key`); the folder is a registered project; that project has a live yes for the server; the stack holds the token. Exit 2 refused, 3 no stored token. The audit line holds the server, project, result and process chain, never a value.
- Claude Code also needs: the folder trusted (it runs project-file helpers only after the trust dialog); its program name granted in group `omp` (`agent-broker-admin apply --group omp --omp-exe <dir> --omp-name claude --add-grant-omp <KEY>`, the `--omp-exe` the same as OMP's); and its process in the same cgroup unit as the grant. Not verified on the live host.
- If a client cannot run the command it sends the literal `!...` text or nothing; the server answers 401. Nothing leaks.

**What the guard does not stop.** It is a guard, not a wall (like `key`). Your own shell call runs under the same OMP or Claude process as the header command, so it passes the same checks: you could run `agent-broker mcp-header cloudflare-api` yourself and see the token. **Do not.** Treat the output as a secret: never run it, never print it, never put it in a file. The guard stops other programs, other cgroups and projects with no yes; it cannot tell OMP's header call from your shell tool. It also trusts the folder the caller is in, so "this project" is recorded, not proven. Ken's yes ends the use of the token at the next connect; a connection already open keeps working until it drops. The agent-home shell guard (`hooks/secret-guard`) refuses `agent-broker mcp-header` and `agent-broker key` in agent shell calls (since 2026-12-14); OMP's own header resolution is not a shell tool call, so it still works.

**Install** (owner, once): `sudo ./install.sh` (copies `bin/*.mjs`, the catalog and the changed `agent-broker-admin` wrapper; no sudoers change, the broker's rule already covers `mcp-status` and `mcp-header`). Group `omp` with a program grant must exist (`omp-move` makes it).

## Logins (agent-vault)

Signing in to a website with one of Ken's logins is the **agent-vault** skill (`agent-vault list | fill | site | grants`).

## New project

"Not inside a registered project" means a new project. Ask the user which stack (`agent-broker stacks`); if a stack
named `global` exists, omitting `--stack` defaults to `global`. In the project folder:

```sh
agent-broker init [--stack <name>] --list    # the stack's sites / databases, and which are free
agent-broker init [--stack <name>] [--netlify-site ID | --netlify-new NAME] [--supabase-ref REF] [--apify]
                  [--cloudflare-account ID [--cloudflare-pages NAME]] [--elevenlabs]
agent-broker attach --supabase-ref REF       # later: add a service the project does not have yet
```

- `init` registers the git repo root (`--here`: this exact folder) and writes the block into the project's
  `AGENTS.md` / `CLAUDE.md` (refresh: `agent-broker agents-md --write`). No owner approval: it only claims a folder
  nobody owns, on an existing stack, with a site / database of that stack's account that no other project uses.
- `--netlify-new` creates a free Netlify site. A new Supabase project costs money: ask the user to create it on
  supabase.com, then `attach --supabase-ref`. A Supabase ref also gets a read-only database user (`--no-reader` skips).
- A stack that does not exist yet, or lacks a token: the owner adds it with the wizard (menu 1 or 2; on Linux, which
  has no wizard: "Owner: Linux commands", step 3).

## Owner: the wizard

In your own Terminal app:

```sh
~/git/agent-scripts/skills/agent-broker/scripts/wizard.sh      # macOS only; Linux: "Owner: Linux commands"
```

Menu: 1 Add an account stack · 2 Replace a token (one place, every project on the stack) · 3 Add a project
(optional; agents use `init`) · 4 Move a project to another stack · 5 Add a folder (second clone) · 6 AGENTS.md text ·
7 Set up / update. Each save asks for Touch ID once. Git worktrees of a registered repo work without adding them.

Setup / update installs `broker/` to `/opt/agent-broker` (own Node and CLIs), `/usr/local/bin/agent-broker{,-admin}`,
the sudo rule `/etc/sudoers.d/agent-broker` (password every time), and the CLI guard (`/opt/agent-broker/guard`, first
in `PATH` via one line in `~/.zshenv` and `~/.zshrc`). Owner bypass for a real CLI: its full path (`which -a netlify`).
Changing the broker: edit `broker/`, `cd broker && npm test` (fakes only, no real service), then wizard → 7 (Mac) or
the Linux install command below.

## Linux (homelab)

The cloud actions above (`netlify`, `vercel`, `supabase`, `apify`, `cloudflare`, `elevenlabs`), `init`, `whoami` and `compose` all run on Linux. The
cloud CLIs run in a bwrap sandbox that cannot read the broker's folders; without the owner's AppArmor file (Owner
section, step 2) a cloud action stops with one line that names the fix. The broker's home is `/home/_deployer`, its
copy `/opt/agent-broker`; the CLI guard goes first in `PATH` through the owner's `.profile`, `.bashrc` (top of the file)
and `.bash_profile` (a shell that reads none of them, such as plain `bash -c`, is not covered).

**Network: IPv4 first.** The broker resolves names IPv4 first (its own calls, `pg`, and the Node CLIs through
`NODE_OPTIONS=--dns-result-order=ipv4first`), because a broken IPv6 route made Node fetch to `api.supabase.com` fail
with "fetch failed" / ETIMEDOUT (Omen, 2026-11). A failed call now prints its cause without secrets, for example
`fetch failed [host api.supabase.com]: ETIMEDOUT at 2600:...:443 (IPv6)`. The `supabase` CLI itself is a Go binary: it
ignores that setting (its own resolver; not changed, not tested). If it still fails on a broken IPv6 route, the owner's
option is `precedence ::ffff:0:0/96 100` in `/etc/gai.conf` (IPv4 first for every program on the host; not done).

```sh
agent-broker health      # one line, exit 0 = the broker can serve every key its groups promise; waiting token copies are notes
agent-broker stacks      # marks: follows_mac (changed on the Mac only), shared (copied to another machine)
agent-broker compose ps | up -d | logs --tail 100 app | pull | down     # instead of docker compose, in the stack folder
agent-broker compose --profile mcp up -d                                 # -f F, --profile, --dry-run before the command
agent-broker compose exec -T db psql -U app < dump.sql                   # stdin passes through; use -T
```

- A compose stack folder is a project; its secrets live in the broker, its `.env` keeps only the non-secret settings.
- Runs in the registered folder only (never a git worktree of it: same Compose project name = live containers).
  `--env-file`, `-p`, `--project-directory` are not offered; drop `--env-file .env` from old runbook commands. `-f`
  takes a file inside the project (not `-`, not a remote reference). Only `exec` gets your stdin.
- Plain `docker compose` there fails on `${VAR:?set VAR}`: that is the cue to use the broker. `docker logs <container>`
  and `docker ps` need no secrets.
- Output is scrubbed of stored values; `compose config` shows `[secret]`.
- Offered commands, one table in `bin/compose-guard.mjs` (a test keeps this line equal to it):
  `up, down, ps, logs, exec, run, pull, restart, stop, start, rm, config, build, images, top, port, version`. Each takes
  only the flags the table names; the rest are refused by name. `down -v` and `rm -v` (volumes) are the owner's to run.

### Keys for services and programs

A service or program gets its keys from its **group**, through the owner's grant, by one of three paths. Each path
belongs to its own caller (the unit, OMP, root); an agent has no use for them and the secret guard refuses them:

- a systemd user unit: its own pre-start step, `ExecStartPre=+/usr/local/bin/agent-broker run <group>`, writes the unit's
  keys into its `RuntimeDirectory=` (tmpfs, 0700). The folder must be exactly `<run root>/<unit>-keys` (one folder, no
  sub-folder): the secret guard hides only those, and `run` refuses any other name;
- OMP: a `models.yml` key line, `apiKey: "!/usr/local/bin/agent-broker key <group> <KEY>"`;
- the owner's root-run setup scripts: `agent-broker-admin get <group> <KEY>`.

A service that lacks a key: ask the owner for a grant (`agent-broker-admin apply --group ...`); never read or copy a key.

- **Group**: the secrets of one thing that owns secrets (a service such as `assistant`, a program such as `omp`). Values live in the broker, never in a file.
- **Grant**: who may get which key. Three kinds: `unit` (one systemd user unit: key files, or env, in its runtime
  folder; a key can be optional), `root` (setup scripts run as root: read the `keys`, store the `write` keys), `omp`
  (OMP processes, found by cgroup and binary folder). Only the owner changes groups and grants;
  `agent-broker-admin list` shows names and grants, never values.

### Install scripts and secrets

An install script writes no secret to a file. For a key the owner has to supply, it prints the line
`agent-broker-admin set-group <group> <KEY>` (hidden input) for the owner to run. For a value the script generates, it
pipes the value into the root write: `printf '%s\n' "$value" | agent-broker-admin set-group <group> <KEY>`. A script run
as root reads a key back with `agent-broker-admin get <group> <KEY>`. Both need a root grant on the group: `get` serves
its `keys`, `set-group` stores its `write` keys (root may store no other key). The script also names the grant the
owner adds: `agent-broker-admin apply --group <group> --grant-root <READ_KEY> --grant-root-write <WRITE_KEY>`.

## Owner: Linux commands (your own terminal, in order)

Each `agent-broker-admin` call asks your password.

1. Install or update (rerun after `git pull`; the broker copies the newest Node of your nvm or mise, else the script
   asks for `NODE_DIR=/path/to/node/version`):
   `sudo ~/git/agent-scripts/skills/agent-broker/broker/install.sh`. It creates `_deployer` (your group + docker),
   `/opt/agent-broker` (own Node, the cloud CLIs), the commands, the sudo rule and the CLI guard. It sets `_deployer`'s
   shell to `/bin/sh` so the other machine's one SSH key can deliver tokens; the account has no password. If step 3
   stops with `spawnSync .../esbuild/bin/esbuild ETXTBSY`, run it again: npm runs the 5 esbuild setup scripts at once,
   and on an empty npm cache 2 of them failed this way once (Omen, 2026-11-18); the rerun passed. It stops when the
   checkout lacks commits on `origin/main` (another agent may have left the shared clone on its own branch; that undid
   two broker commits on 2026-12-14): run it from a worktree of `origin/main` instead.
2. AppArmor, once, so bwrap may run:
   `sudo install -m 644 /opt/agent-broker/apparmor/bwrap /etc/apparmor.d/bwrap && sudo apparmor_parser -r /etc/apparmor.d/bwrap`.
   Side effect: every user of the machine, agents included, may then use bwrap. Undo: `sudo apparmor_parser -R /etc/apparmor.d/bwrap && sudo rm /etc/apparmor.d/bwrap`.
3. A compose stack's secrets:
   `agent-broker-admin apply --stack demo --new-stack` (once, a stack with no cloud tokens); in the stack folder
   `agent-broker init --stack demo --here --no-agents-md`; then `agent-broker-admin import <name> .env KEY1 KEY2`
   (moves the secret lines out; Compose quoting is read; a value with a `$` Compose would expand is refused: use
   `agent-broker-admin set <name> KEY`), and `chmod 640 .env`.
   A stack with cloud tokens (the wizard is macOS-only): `agent-broker-admin apply --stack <name> --new-stack </dev/null`,
   then `agent-broker-admin set-stack <name> SUPABASE_ACCESS_TOKEN` (or `NETLIFY_AUTH_TOKEN`, `VERCEL_TOKEN`,
   `APIFY_TOKEN`, `CLOUDFLARE_API_TOKEN`, `ELEVENLABS_API_KEY`; typed hidden; the wizard does not know the last two).
   Cloudflare and ElevenLabs keys are checked when stored: the Cloudflare token must be able to list its accounts
   (Account Settings: Read, or a user token), the ElevenLabs key must be allowed to read the user. A project then pins
   its account: `agent-broker-admin apply --project <name> --cloudflare-account <32-hex id> [--cloudflare-pages <name>]`
   or `--elevenlabs`, or an agent runs `agent-broker init` / `attach` with the same options (the stack must hold the key).
   Wrangler is a new pinned CLI (`broker/package.json`): going live needs the install run again (the Linux command
   in this section), which also links `wrangler` into the CLI guard.
4. Key files into a group: `agent-broker-admin import-files <group> KEY=<file> ...` (one password; the files stay, delete
   them once the service works). Add the grant with `apply --group <group> --grant-file <unit>:<file>=KEY` (or
   `--grant-env`, `--grant-root`, `--grant-root-write`, `--grant-omp`).
5. OMP's literal provider keys. First prove one key line on a test key: add a throwaway group and a `models.yml` line
   that calls `agent-broker key <group> <KEY>`, and make one real OMP request with it. Then
   `agent-broker-admin omp-move --exe <OMP binary folder> --name omp` (`--name` is required: the bare name OMP processes
   start under; look at their command lines first, one `--name` per name). It backs up `models.yml` to `models.yml.pre-broker`, stores the keys in
   group `omp`, and rewrites each line to a key line. Shred the backup once OMP works.
6. Health check every 15 minutes: copy `broker/systemd/agent-broker-health.service` and `.timer` to
   `~/.config/systemd/user/`, then `systemctl --user daemon-reload && systemctl --user enable --now agent-broker-health.timer`.
   The control-room status writer is set in the service file: `AGENT_BROKER_STATUS_WRITER` and
   `AGENT_BROKER_STATUS_DIR` (commented lines there; put them in a drop-in with `systemctl --user edit agent-broker-health.service`).
7. Copy cloud tokens from a sending machine (the Mac) to a receiving one (this machine). Host key first, from the
   receiving machine, so nothing is trusted on first use:
   1. Receiver: `cat /etc/ssh/ssh_host_ed25519_key.pub`.
   2. Sender: `agent-broker-admin sync-setup --to <receiver address> --host-key '<that line>'` (`--user`, `--port`
      optional); it opens no connection and prints the sender's public key line. On a Mac, rerun the install first
      (wizard menu 7): it adds the job that retries waiting copies every 10 minutes.
   3. Receiver: `agent-broker-admin trust-mac '<that public key line>' --from <sender address> --stacks <a,b>`. The
      sender may copy only into the stacks named there (never `global`); a rerun replaces the list, and `list` shows it.
   4. Sender: `agent-broker-admin share-stack <stack>`; from then on each `set-stack`/`unset-stack` copies at once, and
      `agent-broker-admin sync-push --all` resends everything. The receiver holds the stack as `followsMac`: changes
      there are refused. `unshare-stack` stops future copies; the receiver keeps what it has until
      `agent-broker-admin remove-stack <stack> --stop-following` runs on it.
8. Logins for agents (agent-vault). Run step 1 again first (it adds `agent-vault` and the pinned `bw`), then once:
   `sudo bash ~/git/agent-scripts/skills/agent-broker/broker/vault/setup.sh` (add `--dry-run` to see the plan, it touches
   nothing). It asks for the Vaultwarden address (`https://host:port`) and your email; or give them as
   `sudo AGENT_VAULT_SERVER=... AGENT_VAULT_OWNER_EMAIL=... bash .../setup.sh`; neither is kept in the repo. It turns Vaultwarden sign-ups on for at most one minute (Vaultwarden restarts twice, a few seconds each),
   makes the robot account (its random master password is kept only by `_deployer`, `/home/_deployer/vault/robot.json`,
   mode 0600), makes the organization "Agents", invites you as Owner and confirms you. Sign-ups go back off on every
   way out. It writes a fresh `/tmp/agent-vault-setup.log` (mode 0600, yours afterwards) and refuses to start if that
   file already exists: read it, `sudo rm /tmp/agent-vault-setup.log`, run again. Then you should see "Agents" in your Bitwarden app. Daily use,
   in your own terminal, each asking your password: `sudo agent-vault add <name> [--site <website>]... [--for <project folder>]` (Websites: on the command line or asked, several ok, space between; Username, Password and
   2FA key typed hidden; Notes are visible to agents, several lines ok, an empty line ends them. With `--for` the last question, the same length question as `allow`, is that project's yes, so no `allow` follows; `n` still saves the login and gives no yes; without `--for` no project has a yes yet), `sudo agent-vault update <name> [--sites] [--username] [--password] [--totp] [--notes]` (changes only those parts, no retyping; no flag asks every part, Enter keeps each, `-` removes the 2FA key or the notes; yeses stay), `sudo agent-vault allow R<n>` (shows the request, then asks
   `1 once  2 two hours  3 always  n no`, or a length like `30m 3h 7d 1w`), `sudo agent-vault revoke <name>|all [--project <folder>]`.
   `agent-vault grants` shows who may use what.

## Known gaps

- **OMP sets "no new privileges" (Omen, seen 2026-12-10, omp 19.4.9):** every program OMP's bash/eval tools start has
  `NoNewPrivs: 1` (its seccomp file-change tracking), so `sudo -u _deployer` fails ("broker broken (sudo: The "no new
  privileges" flag is set...)"). Fix: agent-home `bin/agent-broker`, linked as `~/.local/bin/agent-broker` (ahead of
  `/usr/local/bin` in PATH): with the flag set it runs the real broker through `systemd-run --user --pipe --wait`
  (the user manager has no flag), same folder, stdin/stdout, exit code and `AGENT_BROKER_*` variables; without it, a
  plain exec. Check: `/bin/grep NoNewPrivs /proc/self/status` (1 in an agent), then `agent-broker health` in a
  registered folder prints `ok`. Off: `rm ~/.local/bin/agent-broker`.
- **Folder rule = accident prevention**, not a wall: an agent can `cd` into another project's folder.
- **Touch ID for sudo** is on (Mac): an unexpected sudo prompt is an agent asking; deny it.
- **GitHub secrets** (`apify-analytics`, `FitUp`): a pushed script could print a secret in an Actions log. Fix: a
  GitHub bot account for agents (write, no admin), `main` protected with owner approval, secrets in an environment
  limited to `main`.
- **Apify actor runs** get a run token; actor code can print it.
- **Netlify** tokens open the whole account. A Netlify deploy's edge-function bundling may run project code with the
  token present (no project uses Netlify edge functions yet). Supabase Edge Functions deploy through the broker with
  `--use-api` (bundled server-side, per the CLI's help text). CLIs run in a sandbox (macOS
  sandbox-exec, Linux bwrap) that cannot read the broker's token files, so a path in `netlify.toml` (or any project
  config) cannot point a deploy at them.
- **Tokens agents saw before the broker** (2026-10) stay valid until rotated (wizard → 2).
- **Linux, guard not wall**: the secret guard stops an agent that runs `run`, `key` or `get`; root can read the broker's
  files anyway, and the `get` / root-write checks are an interface for scripts. The program check for `key` reads a
  process's command line, so a process started with an OMP binary's path (or a bare name the grant lists) imitates OMP.
  A unit name can be imitated by the user's own systemd (an own unit with the same name gets that unit's keys). The
  `run` check trusts the caller's cgroup, and any process of the user can join one.
- **Linux, proven on the Omen** (2026-11-26, the broker test with the real bwrap and the owner's AppArmor file in
  `/etc/apparmor.d/bwrap`): the sandbox hides the broker's folders from a CLI.
- **Linux, unproven**: the env file for `env` grants (written by the pre-start step, read by `EnvironmentFile=`; a file
  grant has no quoting question, so prefer file grants); that the cloud CLIs work with an empty home folder inside the
  sandbox in a live run; a live `supabase functions-deploy` (the tests use a fake CLI).
- **Linux: `agent-broker compose` and the `docker` group are a guard on any host, not a wall.** The Docker daemon is root:
  whoever can start containers from a file an agent wrote can reach the host. Taking the agent user out of `docker` does
  not change that while `compose` is offered, because the broker's own Docker calls run as the broker user. What the
  broker refuses: any command or flag not in the table (below); `run -v` and mounts that reach the broker's home, the
  Docker socket or `/`; `privileged`, `pid`/`network_mode`/`userns_mode: host`, `container:` forms of
  `network_mode`/`pid`/`ipc`, `devices`, `device_cgroup_rules`, `cap_add`, `security_opt` other than
  `no-new-privileges`, and a volume `device` that is not a bind (an `o` that is exactly `bind` or `rbind`) passing the
  checks; for `up`, `run`, `restart`, `start`, `build` and `config`, every host path the client reads or writes
  (secrets, configs, `env_file`, `label_file`, build context, absolute or climbing `dockerfile`, `ssh`, `type=local`
  cache; a quoted cache entry is refused outright) when it is in the broker's home. Compose files: `-f`
  must be a file inside the project, never `-` (stdin) or a remote reference; a plain `COMPOSE_FILE` line (stored
  values or the folder's `.env`) gets the same rule, and `COMPOSE_ENV_FILES` is refused. Because Compose reads `.env`
  in more forms than the broker does, the guarantee is this instead: only `exec` gets the caller's stdin, so a compose
  file "from stdin" is empty for every command that starts containers, and compose files from git or a registry are
  switched off. What it does not stop: a compose file or `.env` rewritten between the check and the
  real call (the real call reads the files again; running it on the checked JSON was not done because it cannot be
  proven here that Compose then keeps every container unchanged), a path swapped after the check, a socket under
  another name, a top-level `name:` or `COMPOSE_PROJECT_NAME` that points at another project's containers (the owner has
  not decided whether the broker pins the project name), `docker exec` into a running container, `exec -e KEY` or
  `run -e KEY` without `=` (Compose fills in the project's own stored value, which the command can then print in
  another form; only that project's values), and `docker`/`lxc` run by the agent itself. The secret guard has its own
  rules for those direct calls (a guard as well).
