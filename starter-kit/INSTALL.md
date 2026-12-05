# Paseo starter kit: install guide for the agent

You are an agent in Paseo on the user's Mac. Follow these steps in order. Talk to the user in short, plain sentences. Assume they rarely code: give one thing to do at a time and say where to click.

The kit is the `starter-kit/` folder of the public repo https://github.com/Khang5687/agent-scripts. Step 2 copies it to this Mac with git, into `~/.local/share/starter-kit/source/starter-kit`: "the kit folder" below. Keep that copy: updates come through it. A zip of the same folder also works; then the kit folder is wherever it was unzipped, and you skip the git part of Step 2.

The kit's version is in the `VERSION` file in the kit folder. Already installed once? Go to "Update" at the end.

## Two ways to install

Both ask the same menu and install the same things. The menu lives in `install.sh` (the `MENU` list), so the two never drift.

- **The user runs it.** In the Terminal app, from the kit folder: `bash install.sh`. It shows the suggested set and asks: 1) install with these choices, 2) customize, 3) cancel. Customize asks each choice ("Do you want X? It helps you Y.") with the suggested answer in brackets; Enter takes it. Then a summary, and one last "Install with these choices?".
- **You run it** (this guide). You ask the user the menu in one chat message (Step 3), then run `install.sh --yes` with a flag for each answer (Step 4).

## What they get

On the menu (suggested answer in brackets):

1. **Home** (yes): their own task board, running on this Mac, starting empty. Open it at http://127.0.0.1:9831. Agent dots on cards: when an agent works on a task, the card shows it, with a link to that chat.
2. **Tasks in Paseo** (yes, needs Home): the same tasks inside the Paseo app (the Tasks screen). A task added or ticked in Paseo shows in Home, and the other way round.
3. **Editing tasks in Paseo** (yes, needs Tasks): off makes the Tasks screen read-only.
4. **The 08:00 morning message** (yes, needs Tasks): one message a day about what is late or due today.
5. **Board news for agents** (yes, needs Home): when the user changes a card (ticks it done, moves the date, comments, deletes it), the agent linked to that card learns it with the user's next message to it. An agent busy on that card hears at once when the user ticks it done, deletes it or moves it to another project.
6. **Document tools** (yes, about 1.5 GB): LibreOffice, pandoc, poppler, qpdf, uv and Python packages, for Word files and PDFs.
7. **GitHub backup** (no): agents push each commit to a private repository on the user's GitHub account. A secret check (gitleaks) runs before every push and stops a push that holds a password, key or token. The user logs in to GitHub themselves; you never see a token.
8. **11 skills** (all): the task board (home-tasks, needs Home), Word files (docx), PDFs (pdf), writing long documents together (doc-coauthoring), checking legal and academic citations (citation-verification), clean plain prose (unslop), converting files to text (markdown-converter), research, asking good questions (grilling), careful small changes (karpathy-guidelines), finding the cause of a problem (diagnosing-bugs). Each one can be left out.
9. **Settings**: their name and time zone (shown in Home), the first project on the board, and Home's two ports (9830 and 9831; change only when another app uses them).

Always installed, not on the menu:

- **Git save points**: agents keep each work folder in git and commit when they finish a piece of work. The installer sets a git name and email and a global ignore list only where none exists.
- **Safety guard** (dcg): every shell command an agent runs is checked first, and commands that destroy work (deleting folders, wiping uncommitted changes) are blocked.
- **Rules** for the agents: how to reply (answer first, numbered questions, a `Done:` line, what is left to do), check before claiming, ask before anything costly to undo, keep work in files and in git, respect the user's moves on the board. The parts about Home and GitHub go in only when those are chosen.

Nothing here sends data anywhere, except the GitHub backup when chosen. Home and its data stay on this Mac. The only downloads are the tools below and the safety guard from its GitHub release page.

## Before you start

Check these. Stop and tell the user if one fails.

- This is a Mac with Apple silicon: `uname -sm` prints `Darwin arm64`.
- The Paseo app is in `/Applications` and running, and you are one of its chats: `/Applications/Paseo.app/Contents/Resources/bin/paseo daemon status` says running.
- About 3 GB of free disk space (`df -h ~`). LibreOffice, in the document tools, is most of it.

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

## Step 3: ask the menu

Print the menu from the kit folder. It changes nothing:

```bash
cd ~/.local/share/starter-kit/source/starter-kit
bash install.sh --menu
```

It prints numbered questions, each with its suggested answer and its flag, and the suggestions it found on this Mac (the account's name, the time zone). Send them to the user in one message, in your own plain words, keeping the numbers and the suggested answers. Say that "yes" takes every suggestion, and that they can answer only the ones they want to change. Mention that they can instead run `bash install.sh` in Terminal and pick there.

The time zone must look like `(GMT+01:00) Berlin`. If they name a city, write it in that form.

## Step 4: run the installer

Run it with `--yes` and one flag for each answer that differs from the suggestion, for example:

```bash
cd ~/.local/share/starter-kit/source/starter-kit
bash install.sh --yes --name "Anna" --tz "(GMT+01:00) Berlin" --project "Work" --without morning --with github --skills all
```

The flags: `--with KEY` / `--without KEY` for each menu choice (the keys are in the `--menu` output: `home`, `tasks`, `writes`, `morning`, `board-hook`, `doc-tools`, `github`, `skill-<name>`), `--skills all|none|<names, comma separated>`, `--name`, `--tz`, `--project`, `--ports API,BOARD`.

It takes 10 to 20 minutes the first time with the document tools (LibreOffice is a big download). Run it in the background and tell the user it is working. It first prints the choices, then one `== N.` line per part and `ok:` lines under each. Any `FAILED:` line stops it and says what to do. Exit code 3 means a choice still needs the user's answer: it prints the questions; ask them and run it again with flags.

What it does (skipped parts say "not chosen"):

1. Tools: Node through Homebrew; with the document tools, Python, pandoc, poppler, qpdf, uv and LibreOffice, the Python packages for the document skills in `~/.local/share/doc-tools/venv` and the `docx` npm package; with GitHub backup, `gh` and `gitleaks`.
2. Git: a git name (the user's name) and a placeholder email (`<account>@localhost`), the default branch `main`, and a global ignore list in `~/.config/git/ignore` (Mac clutter, `.env` files, keys, Office lock files). Each only where none exists.
3. Home: the app in `~/.local/share/home-task-board`, the empty board in `~/task-board-data` (name, time zone, one project), an agent key in `~/.config/task-board/agent.token`, and a key for Paseo's Tasks screen in `~/.config/task-board/paseo-tasks.token` (Home counts what the user does there as the user's own, like the board).
4. Link to Paseo: Home runs at login (launchd, `~/Library/LaunchAgents/local.home.task-board.plist`) on Paseo's own runtime, so it can see the Paseo chats on this Mac. It restarts by itself if it stops.
5. Settings for Paseo, in `~/.zprofile`: `TB_WRITES` (Paseo may change tasks), `TB_MORNING` (the 08:00 message), `TB_API` and `TB_HOME_URL` (where Home is), the document tools and `~/.local/bin` on `PATH`. A changed choice replaces its old line.
6. Rules: added to the end of `~/.omp/agent/AGENTS.md` and `~/.claude/CLAUDE.md`, between `starter-kit rules` markers.
7. Skills: the chosen ones, copied to `~/.agents/skills` and `~/.claude/skills`.
8. Safety guard: dcg 0.15.3 into `~/.local/bin/dcg` (download checked against its published checksum), hooked into Claude Code (`~/.claude/settings.json`) and OMP (`~/.omp/agent/extensions/dcg-guard.ts`) with dcg's own installer. It then tests itself: `git reset --hard` must be blocked and `git status` allowed.
9. Board news: the hook in `~/.local/share/starter-kit/hooks/home-changes`, added to Claude Code's settings and linked as `~/.omp/agent/extensions/home-changes.js`. It runs with Node. It tests itself against Home with the agent key.
10. Tasks plugin: turns plugins on in Paseo and installs the Tasks plugin.
11. GitHub backup: git's `core.hooksPath` points at `~/.local/share/starter-kit/git-hooks`, whose `pre-push` runs gitleaks on the commits about to leave the Mac (each repository's own hooks still run). It tests itself on a throwaway local repository: a clean push goes through, a push with a fake token is stopped. If `core.hooksPath` already points elsewhere, it stops and says so: ask the user before changing it. Then it checks the GitHub login (Step 6).

The choices are saved in `~/.local/share/starter-kit/choices`. Running it again is safe: it reuses them and asks nothing. It replaces the app code and the hooks, and never touches the tasks or the agent key. Turning a choice off later stops its updates and its settings lines; it does not delete what was installed (see "Removing it"). Rules and skills: see "Update".

## Step 5: checks

Run each one that applies. Fix or report any that fail.

1. Git: `git config --global user.name` prints a name, and `ls ~/.config/git/ignore` finds the file (or the user had their own ignore list).
2. The safety guard blocks for real. This only asks dcg; nothing runs:
   ```bash
   echo '{"tool_name":"Bash","tool_input":{"command":"git reset --hard"}}' | ~/.local/bin/dcg 2>/dev/null
   ```
   prints JSON with `"permissionDecision":"deny"`. Then `~/.local/bin/dcg doctor` shows `OK` for "Claude Code settings", "hook wiring" and "Oh My Pi extension registration".

With Home:

3. Home is up: `curl -s http://127.0.0.1:9830/healthz` prints `{"ok":true}` (use the API port they chose).
4. The board: `open http://127.0.0.1:9831`. The user sees their project with no tasks.
5. The agent key works:
   ```bash
   T=$(cat ~/.config/task-board/agent.token)
   curl -s -H "Authorization: Bearer $T" http://127.0.0.1:9830/api/v1/projects
   ```
   prints the project. Never print the key itself.
6. Paseo link: `tail -20 ~/Library/Logs/home-task-board.log` has no `agents: ... unreachable` line from the last minute.
7. With Tasks in Paseo: `/Applications/Paseo.app/Contents/Resources/bin/paseo plugin ls` lists `home-tasks` as running.

With GitHub backup:

8. `git config --global core.hooksPath` prints `~/.local/share/starter-kit/git-hooks` (as a full path). The installer's own push test passed when step 11 printed `self-test: a clean push went through; a push with a fake token was stopped`.

## Step 6: GitHub login (only with GitHub backup)

If the installer's last lines say "Still to do: Log in to GitHub", the user does it in their own Terminal, so the login never passes through you. Give them this to paste, and wait until they say it finished:

```bash
gh auth login --hostname github.com --web --git-protocol https && gh auth setup-git
```

It shows a short code and opens GitHub in the browser, where they sign in and type the code. Then check with `gh auth status` (it says "Logged in"). Never ask for a token or a password, and never read gh's files.

## Step 7: restart Paseo (last step)

The Paseo daemon reads `~/.zprofile` only when it starts, and agents load the new hooks and rules only in new chats. Until then the Tasks screen is read-only and the 08:00 message is off.

Restarting Paseo ends this chat's turn, so first send the user the summary (below). Then ask them to:

1. Quit Paseo fully: Cmd-Q (closing the window is not enough).
2. Open Paseo again.
3. If, under Settings, "Keep daemon running after quit" is on: in Settings, open this computer's host page and tap Restart daemon.

After they reopen it, check with them (skip what they did not choose):

- In Paseo, open Tasks, add a task "Try the board", and tick it done. Refresh Home (http://127.0.0.1:9831): the task is there and done.
- In Home, add a task. In Paseo's Tasks screen, pull to refresh: it is there.
- The safety guard in a real chat: in a new chat, ask the agent to run `git reset --hard` in an empty test folder (`mkdir -p /tmp/dcg-check && cd /tmp/dcg-check && git init -q && git reset --hard`). The agent reports that the command was blocked.
- Board news: in a new chat, ask the agent to propose a test card in Home. Tick it done in Home, then send the chat any message: the agent says the card was marked done. Delete the test card.
- Git: in a new chat, ask the agent to write a short note in a new folder `~/Documents/kit-check`. When it is done, `git -C ~/Documents/kit-check log --oneline` shows one commit.
- GitHub backup: the same chat pushes that folder to a new private repository after asking for its name. The repository shows on github.com as Private. Delete it there afterwards if the user does not want it.

If Paseo says "This copy of Home is read-only here", the daemon did not get the settings: check `grep TB_ ~/.zprofile`, then quit Paseo with Cmd-Q and open it again. If they chose "Editing tasks in Paseo: no", read-only is what they asked for.

## The summary to send the user

- What they chose, and what is always on (git save points, the safety guard, the rules). How to change it later: `bash install.sh --customize` in the kit folder, or ask an agent.
- Where things are: the board (http://127.0.0.1:9831), Tasks in Paseo, the 08:00 message.
- What their agents now do: answer first, numbered questions with a suggested answer ("yes" takes it), a `Done:` line and what is left to do at the end of each reply, a git commit after each finished piece of work, tasks proposed in Home when they ask to remember something, and a note to the agent when they change its card.
- With GitHub backup: each commit goes to a private repository; a push holding a password or key is stopped, and the agent tells them.
- The safety guard: what it blocks, and that an agent stops and asks when it is blocked.
- The skills they chose, one line each.
- Anything that failed or was skipped, with what to do about it.

## Update

From the kit folder (`~/.local/share/starter-kit/source/starter-kit`):

```bash
bash install.sh --update
```

It pulls the newest kit from GitHub (fast-forward only), prints the old and the new version, then installs the new one with the saved choices. No other options are needed after the first run. The clone holds only the published kit, never the user's data or edits, so the pull never conflicts. If it fails anyway (someone edited files in the clone), it stops: tell the user, and do not reset or delete anything.

It asks nothing, except:

- **Choices new since the last install** (a new menu item or skill): asked once.
- **A kit installed before the menu existed (0.3.x)**: no saved choices yet, so the whole menu is asked once. The suggestions are what that Mac already has (a removed skill is suggested "no", the morning message as it is set, the same ports).

Run by you, the questions cannot be answered, so it stops with exit code 3 and prints them with their flags. Ask the user in one message, as in Step 3, then run `bash install.sh --yes` plus a flag for each answer that differs from the suggestion. To change choices later: `bash install.sh --customize` (asks everything again, saved answers suggested), or `--yes` with flags.

Kit from a zip: unzip the new zip into a new folder, compare `cat VERSION` there with `cat ~/.local/share/starter-kit/VERSION` (the installed one), and when it is newer run `bash install.sh` from the new folder.

What an update does to the user's things:

- **Tasks, projects, the keys:** never touched.
- **App code, hooks, the plugin:** replaced with the new version.
- **Rules** (the block between the `starter-kit rules` markers): replaced only if it still equals what the kit last installed. If the user or an agent edited it, the installer prints `KEPT:` and leaves it; the new rules are in `~/.local/share/starter-kit/rules/agent-rules.md`. Show the user the difference in plain words and ask before merging. Rules the user added below the block are never touched.
- **Skills:** the same rule per skill. An edited skill, or the user's own skill with the same name, prints `KEPT:` and stays; the new version is in `~/.local/share/starter-kit/skills/<name>`. Tell the user which ones, and ask before replacing.
- **Safety guard:** an existing `~/.local/bin/dcg` stays as it is.
- **Git settings:** only ones that are missing are added; theirs stay.

Then do Step 5 and Step 7 again.

Paseo itself: new versions come from the same GitHub release page it was installed from. The app does not update itself. Home runs on Paseo's own runtime, so stop Home before the user replaces the app (`launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.home.task-board.plist`), then run `bash install.sh` from the kit folder after the new Paseo is open. That also points Home at the new app's files.

## If something breaks later

| What the user sees | What to do |
|---|---|
| Home does not open | `launchctl kickstart -k gui/$(id -u)/local.home.task-board`, then read `~/Library/Logs/home-task-board.log` |
| Tasks screen is empty or errors | Check Home is up (Step 5, check 3). Then `/Applications/Paseo.app/Contents/Resources/bin/paseo plugin logs home-tasks` |
| No agent dots on cards | The agent needs the labels `project=<project name>` and `task=<task id>` on its chat (the rules tell agents this) |
| Agents never mention board changes | The chat must be linked to the card (dots in Home). Run the check route in `~/.local/share/starter-kit/hooks/home-changes/README.md` |
| An agent says the safety guard blocked something needed | Read what it tried. If it is truly needed and safe, the user runs it in Terminal, or says OK to `dcg allow-once <code>` from the block message |
| A push was stopped by the secret check | The agent names the file and line. Take the secret out of the commits before pushing. A false alarm: add the finding's `Fingerprint` line to `.gitleaksignore` in that repository |
| `git push` asks for a password | The GitHub login is missing or expired: Step 6 |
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

Then remove the `# Home task board (starter kit)` lines from `~/.zprofile`, the block between the `starter-kit rules` markers in the two rules files, and the three `starter-kit/hooks` entries in `~/.claude/settings.json`. The task data in `~/task-board-data` and the git history in the user's folders stay until the user deletes them.

GitHub backup: when `git config --global core.hooksPath` prints the kit's `starter-kit/git-hooks` folder, run `git config --global --unset core.hooksPath`. The GitHub login stays until the user runs `gh auth logout`.
