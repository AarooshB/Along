#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
harness="$root/Agent Harness"
listener="$root/Interaction Interface"

fail() { printf '%s\n' "$*" >&2; exit 1; }

env -i PATH="$PATH" node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  process.exit(major === 24 && minor >= 15 ? 0 : 1);
' || fail "Use Node 24.15 or newer in the Node 24 series."
command -v npm >/dev/null || fail "Install npm with Node 24."
[ -x "$harness/node_modules/.bin/vitest" ] && [ -x "$harness/node_modules/.bin/tsx" ] &&
  [ -x "$harness/node_modules/.bin/vite" ] && [ -x "$harness/node_modules/.bin/tsc" ] ||
  fail "Run npm ci in Agent Harness before running this offline check."
[ -x "$listener/node_modules/.bin/tsc" ] ||
  fail "Run npm ci in Interaction Interface before running this offline check."
[ -x "$harness/.venv/bin/python" ] ||
  fail "In Agent Harness, run python3 -m venv .venv, then .venv/bin/python -m pip install -r scheduling/requirements-dev.txt."

scratch=$(mktemp -d "${TMPDIR:-/tmp}/along-check.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

offline() {
  env -i PATH="$PATH" TMPDIR="$scratch/tmp" CI=1 PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1 \
    OLLAMA_HOST=http://127.0.0.1:0 SCHEDULING_API_URL=http://127.0.0.1:0 \
    npm_config_offline=true npm_config_update_notifier=false npm_config_cache="$scratch/npm-cache" \
    npm_config_userconfig="$scratch/user.npmrc" npm_config_globalconfig="$scratch/global.npmrc" "$@"
}

check() {
  printf '\n%s\n' "$1"
  shift
  offline "$@"
}

mkdir -p "$scratch/tmp" "$scratch/Agent Harness" "$scratch/Interaction Interface"
offline "$harness/.venv/bin/python" -c 'import fastapi, httpx, ortools, pydantic, pytest, uvicorn' ||
  fail "Run .venv/bin/python -m pip install -r scheduling/requirements-dev.txt in Agent Harness first."

# Copy the test inputs and installed packages so Vite, npm, or a test cannot write
# results beside the original code. The suites supply their own simulated services.
(
  cd "$root"
  tar --exclude='.env' --exclude='.env.*' --exclude='.data' --exclude='dist' --exclude='node_modules' \
    --exclude='__pycache__' --exclude='.pytest_cache' -cf - \
    launch.sh tests/launch-paired.sh tests/fixtures/launch-runner.mjs \
    'Agent Harness/package.json' 'Agent Harness/tsconfig.json' 'Agent Harness/vitest.config.ts' \
    'Agent Harness/scripts' 'Agent Harness/scheduling' 'Agent Harness/bench/integration/channel.test.mjs' \
    'Agent Harness/server/src' 'Agent Harness/server/tests' 'Agent Harness/server/data/companies' \
    'Agent Harness/examples/service-business/companies' 'Agent Harness/web' \
    'Interaction Interface/package.json' 'Interaction Interface/tsconfig.json' \
    'Interaction Interface/src' 'Interaction Interface/scripts' 'Interaction Interface/test'
) | tar -xf - -C "$scratch"

cp -R "$harness/node_modules/." "$scratch/Agent Harness/node_modules"
cp -R "$listener/node_modules/." "$scratch/Interaction Interface/node_modules"
ln -s "$harness/.venv" "$scratch/Agent Harness/.venv"

cd "$scratch/Agent Harness"
check "Harness tests" npm test
check "Harness and web types" npm run typecheck
check "Solver tests" npm run test:solver
check "Simulated channel integration" npm run test:channels
check "Web tests" ./node_modules/.bin/tsx --test web/tests/*.test.ts
check "Web production build" npm run build:web

cd "$scratch/Interaction Interface"
check "Listener tests" npm test
check "Listener types" npm run typecheck

cd "$scratch"
check "Launcher syntax" bash -n launch.sh
if ! offline bash tests/launch-paired.sh >"$scratch/paired-launch.log" 2>&1; then
  cat "$scratch/paired-launch.log" >&2
  fail "Paired launcher fixture failed."
fi
printf '\nPaired launcher fixtures passed.\n'
printf '\nOffline checks passed.\n'
