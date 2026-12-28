#!/usr/bin/env bash
# Along launcher: run any branch of the Along repo, texting through Photon.
#
#   ./launch.sh <branch> [manager|staff|whatsapp|playground]   start that branch (default mode: manager)
#   ./launch.sh status                                 what is running, and from which folder
#   ./launch.sh logs [solver|agent|listener|web]       follow a log
#   ./launch.sh stop                                   stop everything this script started
#   ./launch.sh branches                               list branches and their folders
#
# Modes
#   manager     you text the Photon number as the manager (business tools, tasks, schedules)
#   staff       staff iMessage channel: DMs + group chats from mapped phones (IMESSAGE_CONTACTS)
#   whatsapp    like staff, over WhatsApp (GREEN-API) instead of Photon; settings in .along-env/whatsapp.env
#   playground  browser playground only (http://localhost:5173), no Photon
#
# Keys live once in .along-env/ (private, chmod 600) and are copied into a branch's folder
# the first time it is launched. See LAUNCH.md and CLAUDE.md at the top of the repo.
set -euo pipefail

# This script lives at the top of the Along repo (every branch). REPO is the main checkout
# (Along/), ROOT the folder around it that also holds the per-branch folders and your keys.
HERE="$(cd "$(dirname "$0")" && pwd)"
COMMON="$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [ -n "$COMMON" ]; then REPO="$(dirname "$COMMON")"; else REPO="$HERE/Along"; fi
ROOT="$(dirname "$REPO")"
ENVS="$ROOT/.along-env"
RUN="$ROOT/.along-run"
LOGS="$RUN/logs"
SOLVER_PORT=8001

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✖\033[0m %s\n' "$*" >&2; exit 1; }

port_up() { curl -s -o /dev/null -m 2 "http://127.0.0.1:$1/" ; }

kill_tree() {
  local pid=$1 child
  for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child"; done
  kill "$pid" 2>/dev/null || true
}

stop_all() {
  mkdir -p "$RUN"
  local f name pid
  for f in "$RUN"/*.pid; do
    [ -e "$f" ] || continue
    name=$(basename "$f" .pid); pid=$(cat "$f")
    if kill -0 "$pid" 2>/dev/null; then kill_tree "$pid"; ok "stopped $name"; fi
    rm -f "$f"
  done
  rm -f "$RUN/current"
}

start_bg() { # name dir command...
  local name=$1 dir=$2; shift 2
  # exec: the recorded pid is the service itself, and nothing keeps this terminal's output open.
  ( cd "$dir" && exec nohup "$@" ) </dev/null >"$LOGS/$name.log" 2>&1 &
  echo $! >"$RUN/$name.pid"
  disown 2>/dev/null || true
}

wait_for() { # description seconds test-command...
  local what=$1 secs=$2; shift 2
  local i
  for ((i = 0; i < secs; i++)); do
    if "$@"; then ok "$what"; return 0; fi
    sleep 1
  done
  return 1
}

env_value() { # file key
  [ -f "$1" ] && grep -E "^$2=" "$1" | tail -1 | cut -d= -f2- || true
}

worktree_for() { # branch -> folder (empty if none)
  git -C "$REPO" worktree list --porcelain | awk -v ref="branch refs/heads/$1" '
    /^worktree /{ path = substr($0, 10) } $0 == ref { print path; exit }'
}

node24() { # run a command with Node >= 24 (the Interaction Interface needs it)
  local major
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "$major" -ge 24 ]; then "$@"; else npx -y -p node@24 "$@"; fi
}

case "${1:-}" in
  ""|-h|--help|help)
    sed -n '2,20p' "$HERE/$(basename "$0")" | sed 's/^# \{0,1\}//'; exit 0 ;;
  stop)
    say "Stopping"; stop_all; exit 0 ;;
  status)
    [ -f "$RUN/current" ] && say "Running: $(cat "$RUN/current")" || say "Nothing launched"
    for f in "$RUN"/*.pid; do
      [ -e "$f" ] || continue
      kill -0 "$(cat "$f")" 2>/dev/null && ok "$(basename "$f" .pid) (pid $(cat "$f"))" || warn "$(basename "$f" .pid) exited — ./launch.sh logs $(basename "$f" .pid)"
    done
    exit 0 ;;
  logs)
    exec tail -n 60 -f "$LOGS/${2:-agent}.log" ;;
  branches)
    git -C "$REPO" fetch -q origin 2>/dev/null || true
    git -C "$REPO" for-each-ref --format='%(refname:short)' refs/heads | while read -r b; do
      printf '  %-36s %s\n' "$b" "$(worktree_for "$b" | sed "s#^$ROOT/##")"
    done
    exit 0 ;;
esac

BRANCH=$1
MODE=${2:-manager}
case "$MODE" in manager|staff|whatsapp|playground) ;; *) die "Mode must be manager, staff, whatsapp or playground (got '$MODE')." ;; esac
[ -d "$REPO/.git" ] || die "Expected the Along git repo at $REPO"
mkdir -p "$LOGS"

# ── 1. The branch's folder (git worktree), created on first use ──
say "Branch $BRANCH ($MODE)"
if ! git -C "$REPO" show-ref -q --verify "refs/heads/$BRANCH"; then
  git -C "$REPO" fetch -q origin "$BRANCH" 2>/dev/null && git -C "$REPO" branch -q "$BRANCH" "origin/$BRANCH" \
    || die "No branch '$BRANCH'. See ./launch.sh branches"
fi
TREE=$(worktree_for "$BRANCH")
if [ -z "$TREE" ]; then
  TREE="$ROOT/Along-$(echo "$BRANCH" | tr '/' '-')"
  git -C "$REPO" worktree add -q "$TREE" "$BRANCH" || die "Could not create a folder for $BRANCH"
  ok "created folder $(basename "$TREE")"
else
  ok "folder $(echo "$TREE" | sed "s#^$ROOT/##")"
fi
AH="$TREE/Agent Harness"
II="$TREE/Interaction Interface"
[ -d "$AH" ] || die "This branch has no 'Agent Harness' folder."

# ── 2. Keys (.env), copied once from .along-env ──
umask 077
if [ ! -f "$AH/.env" ]; then
  [ -f "$ENVS/agent-harness.env" ] || die "Missing $ENVS/agent-harness.env (see LAUNCH.md)"
  cp "$ENVS/agent-harness.env" "$AH/.env"; ok "copied harness keys"
fi
if [ -d "$II" ] && [ ! -f "$II/.env" ]; then
  [ -f "$ENVS/interaction-interface.env" ] || die "Missing $ENVS/interaction-interface.env (see LAUNCH.md)"
  cp "$ENVS/interaction-interface.env" "$II/.env"; ok "copied Photon keys"
fi
PORT=$(env_value "$AH/.env" PORT); PORT=${PORT:-3001}

# WhatsApp settings are read fresh on every launch, and checked before anything running is stopped.
WA="$ENVS/whatsapp.env"
if [ "$MODE" = whatsapp ]; then
  [ -f "$II/src/whatsapp.ts" ] || die "This branch has no WhatsApp support. Try: ./launch.sh whatsapp whatsapp"
  [ -f "$WA" ] || { cp "$II/whatsapp.env.example" "$WA"; die "Created $WA. Fill it in, then run this again."; }
  for k in GREEN_API_URL GREEN_API_INSTANCE_ID GREEN_API_TOKEN; do
    [ -n "$(env_value "$WA" $k | tr -d '[:space:]')" ] || die "$k is empty in $WA. Fill it in, save, and run this again."
  done
  CONTACTS=$(env_value "$WA" WHATSAPP_CONTACTS)
  if [ -z "$CONTACTS" ]; then
    for pair in WHATSAPP_MANAGER_PHONE=crunch-manager WHATSAPP_EMPLOYEE_1_PHONE=crunch-employee WHATSAPP_EMPLOYEE_2_PHONE=crunch-tutor/ct-t2; do
      phone=$(env_value "$WA" "${pair%%=*}" | tr -d ' ().-')
      [ -n "$phone" ] || { warn "${pair%%=*} is empty, so that person can't text yet"; continue; }
      CONTACTS="${CONTACTS:+$CONTACTS,}$phone=${pair#*=}"
    done
  fi
  PHONES=$(printf '%s' "$CONTACTS" | tr ',' '\n' | sed 's/=.*//; s/[[:space:]]//g' | paste -sd, -)
  [ -n "$PHONES" ] || die "Add at least one phone number in $WA."
  printf '%s' "$PHONES" | tr ',' '\n' | grep -qvE '^\+[1-9][0-9]{7,14}$' && die "Phone numbers in $WA need the country code, like +13105550101."
  [ -z "$(printf '%s' "$PHONES" | tr ',' '\n' | sort | uniq -d)" ] || die "Two people in $WA have the same phone number."
  ok "WhatsApp settings ($(printf '%s' "$PHONES" | tr ',' '\n' | grep -c .) people)"
fi

# ── 3. Dependencies, installed only when missing ──
[ -d "$AH/node_modules" ] || { say "Installing harness packages"; (cd "$AH" && npm ci --no-audit --no-fund >/dev/null); ok "harness packages"; }
if [ -d "$II" ] && [ ! -d "$II/node_modules" ] && [ "$MODE" != playground ]; then
  say "Installing Photon listener packages"; (cd "$II" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null); ok "listener packages"
fi
HAS_SOLVER=false
if [ -f "$AH/scheduling/requirements-dev.txt" ]; then
  HAS_SOLVER=true
  if [ ! -x "$AH/.venv/bin/python" ]; then
    say "Setting up the scheduling solver (Python)"
    (cd "$AH" && python3.12 -m venv .venv && .venv/bin/python -m pip install -q -r scheduling/requirements-dev.txt) || die "Python 3.12 setup failed"
    ok "solver environment"
  fi
fi

# ── 4. Stop anything from a previous launch, then start ──
stop_all
for p in "$PORT" "$SOLVER_PORT"; do
  port_up "$p" && die "Port $p is busy with something this script didn't start. Close it, or: lsof -nP -iTCP:$p"
done
grep -q "^LLM_PROVIDER=anthropic" "$AH/.env" 2>/dev/null || curl -s -m 3 http://127.0.0.1:11434/api/tags >/dev/null || warn "Ollama isn't running. Start it: ollama serve"

if $HAS_SOLVER; then
  start_bg solver "$AH" .venv/bin/python -m uvicorn --app-dir scheduling scheduler.api:app --host 127.0.0.1 --port $SOLVER_PORT
  wait_for "solver on :$SOLVER_PORT" 30 port_up $SOLVER_PORT || die "Solver didn't start: ./launch.sh logs solver"
fi

has_script() { (cd "$AH" && node -e "process.exit(require('./package.json').scripts?.['$1'] ? 0 : 1)"); }

LISTENER_ENV=()
case "$MODE" in
  manager)
    if has_script start:crunch; then AGENT=(npm run start:crunch)
    elif has_script start:manager; then AGENT=(npm run start:manager)
    else die "This branch has no Photon manager API (no start:manager script). Try: ./launch.sh $BRANCH playground"; fi
    LISTENER_ENV=(MODE=manager "HARNESS_URL=http://127.0.0.1:$PORT")
    ;;
  staff)
    KEY=$(env_value "$AH/.env" CHANNEL_API_KEY)
    if [ -z "$KEY" ]; then KEY=$(openssl rand -hex 16); printf '\nCHANNEL_API_KEY=%s\n' "$KEY" >>"$AH/.env"; ok "created CHANNEL_API_KEY"; fi
    # The people who may text are the ones mapped in IMESSAGE_CONTACTS. Manager mode needs a single phone,
    # so for staff the listener's allow-list comes from the contacts, not from ALLOWED_PHONE_NUMBERS.
    CONTACTS=$(env_value "$AH/.env" IMESSAGE_CONTACTS)
    PHONES=$(printf '%s' "$CONTACTS" | tr ',' '\n' | sed 's/=.*//; s/[[:space:]]//g' | grep -E '^\+?[0-9]' | paste -sd, -)
    [ -n "$PHONES" ] || die "Set IMESSAGE_CONTACTS in .along-env/agent-harness.env to map phones to people (see LAUNCH.md)."
    AGENT=(npm run dev:server)
    LISTENER_ENV=(MODE=harness "HARNESS_URL=http://127.0.0.1:$PORT" "HARNESS_API_KEY=$KEY" "ALLOWED_PHONE_NUMBERS=$PHONES")
    # With business tools on, the harness /api is gated by the playground token; the listener presents it.
    BIZTOKEN=$(env_value "$AH/.env" BUSINESS_API_TOKEN)
    [ -n "$BIZTOKEN" ] && LISTENER_ENV+=("BUSINESS_API_TOKEN=$BIZTOKEN")
    ;;
  whatsapp)
    KEY=$(env_value "$AH/.env" CHANNEL_API_KEY)
    if [ -z "$KEY" ]; then KEY=$(openssl rand -hex 16); printf '\nCHANNEL_API_KEY=%s\n' "$KEY" >>"$AH/.env"; ok "created CHANNEL_API_KEY"; fi
    # Its own database, and only these people's numbers: this channel can text first, and the demo data has made-up numbers.
    AGENT=(env "IMESSAGE_CONTACTS=$CONTACTS" IMESSAGE_CONTACTS_ONLY=true IMESSAGE_RELAY=instant DB_PATH=server/data/whatsapp.db npm run dev:server)
    LISTENER_ENV=(MESSAGING_PROVIDER=whatsapp "HARNESS_URL=http://127.0.0.1:$PORT" "HARNESS_API_KEY=$KEY" "ALLOWED_PHONE_NUMBERS=$PHONES")
    BIZTOKEN=$(env_value "$AH/.env" BUSINESS_API_TOKEN)
    [ -n "$BIZTOKEN" ] && LISTENER_ENV+=("BUSINESS_API_TOKEN=$BIZTOKEN")
    ;;
  playground)
    AGENT=(npm run dev)
    ;;
esac

start_bg agent "$AH" "${AGENT[@]}"
wait_for "agent on :$PORT" 90 port_up "$PORT" || die "Agent didn't start: ./launch.sh logs agent"
[ "$MODE" = playground ] && { wait_for "playground on http://localhost:5173" 30 port_up 5173 || warn "web not up yet: ./launch.sh logs agent"; }

if [ "$MODE" != playground ]; then
  [ -d "$II" ] || die "This branch has no 'Interaction Interface' folder, so it can't connect to Photon."
  # The GREEN-API token is read from its file by node, so it never shows up in the process list.
  ENV_FILE=(--env-file-if-exists=.env); APP=Photon; READY="authenticated"
  if [ "$MODE" = whatsapp ]; then ENV_FILE=("--env-file=$WA"); APP=WhatsApp; READY="WhatsApp connected"; fi
  start_bg listener "$II" env "${LISTENER_ENV[@]}" bash -c "$(declare -f node24)"'; node24 node "$@" src/main.ts' listener "${ENV_FILE[@]}"
  listener_ready() { grep -q "$READY" "$LOGS/listener.log" 2>/dev/null; }
  if wait_for "$APP connected" 90 listener_ready; then :; else
    tail -5 "$LOGS/listener.log" | sed 's/^/    /'; die "$APP listener didn't connect: ./launch.sh logs listener"
  fi
fi

echo "$BRANCH ($MODE) — $(echo "$TREE" | sed "s#^$ROOT/##")" >"$RUN/current"
say "Ready."
case "$MODE" in
  manager)    echo "  Text your Photon number from the manager iPhone." ;;
  staff)      echo "  Text the Photon number from a phone listed in IMESSAGE_CONTACTS (DMs or the staff group)." ;;
  whatsapp)   echo "  Text Along's WhatsApp number from a phone in .along-env/whatsapp.env, or add it to a group." ;;
  playground) echo "  Open http://localhost:5173" ;;
esac
echo "  ./launch.sh status | logs agent | stop"
