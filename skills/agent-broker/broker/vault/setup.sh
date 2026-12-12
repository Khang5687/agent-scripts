#!/bin/bash
# agent-vault setup: run it once, in your own terminal:   sudo bash setup.sh        (try first: bash setup.sh --dry-run)
# What it does, in order (re-running is safe: every step is skipped when it is already done):
#   1 checks      install.sh was run, the pinned Bitwarden CLI and Chrome are there, Vaultwarden answers
#   2 robot       Vaultwarden sign-ups go ON for at most one minute (a gitignored compose.override.yaml in the vaultwarden
#                 stack), the robot account is made with a random master password that only the _deployer user keeps
#                 (vault/robot.json, mode 0600), sign-ups go OFF again. Vaultwarden restarts twice, a few seconds each.
#   3 agents      the robot makes the "Agents" organization and invites you as Owner
#   4 you         you are confirmed, so "Agents" shows up in your own Bitwarden app
# Sign-ups are put back off on every way out: normal end, error, Ctrl-C, and (if this script is killed) a 60 s watchdog.
# Your personal vault and the Fretz organization are never opened or changed: the robot only sees "Agents".
# Everything printed also goes to /tmp/agent-vault-setup.log (made fresh, mode 0600, yours; it refuses an old one: remove it first).
# The robot password is never printed. The Vaultwarden address and your email come from the environment or a question:
#   AGENT_VAULT_SERVER=https://<host>:<port>  AGENT_VAULT_OWNER_EMAIL=<you@example.com>
# Guide: ../../SKILL.md ("Logins (agent-vault)"). The page steps are ported from the Fretz scripts and are UNVERIFIED
# against the live Vaultwarden until the first real run; on a failure this prints what was on the page (labels, no values).
set -euo pipefail

DRY=0
case "${1:-}" in
  "") ;;
  --dry-run) DRY=1 ;;
  *) echo "usage: sudo bash setup.sh [--dry-run]" >&2; exit 2 ;;
esac

SRC=$(cd "$(dirname "$0")/.." && pwd)
ROOT=/opt/agent-broker
SERVER=${AGENT_VAULT_SERVER:-}
KEN=${AGENT_VAULT_OWNER_EMAIL:-}
ROBOT_EMAIL=${AGENT_VAULT_ROBOT_EMAIL:-agent-vault-robot@example.com}
OWNER=${SUDO_USER:-}
STACK=${AGENT_VAULT_STACK:-}
LOG=/tmp/agent-vault-setup.log
TESTING=0
if [ "${AGENT_VAULT_SETUP_TEST:-}" = 1 ] && [ "$(id -u)" -ne 0 ]; then
  # Tests only, and never as root (sudo also strips the variable): stand-ins for the sudo and docker calls.
  TESTING=1
  ROOT=${AGENT_VAULT_TEST_ROOT:?}
  LOG=${AGENT_VAULT_TEST_LOG:?}
  OWNER=${OWNER:-tester}
fi

say() { printf '%s\n' "$*" || true; }
die() { say "FAILED: $*" >&2; exit 1; }

# The address and the email are not kept in this file: from the environment, else asked, else stop.
need() { # <variable> <question> <environment name> <pattern>
  local v=${!1}
  if [ -z "$v" ] && [ "$DRY" -eq 1 ]; then printf -v "$1" '%s' "<$2>"; return 0; fi
  if [ -z "$v" ] && [ -t 0 ]; then read -r -p "$2: " v || true; fi
  [ -n "$v" ] || die "$2 is not set: export $3=... (sudo VAR=value bash setup.sh) or run it in a terminal so it can ask"
  # shellcheck disable=SC2254 # the pattern is a glob on purpose
  case "$v" in $4) ;; *) die "$2 looks wrong: '$v'" ;; esac
  printf -v "$1" '%s' "$v"
}
need SERVER "Vaultwarden address (https://host:port)" AGENT_VAULT_SERVER 'https://*'
need KEN "your email (the Owner of the Agents space)" AGENT_VAULT_OWNER_EMAIL '*@*'

if [ "$DRY" -eq 0 ]; then
  if [ "$TESTING" -eq 0 ]; then
    [ "$(id -u)" -eq 0 ] || die "run it with sudo:  sudo bash $0"
    [ -n "$OWNER" ] && [ "$OWNER" != root ] || die "run it with sudo from your own account"
  fi
  # A fresh log, mode 0600, made with O_EXCL: it never follows a link or reuses a file someone else made.
  [ ! -e "$LOG" ] && [ ! -L "$LOG" ] || die "$LOG already exists: read it if you need it, remove it ('sudo rm $LOG'), run again"
  ( set -C; umask 077; : >"$LOG" ) || die "could not create $LOG"
  # The log writer ignores Ctrl-C and TERM (so it outlives them, and the final lines still land), and a closed output
  # never kills this script: it must always get to put sign-ups back off.
  exec > >(trap '' INT TERM HUP; exec tee -a "$LOG") 2>&1
  trap '' PIPE
fi
[ -n "$OWNER" ] || OWNER=${USER:-owner}
if [ -z "$STACK" ]; then
  OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6 || true)
  STACK=${OWNER_HOME:-/home/$OWNER}/git/homelab-config/stacks/vaultwarden
fi
OVERRIDE=$STACK/compose.override.yaml
MARK='# agent-vault setup (temporary; the setup script removes this file)'

# The two calls that need other users. Tests replace them (see TESTING above).
if [ "$TESTING" -eq 1 ]; then
  read -r -a HELPER <<<"${AGENT_VAULT_TEST_HELPER:?}"
  read -r -a COMPOSE <<<"${AGENT_VAULT_TEST_COMPOSE:?}"
else
  HELPER=(sudo -u _deployer "$ROOT/node/bin/node" "$ROOT/bin/vault-setup.mjs")
  COMPOSE=(sudo -u "$OWNER" docker compose)
fi
helper() { "${HELPER[@]}" "$@"; }
compose() { (cd "$STACK" && "${COMPOSE[@]}" "$@"); }

# ---- dry run: the plan, nothing touched -----------------------------------------------------------------------------
if [ "$DRY" -eq 1 ]; then
  say "agent-vault setup, dry run: nothing is touched (no Vaultwarden call, no file, no container)."
  say "1 checks:  install.sh was run ($ROOT/bin/vault-setup.mjs), pinned bw ($ROOT/node_modules/.bin/bw), Chrome, $SERVER/alive"
  say "2 robot:   turn Vaultwarden sign-ups ON for at most 60 s ($OVERRIDE, restarts Vaultwarden),"
  say "           make the account $ROBOT_EMAIL with a random master password in /home/_deployer/vault/robot.json"
  say "           (mode 0600, owner _deployer, never printed), turn sign-ups OFF again"
  say "3 agents:  the robot makes the organization \"Agents\" and invites $KEN as Owner"
  say "4 you:     $KEN is confirmed, so \"Agents\" shows in your Bitwarden app"
  say "Skipped when already done: robot, organization and your membership are each checked first."
  say "Your personal vault and the Fretz organization are not touched. Log: $LOG"
  exit 0
fi

# ---- sign-ups on / off, always back off -----------------------------------------------------------------------------
WATCHDOG=""
LOCK=$LOG.lock # one lock around every turn on / off, so the script and its watchdog never overlap
override_is_ours() { [ -f "$OVERRIDE" ] && grep -qF "$MARK" "$OVERRIDE"; }
wait_alive() {
  local _
  for _ in $(seq 1 40); do
    curl -fsS --max-time 5 "$SERVER/alive" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
signups_off() { ( flock 9; signups_off_locked ) 9>"$LOCK"; }
signups_off_locked() {
  override_is_ours || return 0
  rm -f "$OVERRIDE"
  compose up -d vaultwarden >/dev/null
  wait_alive || { say "WARNING: Vaultwarden does not answer after the restart; check: docker compose ps (in $STACK)" >&2; return 1; }
  local now
  now=$(compose exec -T vaultwarden printenv SIGNUPS_ALLOWED 2>/dev/null | tr -d '\r\n' || true)
  if [ "$now" != false ]; then
    say "WARNING: could not confirm that sign-ups are off (got '${now:-nothing}'). Check by hand: $STACK/compose.yaml sets SIGNUPS_ALLOWED to false." >&2
    return 1
  fi
  say "sign-ups are off again"
}
signups_on() {
  # Marker and content go into a temp file first and arrive as one rename, so a half-written file never exists.
  ( flock 9
    [ ! -e "$OVERRIDE" ] || die "$OVERRIDE already exists (another run, or yours); look at it, remove it when it is not needed, run again"
    tmp=$(mktemp "$OVERRIDE.XXXXXX")
    printf '%s\nservices:\n  vaultwarden:\n    environment:\n      SIGNUPS_ALLOWED: "true"\n' "$MARK" >"$tmp"
    [ "$TESTING" -eq 1 ] || chown "$OWNER": "$tmp"
    mv -T "$tmp" "$OVERRIDE"
  ) 9>"$LOCK" || exit 1
  # The watchdog turns sign-ups off by itself after 60 s even when this script is killed in the middle.
  ( trap '' INT TERM HUP; sleep "${AGENT_VAULT_WATCHDOG_S:-60}"; signups_off ) >>"$LOG" 2>&1 </dev/null &
  WATCHDOG=$!
  say "sign-ups ON (for at most 60 s); Vaultwarden restarts"
  compose up -d vaultwarden >/dev/null
  wait_alive || die "Vaultwarden does not answer after the restart"
}
finish() {
  local rc=$?
  trap - EXIT
  [ -z "$WATCHDOG" ] || kill -9 "$WATCHDOG" 2>/dev/null || true
  signups_off || rc=1
  [ "$rc" -eq 0 ] || say "Setup stopped (exit $rc). Read the lines above; running it again continues where it stopped."
  sleep 0.3 # let the log writer (tee) catch up
  # The log is root's while it is written (a sticky /tmp refuses root's append to a file of another owner); it is yours now.
  if [ "$DRY" -eq 0 ] && [ "$TESTING" -eq 0 ]; then chown "$OWNER": "$LOG" 2>/dev/null || true; fi
  rm -f "$LOCK"
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT TERM HUP

# ---- 1 checks -------------------------------------------------------------------------------------------------------
say "1/4 checks"
if [ ! -x "$ROOT/bin/vault-setup.mjs" ] || { [ "$TESTING" -eq 0 ] && [ ! -x "$ROOT/node_modules/.bin/bw" ]; }; then
  die "the broker is not installed with agent-vault yet: run  cd $SRC && sudo ./install.sh  and then this again"
fi
if [ "$TESTING" -eq 0 ]; then
  want=$(sed -n 's/.*"@bitwarden\/cli": *"\([0-9.]*\)".*/\1/p' "$SRC/package.json")
  have=$("$ROOT/node_modules/.bin/bw" --version 2>/dev/null || true)
  [ -n "$want" ] && [ "$have" = "$want" ] || die "bw is '$have', expected the pinned $want: run  cd $SRC && sudo ./install.sh"
  [ -x /usr/bin/google-chrome ] || [ -x /usr/bin/chromium ] || [ -x /usr/bin/chromium-browser ] || die "no Chrome or Chromium found; install one (apt) and run again"
fi
[ -f "$STACK/compose.yaml" ] || die "no Vaultwarden stack at $STACK (set AGENT_VAULT_STACK)"
wait_alive || die "Vaultwarden does not answer at $SERVER/alive"
say "  ok"

# ---- where are we -----------------------------------------------------------------------------------------------------
state() { helper status --email "$KEN" | tail -n 1; }
field() { printf '%s' "$1" | sed -n "s/.*\"$2\":\"\{0,1\}\([A-Za-z0-9-]*\)\"\{0,1\}[,}].*/\1/p"; }
ST=$(state)
ROBOT=$(field "$ST" robot)
[ -n "$ROBOT" ] || die "could not read the robot state: $ST"

# ---- 2 robot --------------------------------------------------------------------------------------------------------
say "2/4 robot account"
if [ "$ROBOT" = works ]; then
  say "  already made, nothing to do"
else
  signups_on
  timeout --foreground "${AGENT_VAULT_ROBOT_TIMEOUT_S:-45}" "${HELPER[@]}" make-robot --server "$SERVER" --email "$ROBOT_EMAIL" || die "making the robot account failed (sign-ups are being turned off)"
  signups_off || die "sign-ups could not be confirmed off"
  [ -z "$WATCHDOG" ] || { kill -9 "$WATCHDOG" 2>/dev/null; wait "$WATCHDOG" 2>/dev/null || true; WATCHDOG=""; }   # wait: no "Killed" line
  ST=$(state)
  [ "$(field "$ST" robot)" = works ] || die "the robot cannot sign in with the new account (state: $ST)"
  say "  ok"
fi

# ---- 3 organization ---------------------------------------------------------------------------------------------------
say "3/4 organization \"Agents\""
ORGS=$(field "$ST" orgs)
case "$ORGS" in
  1) say "  already there, nothing to do" ;;
  0)
    helper make-org --email "$KEN" || die "making the organization failed"
    ST=$(state)
    [ "$(field "$ST" orgs)" = 1 ] || die "the organization was not made (state: $ST)"
    say "  ok"
    ;;
  *) die "the robot sees $ORGS organizations named Agents; there must be exactly one (state: $ST)" ;;
esac

# ---- 4 you ------------------------------------------------------------------------------------------------------------
say "4/4 $KEN in \"Agents\""
if [ "$(field "$ST" ken)" = missing ]; then
  helper invite --email "$KEN" || die "inviting $KEN failed"
fi
helper confirm --email "$KEN" || die "confirming $KEN failed"

say ""
say "Done. Check it yourself:"
say "  1. Open your Bitwarden app (or $SERVER) and look for the organization \"Agents\" in the left list."
say "  2. Add a first login:   agent-vault add <name>      (it asks for your password; the values are typed hidden)"
say "  3. Agents see it with:  agent-vault list            (names and notes only, never values)"
say "Your own vault and the Fretz organization were not opened. Log: $LOG"
