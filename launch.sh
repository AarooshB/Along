#!/usr/bin/env bash
# Along launcher for messaging and the local playground.
#
#   ./launch.sh <branch> [manager|staff|whatsapp|telegram|playground]   start that branch (default mode: manager)
#   ./launch.sh telegram-ids                           read /id commands for first-time setup
#   ./launch.sh status                                 what is running, and from which folder
#   ./launch.sh logs [solver|agent|listener|web]       follow a log
#   ./launch.sh stop                                   stop everything this script started
#   ./launch.sh branches                               list branches and their folders
#
# Modes
#   manager     you text the Photon number as the manager (business tools, tasks, schedules)
#   staff       staff iMessage channel: DMs + group chats from mapped phones (IMESSAGE_CONTACTS)
#   whatsapp    like staff, over WhatsApp (GREEN-API) instead of Photon; settings in .along-env/whatsapp.env
#   telegram    Telegram staff DMs, groups and proactive messages using .along-env/telegram.env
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
umask 077

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✖\033[0m %s\n' "$*" >&2; exit 1; }

port_up() { curl -s -o /dev/null -m 2 "http://127.0.0.1:$1/" ; }

process_start() {
  LC_ALL=C ps -p "$1" -o lstart= 2>/dev/null || true
}

terminate_tree() {
  local pid=$1 child
  for child in $(pgrep -P "$pid" 2>/dev/null); do terminate_tree "$child"; done
  stopping_pids="$stopping_pids $pid"
  kill "$pid" 2>/dev/null || true
}

stop_service() {
  local f=$1 name pid stamp stopping_pids="" deadline state
  [ -f "$f" ] || return 0
  name=$(basename "$f" .pid)
  pid=$(cat "$f")
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$pid" -gt 1 ] || die "Invalid $name pid in $f. No signal sent."
  if kill -0 "$pid" 2>/dev/null; then
    # Older branches store only the pid. Check start time as well on new launches
    # so an unrelated process cannot be stopped after the OS recycles that pid.
    stamp=$(cat "$f.start" 2>/dev/null || true)
    if [[ "$stamp" == "$pid "* ]] && [ "$stamp" != "$pid $(process_start "$pid")" ]; then
      warn "$name exited earlier. Leaving the new process at pid $pid alone."
    else
      terminate_tree "$pid"
      # npm and npx may exit before their Node children. Keep the old API alive
      # while the listener drains (15 s grace), then wait for all ports to close.
      deadline=$((SECONDS + 22))
      for pid in $stopping_pids; do
        while kill -0 "$pid" 2>/dev/null; do
          state=$(ps -p "$pid" -o stat= 2>/dev/null || true)
          [[ -z "$state" || "$state" == *Z* ]] && break
          if [ "$SECONDS" -ge "$deadline" ]; then
            printf '%s\n' "$pid" >"$f"
            printf '%s %s\n' "$pid" "$(process_start "$pid")" >"$f.start"
            die "$name is still stopping (pid $pid). No replacement started. Check ./launch.sh status."
          fi
          sleep 0.1
        done
      done
      ok "stopped $name"
    fi
  fi
  rm -f "$f" "$f.start"
}

stop_all() {
  mkdir -p "$RUN"
  local f
  stop_service "$RUN/listener.pid"
  for f in "$RUN"/*.pid; do
    stop_service "$f"
  done
  rm -f "$RUN/current"
}

start_bg() { # name dir command...
  local name=$1 dir=$2 pid; shift 2
  # Clear the previous readiness marker before we can check the new process.
  : >"$LOGS/$name.log"
  # exec: the recorded pid is the service itself, and nothing keeps this terminal's output open.
  ( cd "$dir" && exec nohup "$@" ) </dev/null >>"$LOGS/$name.log" 2>&1 &
  pid=$!
  echo "$pid" >"$RUN/$name.pid"
  printf '%s %s\n' "$pid" "$(process_start "$pid")" >"$RUN/$name.pid.start"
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

env_value() { # Match Node's dotenv parsing, including quotes and inline comments.
  [ -f "$1" ] || return 0
  node -e 'process.stdout.write(require("node:util").parseEnv(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]] ?? "")' "$1" "$2"
}

worktree_for() { # branch -> folder (empty if none)
  git -C "$REPO" worktree list --porcelain | awk -v ref="branch refs/heads/$1" '
    /^worktree /{ path = substr($0, 10) } $0 == ref { print path; exit }'
}

node24() { # Match the Interaction Interface's pinned Node engine range.
  if node -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major===24 && minor>=15 ? 0 : 1)' 2>/dev/null; then
    "$@"
  else
    npx -y -p node@24 "$@"
  fi
}

TG="$ENVS/telegram.env"
telegram_env() {
  [ -f "$1/src/telegram.ts" ] || die "This branch has no Telegram connector. Use the multi-channel checkout."
  if [ ! -f "$TG" ]; then
    umask 077
    mkdir -p "$ENVS"
    cp "$1/telegram.env.example" "$TG"
    die "Created $TG. Add a BotFather token and run ./launch.sh telegram-ids to find your IDs."
  fi
}

case "${1:-}" in
  ""|-h|--help|help)
    sed -n '2,/^set -/p' "$HERE/$(basename "$0")" | sed '/^set -/d; s/^# \{0,1\}//'; exit 0 ;;
  telegram-ids)
    if [ -f "$RUN/current" ] && grep -Fq ' (telegram)' "$RUN/current" &&
        [ -f "$RUN/listener.pid" ] && kill -0 "$(cat "$RUN/listener.pid")" 2>/dev/null; then
      die "The Telegram listener is running. Read IDs before launch or after ./launch.sh stop to avoid competing for updates."
    fi
    telegram_env "$HERE/Interaction Interface"
    (cd "$HERE/Interaction Interface" && node24 node "--env-file=$TG" scripts/telegram-ids.ts)
    exit 0 ;;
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
case "$MODE" in manager|staff|whatsapp|telegram|playground) ;; *) die "Mode must be manager, staff, whatsapp, telegram or playground (got '$MODE')." ;; esac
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
if [ ! -f "$AH/.env" ]; then
  [ -f "$ENVS/agent-harness.env" ] || die "Missing $ENVS/agent-harness.env (see LAUNCH.md)"
  cp "$ENVS/agent-harness.env" "$AH/.env"; ok "copied harness keys"
fi
if { [ "$MODE" = manager ] || [ "$MODE" = staff ]; } && [ -d "$II" ] && [ ! -f "$II/.env" ]; then
  [ -f "$ENVS/interaction-interface.env" ] || die "Missing $ENVS/interaction-interface.env (see LAUNCH.md)"
  cp "$ENVS/interaction-interface.env" "$II/.env"; ok "copied Photon keys"
fi
PORT=$(env_value "$AH/.env" PORT); PORT=${PORT:-3001}

# Check operator-provisioned staff and chat IDs before stopping the running service.
# Only account links and the numeric bot ID cross into the harness. The bot token stays in the listener.
if [ "$MODE" = telegram ]; then
  telegram_env "$II"
  TG_OPEN=$(env_value "$TG" TELEGRAM_OPEN_DEMO)
  TG_OPEN=${TG_OPEN:-$(env_value "$AH/.env" TELEGRAM_OPEN_DEMO)}
  BINDINGS=$(cd "$II" && node24 env "TELEGRAM_OPEN_DEMO=$TG_OPEN" node "--env-file=$TG" --input-type=module -e '
    import { readTelegramConfig, ConfigError } from "./src/config.ts";
    try {
      const cfg = readTelegramConfig({ ...process.env, HARNESS_API_KEY: "check" });
      process.stdout.write(cfg.botId + " " + Array.from(cfg.contacts, ([id, target]) => "tg:" + id + "=" + target).join(","));
    } catch (e) { console.error(e instanceof ConfigError ? e.message : "Invalid Telegram settings."); process.exit(1); }
  ') || die "Check $TG."
  TG_BOT_ID=${BINDINGS%% *}
  CONTACTS=${BINDINGS#* }
  TG_ROSTER=""
  if [ "$(env_value "$TG" TELEGRAM_ROSTER)" = crunch-tutor ]; then
    TG_ROSTER="$ENVS/telegram-$TG_BOT_ID-roster"
    (cd "$II" && node24 node "--env-file=$TG" scripts/telegram-roster.ts "$TG_ROSTER") || die "Check Telegram contacts. Each linked account must start the bot first."
  fi
  ok "Telegram configuration"
fi

# WhatsApp settings are read fresh on every launch, and checked before anything running is stopped.
WA="$ENVS/whatsapp.env"
if [ "$MODE" = whatsapp ]; then
  [ -f "$II/src/whatsapp.ts" ] || die "This branch has no WhatsApp support. Try: ./launch.sh multi-channel whatsapp"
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
  say "Installing listener packages"; (cd "$II" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null); ok "listener packages"
fi
HAS_SOLVER=false
if [ -f "$AH/scheduling/requirements-dev.txt" ]; then
  HAS_SOLVER=true
  if [ ! -x "$AH/.venv/bin/python" ]; then
    say "Setting up the scheduling solver (Python)"
    (cd "$AH" && python3.12 -m venv .venv && .venv/bin/python -m pip install -q -r scheduling/requirements-dev.txt) || die "Python 3.12 setup failed"
    ok "solver environment"
  fi
  # A launcher opened from an Intel process on an Apple Silicon Mac can select
  # the wrong slice of a universal Python binary for already-installed wheels.
  PYTHON=(.venv/bin/python)
  check_solver() { (cd "$AH/scheduling" && "$@" -c 'import uvicorn, scheduler.api' >/dev/null 2>&1); }
  if ! check_solver "../.venv/bin/python"; then
    if [ "$(uname -s)" = Darwin ] && check_solver arch -arm64 "../.venv/bin/python"; then
      PYTHON=(arch -arm64 .venv/bin/python)
    else
      die "The Python solver can't load. Check Python 3.12 and scheduling/requirements-dev.txt. Existing services were left running."
    fi
  fi
fi

# ── 4. Validate the selected branch and staff links before interrupting the current service ──
has_script() { (cd "$AH" && node -e "process.exit(require('./package.json').scripts?.['$1'] ? 0 : 1)"); }

LISTENER_ENV=()
if [ "$MODE" = staff ] || [ "$MODE" = whatsapp ] || [ "$MODE" = telegram ]; then
  KEY=$(env_value "$AH/.env" CHANNEL_API_KEY)
  if [ -z "$KEY" ]; then KEY=$(openssl rand -hex 32); printf '\nCHANNEL_API_KEY=%s\n' "$KEY" >>"$AH/.env"; ok "created CHANNEL_API_KEY"; fi
  WAKE=$(env_value "$AH/.env" IMESSAGE_WAKE_WORD)
  LISTENER_ENV=(MODE=harness "HARNESS_URL=http://127.0.0.1:$PORT" "HARNESS_API_KEY=$KEY" "IMESSAGE_WAKE_WORD=${WAKE:-along}")
  BIZTOKEN=$(env_value "$AH/.env" BUSINESS_API_TOKEN)
  [ -n "$BIZTOKEN" ] && LISTENER_ENV+=("BUSINESS_API_TOKEN=$BIZTOKEN")
fi
case "$MODE" in
  manager)
    if has_script start:crunch; then AGENT=(npm run start:crunch)
    elif has_script start:manager; then AGENT=(npm run start:manager)
    else die "This branch has no Photon manager API (no start:manager script). Try: ./launch.sh $BRANCH playground"; fi
    LISTENER_ENV=(MODE=manager MESSAGING_PROVIDER=photon "HARNESS_URL=http://127.0.0.1:$PORT")
    ;;
  staff)
    # The people who may text are the ones mapped in IMESSAGE_CONTACTS. Manager mode needs a single phone,
    # so for staff the listener's allow-list comes from the contacts, not from ALLOWED_PHONE_NUMBERS.
    CONTACTS=$(env_value "$AH/.env" IMESSAGE_CONTACTS)
    PHONES=$(printf '%s' "$CONTACTS" | tr ',;' '\n' | sed 's/=.*//; s/[[:space:]]//g; /^$/d' | paste -sd, -)
    [ -n "$PHONES" ] || die "Set IMESSAGE_CONTACTS in .along-env/agent-harness.env to map phones to people (see LAUNCH.md)."
    RELAY=$(env_value "$AH/.env" IMESSAGE_RELAY | tr '[:upper:]' '[:lower:]')
    STAFF_ENV=(STAFF_CHANNEL=imessage "IMESSAGE_CONTACTS=$CONTACTS" "IMESSAGE_RELAY=${RELAY:-pending}")
    LISTENER_ENV+=(MESSAGING_PROVIDER=photon "IMESSAGE_RELAY=${RELAY:-pending}" "ALLOWED_PHONE_NUMBERS=$PHONES")
    ;;
  whatsapp)
    # Its own database, and only these people's numbers: this channel can text first, and the demo data has made-up numbers.
    STAFF_ENV=(STAFF_CHANNEL=whatsapp "IMESSAGE_CONTACTS=$CONTACTS" IMESSAGE_RELAY=instant DB_PATH=server/data/whatsapp.db)
    LISTENER_ENV+=(MESSAGING_PROVIDER=whatsapp "ALLOWED_PHONE_NUMBERS=$PHONES")
    ;;
  telegram)
    STAFF_ENV=("TELEGRAM_OPEN_DEMO=$TG_OPEN" STAFF_CHANNEL=telegram "IMESSAGE_CONTACTS=$CONTACTS" IMESSAGE_RELAY=instant "DB_PATH=server/data/telegram-$TG_BOT_ID.db")
    if [ -n "$TG_ROSTER" ]; then STAFF_ENV+=("COMPANIES_DIR=$TG_ROSTER" TELEGRAM_ROSTER=crunch-tutor ACCESS_LEVELS=); fi
    LISTENER_ENV+=(MESSAGING_PROVIDER=telegram "TELEGRAM_OPEN_DEMO=$TG_OPEN")
    ;;
  playground)
    AGENT=(npm run dev)
    ;;
esac

if [ "$MODE" = staff ] || [ "$MODE" = whatsapp ] || [ "$MODE" = telegram ]; then
  STAFF_ENV+=(IMESSAGE_CONTACTS_ONLY=true TRACE_LOG=false "CHANNEL_API_KEY=$KEY" "PORT=$PORT" HARNESS_HOST=127.0.0.1)
  if [ -f "$AH/scripts/check-staff.ts" ]; then
    (cd "$AH" && env "${STAFF_ENV[@]}" node_modules/.bin/tsx scripts/check-staff.ts) || die "Staff setup failed. Existing services were left running."
    ok "staff roster"
  fi
  if has_script start; then AGENT=(env "${STAFF_ENV[@]}" npm run start)
  else AGENT=(env "${STAFF_ENV[@]}" npm run dev:server); fi
fi

if [ "$MODE" != playground ]; then
  [ -d "$II" ] || die "This branch has no Interaction Interface folder."
  ENV_FILE=(--env-file-if-exists=.env); APP=Photon; READY="authenticated"
  if [ "$MODE" = whatsapp ]; then ENV_FILE=("--env-file=$WA"); APP=WhatsApp; READY="WhatsApp connected"; fi
  if [ "$MODE" = telegram ]; then ENV_FILE=("--env-file=$TG"); APP=Telegram; READY="Telegram connected"; fi
  if [ -f "$II/scripts/check-listener.ts" ]; then
    (cd "$II" && node24 env "${LISTENER_ENV[@]}" node "${ENV_FILE[@]}" scripts/check-listener.ts) || die "Listener setup failed. Existing services were left running."
    ok "$APP settings"
  fi
fi

# ── 5. Switch services. A failed startup must not leave a partial stack behind. ──
stop_all
trap 'stop_all' EXIT
for p in "$PORT" "$SOLVER_PORT"; do
  port_up "$p" && die "Port $p is busy with something this script didn't start. Close it, or: lsof -nP -iTCP:$p"
done
grep -q "^LLM_PROVIDER=anthropic" "$AH/.env" 2>/dev/null || curl -s -m 3 http://127.0.0.1:11434/api/tags >/dev/null || warn "Ollama isn't running. Start it: ollama serve"
if $HAS_SOLVER; then
  start_bg solver "$AH" "${PYTHON[@]}" -m uvicorn --app-dir scheduling scheduler.api:app --host 127.0.0.1 --port $SOLVER_PORT
  wait_for "solver on :$SOLVER_PORT" 30 port_up $SOLVER_PORT || die "Solver didn't start: ./launch.sh logs solver"
fi

start_bg agent "$AH" "${AGENT[@]}"
wait_for "agent on :$PORT" 90 port_up "$PORT" || die "Agent didn't start: ./launch.sh logs agent"
[ "$MODE" = playground ] && { wait_for "playground on http://localhost:5173" 30 port_up 5173 || warn "web not up yet: ./launch.sh logs agent"; }

if [ "$MODE" != playground ]; then
  # The provider token is read from its file by node, so it never shows up in the process list.
  start_bg listener "$II" env "${LISTENER_ENV[@]}" bash -c "$(declare -f node24)"'; node24 node "$@" src/main.ts' listener "${ENV_FILE[@]}"
  listener_ready() {
    kill -0 "$(cat "$RUN/listener.pid")" 2>/dev/null && grep -q "$READY" "$LOGS/listener.log" 2>/dev/null
  }
  if wait_for "$APP connected" 90 listener_ready; then :; else
    tail -5 "$LOGS/listener.log" | sed 's/^/    /'; die "$APP listener didn't connect: ./launch.sh logs listener"
  fi
fi

echo "$BRANCH ($MODE) — $(echo "$TREE" | sed "s#^$ROOT/##")" >"$RUN/current"
trap - EXIT
say "Ready."
case "$MODE" in
  manager)    echo "  Text your Photon number from the manager iPhone." ;;
  staff)      echo "  Text the Photon number from a phone listed in IMESSAGE_CONTACTS (DMs or the staff group)." ;;
  whatsapp)   echo "  Text Along's WhatsApp number from a phone in .along-env/whatsapp.env, or add it to a group." ;;
  telegram)   echo "  Each approved staff member should DM the bot /start once. Try /along in an approved staff group." ;;
  playground) echo "  Open http://localhost:5173" ;;
esac
echo "  ./launch.sh status | logs agent | stop"
