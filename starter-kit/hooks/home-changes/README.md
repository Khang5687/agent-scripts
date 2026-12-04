# home-changes hook

The human edits cards in Home (done, due, title, comments, delete) while an agent works. This hook
tells the agent on the human's next message, and only then. Code: `lib.mjs` (logic and comments),
`run.mjs` + `hook` (Claude Code), `omp-extension.js` (OMP). Runtime: Node 22+ for Claude Code (the kit
installs Node); OMP runs the extension in its own runtime.

## Events

| Claude Code | OMP | What it does |
|---|---|---|
| `UserPromptSubmit` | `input` (main chat) | The human's message only (not a message another agent sent through Paseo). Asks Home for this chat's cards (linked cards and project cards, below), compares with the saved copy, adds at most 8 lines as context for that turn, saves the new copy. Nothing changed: adds nothing. First run of a chat: saves silently. Also one line per linked card that is late or due today (once per card per day). |
| `Stop` | `agent_end` (main chat) | Saves the copy again so the agent's own writes never echo. Uses the card's `changes` list (who wrote which field): a field is absorbed only when every write to it since the last look was the agent token's. The agent's own comments and deletes are absorbed too. A human change during the turn stays unseen and shows next message, even when the agent wrote to the card after it. Does not look up the project. |
| `SessionStart` with source `compact` | `session_compact` | One line naming the linked cards, their status and due date; saves the linked cards' copy (project cards keep theirs). |

The block starts `Home board changes for this chat:`. Lines: `PER-12 marked done by owner`, `PER-12 due moved to Wed 2026-12-09 by owner`, `PER-12 title changed: "<new>" by owner`,
`PER-12 moved to review by owner`, `PER-12 priority now high by owner`, `PER-12 notes edited by owner`,
`2 new comments on PER-12 (owner): <first words>`, `card PER-12 added by owner: "<title>"` (project cards),
`card PER-12 deleted by owner: do not re-create it`, `card PER-12 archived on the board by owner`,
`PER-12 is late: was due Tue 2026-12-01`, `PER-12 is due today`, `+N more: read the linked cards in Home`
(or `... this chat's cards and project <id> ...`). Home calls the human `owner` (the board and the Paseo Tasks
screen, which has its own `owner-app` key) and the agent key `agent`.

Home also sends a running linked agent one `[Home] PER-12 "<title>" was marked done by the owner.` line
the moment the human ticks, deletes or moves a card (Home's instant line). This hook covers everything
else, and agents that were idle.

## Which cards: linked and project

One function decides this, `chatCards()` in `lib.mjs`.

**Linked.** A card is this chat's when Home's own agent match lists the chat (`GET /agents` `byTask`, labels
`project=` and `task=`), or the card's notes hold a `paseo://…/agent/<chat id>` line, or the card's
`from` is the chat (it proposed it). At most 12 per chat. Any writer's change is told, with its author.

**Project.** The other cards of the chat's Home project, suggestions left out, at most 60 (newest
first). Only a human's changes count there (any writer but the `agent` key), so a chat linked to no
card still hears what the human does in its project. No late or due-today lines for these. A card is
never told twice.

The chat's project (`projectFor` in `lib.mjs`), first match wins; zero or several matches = no project:
1. Its `project=` label, compared with every Home project's id, name, spoken name and aliases (case and
   punctuation ignored). The label comes from `paseo ls -g --background --json`, run with the paseo
   command install.sh writes to `~/.config/task-board/env` as `TB_PASEO_BIN`, beside Home's calls.
2. Its folder (`PASEO_AGENT_CWD`, else Claude Code's `cwd`): a project whose `workspace.cwd` holds it or
   ends in the same repo name, else a project named like the repo (`repoOf`: the folder holding `.git`;
   for a git worktree, its main repo's folder).

**Baseline.** The first look of a chat is silent for every card and sets `base` in the saved copy. A
project card the chat meets later (new in the project, or moved into it) is told from `base` on:
`card PER-12 added by owner` for a card the human made, else the fields the human changed. A saved copy
from before project cards gets its `base` on its next look and tells nothing new on that look.

**Removed.** A card that leaves Home's list is looked up in `GET /deleted` (deleted or archived, and by
whom). For a project card it is told only when a human removed it and the deleted card's project is the
chat's project.

**Project not known** (the paseo command failed and the folder names no project): the project cards met
before are kept and compared as usual; nothing new is added.

## State, speed, failure

- Saved copy: `~/.local/state/starter-kit/home-changes/<chat id>.json` (`$XDG_STATE_HOME`), one per
  chat, so two chats on one card each see a change once and never see each other's copy. A project
  card's copy has `ctx: 1` and keeps no comment ids (its comments up to `at` count as seen).
- Chat id: `PASEO_AGENT_ID`, which Paseo sets. Outside Paseo the hook does nothing.
- Home's key: `~/.config/task-board/agent.token`, read inside the hook, never printed.
  API: `$TB_API`, else the port in `~/.config/task-board/env`, else `http://127.0.0.1:9830/api/v1`.
- 2 s for all calls (`HOME_CHANGES_TIMEOUT_MS`), the `paseo ls` included. Home down, slow, key missing,
  bad JSON: adds nothing, saves nothing (the change shows next time), exit 0. `paseo ls` failing only
  loses the label (the folder still counts).
- Home keeps the last 20 writes per card. More than 20 writes between two looks lose the oldest
  authors; the values are still compared, so the change still shows on a linked card (a project card
  needs a human writer in the list).
- Test knobs: `TB_PASEO_BIN` (the paseo command; `""` = none), `PASEO_AGENT_CWD`, `HOME_CHANGES_TODAY`.

## Check route

`node --test hooks/home-changes/home-changes.test.mjs` (fake Home on a random port; Claude Code payloads
through `hook`, OMP events through a fake `pi`). Live on an installed Mac, from a Paseo chat:

```bash
T=$(cat ~/.config/task-board/agent.token); H=http://127.0.0.1:9830/api/v1
curl -s -H "Authorization: Bearer $T" $H/projects     # note the first project's id as P
curl -s -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d "{\"title\":\"TEST hook\",\"notes\":\"Links:\\npaseo://h/x/agent/$PASEO_AGENT_ID\"}" $H/projects/<P>/tasks
echo '{"hook_event_name":"UserPromptSubmit","prompt":"hi"}' | ~/.local/share/starter-kit/hooks/home-changes/hook
```

The first run prints nothing. Tick the card done in Home, run the last line again: it prints
`PER-.. marked done by owner`. Delete the test card in Home.

Project cards: in a chat linked to no card, give it a `project=<P's name>` label (`update_agent`), run the
hook line once (prints nothing), change any card of project P in Home (the due date), run it again: it
prints `PER-.. due moved to ... by owner` once; a third run prints nothing.
