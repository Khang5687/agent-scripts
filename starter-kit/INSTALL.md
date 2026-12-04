# Paseo starter kit: install guide for the agent

You are an agent in Paseo on the user's Mac. Follow these steps in order. Talk to the user in short, plain sentences. Assume they rarely code: give one thing to do at a time and say where to click.

The kit is the `starter-kit/` folder of the public repo https://github.com/Khang5687/agent-scripts. Step 2 copies it to this Mac with git, into `~/.local/share/starter-kit/source/starter-kit`: "the kit folder" below. Keep that copy: updates come through it. A zip of the same folder also works; then the kit folder is wherever it was unzipped, and you skip the git part of Step 2.

The kit's version is in the `VERSION` file in the kit folder. Already installed once? Go to "Update" at the end.

## What they get

1. **Home**: their own task board, running on this Mac, starting empty. Open it at http://127.0.0.1:9831.
2. **Tasks in Paseo**: the same tasks inside the Paseo app (the Tasks screen), with a message at 08:00 about what is late or due today. A task added or ticked in Paseo shows in Home, and the other way round.
3. **Agent dots on cards**: when an agent works on a task, the card in Home shows it, with a link to that chat.
4. **Board changes reach the agents**: when the user changes a card (ticks it done, moves the date, comments, deletes it), the agent linked to that card learns it with the user's next message to it. An agent busy on that card hears at once when the user ticks it done, deletes it or moves it to another project. Nothing is sent when nothing changed.
5. **Safety guard** (dcg): every shell command an agent runs is checked first, and commands that destroy work (deleting folders, wiping uncommitted changes) are blocked.
6. **Rules** for the agents: how to reply (answer first, numbered questions, a `Done:` line, what is left to do), check before claiming, ask before anything costly to undo, keep work in files, respect the user's moves on the board.
7. **11 skills**: the task board (home-tasks: how agents read and change Home), Word files (docx), PDFs (pdf), writing long documents together (doc-coauthoring), checking legal and academic citations (citation-verification), clean plain prose (unslop), converting files to text (markdown-converter), research, asking good questions (grilling), careful small changes (karpathy-guidelines), finding the cause of a problem (diagnosing-bugs).

Nothing here sends data anywhere. Home and its data stay on this Mac. The only downloads are the tools below and the safety guard from its GitHub release page.

## Before you start

Check these. Stop and tell the user if one fails.

- This is a Mac with Apple silicon: `uname -sm` prints `Darwin arm64`.
- The Paseo app is in `/Applications` and running, and you are one of its chats: `/Applications/Paseo.app/Contents/Resources/bin/paseo daemon status` says running.
- About 3 GB of free disk space (`df -h ~`). LibreOffice, which the Word and PDF skills use, is most of it.

Then ask the user three things in one message:

1. Their name, as Home should show it.
2. Their time zone. Offer these labels and pick the closest: `(GMT-08:00) Pacific Time`, `(GMT-05:00) Eastern Time`, `(GMT+00:00) London`, `(GMT+01:00) Berlin`, `(GMT+08:00) Singapore`. Any label in the same `(GMT+hh:mm) City` form works.
3. The name of their first project on the board (for example "Work" or "Personal"). They can add more later in Home.

## Step 1: Homebrew

Check: `command -v brew || ls /opt/homebrew/bin/brew`.

If it is missing, the user installs it, because it asks for their Mac password. Give them this to paste into the Terminal app, and wait until they say it finished:

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

At the end Homebrew prints two or three "Next steps" lines that start with `echo` and `eval`. They paste those too.

## Step 2: get the kit

Homebrew brought Apple's command line tools, so `git` works now. Copy only the kit's folder of the repo:

```bash
git clone --depth 1 --filter=blob:none --sparse https://github.com/Khang5687/agent-scripts.git ~/.local/share/starter-kit/source
git -C ~/.local/share/starter-kit/source sparse-checkout set starter-kit
```

If `~/.local/share/starter-kit/source` already exists, the kit was installed before: go to "Update".

## Step 3: run the installer

```bash
cd ~/.local/share/starter-kit/source/starter-kit
bash install.sh --name "<their name>" --tz "<time zone label>" --project "<first project>"
```

It takes 10 to 20 minutes the first time (LibreOffice is a big download). Run it in the background and tell the user it is working. It prints one `== N.` line per part and `ok:` lines under each. Any `FAILED:` line stops it and says what to do.

What it does:

1. Tools: Node, Python, pandoc, poppler, qpdf, uv and LibreOffice through Homebrew; the Python packages for the document skills in `~/.local/share/doc-tools/venv`; the `docx` npm package.
2. Home: the app in `~/.local/share/home-task-board`, the empty board in `~/task-board-data` (name, time zone, one project), an agent key in `~/.config/task-board/agent.token`, and a key for Paseo's Tasks screen in `~/.config/task-board/paseo-tasks.token` (Home counts what the user does there as the user's own, like the board).
3. Link to Paseo: Home runs at login (launchd, `~/Library/LaunchAgents/local.home.task-board.plist`) on Paseo's own runtime, so it can see the Paseo chats on this Mac. It restarts by itself if it stops.
4. Settings for Paseo, added to the end of `~/.zprofile`: `TB_WRITES=on` (Paseo may change tasks), `TB_MORNING=on` (the 08:00 message), `TB_API` and `TB_HOME_URL` (where Home is), the document tools and `~/.local/bin` on `PATH`.
5. Rules: added to the end of `~/.omp/agent/AGENTS.md` and `~/.claude/CLAUDE.md`, between `starter-kit rules` markers.
6. Skills: copied to `~/.agents/skills` and `~/.claude/skills`.
7. Safety guard: dcg 0.15.3 into `~/.local/bin/dcg` (download checked against its published checksum), hooked into Claude Code (`~/.claude/settings.json`) and OMP (`~/.omp/agent/extensions/dcg-guard.ts`) with dcg's own installer. It then tests itself: `git reset --hard` must be blocked and `git status` allowed.
8. Board changes: the hook in `~/.local/share/starter-kit/hooks/home-changes`, added to Claude Code's settings and linked as `~/.omp/agent/extensions/home-changes.js`. It runs with Node. It tests itself against Home with the agent key.
9. Tasks plugin: turns plugins on in Paseo and installs the Tasks plugin.

Running it again is safe. It replaces the app code and the hooks, and never touches the tasks or the agent key. Rules and skills: see "Update".

## Step 4: checks

Run each. Fix or report any that fail.

1. Home is up: `curl -s http://127.0.0.1:9830/healthz` prints `{"ok":true}`.
2. The board: `open http://127.0.0.1:9831`. The user sees their project with no tasks.
3. The agent key works:
   ```bash
   T=$(cat ~/.config/task-board/agent.token)
   curl -s -H "Authorization: Bearer $T" http://127.0.0.1:9830/api/v1/projects
   ```
   prints the project. Never print the key itself.
4. The plugin: `/Applications/Paseo.app/Contents/Resources/bin/paseo plugin ls` lists `home-tasks` as running.
5. Paseo link: `tail -20 ~/Library/Logs/home-task-board.log` has no `agents: ... unreachable` line from the last minute.
6. The safety guard blocks for real. This only asks dcg; nothing runs:
   ```bash
   echo '{"tool_name":"Bash","tool_input":{"command":"git reset --hard"}}' | ~/.local/bin/dcg 2>/dev/null
   ```
   prints JSON with `"permissionDecision":"deny"`. Then `~/.local/bin/dcg doctor` shows `OK` for "Claude Code settings", "hook wiring" and "Oh My Pi extension registration".

## Step 5: restart Paseo (last step)

The Paseo daemon reads `~/.zprofile` only when it starts, and agents load the new hooks only in new chats. Until then the Tasks screen is read-only and the 08:00 message is off.

Restarting Paseo ends this chat's turn, so first send the user the summary (below). Then ask them to:

1. Quit Paseo fully: Cmd-Q (closing the window is not enough).
2. Open Paseo again.
3. If, under Settings, "Keep daemon running after quit" is on: in Settings, open this computer's host page and tap Restart daemon.

After they reopen it, check with them:

- In Paseo, open Tasks, add a task "Try the board", and tick it done. Refresh Home (http://127.0.0.1:9831): the task is there and done.
- In Home, add a task. In Paseo's Tasks screen, pull to refresh: it is there.
- The safety guard in a real chat: in a new chat, ask the agent to run `git reset --hard` in an empty test folder (`mkdir -p /tmp/dcg-check && cd /tmp/dcg-check && git init -q && git reset --hard`). The agent reports that the command was blocked.
- Board changes: in a new chat, ask the agent to propose a test card in Home. Tick it done in Home, then send the chat any message: the agent says the card was marked done. Delete the test card.

If Paseo says "This copy of Home is read-only here", the daemon did not get the settings: check `grep TB_ ~/.zprofile`, then quit Paseo with Cmd-Q and open it again.

## The summary to send the user

- Where things are: the board (http://127.0.0.1:9831), Tasks in Paseo, the 08:00 message.
- What their agents now do: answer first, numbered questions with a suggested answer ("yes" takes it), a `Done:` line and what is left to do at the end of each reply, tasks proposed in Home when they ask to remember something, and a note to the agent when they change its card.
- The safety guard: what it blocks, and that an agent stops and asks when it is blocked.
- The skills, one line each.
- Anything that failed or was skipped, with what to do about it.

## Update

From the kit folder (`~/.local/share/starter-kit/source/starter-kit`):

```bash
bash install.sh --update
```

It pulls the newest kit from GitHub (fast-forward only), prints the old and the new version, then installs the new one. No other options are needed after the first run. The clone holds only the published kit, never the user's data or edits, so the pull never conflicts. If it fails anyway (someone edited files in the clone), it stops: tell the user, and do not reset or delete anything.

Kit from a zip: unzip the new zip into a new folder, compare `cat VERSION` there with `cat ~/.local/share/starter-kit/VERSION` (the installed one), and when it is newer run `bash install.sh` from the new folder.

What an update does to the user's things:

- **Tasks, projects, the keys:** never touched.
- **App code, hooks, the plugin:** replaced with the new version.
- **Rules** (the block between the `starter-kit rules` markers): replaced only if it still equals what the kit last installed. If the user or an agent edited it, the installer prints `KEPT:` and leaves it; the new rules are in `~/.local/share/starter-kit/rules/agent-rules.md`. Show the user the difference in plain words and ask before merging. Rules the user added below the block are never touched.
- **Skills:** the same rule per skill. An edited skill, or the user's own skill with the same name, prints `KEPT:` and stays; the new version is in `~/.local/share/starter-kit/skills/<name>`. Tell the user which ones, and ask before replacing.
- **Safety guard:** an existing `~/.local/bin/dcg` stays as it is.

Then do Step 4 and Step 5 again.

Paseo itself: new versions come from the same GitHub release page it was installed from. The app does not update itself. Home runs on Paseo's own runtime, so stop Home before the user replaces the app (`launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.home.task-board.plist`), then run `bash install.sh` from the kit folder after the new Paseo is open. That also points Home at the new app's files.

## If something breaks later

| What the user sees | What to do |
|---|---|
| Home does not open | `launchctl kickstart -k gui/$(id -u)/local.home.task-board`, then read `~/Library/Logs/home-task-board.log` |
| Tasks screen is empty or errors | Check Home is up (Step 4, check 1). Then `/Applications/Paseo.app/Contents/Resources/bin/paseo plugin logs home-tasks` |
| No agent dots on cards | The agent needs the labels `project=<project name>` and `task=<task id>` on its chat (the rules tell agents this) |
| Agents never mention board changes | The chat must be linked to the card (dots in Home). Run the check route in `~/.local/share/starter-kit/hooks/home-changes/README.md` |
| An agent says the safety guard blocked something needed | Read what it tried. If it is truly needed and safe, the user runs it in Terminal, or says OK to `dcg allow-once <code>` from the block message |
| Home stopped after a Paseo update | Run `bash install.sh` again from the kit folder |

## Removing it

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.home.task-board.plist
rm ~/Library/LaunchAgents/local.home.task-board.plist
/Applications/Paseo.app/Contents/Resources/bin/paseo plugin remove home-tasks
rm ~/.omp/agent/extensions/home-changes.js
~/.local/bin/dcg uninstall
rm ~/.omp/agent/extensions/dcg-guard.ts
```

Then remove the `# Home task board (starter kit)` lines from `~/.zprofile`, the block between the `starter-kit rules` markers in the two rules files, and the three `starter-kit/hooks` entries in `~/.claude/settings.json`. The task data in `~/task-board-data` stays until the user deletes it.
