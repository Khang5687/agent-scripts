#!/usr/bin/env bash
# Starter kit installer for a Mac (Apple silicon). INSTALL.md says when to run it and what to ask
# first. Safe to run again: it never touches task data or the agent key, and it updates rules and
# skills only where the user has not edited them (see steps 5 and 6).
#
#   ./install.sh --name "Anna" --tz "(GMT+01:00) Berlin" --project "Personal"
#
# Options:
#   --name NAME         the user's name, shown in Home (required on the first run)
#   --tz LABEL          the user's time zone label, like "(GMT+01:00) Berlin" (required on the first run)
#   --project NAME      the first project on the board (default: Personal)
#   --skip-macos        skip Homebrew, launchd and the Paseo app (for a test on Linux)
#   --paseo-cli PATH    the paseo command (default: the one inside /Applications/Paseo.app)
#   --paseo-home DIR    Paseo's home folder (default: ~/.paseo)
#   --paseo-modules DIR the Paseo packages Home uses to read agents (default: inside the app)
#   --no-plugin         do not install the Tasks plugin into Paseo
#   --ports API,BOARD   Home's two ports (default 9830,9831; for a test beside another Home)
#   --update            first get the newest kit: `git pull` in the clone this kit sits in, then run
#                       the new install.sh with the other options (a kit from a zip cannot update itself)
set -euo pipefail

KIT="$(cd "$(dirname "$0")" && pwd)"
NAME="" TZ_LABEL="" PROJECT="Personal" SKIP_MACOS=0 NO_PLUGIN=0 UPDATE=0
PASEO_CLI="/Applications/Paseo.app/Contents/Resources/bin/paseo"
PASEO_HOME_DIR="$HOME/.paseo"
PASEO_MODULES="/Applications/Paseo.app/Contents/Resources/app.asar/node_modules"
API_PORT=9830 BOARD_PORT=9831
ARGS=()
for a in "$@"; do [ "$a" = --update ] || ARGS+=("$a"); done
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --tz) TZ_LABEL="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --skip-macos) SKIP_MACOS=1; shift ;;
    --paseo-cli) PASEO_CLI="$2"; shift 2 ;;
    --paseo-home) PASEO_HOME_DIR="$2"; shift 2 ;;
    --paseo-modules) PASEO_MODULES="$2"; shift 2 ;;
    --no-plugin) NO_PLUGIN=1; shift ;;
    --ports) API_PORT="${2%,*}"; BOARD_PORT="${2#*,}"; shift 2 ;;
    --update) UPDATE=1; shift ;;
    *) echo "unknown option: $1 (see the top of install.sh)" >&2; exit 2 ;;
  esac
done

if [ "$UPDATE" = 1 ]; then
  # The kit lives in a git clone of the public scripts repo (INSTALL.md, "Get the kit"). Only
  # fast-forward: the clone never holds the user's data or edits, so anything else means someone
  # changed files there, and the user decides what happens to them.
  git -C "$KIT" rev-parse --is-inside-work-tree >/dev/null 2>&1 ||
    { echo "   FAILED: this kit is not a git clone (it came as a zip): unzip the newer zip and run its install.sh" >&2; exit 1; }
  BEFORE="$(cat "$KIT/VERSION")"
  git -C "$KIT" pull --ff-only --quiet ||
    { echo "   FAILED: git pull in $KIT did not fast-forward; show the user 'git -C $KIT status' and change nothing" >&2; exit 1; }
  echo "== Kit fetched: $BEFORE -> $(cat "$KIT/VERSION")"
  exec bash "$KIT/install.sh" ${ARGS[@]+"${ARGS[@]}"}
fi

APP_DIR="$HOME/.local/share/home-task-board"
DATA_DIR="$HOME/task-board-data"
STATE_DIR="$HOME/.local/state/task-board"
CONF_DIR="$HOME/.config/task-board"
VENV="$HOME/.local/share/doc-tools/venv"
PLIST="$HOME/Library/LaunchAgents/local.home.task-board.plist"
# The kit's own files: the installed version, the hooks, and a copy of the rules and skills as last
# installed (to tell whether the user edited theirs).
KIT_SHARE="$HOME/.local/share/starter-kit"
DCG_VERSION=0.15.3
step() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok: %s\n' "$*"; }
fail() { printf '   FAILED: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- 1. tools
step "1. Tools (Homebrew, Node 22+, document tools)"
if [ "$SKIP_MACOS" = 0 ]; then
  [ "$(uname -s)" = Darwin ] || fail "this is not a Mac; use --skip-macos for a test elsewhere"
  [ "$(uname -m)" = arm64 ] || fail "this Mac is not Apple silicon (arm64)"
  if ! command -v brew >/dev/null 2>&1; then
    [ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
  fi
  command -v brew >/dev/null 2>&1 || fail 'Homebrew is missing. Install it in Terminal (asks for the Mac password):
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
then run install.sh again.'
  ok "Homebrew $(brew --version | head -1)"
  node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
  if [ "$(node_major)" -lt 22 ]; then
    brew install node
    hash -r
  fi
  # pandoc + poppler + qpdf + LibreOffice: the docx and pdf skills. uv: markdown-converter.
  for f in python@3.12 pandoc poppler qpdf uv; do
    brew list --formula "$f" >/dev/null 2>&1 || brew install "$f"
  done
  brew list --cask libreoffice >/dev/null 2>&1 || brew install --cask libreoffice
  PYTHON="$(brew --prefix python@3.12)/bin/python3.12"
else
  PYTHON="$(command -v python3)"
fi
NODE="$(command -v node)" || fail "node is missing"
[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 22 ] || fail "Node 22 or newer is needed (found $("$NODE" -v))"
ok "node $("$NODE" -v) at $NODE"

if [ "$SKIP_MACOS" = 0 ]; then
  # Python packages for the docx, pdf and citation-verification skills, in their own folder.
  [ -x "$VENV/bin/python" ] || "$PYTHON" -m venv "$VENV"
  "$VENV/bin/pip" install --quiet --upgrade pip
  "$VENV/bin/pip" install --quiet pypdf pdfplumber reportlab pypdfium2 pillow pdf2image lxml defusedxml pandas \
    requests arxiv bibtexparser semanticscholar
  ok "python packages in $VENV"
  npm ls -g docx >/dev/null 2>&1 || npm install -g docx --silent
  ok "docx (npm) installed"
fi

# ---------------------------------------------------------------- 2. Home
step "2. Home (the task board)"
mkdir -p "$APP_DIR"
# The app code is replaced on every run; the data folder is never touched here.
rm -rf "$APP_DIR.new"
cp -R "$KIT/home" "$APP_DIR.new"
rm -rf "$APP_DIR"
mv "$APP_DIR.new" "$APP_DIR"
ok "app in $APP_DIR"

mkdir -p "$DATA_DIR/tasks" "$STATE_DIR" "$CONF_DIR"
chmod 700 "$CONF_DIR"
if [ -f "$DATA_DIR/board.json" ]; then
  ok "task data already in $DATA_DIR (left as it is)"
else
  [ -n "$NAME" ] && [ -n "$TZ_LABEL" ] || fail "first run needs --name and --tz"
  NAME="$NAME" TZ_LABEL="$TZ_LABEL" PROJECT="$PROJECT" DATA_DIR="$DATA_DIR" "$NODE" --input-type=module -e '
import { writeFileSync, existsSync } from "node:fs";
const { NAME, TZ_LABEL, PROJECT, DATA_DIR } = process.env;
const member = (id, name, title, c) => ({ id, name, email: "", role: id === "owner" ? "Owner" : "Member",
  team: "", title, c, status: "active", last: 0, tz: id === "owner" ? TZ_LABEL : "" });
const board = {
  ws: { name: "Home", url: "tasks", c: "#1D1C1A", brand: true },
  workspaces: [{ id: "w1", name: "Home", c: "#1D1C1A", plan: "Personal", brand: true }],
  me: "owner",
  members: [member("owner", NAME, "Owner", "#5A67D8")],
  activity: [], notifs: [], files: [], events: [], savedViews: [], recentSearches: [], sessions: [],
  invoices: [], tfa: false, notifPrefs: {},
  prefs: { name: NAME, title: "Owner", tz: TZ_LABEL },
};
writeFileSync(`${DATA_DIR}/board.json`, JSON.stringify(board, null, 2) + "\n");
if (!existsSync(`${DATA_DIR}/projects.json`)) {
  const id = PROJECT.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "personal";
  const key = (PROJECT.replace(/[^A-Za-z]/g, "").slice(0, 3) || "PER").toUpperCase();
  const today = new Date().toISOString().slice(0, 10);
  const project = { id, key, name: PROJECT, spoken: "", aliases: [], icon: "zap", color: "indigo", status: "active",
    team: "", lead: "owner", due: null, start: today, fav: true, members: ["owner"], desc: "", milestones: [], last: 0 };
  writeFileSync(`${DATA_DIR}/projects.json`, JSON.stringify({ projects: [project], order: [id] }, null, 2) + "\n");
}
'
  ok "new task data in $DATA_DIR (owner $NAME, first project $PROJECT)"
fi

if [ -f "$CONF_DIR/agent.token" ]; then
  ok "agent token already in $CONF_DIR/agent.token"
else
  TB_TOKENS_FILE="$CONF_DIR/tokens.json" "$NODE" "$APP_DIR/server/token.js" agent agent "$CONF_DIR/agent.token" >/dev/null
  ok "agent token made: $CONF_DIR/agent.token"
fi
# The Paseo Tasks screen writes with its own key, made as the owner's app: Home treats its writes as
# the user's own (`by: owner`), like the board's.
if [ -f "$CONF_DIR/paseo-tasks.token" ]; then
  ok "Tasks screen key already in $CONF_DIR/paseo-tasks.token"
else
  TB_TOKENS_FILE="$CONF_DIR/tokens.json" "$NODE" "$APP_DIR/server/token.js" paseo-tasks owner-app "$CONF_DIR/paseo-tasks.token" >/dev/null
  ok "Tasks screen key made: $CONF_DIR/paseo-tasks.token"
fi
# ---------------------------------------------------------------- 3. link Home to Paseo
step "3. Link Home to this computer's Paseo"
# Home shows the agents working on each card (the dots and chat links). It reads them from the
# local Paseo daemon with the Paseo packages inside the app (TB_PASEO_CLI = the app's root, whose
# node_modules hold @getpaseo/client and @getpaseo/server, and whose version Home reports), so on a
# Mac it runs on the app's own runtime (files inside app.asar load only there). server id = the id
# in paseo:// chat links.
[ -x "$PASEO_CLI" ] || fail "paseo command not found at $PASEO_CLI (is Paseo in /Applications?)"
SERVER_ID="$(PASEO_HOME="$PASEO_HOME_DIR" "$PASEO_CLI" daemon status --json 2>/dev/null |
  "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).serverId||"")}catch{}})')" || true
[ -n "$SERVER_ID" ] || fail "Paseo is not running. Open the Paseo app, wait until it shows your chats, then run install.sh again."
ok "Paseo server id $SERVER_ID"
HOSTS_JSON="[{\"label\":\"This computer\",\"serverId\":\"$SERVER_ID\"}]"
if [ "$SKIP_MACOS" = 0 ]; then
  PASEO_APP="$(cd "$(dirname "$PASEO_CLI")/../../.." && pwd)"
  RUNTIME="$PASEO_APP/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper"
  [ -x "$RUNTIME" ] || fail "Paseo's runtime not found at $RUNTIME"
else
  RUNTIME="$NODE"
fi

umask 077
{
  echo "TB_DATA_DIR='$DATA_DIR'"
  echo "TB_STATE_DIR='$STATE_DIR'"
  echo "TB_TOKENS_FILE='$CONF_DIR/tokens.json'"
  echo "TB_HOST='127.0.0.1'"
  echo "TB_PORT='$API_PORT'"
  echo "TB_SOCKET=''"
  echo "TB_OPEN_BOARD_PORT='$BOARD_PORT'"
  echo "TB_PASEO_HOSTS='$HOSTS_JSON'"
  echo "TB_PASEO_CLI='$(dirname "$PASEO_MODULES")'"
  # The paseo command: the board-change hook reads a chat's project= label with `paseo ls`.
  echo "TB_PASEO_BIN='$PASEO_CLI'"
  echo "PASEO_HOME='$PASEO_HOME_DIR'"
  if [ "$SKIP_MACOS" = 0 ]; then echo "ELECTRON_RUN_AS_NODE='1'"; fi
} > "$CONF_DIR/env"
umask 022
ok "settings in $CONF_DIR/env"

if [ "$SKIP_MACOS" = 0 ]; then
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo '  <key>Label</key><string>local.home.task-board</string>'
    echo "  <key>ProgramArguments</key><array><string>$RUNTIME</string><string>$APP_DIR/server/index.js</string></array>"
    echo "  <key>WorkingDirectory</key><string>$APP_DIR</string>"
    echo '  <key>EnvironmentVariables</key><dict>'
    while IFS='=' read -r k v; do
      v="${v#\'}"; v="${v%\'}"
      [ -n "$k" ] && printf '    <key>%s</key><string>%s</string>\n' "$k" "$v"
    done < "$CONF_DIR/env"
    echo '  </dict>'
    echo '  <key>RunAtLoad</key><true/>'
    echo '  <key>KeepAlive</key><true/>'
    echo "  <key>StandardOutPath</key><string>$HOME/Library/Logs/home-task-board.log</string>"
    echo "  <key>StandardErrorPath</key><string>$HOME/Library/Logs/home-task-board.log</string>"
    echo '</dict></plist>'
  } > "$PLIST"
  plutil -lint "$PLIST" >/dev/null || fail "the launchd file $PLIST is not valid"
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  for _ in $(seq 1 20); do
    curl -fsS "http://127.0.0.1:$API_PORT/healthz" >/dev/null 2>&1 && break
    sleep 0.5
  done
  curl -fsS "http://127.0.0.1:$API_PORT/healthz" >/dev/null || fail "Home did not start; see ~/Library/Logs/home-task-board.log"
  ok "Home runs at login and restarts by itself; board: http://127.0.0.1:$BOARD_PORT"
else
  ok "launchd skipped; start Home by hand: (set -a; . $CONF_DIR/env; node $APP_DIR/server/index.js)"
fi

# ---------------------------------------------------------------- 4. Paseo daemon settings
step "4. Settings for the Paseo daemon (~/.zprofile)"
# The Paseo app reads the login shell's environment when it starts, and the Tasks plugin reads
# these three from it: allow changes, send the 08:00 message, and where "Open in Home" goes.
touch "$HOME/.zprofile"
add_line() {
  grep -qxF "$1" "$HOME/.zprofile" || { echo "$1" >> "$HOME/.zprofile"; ok "added to ~/.zprofile: $1"; }
}
grep -qxF '# Home task board (starter kit)' "$HOME/.zprofile" || printf '\n# Home task board (starter kit)\n' >> "$HOME/.zprofile"
add_line 'export TB_WRITES=on'
add_line 'export TB_MORNING=on'
add_line "export TB_API=http://127.0.0.1:$API_PORT/api/v1"
add_line "export TB_HOME_URL=http://127.0.0.1:$BOARD_PORT"
if [ "$SKIP_MACOS" = 0 ]; then add_line "export PATH=\"$VENV/bin:\$PATH\""; fi
add_line 'export PATH="$HOME/.local/bin:$PATH"'
ok "~/.zprofile has the settings"

# ---------------------------------------------------------------- 5. rules
step "5. Rules for the agents"
# The kit's rules sit between two marker lines. A block that still equals the rules this kit last
# installed is replaced with the new ones; a block the user edited is kept as it is.
MARK_START='<!-- starter-kit rules: start -->'
MARK_END='<!-- starter-kit rules: end -->'
NEW_RULES="$KIT/rules/agent-rules.md"
LAST_RULES="$KIT_SHARE/rules/agent-rules.md"
mkdir -p "$KIT_SHARE/rules"
rules_block() { awk -v s="$MARK_START" -v e="$MARK_END" '$0==e{f=0} f{print} $0==s{f=1}' "$1"; }
for f in "$HOME/.omp/agent/AGENTS.md" "$HOME/.claude/CLAUDE.md"; do
  mkdir -p "$(dirname "$f")"
  touch "$f"
  if ! grep -qxF "$MARK_START" "$f"; then
    { [ -s "$f" ] && printf '\n'; echo "$MARK_START"; cat "$NEW_RULES"; echo "$MARK_END"; } >> "$f"
    ok "rules added to the end of $f"
  elif [ "$(rules_block "$f")" = "$(cat "$NEW_RULES")" ]; then
    ok "$f has the current rules"
  elif [ -f "$LAST_RULES" ] && [ "$(rules_block "$f")" = "$(cat "$LAST_RULES")" ]; then
    awk -v s="$MARK_START" -v e="$MARK_END" -v new="$NEW_RULES" \
      '$0==s{print; while ((getline l < new) > 0) print l; skip=1; next} $0==e{skip=0} !skip{print}' "$f" > "$f.new"
    mv "$f.new" "$f"
    ok "rules updated in $f"
  else
    ok "KEPT: the rules in $f differ from what this kit installed (edited by the user, or from an older kit); the new rules are in $LAST_RULES: compare, and ask the user before merging"
  fi
done
cp "$NEW_RULES" "$LAST_RULES"

# ---------------------------------------------------------------- 6. skills
step "6. Skills"
# Same idea: a skill that still equals what this kit last installed is updated; one the user
# edited, or their own skill with the same name, is kept.
mkdir -p "$KIT_SHARE/skills"
same_dir() { diff -rq -x __pycache__ -x .DS_Store "$1" "$2" >/dev/null 2>&1; }
for s in "$KIT"/skills/*/; do
  name="$(basename "$s")"
  for root in "$HOME/.agents/skills" "$HOME/.claude/skills"; do
    mkdir -p "$root"
    t="$root/$name"
    if [ ! -e "$t" ]; then
      cp -R "$s" "$t"
      ok "$t added"
    elif same_dir "$s" "$t"; then
      ok "$t is current"
    elif [ -d "$KIT_SHARE/skills/$name" ] && same_dir "$KIT_SHARE/skills/$name" "$t"; then
      rm -rf "$t"
      cp -R "$s" "$t"
      ok "$t updated"
    else
      ok "KEPT: $t differs from what this kit installed (the user's own or edited, or from an older kit); the new version is in $KIT_SHARE/skills/$name"
    fi
  done
  rm -rf "$KIT_SHARE/skills/$name"
  cp -R "$s" "$KIT_SHARE/skills/$name"
done

# ---------------------------------------------------------------- 7. safety guard
step "7. Safety guard for agents (dcg $DCG_VERSION)"
# Agents run with full access, so dcg (Destructive Command Guard,
# github.com/Dicklesworthstone/destructive_command_guard) checks every shell command first and
# blocks the ones that destroy work: rm -rf outside /tmp, git reset --hard, force pushes and more.
# Pinned release with its published sha256. An existing dcg is never replaced.
DCG="$HOME/.local/bin/dcg"
case "$(uname -sm)" in
  "Darwin arm64") DCG_ASSET=aarch64-apple-darwin DCG_SHA=50a1a50762299c7e4b5ebaf3f932f45066c8e7c86a1d5d419b01babd1e2698d7 ;;
  "Linux x86_64") DCG_ASSET=x86_64-unknown-linux-musl DCG_SHA=dc7dcec9679f74ac3e6990959771ca0c84168eba658eff64fe9e63f917a84cc4 ;;
  *) fail "no dcg build pinned for $(uname -sm)" ;;
esac
if [ -x "$DCG" ]; then
  ok "dcg already installed: $("$DCG" --version 2>/dev/null | head -1 | tr -d ' ') (left as it is)"
else
  DCG_TMP="$(mktemp -d)"
  curl -fsSL -o "$DCG_TMP/dcg.tar.xz" \
    "https://github.com/Dicklesworthstone/destructive_command_guard/releases/download/v$DCG_VERSION/dcg-$DCG_ASSET.tar.xz" ||
    fail "could not download dcg (no internet?); run install.sh again later"
  if command -v shasum >/dev/null 2>&1; then got="$(shasum -a 256 "$DCG_TMP/dcg.tar.xz" | cut -d' ' -f1)"
  else got="$(sha256sum "$DCG_TMP/dcg.tar.xz" | cut -d' ' -f1)"; fi
  [ "$got" = "$DCG_SHA" ] || fail "the dcg download does not match its published checksum; not installed"
  tar -xf "$DCG_TMP/dcg.tar.xz" -C "$DCG_TMP" dcg
  mkdir -p "$HOME/.local/bin"
  install -m 755 "$DCG_TMP/dcg" "$DCG"
  rm -rf "$DCG_TMP"
  ok "dcg $DCG_VERSION installed: $DCG"
fi
# dcg's own installers: a PreToolUse hook in ~/.claude/settings.json, and an OMP extension in
# ~/.omp/agent/extensions/dcg-guard.ts. Both say "already installed" on a second run.
"$DCG" install >/dev/null 2>&1 || true
"$DCG" install --omp >/dev/null 2>&1 || true
grep -qF "\"$DCG\"" "$HOME/.claude/settings.json" || fail "dcg is not in ~/.claude/settings.json; run: $DCG install"
[ -f "$HOME/.omp/agent/extensions/dcg-guard.ts" ] || fail "dcg's OMP extension is missing; run: $DCG install --omp"
ok "dcg checks every shell command in Claude Code and OMP"
if "$DCG" test 'git reset --hard' >/dev/null 2>&1; then fail "dcg let 'git reset --hard' through"; fi
"$DCG" test 'git status' >/dev/null 2>&1 || fail "dcg blocked 'git status'"
ok "self-test: 'git reset --hard' blocked, 'git status' allowed"

# ---------------------------------------------------------------- 8. board-changes hook
step "8. Home board changes for the agents"
# On each of the user's messages, a chat hears what they changed on its Home cards and on the other
# cards of its project (hooks/home-changes/README.md). Node runs it for Claude Code; OMP loads it as an extension.
HOOK_DIR="$KIT_SHARE/hooks"
rm -rf "$HOOK_DIR.new"
cp -R "$KIT/hooks" "$HOOK_DIR.new"
rm -rf "$HOOK_DIR"
mv "$HOOK_DIR.new" "$HOOK_DIR"
HOOK="$HOOK_DIR/home-changes/hook"
"$NODE" "$HOOK_DIR/wire-claude.mjs" "$HOME/.claude/settings.json" "'$HOOK'" || fail "could not add the hook to ~/.claude/settings.json"
ok "Claude Code: on each message, at the end of each turn, after a compaction"
mkdir -p "$HOME/.omp/agent/extensions"
ln -sfn "$HOOK_DIR/home-changes/omp-extension.js" "$HOME/.omp/agent/extensions/home-changes.js"
ok "OMP: ~/.omp/agent/extensions/home-changes.js"
if curl -fsS "http://127.0.0.1:$API_PORT/healthz" >/dev/null 2>&1; then
  CHECK_STATE="$(mktemp -d)"
  printf '{"hook_event_name":"UserPromptSubmit","prompt":"install check"}' |
    PASEO_AGENT_ID=install-check XDG_STATE_HOME="$CHECK_STATE" TB_API="http://127.0.0.1:$API_PORT/api/v1" "$HOOK" >/dev/null
  [ -f "$CHECK_STATE/starter-kit/home-changes/install-check.json" ] || fail "the hook could not read Home with the agent key"
  rm -rf "$CHECK_STATE"
  ok "self-test: the hook reads Home with the agent key"
else
  ok "Home is not running, so the hook's self-test was skipped"
fi

# ---------------------------------------------------------------- 9. Tasks plugin
step "9. Tasks plugin in Paseo"
if [ "$NO_PLUGIN" = 1 ]; then
  ok "skipped (--no-plugin)"
else
  PASEO_HOME="$PASEO_HOME_DIR" "$PASEO_CLI" daemon config set pluginsEnabled true >/dev/null
  ok "plugins turned on"
  if PASEO_HOME="$PASEO_HOME_DIR" "$PASEO_CLI" plugin ls 2>/dev/null | grep -q 'home-tasks'; then
    PASEO_HOME="$PASEO_HOME_DIR" "$PASEO_CLI" plugin reload home-tasks >/dev/null
    ok "Tasks plugin reloaded"
  else
    PASEO_HOME="$PASEO_HOME_DIR" "$PASEO_CLI" plugin install "$APP_DIR/paseo-plugin" >/dev/null
    ok "Tasks plugin installed"
  fi
  PASEO_HOME="$PASEO_HOME_DIR" "$PASEO_CLI" plugin ls
fi

KIT_VERSION="$(cat "$KIT/VERSION")"
OLD_VERSION="$(cat "$KIT_SHARE/VERSION" 2>/dev/null || echo none)"
cp "$KIT/VERSION" "$KIT_SHARE/VERSION"

step "Done"
echo "   Kit version: $KIT_VERSION (before: $OLD_VERSION)"
echo "   Board: http://127.0.0.1:$BOARD_PORT"
echo "   Last step: quit Paseo (Cmd-Q) and open it again, so its daemon reads ~/.zprofile and the agents load the new hooks."
