#!/usr/bin/env bash
# Starter kit installer for a Mac (Apple silicon). A person runs it in Terminal with no options and
# answers the menu; an agent asks the user the menu first and runs it with --yes and flags
# (INSTALL.md). Safe to run again: it never touches task data or the agent key, and it updates rules
# and skills only where the user has not edited them (steps 6 and 7).
#
#   bash install.sh                                     the menu: suggested set, or customize
#   bash install.sh --yes --name "Anna" --without github --skills all
#
# MENU below is the one list of choices: the questions, the suggested answers and the
# --with/--without flags all come from it, so the script and the agent path never drift. Choices
# are saved in ~/.local/share/starter-kit/choices; later runs and --update reuse them and ask only
# about choices that are new since then.
#
# Options:
#   --yes               ask nothing: saved choices, then the flags below, then the suggested answers
#   --customize         ask every choice again (the saved answers are the suggestions)
#   --menu              print the choices for an agent to ask the user; changes nothing
#   --with KEY          turn one menu choice on (`--menu` lists the keys)
#   --without KEY       turn one menu choice off
#   --skills LIST       all, none, or skill names with commas (docx,pdf); the skills not named are off
#   --name NAME         the user's name, shown in Home (first install; suggested: the Mac account's name)
#   --tz LABEL          time zone label like "(GMT+01:00) Berlin" (first install; suggested: the Mac's)
#   --project NAME      the first project on the board (first install; suggested: Personal)
#   --ports API,BOARD   Home's two ports (suggested: 9830,9831)
#   --update            first get the newest kit (`git pull` in the clone this kit sits in), then run
#                       the new install.sh with the other options (a kit from a zip cannot update itself)
#   --skip-macos        skip Homebrew, launchd and the Paseo app (for a test on Linux)
#   --paseo-cli PATH    the paseo command (default: the one inside /Applications/Paseo.app)
#   --paseo-home DIR    Paseo's home folder (default: ~/.paseo)
#   --paseo-modules DIR the Paseo packages Home uses to read agents (default: inside the app)
#
# Exit codes: 0 done (or cancelled), 1 a step failed, 2 a bad option, 3 a choice needs the user's
# answer and none came (an agent ran it): the output lists the questions and how to run it again.
#
# Runs on the Mac's own bash 3.2: no associative arrays, no mapfile, no ${x,,}.
set -euo pipefail

KIT="$(cd "$(dirname "$0")" && pwd)"
NAME="" TZ_LABEL="" PROJECT="" PORTS=""
SKIP_MACOS=0 UPDATE=0 YES=0 CUSTOMIZE=0 MENU_ONLY=0
FLAG_ON=" " FLAG_OFF=" " SKILLS_FLAG=""
PASEO_CLI="/Applications/Paseo.app/Contents/Resources/bin/paseo"
PASEO_HOME_DIR="$HOME/.paseo"
PASEO_MODULES="/Applications/Paseo.app/Contents/Resources/app.asar/node_modules"
ARGS=()
for a in "$@"; do [ "$a" = --update ] || ARGS+=("$a"); done
need_value() { [ $# -ge 2 ] || { echo "option $1 needs a value (see the top of install.sh)" >&2; exit 2; }; }
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1; shift ;;
    --customize) CUSTOMIZE=1; shift ;;
    --menu) MENU_ONLY=1; shift ;;
    --with) need_value "$@"; FLAG_ON="$FLAG_ON$2 "; shift 2 ;;
    --without) need_value "$@"; FLAG_OFF="$FLAG_OFF$2 "; shift 2 ;;
    --skills) need_value "$@"; SKILLS_FLAG="$2"; shift 2 ;;
    --name) need_value "$@"; NAME="$2"; shift 2 ;;
    --tz) need_value "$@"; TZ_LABEL="$2"; shift 2 ;;
    --project) need_value "$@"; PROJECT="$2"; shift 2 ;;
    --ports) need_value "$@"; PORTS="$2"; shift 2 ;;
    --skip-macos) SKIP_MACOS=1; shift ;;
    --paseo-cli) need_value "$@"; PASEO_CLI="$2"; shift 2 ;;
    --paseo-home) need_value "$@"; PASEO_HOME_DIR="$2"; shift 2 ;;
    --paseo-modules) need_value "$@"; PASEO_MODULES="$2"; shift 2 ;;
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
# The kit's own files: the installed version, the saved choices, the hooks, and a copy of the rules
# and skills as last installed (to tell whether the user edited theirs).
KIT_SHARE="$HOME/.local/share/starter-kit"
CHOICES="$KIT_SHARE/choices"
DCG_VERSION=0.15.3
step() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok: %s\n' "$*"; }
fail() { printf '   FAILED: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- the menu
# One line per choice: key|suggested|needs|what|it helps you...
# "suggested" is what "yes" (and --yes) takes. A preset (for example a developer set) would be one
# more column here and nothing else. "needs": the choice stays off while that one is off. Every
# folder in skills/ needs a skill-<folder> line; the installer stops when one is missing.
# Not on the menu, always installed: git save points, the dcg safety guard, the reply rules.
MENU='home|yes||Home, your task board|keeps your to-dos on a board on this Mac, in your browser
tasks|yes|home|Tasks in Paseo|shows the same tasks in the Paseo app, on its Tasks screen
writes|yes|tasks|editing tasks in Paseo|lets you add, edit and tick tasks there, not only read them
morning|yes|tasks|the 08:00 morning message|sends you one message at 08:00 with what is late or due today
board-hook|yes|home|board news for agents|tells an agent when you tick, move or comment on the card it works on
doc-tools|yes||the document tools (about 1.5 GB)|lets agents make, read and check Word files and PDFs (LibreOffice, pandoc, poppler, qpdf, Python packages)
github|no||GitHub backup|copies each finished piece of work to private repositories on your GitHub account, after a check for passwords and keys
skill-home-tasks|yes|home|the home-tasks skill|lets agents read and change your tasks in Home
skill-docx|yes||the docx skill|makes and edits Word files
skill-pdf|yes||the pdf skill|reads, fills, merges and makes PDFs
skill-doc-coauthoring|yes||the doc-coauthoring skill|writes a long document together with you, step by step
skill-citation-verification|yes||the citation-verification skill|checks legal and academic citations before they go in a document
skill-unslop|yes||the unslop skill|keeps agent writing plain, without filler
skill-markdown-converter|yes||the markdown-converter skill|turns files (PDF, Word, slides, sheets) into text agents can read
skill-research|yes||the research skill|looks things up in trusted sources and saves what it found
skill-grilling|yes||the grilling skill|asks you good questions to test a plan or an idea
skill-karpathy-guidelines|yes||the karpathy-guidelines skill|keeps agents to small, careful changes
skill-diagnosing-bugs|yes||the diagnosing-bugs skill|finds the cause when something is broken or slow'
# The settings: key|question|flag. Name, time zone and first project shape a new board only.
SETTINGS='name|Your name, as Home shows it|--name
tz|Your time zone, in the form "(GMT+01:00) Berlin"|--tz
project|The first project on your board|--project
ports|Two free ports for Home: API,board (change only if another app uses them)|--ports'

KEYS=() DEFS=() NEEDS=() WHATS=() WHYS=() VALS=()
while IFS='|' read -r k d n w y; do
  [ -n "$k" ] || continue
  KEYS+=("$k"); DEFS+=("$d"); NEEDS+=("$n"); WHATS+=("$w"); WHYS+=("$y"); VALS+=("")
done <<EOF
$MENU
EOF
idx() { # key -> its index in KEYS
  local i=0
  while [ $i -lt ${#KEYS[@]} ]; do
    [ "${KEYS[$i]}" = "$1" ] && { echo $i; return 0; }
    i=$((i + 1))
  done
  return 1
}
for s in "$KIT"/skills/*/; do
  idx "skill-$(basename "$s")" >/dev/null || fail "kit bug: skills/$(basename "$s") has no skill- line in MENU"
done
for k in "${KEYS[@]}"; do
  case "$k" in skill-*) [ -d "$KIT/skills/${k#skill-}" ] || fail "kit bug: MENU names $k but skills/${k#skill-} is missing" ;; esac
done
count_words() { set -- $1; echo $#; } # (wc -w pads its count with spaces on a Mac)
SKILL_COUNT=0
for k in "${KEYS[@]}"; do case "$k" in skill-*) SKILL_COUNT=$((SKILL_COUNT + 1)) ;; esac; done

is_setting() { case "$1" in name|tz|project|ports) return 0 ;; esac; return 1; }
setting_get() {
  case "$1" in name) echo "$NAME" ;; tz) echo "$TZ_LABEL" ;; project) echo "$PROJECT" ;; ports) echo "$PORTS" ;; esac
}
setting_set() {
  case "$1" in name) NAME="$2" ;; tz) TZ_LABEL="$2" ;; project) PROJECT="$2" ;; ports) PORTS="$2" ;; esac
}
setting_line() { echo "$SETTINGS" | grep "^$1|"; }

# On when chosen and everything it needs is on.
is_on() {
  local i
  i=$(idx "$1")
  [ "${VALS[$i]}" = yes ] || return 1
  [ -z "${NEEDS[$i]}" ] || is_on "${NEEDS[$i]}"
}
on_keys() { local k; for k in "${KEYS[@]}"; do is_on "$k" && printf '%s ' "$k"; done; return 0; }

# ---------------------------------------------------------------- saved choices and flags
FLAGGED=" " SAVED=" "
if [ -f "$CHOICES" ]; then
  while IFS='=' read -r k v; do
    case "$k" in ''|'#'*|kit) continue ;; esac
    if i=$(idx "$k"); then
      VALS[$i]="$v"; SAVED="$SAVED$k "
    elif is_setting "$k"; then
      [ -n "$(setting_get "$k")" ] || setting_set "$k" "$v"
      SAVED="$SAVED$k "
    fi
  done < "$CHOICES"
fi
for k in $FLAG_ON $FLAG_OFF; do
  idx "$k" >/dev/null || { echo "unknown choice: $k (bash install.sh --menu lists them)" >&2; exit 2; }
done
for k in $FLAG_ON; do i=$(idx "$k"); VALS[$i]=yes; FLAGGED="$FLAGGED$k "; done
for k in $FLAG_OFF; do i=$(idx "$k"); VALS[$i]=no; FLAGGED="$FLAGGED$k "; done
if [ -n "$SKILLS_FLAG" ]; then
  for s in $(echo "$SKILLS_FLAG" | tr ',' ' '); do
    case "$s" in all|none) ;; *) idx "skill-$s" >/dev/null || { echo "unknown skill: $s" >&2; exit 2; } ;; esac
  done
  for k in "${KEYS[@]}"; do
    case "$k" in skill-*) ;; *) continue ;; esac
    i=$(idx "$k")
    case ",$SKILLS_FLAG," in *,all,*|*,"${k#skill-}",*) VALS[$i]=yes ;; *) VALS[$i]=no ;; esac
    FLAGGED="$FLAGGED$k "
  done
fi
for k in name tz project ports; do [ -z "$(setting_get "$k")" ] || FLAGGED="$FLAGGED$k "; done

# A kit installed before the menu existed (0.3.x) has no choices file. Its first run with the menu
# asks once, and the suggestions are what that install already has.
OLD_INSTALL=0
[ ! -f "$CHOICES" ] && [ -f "$KIT_SHARE/VERSION" ] && OLD_INSTALL=1
has_line() { [ -f "$HOME/.zprofile" ] && grep -qxF "$1" "$HOME/.zprofile"; }
yes_if() { if "$@"; then echo yes; else echo no; fi; }
detected() { # key -> what an older install has, or nothing when unknown
  case "$1" in
    home|tasks) yes_if test -f "$DATA_DIR/board.json" ;; # 0.3.x always added the plugin with Home
    writes) yes_if has_line 'export TB_WRITES=on' ;;
    morning) yes_if has_line 'export TB_MORNING=on' ;;
    board-hook) yes_if test -e "$HOME/.omp/agent/extensions/home-changes.js" ;;
    doc-tools) [ "$SKIP_MACOS" = 1 ] || yes_if test -d "$VENV" ;;
    github) echo no ;;
    skill-*) [ ! -d "$KIT_SHARE/skills/${1#skill-}" ] || yes_if test -d "$HOME/.agents/skills/${1#skill-}" ;;
  esac
}
suggest() { # key -> the suggested answer
  local i d
  if i=$(idx "$1"); then
    [ -z "${VALS[$i]}" ] || { echo "${VALS[$i]}"; return; }
    if [ "$OLD_INSTALL" = 1 ]; then d="$(detected "$1")"; [ -z "$d" ] || { echo "$d"; return; }; fi
    echo "${DEFS[$i]}"
    return
  fi
  d="$(setting_get "$1")"
  [ -z "$d" ] || { echo "$d"; return; }
  case "$1" in
    name) # The name on an existing board; else the Mac account's full name (Linux: the passwd comment).
      d=""
      if [ -f "$DATA_DIR/board.json" ] && command -v node >/dev/null 2>&1; then
        d="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).prefs?.name || ""' "$DATA_DIR/board.json" 2>/dev/null || true)"
      fi
      [ -n "$d" ] || d="$(id -F 2>/dev/null || true)"
      [ -n "$d" ] || d="$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f5 | cut -d, -f1 || true)"
      echo "${d:-$(id -un)}" ;;
    tz) # "(GMT+01:00) Berlin" from this computer's zone and its offset today.
      local zone off
      zone="$(readlink /etc/localtime 2>/dev/null || true)"; zone="${zone##*/}"
      off="$(date +%z)"
      echo "(GMT${off:0:3}:${off:3:2}) $(echo "${zone:-UTC}" | tr '_' ' ')" ;;
    project) echo Personal ;;
    ports)
      if [ -f "$CONF_DIR/env" ]; then
        a="$(sed -n "s/^TB_PORT='\(.*\)'$/\1/p" "$CONF_DIR/env")"
        b="$(sed -n "s/^TB_OPEN_BOARD_PORT='\(.*\)'$/\1/p" "$CONF_DIR/env")"
        [ -n "$a" ] && [ -n "$b" ] && { echo "$a,$b"; return; }
      fi
      echo 9830,9831 ;;
  esac
}

# Which choices still need an answer. Name, time zone and project matter only for a new board.
NEW_BOARD=1
[ -f "$DATA_DIR/board.json" ] && NEW_BOARD=0
pending() { # menu keys, then settings, that nobody answered yet (all of them with --customize)
  local k
  for k in "${KEYS[@]}"; do
    case "$FLAGGED" in *" $k "*) continue ;; esac
    if [ "$CUSTOMIZE" = 1 ]; then printf '%s ' "$k"; continue; fi
    case "$SAVED" in *" $k "*) ;; *) printf '%s ' "$k" ;; esac
  done
  for k in name tz project ports; do
    case "$FLAGGED" in *" $k "*) continue ;; esac
    case "$k" in name|tz|project) [ "$NEW_BOARD" = 1 ] || continue ;; esac
    if [ "$CUSTOMIZE" = 1 ]; then printf '%s ' "$k"; continue; fi
    case "$SAVED" in *" $k "*) ;; *) printf '%s ' "$k" ;; esac
  done
  return 0
}
PENDING="$(pending)"

skill_list() { # on|off -> skill names, comma separated
  local k out=""
  for k in "${KEYS[@]}"; do
    case "$k" in skill-*) ;; *) continue ;; esac
    if [ "$1" = on ] && is_on "$k"; then out="$out${k#skill-}, "; fi
    if [ "$1" = off ] && ! is_on "$k"; then out="$out${k#skill-}, "; fi
  done
  echo "${out%, }"
}

# The menu as one message an agent sends the user (--menu, and exit 3).
print_menu() { # pending keys
  local n=0 k i skills="" s q flag left
  echo "Ask the user these in one message: numbered, each with its suggested answer; \"yes\" takes them all."
  for k in $1; do
    case "$k" in skill-*) skills="$skills$k "; continue ;; esac
    is_setting "$k" && continue
    i=$(idx "$k"); n=$((n + 1))
    s=""; [ -z "${NEEDS[$i]}" ] || s=" (Needs: ${WHATS[$(idx "${NEEDS[$i]}")]}.)"
    echo "$n. Do you want ${WHATS[$i]}? It ${WHYS[$i]}.$s Suggested: $(suggest "$k"). Flags: --with $k / --without $k"
  done
  if [ -n "$skills" ]; then
    n=$((n + 1)); left=""
    for s in $skills; do [ "$(suggest "$s")" = yes ] || left="$left${s#skill-}, "; done
    if [ "$(count_words "$skills")" = "$SKILL_COUNT" ]; then
      q="all $SKILL_COUNT"; [ -z "$left" ] || q="all but ${left%, }"
      echo "$n. Which skills (instructions agents load when a job needs them)? Suggested: $q. Flags: --skills all, --skills none, --skills with the names to install (comma list), or --without skill-<name> for one"
    else
      echo "$n. New skills in this kit version. Suggested: as marked below. Flags: --with skill-<name> / --without skill-<name>"
    fi
    for s in $skills; do i=$(idx "$s"); echo "   - ${s#skill-}: ${WHYS[$i]}. Suggested: $(suggest "$s")"; done
  fi
  for k in $1; do
    is_setting "$k" || continue
    n=$((n + 1)); q="$(setting_line "$k" | cut -d'|' -f2)"; flag="$(setting_line "$k" | cut -d'|' -f3)"
    echo "$n. $q. Suggested: $(suggest "$k"). Flag: $flag \"<answer>\""
  done
  echo "Always installed, not asked: git save points for the agents' work, the dcg safety guard, the reply rules."
  echo "Then run: bash install.sh --yes <one flag for each answer that differs from the suggestion>"
}

if [ "$MENU_ONLY" = 1 ]; then
  print_menu "$(pending)"
  exit 0
fi

# Asking. A read that gets no answer (an agent ran this with nothing typed) ends with exit 3 and the
# menu, so the agent can ask the user and run it again with flags.
no_answer() {
  printf '\n\nNo answer came. This kit needs the user'"'"'s choices before it installs.\n'
  print_menu "$PENDING"
  exit 3
}
ANS=""
ask_yes() { # question, default yes|no -> ANS
  local a hint=y/N
  [ "$2" = yes ] && hint=Y/n
  while :; do
    printf '%s [%s] ' "$1" "$hint"
    read -r a || no_answer
    case "$a" in
      '') ANS="$2"; return ;;
      [Yy]*) ANS=yes; return ;;
      [Nn]*) ANS=no; return ;;
    esac
    echo "   Please type y or n."
  done
}
ask_text() { # question, default -> ANS
  local a
  printf '%s [%s]: ' "$1" "$2"
  read -r a || no_answer
  ANS="${a:-$2}"
}
ask_item() { # key
  local i
  i=$(idx "$1")
  ask_yes "Do you want ${WHATS[$i]}? It ${WHYS[$i]}." "$(suggest "$1")"
  VALS[$i]="$ANS"
}
ask_setting() { # key
  ask_text "$(setting_line "$1" | cut -d'|' -f2)" "$(suggest "$1")"
  setting_set "$1" "$ANS"
}
ask_pending() { # pending keys: the items, the skills (all, or one by one), the settings
  local k i a skills="" all_new all_skills=no
  for k in $1; do
    case "$k" in skill-*) skills="$skills$k "; continue ;; esac
    is_setting "$k" && continue
    i=$(idx "$k")
    # A choice whose need is off now stays at its suggestion, unasked.
    if [ -n "${NEEDS[$i]}" ] && ! is_on "${NEEDS[$i]}"; then VALS[$i]="$(suggest "$k")"; continue; fi
    ask_item "$k"
  done
  if [ -n "$skills" ]; then
    all_new=0; [ "$(count_words "$skills")" = "$SKILL_COUNT" ] && all_new=1
    echo "Skills are instructions agents load when a job needs them:"
    for k in $skills; do i=$(idx "$k"); echo "   - ${k#skill-}: ${WHYS[$i]}"; done
    if [ "$all_new" = 1 ]; then
      # "All" is the suggestion only when every skill is suggested (an older install may lack some).
      a=yes; for k in $skills; do [ "$(suggest "$k")" = yes ] || a=no; done
      ask_yes "Do you want all $SKILL_COUNT skills? (n: pick them one by one)" "$a"; all_skills="$ANS"
    fi
    for k in $skills; do
      i=$(idx "$k")
      if [ "$all_skills" = yes ]; then VALS[$i]=yes; continue; fi
      if [ -n "${NEEDS[$i]}" ] && ! is_on "${NEEDS[$i]}"; then VALS[$i]="$(suggest "$k")"; continue; fi
      ask_item "$k"
    done
  fi
  for k in $1; do
    is_setting "$k" || continue
    case "$k" in name|tz|project) is_on home || { setting_set "$k" "$(suggest "$k")"; continue; } ;; esac
    case "$k" in ports) is_on home || { setting_set "$k" "$(suggest "$k")"; continue; } ;; esac
    ask_setting "$k"
  done
}
take_suggestions() { # fill every unanswered choice with its suggestion
  local k i
  for k in "${KEYS[@]}"; do i=$(idx "$k"); [ -n "${VALS[$i]}" ] || VALS[$i]="$(suggest "$k")"; done
  for k in name tz project ports; do [ -n "$(setting_get "$k")" ] || setting_set "$k" "$(suggest "$k")"; done
}
print_summary() {
  local k i state
  echo "   Your choices:"
  for k in "${KEYS[@]}"; do
    case "$k" in skill-*) continue ;; esac
    i=$(idx "$k")
    if is_on "$k"; then state=yes
    elif [ "${VALS[$i]}" = yes ]; then state="no (needs ${WHATS[$(idx "${NEEDS[$i]}")]})"
    else state=no; fi
    printf '     %-34s %s\n' "${WHATS[$i]}" "$state"
  done
  printf '     %-34s %s\n' "skills" "$(skill_list on)"
  [ -z "$(skill_list off)" ] || printf '     %-34s %s\n' "skills left out" "$(skill_list off)"
  if is_on home; then
    if [ "$NEW_BOARD" = 1 ]; then
      printf '     %-34s %s\n' "your name" "$NAME" "time zone" "$TZ_LABEL" "first project" "$PROJECT"
    fi
    printf '     %-34s %s\n' "Home's ports (API,board)" "$PORTS"
  fi
  printf '     %-34s %s\n' "always" "git save points, the dcg safety guard, the reply rules"
}

ASKED=0 SHOWN=0
if [ "$YES" = 1 ]; then
  :
elif [ ! -f "$CHOICES" ] && [ "$CUSTOMIZE" = 0 ]; then
  # First menu run: the suggested set or customize (the shape of rustup's installer).
  if [ "$OLD_INSTALL" = 1 ]; then
    echo "This kit now has a menu. It asks once; the suggestions are what you have today."
  else
    echo "Welcome to the Paseo starter kit $(cat "$KIT/VERSION")."
  fi
  for k in $PENDING; do
    if is_setting "$k"; then setting_set "$k" "$(suggest "$k")"; else i=$(idx "$k"); VALS[$i]="$(suggest "$k")"; fi
  done
  print_summary
  SHOWN=1
  echo
  echo "   1) Install with these choices (default)"
  echo "   2) Customize"
  echo "   3) Cancel"
  while :; do
    printf '> '
    read -r a || no_answer
    case "${a:-1}" in
      1) break ;;
      2) for k in $PENDING; do
           if is_setting "$k"; then setting_set "$k" ""; else i=$(idx "$k"); VALS[$i]=""; fi
         done
         ask_pending "$PENDING"; ASKED=1; break ;;
      3) echo "Cancelled. Nothing changed."; exit 0 ;;
      *) echo "   Please type 1, 2 or 3." ;;
    esac
  done
elif [ -n "$PENDING" ]; then
  [ "$CUSTOMIZE" = 1 ] || echo "New in this kit version: a few choices you were not asked yet."
  if [ "$CUSTOMIZE" = 1 ]; then
    # Saved answers become the suggestions.
    for k in $PENDING; do
      if is_setting "$k"; then :; else i=$(idx "$k"); [ -z "${VALS[$i]}" ] || DEFS[$i]="${VALS[$i]}"; VALS[$i]=""; fi
    done
  fi
  ask_pending "$PENDING"
  ASKED=1
fi
take_suggestions
API_PORT="${PORTS%,*}" BOARD_PORT="${PORTS#*,}"
case "$API_PORT$BOARD_PORT" in *[!0-9]*|'') fail "ports must be two numbers like 9830,9831 (got $PORTS)" ;; esac

if [ "$SHOWN" = 0 ] || [ "$ASKED" = 1 ]; then
  echo
  print_summary
fi
if [ "$ASKED" = 1 ]; then
  ask_yes "Install with these choices?" yes
  [ "$ANS" = yes ] || { echo "Cancelled. Nothing changed."; exit 0; }
fi

# Saved before installing: a run that fails halfway is run again with the same choices.
mkdir -p "$KIT_SHARE"
{
  echo "# The starter kit's install choices. Change them with: bash install.sh --customize"
  echo "kit=$(cat "$KIT/VERSION")"
  for k in "${KEYS[@]}"; do echo "$k=${VALS[$(idx "$k")]}"; done
  for k in name tz project ports; do echo "$k=$(setting_get "$k")"; done
} > "$CHOICES.new"
mv "$CHOICES.new" "$CHOICES"
echo "   Choices saved in $CHOICES"
STILL_TO_DO=""

# ---------------------------------------------------------------- 1. tools
step "1. Tools (Homebrew, Node 22+$(is_on doc-tools && echo ', document tools')$(is_on github && echo ', gh and gitleaks'))"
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
  if is_on doc-tools; then
    # pandoc + poppler + qpdf + LibreOffice: the docx and pdf skills. uv: markdown-converter.
    for f in python@3.12 pandoc poppler qpdf uv; do
      brew list --formula "$f" >/dev/null 2>&1 || brew install "$f"
    done
    brew list --cask libreoffice >/dev/null 2>&1 || brew install --cask libreoffice
  fi
  if is_on github; then
    # gh: GitHub's own command (login, private repos). gitleaks: the secret check before each push.
    for f in gh gitleaks; do
      brew list --formula "$f" >/dev/null 2>&1 || brew install "$f"
    done
  fi
fi
NODE="$(command -v node)" || fail "node is missing"
[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 22 ] || fail "Node 22 or newer is needed (found $("$NODE" -v))"
ok "node $("$NODE" -v) at $NODE"

if [ "$SKIP_MACOS" = 0 ] && is_on doc-tools; then
  # Python packages for the docx, pdf and citation-verification skills, in their own folder.
  [ -x "$VENV/bin/python" ] || "$(brew --prefix python@3.12)/bin/python3.12" -m venv "$VENV"
  "$VENV/bin/pip" install --quiet --upgrade pip
  "$VENV/bin/pip" install --quiet pypdf pdfplumber reportlab pypdfium2 pillow pdf2image lxml defusedxml pandas \
    requests arxiv bibtexparser semanticscholar
  ok "python packages in $VENV"
  npm ls -g docx >/dev/null 2>&1 || npm install -g docx --silent
  ok "docx (npm) installed"
fi

# ---------------------------------------------------------------- 2. git
step "2. Git (save points for the agents' work)"
# Agents commit each finished piece of work (the rules say when). Only what is missing is set; the
# user's own git settings are never changed.
command -v git >/dev/null 2>&1 && git --version >/dev/null 2>&1 ||
  fail "git is missing. In Terminal run: xcode-select --install, then run install.sh again"
ok "$(git --version)"
if [ -z "$(git config --global user.name 2>/dev/null || true)" ]; then
  git config --global user.name "$NAME"
  ok "git name: $NAME"
else
  ok "git name already set (left as it is)"
fi
if [ -z "$(git config --global user.email 2>/dev/null || true)" ]; then
  git config --global user.email "$(id -un)@localhost"
  ok "git email: $(id -un)@localhost (a placeholder; change it with git config --global user.email)"
else
  ok "git email already set (left as it is)"
fi
[ -n "$(git config --global init.defaultBranch 2>/dev/null || true)" ] || git config --global init.defaultBranch main
# Files git leaves out everywhere: git reads ~/.config/git/ignore when core.excludesFile is unset.
GIT_IGNORE="${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore"
if [ -n "$(git config --global core.excludesFile 2>/dev/null || true)" ] || [ -f "$GIT_IGNORE" ]; then
  ok "a global git ignore list is already there (left as it is)"
else
  mkdir -p "$(dirname "$GIT_IGNORE")"
  cat > "$GIT_IGNORE" <<'EOF'
# Made by the starter kit: files git leaves out in every folder. Add your own lines below.
.DS_Store
.env
.env.*
*.pem
.venv/
node_modules/
__pycache__/
~$*
.~lock.*#
EOF
  ok "global ignore list: $GIT_IGNORE (Mac clutter, .env files, keys, Office lock files)"
fi

# ---------------------------------------------------------------- 3. Home
if is_on home; then
step "3. Home (the task board)"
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
  ok "new task data in $DATA_DIR (owner $NAME, time zone $TZ_LABEL, first project $PROJECT)"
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
# ---------------------------------------------------------------- 4. link Home to Paseo
step "4. Link Home to this computer's Paseo"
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
else
  step "3-4. Home: not chosen, skipped"
fi

# ---------------------------------------------------------------- 5. Paseo daemon settings
step "5. Settings for the Paseo daemon (~/.zprofile)"
# The Paseo app reads the login shell's environment when it starts, and the Tasks plugin reads
# these from it: allow changes, send the 08:00 message, and where Home is. A setting that changed
# (another port, the morning message off) replaces its old line.
touch "$HOME/.zprofile"
set_line() { # the line, the start it replaces
  if grep -qxF "$1" "$HOME/.zprofile"; then return; fi
  if [ -n "${2:-}" ] && grep -q "^$2" "$HOME/.zprofile"; then
    awk -v start="$2" -v line="$1" 'index($0, start) == 1 { if (!done) print line; done = 1; next } { print }' \
      "$HOME/.zprofile" > "$HOME/.zprofile.new"
    mv "$HOME/.zprofile.new" "$HOME/.zprofile"
    ok "changed in ~/.zprofile: $1"
  else
    echo "$1" >> "$HOME/.zprofile"
    ok "added to ~/.zprofile: $1"
  fi
}
grep -qxF '# Home task board (starter kit)' "$HOME/.zprofile" || printf '\n# Home task board (starter kit)\n' >> "$HOME/.zprofile"
if is_on tasks; then
  set_line "export TB_WRITES=$(is_on writes && echo on || echo off)" 'export TB_WRITES='
  set_line "export TB_MORNING=$(is_on morning && echo on || echo off)" 'export TB_MORNING='
fi
if is_on home; then
  set_line "export TB_API=http://127.0.0.1:$API_PORT/api/v1" 'export TB_API='
  set_line "export TB_HOME_URL=http://127.0.0.1:$BOARD_PORT" 'export TB_HOME_URL='
fi
if [ "$SKIP_MACOS" = 0 ] && is_on doc-tools; then set_line "export PATH=\"$VENV/bin:\$PATH\""; fi
set_line 'export PATH="$HOME/.local/bin:$PATH"'
ok "~/.zprofile has the settings"

# ---------------------------------------------------------------- 6. rules
step "6. Rules for the agents"
# The kit's rules sit between two marker lines. A block that still equals the rules this kit last
# installed is replaced with the new ones; a block the user edited is kept as it is. Parts of the
# rules marked `<!-- with: KEY -->` ... `<!-- end: KEY -->` go in only when that choice is on.
MARK_START='<!-- starter-kit rules: start -->'
MARK_END='<!-- starter-kit rules: end -->'
mkdir -p "$KIT_SHARE/rules"
NEW_RULES="$KIT_SHARE/rules/agent-rules.md.new"
LAST_RULES="$KIT_SHARE/rules/agent-rules.md"
awk -v on=" $(on_keys)" '
  /^<!-- with: [a-z-]+ -->$/ { skip = index(on, " " $3 " ") ? 0 : 1; next }
  /^<!-- end: [a-z-]+ -->$/ { skip = 0; next }
  !skip { print }' "$KIT/rules/agent-rules.md" > "$NEW_RULES"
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
mv "$NEW_RULES" "$LAST_RULES"

# ---------------------------------------------------------------- 7. skills
step "7. Skills"
# Same idea: a skill that still equals what this kit last installed is updated; one the user
# edited, or their own skill with the same name, is kept. A skill left out is not installed; one
# installed before stays (the installer never deletes skills).
mkdir -p "$KIT_SHARE/skills"
same_dir() { diff -rq -x __pycache__ -x .DS_Store "$1" "$2" >/dev/null 2>&1; }
for s in "$KIT"/skills/*/; do
  name="$(basename "$s")"
  if ! is_on "skill-$name"; then
    ok "$name: not chosen, skipped"
    continue
  fi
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

# ---------------------------------------------------------------- 8. safety guard
step "8. Safety guard for agents (dcg $DCG_VERSION)"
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

# ---------------------------------------------------------------- 9. board-changes hook
if is_on board-hook; then
step "9. Home board changes for the agents"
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
else
  step "9. Board changes for the agents: not chosen, skipped"
fi

# ---------------------------------------------------------------- 10. Tasks plugin
if is_on tasks; then
step "10. Tasks plugin in Paseo"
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
else
  step "10. Tasks plugin in Paseo: not chosen, skipped"
fi

# ---------------------------------------------------------------- 11. GitHub backup
if is_on github; then
step "11. GitHub backup (private repositories, secret check before each push)"
# The check runs in git itself, so it holds for every push, by an agent or by hand: a pre-push hook
# runs gitleaks on the commits about to leave this Mac. GitHub's own push protection does not
# cover a free account's private repositories, so it cannot be the check. The hook folder becomes
# git's core.hooksPath; its hook also runs each repository's own .git/hooks, which that setting
# would otherwise hide.
command -v gitleaks >/dev/null 2>&1 || fail "gitleaks is missing (on a Mac: brew install gitleaks)"
ok "$(gitleaks version 2>/dev/null | head -1 | sed 's/^/gitleaks /')"
GIT_HOOKS="$KIT_SHARE/git-hooks"
rm -rf "$GIT_HOOKS.new"
mkdir -p "$GIT_HOOKS.new"
cp "$KIT/git-hooks/hook" "$GIT_HOOKS.new/hook"
chmod 755 "$GIT_HOOKS.new/hook"
for n in applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg \
  commit-msg post-commit pre-rebase post-checkout post-merge pre-push post-rewrite pre-auto-gc; do
  ln -s hook "$GIT_HOOKS.new/$n"
done
rm -rf "$GIT_HOOKS"
mv "$GIT_HOOKS.new" "$GIT_HOOKS"
CURRENT_HOOKS="$(git config --global core.hooksPath 2>/dev/null || true)"
if [ -z "$CURRENT_HOOKS" ]; then
  git config --global core.hooksPath "$GIT_HOOKS"
  ok "git runs the secret check before every push (core.hooksPath $GIT_HOOKS)"
elif [ "$CURRENT_HOOKS" = "$GIT_HOOKS" ]; then
  ok "git already runs the kit's hooks"
else
  fail "git already takes its hooks from $CURRENT_HOOKS (core.hooksPath), so the secret check is not on. Ask the user: point core.hooksPath at $GIT_HOOKS (its hook still runs each repository's own hooks), or add gitleaks to that folder's pre-push by hand."
fi
# Self-test against a throwaway local repository: a clean push goes through, a push holding a fake
# GitHub token is stopped and never reaches the remote.
GT="$(mktemp -d)"
git init -q --bare "$GT/remote.git"
git init -q "$GT/work"
git -C "$GT/work" remote add origin "$GT/remote.git"
echo "hello" > "$GT/work/note.txt"
git -C "$GT/work" add note.txt
git -C "$GT/work" -c user.name=check -c user.email=check@localhost commit -qm clean
git -C "$GT/work" push -q origin HEAD:refs/heads/main >/dev/null 2>&1 || fail "the secret check stopped a clean push (test repository $GT)"
CLEAN="$(git -C "$GT/work" rev-parse HEAD)"
FAKE="ghp_$(head -c 400 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c1-36)"
echo "token = $FAKE" > "$GT/work/settings.txt"
git -C "$GT/work" add settings.txt
git -C "$GT/work" -c user.name=check -c user.email=check@localhost commit -qm "add settings"
if git -C "$GT/work" push -q origin HEAD:refs/heads/main >/dev/null 2>&1; then
  fail "the secret check let a fake GitHub token through (test repository $GT)"
fi
[ "$(git -C "$GT/remote.git" rev-parse main)" = "$CLEAN" ] || fail "the fake token reached the test remote ($GT)"
rm -rf "$GT"
ok "self-test: a clean push went through; a push with a fake token was stopped"
if command -v gh >/dev/null 2>&1; then
  if gh auth status >/dev/null 2>&1; then
    gh auth setup-git >/dev/null 2>&1 || true
    ok "logged in to GitHub; git pushes use that login"
  elif [ -t 0 ] && [ -t 1 ]; then
    # A person at a Terminal: log in now. The browser shows GitHub's page, they type the code; the
    # login stays in gh and the Mac's keychain, never in a file an agent reads.
    ask_yes "Log in to GitHub now? It opens your browser, where you type a short code." yes
    if [ "$ANS" = yes ] && gh auth login --hostname github.com --web --git-protocol https && gh auth setup-git; then
      ok "logged in to GitHub"
    else
      STILL_TO_DO="$STILL_TO_DO
   - Log in to GitHub: in Terminal run  gh auth login --hostname github.com --web --git-protocol https && gh auth setup-git"
    fi
  else
    STILL_TO_DO="$STILL_TO_DO
   - Log in to GitHub, in your own Terminal (the agent never sees the login): gh auth login --hostname github.com --web --git-protocol https && gh auth setup-git"
  fi
else
  ok "gh is missing, so the GitHub login check was skipped"
fi
else
  step "11. GitHub backup: not chosen, skipped"
fi

KIT_VERSION="$(cat "$KIT/VERSION")"
OLD_VERSION="$(cat "$KIT_SHARE/VERSION" 2>/dev/null || echo none)"
cp "$KIT/VERSION" "$KIT_SHARE/VERSION"

step "Done"
echo "   Kit version: $KIT_VERSION (before: $OLD_VERSION)"
is_on home && echo "   Board: http://127.0.0.1:$BOARD_PORT"
echo "   Choices: $CHOICES (change them with: bash install.sh --customize)"
[ -z "$STILL_TO_DO" ] || echo "   Still to do:$STILL_TO_DO"
echo "   Last step: quit Paseo (Cmd-Q) and open it again, so its daemon reads ~/.zprofile and the agents load the new hooks and rules."
