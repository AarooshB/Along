#!/usr/bin/env bash
# Along launcher for messaging and the local playground.
#
#   ./launch.sh <branch> [manager|staff|whatsapp|telegram|paired|playground]   start that branch (default mode: manager)
#   ./launch.sh telegram-ids                           read /id commands for first-time setup
#   ./launch.sh status                                 what is running, and from which folder
#   ./launch.sh logs [solver|agent|listener|telegram-agent|telegram-listener|web]   follow a log
#   ./launch.sh stop                                   stop everything this script started
#   ./launch.sh branches                               list branches and their folders
#
# Modes
#   manager     you text the Photon number as the manager (business tools, tasks, schedules)
#   staff       staff iMessage channel: DMs + group chats from mapped phones (IMESSAGE_CONTACTS)
#   whatsapp    like staff, over WhatsApp (GREEN-API) instead of Photon; settings in .along-env/whatsapp.env
#   telegram    Telegram staff DMs, groups and proactive messages using .along-env/telegram.env
#   paired      Photon staff and Telegram together, with separate local APIs and databases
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

port_up() { curl --noproxy '*' -s -o /dev/null -m 2 "http://127.0.0.1:$1/"; }

lock_launcher() {
  mkdir -p "$RUN"
  exec 9>"$RUN/launcher.lock"
  # Darwin's lockf and Linux's flock both release the lock when the launcher exits.
  if command -v lockf >/dev/null; then
    lockf -s -t 0 9 || die "Another launch, stop, or Telegram ID lookup is in progress."
  elif command -v flock >/dev/null; then
    flock -n 9 || die "Another launch, stop, or Telegram ID lookup is in progress."
  else
    die "The launcher needs lockf or flock to prevent overlapping listeners."
  fi
}

process_start() {
  LC_ALL=C ps -p "$1" -o lstart= 2>/dev/null || true
}

pid_is_alive() {
  local state
  [[ "$1" =~ ^[1-9][0-9]*$ ]] && [ "$1" -gt 1 ] || return 1
  kill -0 "$1" 2>/dev/null || return 1
  state=$(ps -p "$1" -o stat= 2>/dev/null) || return 1
  [[ -n "$state" && "$state" != *Z* ]]
}

service_running() {
  local pid stamp
  pid=$(cat "$1" 2>/dev/null) && pid_is_alive "$pid" || return 1
  stamp=$(cat "$1.start" 2>/dev/null || true)
  # Old launches can have only the PID. New launches also check process identity.
  [[ "$stamp" != "$pid "* ]] || [ "$stamp" = "$pid $(process_start "$pid")" ]
}

terminate_tree() {
  local pid=$1 child
  for child in $(pgrep -P "$pid" 2>/dev/null); do terminate_tree "$child"; done
  stopping_pids="$stopping_pids $pid"
  kill "$pid" 2>/dev/null || true
}

stop_service() {
  local f=$1 name pid stopping_pids="" deadline
  [ -f "$f" ] || return 0
  name=$(basename "$f" .pid)
  pid=$(cat "$f")
  if ! [[ "$pid" =~ ^[1-9][0-9]*$ ]] || [ "$pid" -le 1 ]; then
    warn "Invalid $name pid in $f. No signal sent." >&2
    return 1
  fi
  if pid_is_alive "$pid"; then
    if ! service_running "$f"; then
      warn "$name exited earlier. Leaving the new process at pid $pid alone."
    else
      terminate_tree "$pid"
      # npm and npx may exit before their Node children. Keep the old API alive
      # while the listener drains (15 s grace), then wait for all ports to close.
      deadline=$((SECONDS + 22))
      for pid in $stopping_pids; do
        while pid_is_alive "$pid"; do
          if [ "$SECONDS" -ge "$deadline" ]; then
            printf '%s\n' "$pid" >"$f"
            printf '%s %s\n' "$pid" "$(process_start "$pid")" >"$f.start"
            warn "$name is still stopping (pid $pid). Check ./launch.sh status." >&2
            return 1
          fi
          sleep 0.1
        done
      done
      ok "stopped $name"
    fi
  fi
  rm -f "$f" "$f.start" "$f.provider"
}

stop_all() {
  mkdir -p "$RUN"
  local f failed=false
  stop_service "$RUN/listener.pid" || failed=true
  stop_service "$RUN/telegram-listener.pid" || failed=true
  # Listeners need their APIs and the solver while they drain pending replies.
  if $failed; then return 1; fi
  for f in "$RUN"/*.pid; do
    case "$f" in "$RUN/solver.pid") continue ;; esac
    stop_service "$f" || failed=true
  done
  stop_service "$RUN/solver.pid" || failed=true
  if $failed; then return 1; fi
  rm -f "$RUN/current"
}

start_bg() { # name dir command...
  local name=$1 dir=$2 pid; shift 2
  # Clear the previous readiness marker before we can check the new process.
  : >"$LOGS/$name.log"
  # exec: the recorded pid is the service itself, and nothing keeps this terminal's output open.
  ( cd "$dir" && exec nohup "$@" ) 9>&- </dev/null >>"$LOGS/$name.log" 2>&1 &
  pid=$!
  echo "$pid" >"$RUN/$name.pid"
  printf '%s %s\n' "$pid" "$(process_start "$pid")" >"$RUN/$name.pid.start"
  disown 2>/dev/null || true
}

wait_for() { # service-name description seconds test-command...
  local name=$1 what=$2 secs=$3; shift 3
  local i
  for ((i = 0; i < secs; i++)); do
    service_running "$RUN/$name.pid" || return 1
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

select_node24() { # Match the Interaction Interface's pinned Node engine range.
  NODE24=(node)
  if ! node -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major===24 && minor>=15 ? 0 : 1)' 2>/dev/null; then
    NODE24=(npx -y -p node@24 node)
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
    lock_launcher
    if service_running "$RUN/telegram-listener.pid" ||
      { service_running "$RUN/listener.pid" &&
        { grep -Fqx Telegram "$RUN/listener.pid.provider" 2>/dev/null || grep -Fq ' (telegram)' "$RUN/current" 2>/dev/null; }; }; then
      die "The Telegram listener is running. Read IDs before launch or after ./launch.sh stop to avoid competing for updates."
    fi
    telegram_env "$HERE/Interaction Interface"
    select_node24
    (cd "$HERE/Interaction Interface" && "${NODE24[@]}" "--env-file=$TG" scripts/telegram-ids.ts)
    exit 0 ;;
  stop)
    lock_launcher
    say "Stopping"; stop_all; exit 0 ;;
  status)
    pids=("$RUN"/*.pid)
    if [ -f "$RUN/current" ]; then say "Running: $(cat "$RUN/current")"
    elif [ -e "${pids[0]}" ]; then say "Launch did not finish or is still starting"
    else say "Nothing launched"; fi
    for f in "${pids[@]}"; do
      [ -e "$f" ] || continue
      service_running "$f" && ok "$(basename "$f" .pid) (pid $(cat "$f"))" || warn "$(basename "$f" .pid) exited — ./launch.sh logs $(basename "$f" .pid)"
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
case "$MODE" in manager|staff|whatsapp|telegram|paired|playground) ;; *) die "Mode must be manager, staff, whatsapp, telegram, paired or playground (got '$MODE')." ;; esac
[ -d "$REPO/.git" ] || die "Expected the Along git repo at $REPO"
lock_launcher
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
if [ "$MODE" != playground ]; then
  [ -d "$II" ] || die "This branch has no Interaction Interface folder."
  select_node24
fi
if [ "$MODE" = paired ]; then
  [ -f "$AH/scripts/check-staff.ts" ] && [ -f "$II/scripts/check-listener.ts" ] ||
    die "This branch has no paired staff and listener preflight checks."
fi

# ── 2. Keys (.env), copied once from .along-env ──
if [ ! -f "$AH/.env" ]; then
  [ -f "$ENVS/agent-harness.env" ] || die "Missing $ENVS/agent-harness.env (see LAUNCH.md)"
  cp "$ENVS/agent-harness.env" "$AH/.env"; ok "copied harness keys"
fi
if { [ "$MODE" = manager ] || [ "$MODE" = staff ] || [ "$MODE" = paired ]; } && [ ! -f "$II/.env" ]; then
  [ -f "$ENVS/interaction-interface.env" ] || die "Missing $ENVS/interaction-interface.env (see LAUNCH.md)"
  cp "$ENVS/interaction-interface.env" "$II/.env"; ok "copied Photon keys"
fi
PORT=$(env_value "$AH/.env" PORT); PORT=${PORT:-3001}
PORTS=("$PORT" "$SOLVER_PORT")

# Check operator-provisioned staff and chat IDs before stopping the running service.
# Only account links and the numeric bot ID cross into the harness. The bot token stays in the listener.
if [ "$MODE" = telegram ] || [ "$MODE" = paired ]; then
  telegram_env "$II"
  if [ "$MODE" = paired ]; then
    TG_PORT=$(env_value "$TG" TELEGRAM_HARNESS_PORT); TG_PORT=${TG_PORT:-55153}
    [ "$TG_PORT" != "$PORT" ] && [ "$TG_PORT" != "$SOLVER_PORT" ] && [ "$PORT" != "$SOLVER_PORT" ] ||
      die "Photon, Telegram and the solver need distinct ports. Check PORT and TELEGRAM_HARNESS_PORT."
    PORTS+=("$TG_PORT")
  fi
  TG_OPEN=$(env_value "$TG" TELEGRAM_OPEN_DEMO)
  TG_OPEN=${TG_OPEN:-$(env_value "$AH/.env" TELEGRAM_OPEN_DEMO)}
  BINDINGS=$(cd "$II" && env "TELEGRAM_OPEN_DEMO=$TG_OPEN" "${NODE24[@]}" "--env-file=$TG" --input-type=module -e '
    import { readTelegramConfig, ConfigError } from "./src/config.ts";
    try {
      const cfg = readTelegramConfig({ ...process.env, HARNESS_API_KEY: "check" });
      process.stdout.write(cfg.botId + " " + Array.from(cfg.contacts, ([id, target]) => "tg:" + id + "=" + target).join(","));
    } catch (e) { console.error(e instanceof ConfigError ? e.message : "Invalid Telegram settings."); process.exit(1); }
  ') || die "Check $TG."
  TG_BOT_ID=${BINDINGS%% *}
  TG_CONTACTS=${BINDINGS#* }
  TG_ROSTER=""
  if [ "$(env_value "$TG" TELEGRAM_ROSTER)" = crunch-tutor ]; then
    TG_ROSTER="$ENVS/telegram-$TG_BOT_ID-roster"
    (cd "$II" && env "TELEGRAM_OPEN_DEMO=$TG_OPEN" "${NODE24[@]}" "--env-file=$TG" scripts/telegram-roster.ts "$TG_ROSTER") || die "Check Telegram contacts. Each linked account must start the bot first."
  fi
  ok "Telegram configuration"
fi

for p in "${PORTS[@]}"; do
  [[ "$p" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$p" -le 65535 ] || die "Choose valid TCP ports for the harness and solver."
done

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
if [ "$MODE" = paired ] && ! $HAS_SOLVER; then
  die "This branch has no scheduling solver for paired mode."
fi

# ── 4. Validate the selected branch and staff links before interrupting the current service ──
has_script() { (cd "$AH" && node -e "process.exit(require('./package.json').scripts?.['$1'] ? 0 : 1)"); }

case "$MODE" in
  staff|whatsapp|telegram|paired)
    KEY=$(env_value "$AH/.env" CHANNEL_API_KEY)
    if [ -z "$KEY" ]; then KEY=$(openssl rand -hex 32); printf '\nCHANNEL_API_KEY=%s\n' "$KEY" >>"$AH/.env"; ok "created CHANNEL_API_KEY"; fi
    WAKE=$(env_value "$AH/.env" IMESSAGE_WAKE_WORD)
    BIZTOKEN=$(env_value "$AH/.env" BUSINESS_API_TOKEN)
    ;;
esac

prepare_mode() {
  local mode=$1 port=$2 staff_env contacts phones relay
  APP=Photon; READY=authenticated; ENV_FILE=--env-file-if-exists=.env

  case "$mode" in
    playground) AGENT=(npm run dev); return ;;
    manager)
      if has_script start:crunch; then AGENT=(npm run start:crunch)
      elif has_script start:manager; then AGENT=(npm run start:manager)
      else die "This branch has no Photon manager API (no start:manager script). Try: ./launch.sh $BRANCH playground"; fi
      LISTENER_ENV=(MODE=manager MESSAGING_PROVIDER=photon "HARNESS_URL=http://127.0.0.1:$port")
      ;;
    *)
      LISTENER_ENV=(MODE=harness "HARNESS_URL=http://127.0.0.1:$port" "HARNESS_API_KEY=$KEY" "IMESSAGE_WAKE_WORD=${WAKE:-along}")
      if [ -n "$BIZTOKEN" ]; then LISTENER_ENV+=("BUSINESS_API_TOKEN=$BIZTOKEN"); fi
      ;;
  esac

  case "$mode" in
    staff)
      contacts=$(env_value "$AH/.env" IMESSAGE_CONTACTS)
      phones=$(printf '%s' "$contacts" | tr ',;' '\n' | sed 's/=.*//; s/[[:space:]]//g; /^$/d' | paste -sd, -)
      [ -n "$phones" ] || die "Set IMESSAGE_CONTACTS in .along-env/agent-harness.env to map phones to people (see LAUNCH.md)."
      relay=$(env_value "$AH/.env" IMESSAGE_RELAY | tr '[:upper:]' '[:lower:]')
      staff_env=(STAFF_CHANNEL=imessage "IMESSAGE_CONTACTS=$contacts" "IMESSAGE_RELAY=${relay:-pending}")
      LISTENER_ENV+=(MESSAGING_PROVIDER=photon "IMESSAGE_RELAY=${relay:-pending}" "ALLOWED_PHONE_NUMBERS=$phones")
      ;;
    whatsapp)
      APP=WhatsApp; READY="WhatsApp connected"; ENV_FILE="--env-file=$WA"
      staff_env=(STAFF_CHANNEL=whatsapp "IMESSAGE_CONTACTS=$CONTACTS" IMESSAGE_RELAY=instant DB_PATH=server/data/whatsapp.db)
      LISTENER_ENV+=(MESSAGING_PROVIDER=whatsapp "ALLOWED_PHONE_NUMBERS=$PHONES")
      ;;
    telegram)
      APP=Telegram; READY="Telegram connected"; ENV_FILE="--env-file=$TG"
      staff_env=("TELEGRAM_OPEN_DEMO=$TG_OPEN" STAFF_CHANNEL=telegram "IMESSAGE_CONTACTS=$TG_CONTACTS" IMESSAGE_RELAY=instant "DB_PATH=server/data/telegram-$TG_BOT_ID.db")
      if [ -n "$TG_ROSTER" ]; then staff_env+=("COMPANIES_DIR=$TG_ROSTER" TELEGRAM_ROSTER=crunch-tutor ACCESS_LEVELS=); fi
      LISTENER_ENV+=(MESSAGING_PROVIDER=telegram "TELEGRAM_OPEN_DEMO=$TG_OPEN")
      ;;
  esac

  if [ "$mode" != manager ]; then
    staff_env+=(IMESSAGE_CONTACTS_ONLY=true TRACE_LOG=false "CHANNEL_API_KEY=$KEY" "PORT=$port" HARNESS_HOST=127.0.0.1)
    if [ -f "$AH/scripts/check-staff.ts" ]; then
      (cd "$AH" && env "${staff_env[@]}" node_modules/.bin/tsx scripts/check-staff.ts) || die "$APP staff setup failed. Existing services were left running."
      ok "$APP staff roster"
    fi
    if has_script start; then AGENT=(env "${staff_env[@]}" npm run start)
    else AGENT=(env "${staff_env[@]}" npm run dev:server); fi
  fi

  if [ -f "$II/scripts/check-listener.ts" ]; then
    (cd "$II" && env "${LISTENER_ENV[@]}" "${NODE24[@]}" "$ENV_FILE" scripts/check-listener.ts) || die "$APP listener setup failed. Existing services were left running."
    ok "$APP settings"
  fi
}

check_paired_databases() { # Check existing aliases as well as paths to files that have not been created.
  (cd "$AH" && node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [listener, bot] = process.argv.slice(1);
    const readEnv = file => require("node:util").parseEnv(fs.readFileSync(file, "utf8"));
    const photon = (process.env.SPECTRUM_PROJECT_ID ?? readEnv(path.join(listener, ".env")).SPECTRUM_PROJECT_ID)?.trim();
    function canonical(file) {
      if (file === path.dirname(file)) return file;
      const parent = canonical(path.dirname(file));
      const resolved = path.join(parent, path.basename(file));
      let target;
      try { target = fs.readlinkSync(resolved); }
      catch (e) { if (e.code === "ENOENT" || e.code === "EINVAL") return resolved; throw e; }
      return canonical(path.resolve(parent, target));
    }
    const databases = [
      process.env.DB_PATH ?? readEnv(".env").DB_PATH ?? "server/data/harness.db",
      `server/data/telegram-${bot}.db`,
      path.join(listener, ".data", `${photon}.sqlite`),
      path.join(listener, ".data", `telegram-${bot}.sqlite`),
    ];
    const paths = databases.map(file => canonical(path.resolve(file)));
    const inodes = paths.map(file => fs.statSync(file, { bigint: true, throwIfNoEntry: false }))
      .filter(Boolean).map(stat => `${stat.dev}:${stat.ino}`);
    process.exit(new Set(paths).size === paths.length && new Set(inodes).size === inodes.length ? 0 : 1);
  ' "$II" "$TG_BOT_ID" 2>/dev/null) || die "Photon and Telegram need separate database files. Check DB_PATH and listener storage. Existing services were left running."
}

if [ "$MODE" = paired ]; then
  prepare_mode staff "$PORT"
  PHOTON_AGENT=("${AGENT[@]}")
  PHOTON_LISTENER_ENV=("${LISTENER_ENV[@]}")
  PHOTON_APP=$APP; PHOTON_READY=$READY; PHOTON_ENV_FILE=$ENV_FILE
  prepare_mode telegram "$TG_PORT"
  check_paired_databases
else
  prepare_mode "$MODE" "$PORT"
fi

managed_port_owner() { # Is the socket held by a service we recorded, or one of its child processes?
  local pid=$1 parent f
  while [ "$pid" -gt 1 ]; do
    for f in "$RUN"/*.pid; do
      if [ "$(cat "$f" 2>/dev/null || true)" = "$pid" ] && service_running "$f"; then return 0; fi
    done
    parent=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d '[:space:]') || return 1
    [[ "$parent" =~ ^[0-9]+$ ]] && [ "$pid" != "$parent" ] || return 1
    pid=$parent
  done
  return 1
}

check_ports() {
  local phase=$1 p owners owner
  for p in "${PORTS[@]}"; do
    owners=$(lsof -nP -t -iTCP:"$p" -sTCP:LISTEN 2>/dev/null || true)
    for owner in $owners; do
      if [ "$phase" = before ] && managed_port_owner "$owner"; then continue; fi
      die "Port $p is busy. Check lsof -nP -iTCP:$p before launching."
    done
    if [ -z "$owners" ] && port_up "$p"; then
      die "Port $p is busy. Check lsof -nP -iTCP:$p before launching."
    fi
  done
}

start_agent() {
  local name=$1 port=$2; shift 2
  start_bg "$name" "$AH" "$@"
  wait_for "$name" "$name on :$port" 90 port_up "$port" || die "Agent didn't start: ./launch.sh logs $name"
}

start_listener() {
  local name=$1 app=$2 ready=$3 env_file=$4; shift 4
  printf '%s\n' "$app" >"$RUN/$name.pid.provider"
  # The provider token is read from its file by node, so it never appears in argv.
  start_bg "$name" "$II" env "$@" "${NODE24[@]}" "$env_file" src/main.ts
  wait_for "$name" "$app connected" 90 grep -Fwq "$ready" "$LOGS/$name.log" ||
    die "$app listener didn't connect: ./launch.sh logs $name"
}

# ── 5. Switch services. A failed startup must not leave a partial stack behind. ──
check_ports before
stop_all || die "The current services could not be stopped. No replacement started."
trap 'stop_all' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
check_ports after
grep -q "^LLM_PROVIDER=anthropic" "$AH/.env" 2>/dev/null || curl --noproxy '*' -s -m 3 http://127.0.0.1:11434/api/tags >/dev/null || warn "Ollama isn't running. Start it: ollama serve"
if $HAS_SOLVER; then
  start_bg solver "$AH" "${PYTHON[@]}" -m uvicorn --app-dir scheduling scheduler.api:app --host 127.0.0.1 --port "$SOLVER_PORT"
  wait_for solver "solver on :$SOLVER_PORT" 30 port_up "$SOLVER_PORT" || die "Solver didn't start: ./launch.sh logs solver"
fi

if [ "$MODE" = paired ]; then
  start_agent agent "$PORT" "${PHOTON_AGENT[@]}"
  start_agent telegram-agent "$TG_PORT" "${AGENT[@]}"
  start_listener listener "$PHOTON_APP" "$PHOTON_READY" "$PHOTON_ENV_FILE" "${PHOTON_LISTENER_ENV[@]}"
  start_listener telegram-listener "$APP" "$READY" "$ENV_FILE" "${LISTENER_ENV[@]}"
  for service in solver agent telegram-agent listener telegram-listener; do
    service_running "$RUN/$service.pid" || die "$service exited during startup: ./launch.sh logs $service"
  done
else
  start_agent agent "$PORT" "${AGENT[@]}"
  if [ "$MODE" = playground ]; then
    wait_for agent "playground on http://localhost:5173" 30 port_up 5173 || warn "web not up yet: ./launch.sh logs agent"
  else
    start_listener listener "$APP" "$READY" "$ENV_FILE" "${LISTENER_ENV[@]}"
  fi
fi

echo "$BRANCH ($MODE) — $(echo "$TREE" | sed "s#^$ROOT/##")" >"$RUN/current"
trap - EXIT INT TERM
say "Ready."
case "$MODE" in
  manager)    echo "  Text your Photon number from the manager iPhone." ;;
  staff)      echo "  Text the Photon number from a phone listed in IMESSAGE_CONTACTS (DMs or the staff group)." ;;
  whatsapp)   echo "  Text Along's WhatsApp number from a phone in .along-env/whatsapp.env, or add it to a group." ;;
  telegram)   echo "  Each approved staff member should DM the bot /start once. Try /along in an approved staff group." ;;
  paired)     echo "  Photon staff and Telegram are ready. Telegram logs: ./launch.sh logs telegram-listener" ;;
  playground) echo "  Open http://localhost:5173" ;;
esac
echo "  ./launch.sh status | logs agent | stop"
