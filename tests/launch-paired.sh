#!/usr/bin/env bash
set -euo pipefail

source_tree=$(cd "$(dirname "$0")/.." && pwd)
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major===24 && minor>=15 ? 0 : 1)' || {
  echo "Use Node 24.15 or later in the 24 series for this test." >&2
  exit 1
}
root=$(mktemp -d)
repo="$root/Along"
tree="$root/Along-pilot"
state="$root/state"
run_dir="$root/.along-run"
ah="$tree/Agent Harness"
ii="$tree/Interaction Interface"
tg="$root/.along-env/telegram.env"
launcher_pid=""
run() { env -i PATH="$root/bin:$PATH" TEST_STATE="$state" TEST_REPO="$repo" TEST_TREE="$tree" "$tree/launch.sh" "$@"; }
cleanup() {
  rm -f "$state/hold-preflight"
  if [ -n "$launcher_pid" ]; then wait "$launcher_pid" 2>/dev/null || true; fi
  run stop >/dev/null 2>&1 || true
  for f in "$state"/active-*; do
    [ -f "$f" ] || continue
    kill "$(cat "$f")" 2>/dev/null || true
  done
  rm -rf "$root"
}
trap cleanup EXIT

mkdir -p "$repo/.git" "$root/.along-env" "$root/bin" "$state" "$ah/node_modules/.bin" \
  "$ah/scripts" "$ah/scheduling" "$ah/.venv/bin" "$ah/server/data" "$ii/node_modules" "$ii/src" "$ii/scripts"
cp "$source_tree/launch.sh" "$tree/launch.sh"
cp "$source_tree/tests/fixtures/launch-runner.mjs" "$root/runner.mjs"
cp "$source_tree/Interaction Interface/src/config.ts" "$ii/src/config.ts"
chmod +x "$root/runner.mjs"
for command in git curl lsof sleep npm; do ln -s "$root/runner.mjs" "$root/bin/$command"; done
for command in "$ah/node_modules/.bin/tsx" "$ah/.venv/bin/python" "$ii/src/main.ts" \
  "$ii/scripts/check-listener.ts" "$ii/scripts/telegram-roster.ts" "$ii/scripts/telegram-ids.ts"; do
  ln -s "$root/runner.mjs" "$command"
done
touch "$ah/scripts/check-staff.ts" "$ah/scheduling/requirements-dev.txt" "$ii/src/telegram.ts" "$ii/src/whatsapp.ts"
printf '%s\n' '{"scripts":{"start":"fixture", "start:crunch":"fixture"}}' >"$ah/package.json"
printf 'photon data\n' >"$ah/server/data/photon staff.db"
printf 'telegram data\n' >"$ah/server/data/telegram-123456.db"
cat >"$root/.along-env/agent-harness.env" <<'EOF'
PORT=43891
DB_PATH="server/data/photon staff.db"
IMESSAGE_CONTACTS="+13105550101=crunch-manager; +13105550102=crunch-tutor/ct-t2"
BUSINESS_ENABLED=true
BUSINESS_API_TOKEN=fake-business-token
CHANNEL_API_KEY=fake-channel-token
EOF
cat >"$root/.along-env/interaction-interface.env" <<'EOF'
SPECTRUM_PROJECT_ID=fixture-project
SPECTRUM_PROJECT_SECRET=fake-photon-secret
PHOTON_AGENT_API_KEY=fake-manager-token
ALLOWED_PHONE_NUMBERS=+13105550109
EOF
cat >"$tg" <<'EOF'
TELEGRAM_BOT_TOKEN=123456:fixturetokenabcdef_abcdef
TELEGRAM_CONTACTS=444444=crunch-manager,555555=staff-002
TELEGRAM_GROUP_IDS=-1001234567890
TELEGRAM_ROSTER=crunch-tutor
TELEGRAM_OPEN_DEMO=true
EOF
cat >"$root/.along-env/whatsapp.env" <<'EOF'
GREEN_API_URL=https://fixture.invalid
GREEN_API_INSTANCE_ID=123456
GREEN_API_TOKEN=fake_whatsapp_token
WHATSAPP_CONTACTS=+13105550105=crunch-manager
EOF

failed() { echo "$*" >&2; exit 1; }
expect_failure() {
  local expected=$1; shift
  if run "$@" >"$state/output" 2>&1; then failed "Expected failure: launch.sh $*"; fi
  grep -Fq "$expected" "$state/output" || { cat "$state/output" >&2; failed "Expected: $expected"; }
  if grep -Eq 'fixturetokenabcdef|fake-business-token|fake-channel-token|fake-photon-secret' "$state/output"; then
    failed "A token appeared in launcher output"
  fi
}

run pilot staff
staff_pid=$(cat "$run_dir/listener.pid")
still_staff() {
  [ "$(cat "$run_dir/listener.pid")" = "$staff_pid" ] && kill -0 "$staff_pid" || failed "Preflight interrupted Photon staff"
}

touch "$state/fail-check-staff-telegram"
expect_failure 'Telegram staff setup failed' pilot paired
still_staff
rm "$state/fail-check-staff-telegram"

touch "$state/fail-check-listener-telegram"
expect_failure 'Telegram listener setup failed' pilot paired
still_staff
rm "$state/fail-check-listener-telegram"

cp "$tg" "$state/telegram.default"
printf 'TELEGRAM_HARNESS_PORT=43891\n' >>"$tg"
expect_failure 'need distinct ports' pilot paired
still_staff
cp "$state/telegram.default" "$tg"

printf '%s\n' "$$" >"$state/socket-55153"
expect_failure 'Port 55153 is busy' pilot paired
still_staff
rm "$state/socket-55153"

mv "$ah/server/data/telegram-123456.db" "$state/telegram.data"
ln "$ah/server/data/photon staff.db" "$ah/server/data/telegram-123456.db"
expect_failure 'need separate database files' pilot paired
still_staff
mv -f "$state/telegram.data" "$ah/server/data/telegram-123456.db"

: >"$state/events.jsonl"
touch "$state/hold-preflight"
run pilot paired >"$state/paired-output" 2>&1 &
launcher_pid=$!
for (( tries=0; tries<100; tries++ )); do
  if grep -q check-listener "$state/events.jsonl"; then break; fi
  /bin/sleep .02
done
grep -q check-listener "$state/events.jsonl" || { cat "$state/paired-output" >&2; failed "Paired launch did not reach preflight"; }
expect_failure 'Another launch, stop, or Telegram ID lookup' telegram-ids
expect_failure 'Another launch, stop, or Telegram ID lookup' pilot paired
still_staff
rm "$state/hold-preflight"
wait "$launcher_pid" || { cat "$state/paired-output" >&2; failed "Paired launch failed"; }
launcher_pid=""

run status >"$state/status"
grep -Fq 'pilot (paired)' "$state/status"
for service in agent listener telegram-agent telegram-listener solver; do
  grep -Fq " $service (pid " "$state/status"
  [ -f "$run_dir/logs/$service.log" ]
done
expect_failure 'Telegram listener is running' telegram-ids

node --input-type=module - "$state/events.jsonl" "$root" <<'EOF'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const events = readFileSync(process.argv[2], "utf8").trim().split("\n").map(JSON.parse);
const find = (event, service) => events.find(item => item.event === event && item.service === service);
const select = (entry, fields) => Object.fromEntries(fields.map(field => [field, entry[field]]));
const starts = events.filter(entry => entry.event === "start");
assert.deepEqual(starts.map(entry => entry.service), ["solver", "agent", "telegram-agent", "photon-listener", "telegram-listener"]);
const firstStop = events.findIndex(entry => entry.event === "stop");
for (const check of [["check-staff", "imessage"], ["check-staff", "telegram"], ["check-listener", "photon"], ["check-listener", "telegram"]]) {
  assert(events.indexOf(find(...check)) >= 0 && events.indexOf(find(...check)) < firstStop, check.join(" ") + " must pass before stopping the old launch");
}
const staffFields = ["port", "host", "contacts", "contactsOnly", "relay", "database", "roster", "demo", "business", "channelToken", "businessToken"];
const photonAgent = find("start", "agent");
const telegramAgent = find("start", "telegram-agent");
assert.deepEqual(select(photonAgent, staffFields), select(find("check-staff", "imessage"), staffFields));
assert.deepEqual(select(telegramAgent, staffFields), select(find("check-staff", "telegram"), staffFields));
assert.deepEqual(select(photonAgent, staffFields), {
  port: "43891", host: "127.0.0.1", contacts: "+13105550101=crunch-manager; +13105550102=crunch-tutor/ct-t2",
  contactsOnly: "true", relay: "pending", database: "server/data/photon staff.db",
  roster: undefined, demo: undefined, business: "true", channelToken: true, businessToken: true,
});
assert.deepEqual(select(telegramAgent, staffFields), {
  port: "55153", host: "127.0.0.1", contacts: "tg:444444=crunch-manager,tg:555555=staff-002",
  contactsOnly: "true", relay: "instant", database: "server/data/telegram-123456.db",
  roster: process.argv[3] + "/.along-env/telegram-123456-roster", demo: "true", business: "true", channelToken: true, businessToken: true,
});
assert.equal(find("refresh", "telegram-roster").path, telegramAgent.roster);
const listenerFields = ["url", "mode", "phones", "contacts", "groups", "roster", "demo", "database", "relay", "channelToken", "businessToken"];
const photonListener = find("start", "photon-listener");
const telegramListener = find("start", "telegram-listener");
assert.deepEqual(select(photonListener, listenerFields), select(find("check-listener", "photon"), listenerFields));
assert.deepEqual(select(telegramListener, listenerFields), select(find("check-listener", "telegram"), listenerFields));
assert.deepEqual(select(photonListener, listenerFields), {
  url: "http://127.0.0.1:43891", mode: "harness", phones: ["+13105550101", "+13105550102"], contacts: undefined,
  groups: undefined, roster: undefined, demo: undefined, database: ".data/fixture-project.sqlite", relay: "pending", channelToken: true, businessToken: true,
});
assert.deepEqual(select(telegramListener, listenerFields), {
  url: "http://127.0.0.1:55153", mode: "harness", phones: undefined, contacts: [["444444", "crunch-manager"], ["555555", "staff-002"]],
  groups: ["-1001234567890"], roster: "crunch-tutor", demo: true, database: ".data/telegram-123456.sqlite", relay: undefined, channelToken: true, businessToken: true,
});
EOF

: >"$state/events.jsonl"
printf 'TELEGRAM_HARNESS_PORT=55154\n' >>"$tg"
run pilot paired
grep -Fq 'http://127.0.0.1:55154' "$state/events.jsonl"
run stop
node --input-type=module - "$state/events.jsonl" <<'EOF'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const events = readFileSync(process.argv[2], "utf8").trim().split("\n").map(JSON.parse);
const stopped = events.filter(entry => entry.event === "stop");
const order = ["photon-listener", "telegram-listener", "agent", "telegram-agent", "solver"];
assert.deepEqual(stopped.map(entry => entry.service), [...order, ...order]);
assert(stopped.every(entry => entry.connectionsUp));
EOF

touch "$state/fail-start-telegram-listener"
expect_failure "Telegram listener didn't connect" pilot paired
run status | grep -F 'Nothing launched' >/dev/null
if [ -n "$(find "$run_dir" -name '*.pid')$(find "$state" -name 'active-*')" ]; then failed "Rollback left a running process"; fi
rm "$state/fail-start-telegram-listener"

: >"$state/events.jsonl"
run pilot telegram
run status | grep -F 'pilot (telegram)' >/dev/null
grep -Fq 'http://127.0.0.1:43891' "$state/events.jsonl"
expect_failure 'Telegram listener is running' telegram-ids
run stop
run telegram-ids
grep -Fq '"event":"lookup","service":"telegram-ids"' "$state/events.jsonl"
run pilot whatsapp
run status | grep -F 'pilot (whatsapp)' >/dev/null
run pilot
run status | grep -F 'pilot (manager)' >/dev/null
run stop

grep -Fxq 'photon data' "$ah/server/data/photon staff.db"
grep -Fxq 'telegram data' "$ah/server/data/telegram-123456.db"
echo "Launcher fixture tests passed."
