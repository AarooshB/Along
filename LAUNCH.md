# Launching Along

Use the launcher in a current checkout. `main` contains the features below. The checkout selected by the branch argument supplies its own configuration and data. Check `./launch.sh status` before switching. Starting a mode replaces the current launch. Use the pilot's existing checkout and branch when you intend to keep using its data.

```bash
./launch.sh <branch>               # manager mode: text the Photon number as the manager
./launch.sh <branch> staff         # staff iMessage channel (DMs + group chats)
./launch.sh telegram-ids           # print IDs from pending /id commands, without sending texts
./launch.sh <branch> paired        # Photon staff and Telegram together
./launch.sh <branch> telegram      # staff Telegram bot, group topics, reminders and proactive DMs
./launch.sh <branch> whatsapp      # WhatsApp staff mode (GREEN-API); see Agent Harness/docs/whatsapp.md
./launch.sh <branch> playground    # browser playground at http://localhost:5173, no Photon

./launch.sh status                 # what's running, from which folder
./launch.sh logs agent             # also solver, listener, telegram-agent and telegram-listener
./launch.sh stop
./launch.sh branches               # every branch and the folder it lives in
```

## Photon and Telegram together

`./launch.sh <branch> paired` uses the same Photon staff configuration and Telegram bot configuration
as the separate modes. Photon uses `PORT` from `Agent Harness/.env` (default `3001`). Telegram uses
loopback port `55153` by default. Set `TELEGRAM_HARNESS_PORT` in the private `.along-env/telegram.env`
to select another port. Both share the solver on port `8001`.

Photon uses the branch's staff `DB_PATH` (default `Agent Harness/server/data/harness.db`). Telegram
uses `Agent Harness/server/data/telegram-<botID>.db`. The listeners keep their existing provider-specific
databases under `Interaction Interface/.data/`. Each worktree has its own databases. Launch from the
worktree that holds the pilot data you intend to use, or select that worktree's branch as `<branch>`.
The two APIs keep separate staff identities, conversation history, pending approvals and reminders. A reply or approval belongs in its original conversation and channel.

The launcher checks both channels before stopping the previous launch. If either channel fails to
start, it stops the new processes. `./launch.sh status` shows the solver, each API and each listener.
Use `./launch.sh logs listener` for Photon and `./launch.sh logs telegram-listener` for Telegram.
`./launch.sh stop` drains both listeners before stopping the APIs and solver. Stop the Telegram
listener before using `./launch.sh telegram-ids`.

## Telegram pilot

Follow [Telegram for staff](Agent%20Harness/docs/telegram.md). Use a dedicated bot and the private
`.along-env/telegram.env` next to the main git checkout. This file is reread on each launch. No Photon
credentials, public webhook or hosted model are needed for a Telegram pilot with Ollama. Only verified
account links and approved groups can participate. Tell staff to DM `/start` after the listener connects.
Try `/remind@YourBotName us in 2 minutes to check the front desk` in an approved group.

Staff mode uses the real channel API on loopback and disables the playground and testing identities on
that server. The launcher checks the roster, solver and provider configuration first. If a later step fails
after switching services it stops the partial stack. Restart the earlier mode explicitly, for example
from the earlier pilot worktree. Keep the database files when switching. See the historical branch list in the [README](README.md#branches).

## Several people texting one number (staff mode)

One Photon number serves everyone. Each person texts it from their own phone; the assistant knows who they
are from their number and applies their [memory permissions](Agent%20Harness/docs/memory.md).
Files a manager asks for in private come back as attachments.

**Set once in `.along-env/agent-harness.env`** (private; the launcher copies it into the branch on launch):

```
IMESSAGE_CONTACTS=+13105550401=crunch-manager, +13105550403=crunch-employee
```

`phone=userId` (an account) or `phone=companyId/employeeId` (roster staff). The listener's allow-list is
taken from these phones automatically — you do **not** set `ALLOWED_PHONE_NUMBERS` for staff mode (that one
is only for manager mode, which needs a single phone). `BUSINESS_API_TOKEN` (already in that file) is passed
to the listener so files work when business tools are on.

```bash
./launch.sh <branch> staff
```

If this branch was already launched in another mode, its `.env` files won't be refreshed from
`.along-env`. Update `IMESSAGE_CONTACTS` in the selected branch's `Agent Harness/.env` as well.
(Staff mode stops manager mode — only one Photon connection runs at a time.)

### What to text (to see it working)

From the **manager** phone:
- `what can you help me with?` → it introduces itself.
- `make a PDF report of my open tasks` → a reply **and a PDF attachment** arrive.
- `our refund window is 14 days` then, later, `what's our refund window?` → it recalls 14 days (memory).

From the **employee** phone:
- `hi` → it greets Maya by name (it knows who you are).
- `I can't work next Tuesday, I have an exam` → it acknowledges the availability for the next schedule.
- `make me a PDF of the company's open tasks` → it declines (staff can't create business files).

Back on the **manager** phone: `what did Maya say about Tuesday?` → it recalls Maya's note (managers see
staff memory; the other way around is blocked). Read `./launch.sh logs agent` as they text.

### Passing messages between the two (relay)

With messaging permission, staff can ask Along to pass a message to a teammate. The recipient sees
the sender's name. On reply-only Photon lines, messages wait until each recipient's next private text.
Use `next messages` to read a backlog. Proactive provider modes deliver from a queue.

- From the **employee** phone: `ask the manager if I can take Friday off` → the **manager** phone receives
  "Maya asks: can I take Friday off?".
- From the **manager** phone: `tell Maya yes, Friday off is approved` → the **employee** phone receives
  "Alex says: yes, Friday off is approved".

Cold-start caveat: the first message to a person reliably lands only if that number already has a thread with
the Photon number. Both of your phones have texted it, so they're fine; a brand-new number should text the
assistant once first.

## What the script does

1. **Folder.** The git repo is `Along/`. Each branch runs from its own git worktree folder
   (`Along-<branch>`). If the branch has no folder yet, the script creates one.
2. **Keys.** Your keys are kept once in `.along-env/` (private, `chmod 600`):
   - `agent-harness.env` → copied to `<folder>/Agent Harness/.env`
     (Photon manager key + phone, `BUSINESS_ENABLED=true`, web search key, `PORT=3003`)
   - `interaction-interface.env` → copied to `<folder>/Interaction Interface/.env`
     (Spectrum project ID/secret, allowed phone, manager key)

   They're copied only when the folder has no `.env` yet, so a branch's own edits stay.
   To rotate a shared key, update the private source file and the corresponding branch files.
   WhatsApp and Telegram credentials stay in the private provider file, outside the checkout.
3. **Installs** Node packages and the Python solver environment if they're missing.
4. **Starts**, with logs in `.along-run/logs/`:
   - solver: `uvicorn` on :8001 (CP-SAT scheduler)
   - agent runs `npm run start:crunch` for manager, `npm start` for staff or `npm run dev` for playground, on the configured `PORT`
   - listener uses the selected provider on Node 24 (the launcher can use `npx` for another installed Node version)
5. The listener's `MODE` and `HARNESS_URL` are set by the script, so ports can't drift apart.

## Things to know

- **Model** — start Ollama with `qwen3.5:4b` for local use. `LLM_PROVIDER=anthropic` uses the configured hosted model and may incur fees.
- **Manager thread binding.** The manager API locks onto the *first* conversation it receives
  (stored in `Agent Harness/.data/crunch-tutor.db`). Never send fake test messages to
  `/api/manager/messages`, or your real iPhone thread gets rejected. Use `scripts/live-manager.ts` to test in isolation.
- **Sending and waiting.** On reply-only Photon, private relays, alerts and due checks wait until the recipient next texts Along. On Telegram they can arrive without a new text after the recipient opens a DM and enables proactive delivery. `/stop` pauses proactive DMs. `/start` resumes future updates. An accepted provider send is not a read receipt. See [Telegram delivery](Agent%20Harness/docs/telegram.md#keeping-it-running).
- **Files and approvals.** Generated files can come back as attachments in an authorized manager DM. Use the browser workspace or a linked Telegram manager DM for uploads. A Telegram caption can ask for a read or proposal. Approve an exact change from the preview in the same private chat or topic. See [supported sources and approvals](Agent%20Harness/docs/business-integrations.md#reading-a-file).
- **Offline tests.** Run `./tests/check.sh` from the repository root with Node 24.15 or later in the 24 series, both projects' packages installed, and the harness Python test environment. The script checks the solver, harness, browser, listeners and paired launcher with temporary files and simulated services. It ignores live `.env` files and does not send provider traffic. For just the launcher fixture, run `bash tests/launch-paired.sh`.
- The top-level `server/`, `web/`, `docs/` in `HarnessPlaygroundAlong/` are an **old copy**. Don't run or edit them.

## First-time setup on a new Mac for Photon manager mode

1. Clone into a folder of your choice: `git clone https://github.com/AarooshB/Along.git Along`
2. Create `.along-env/` next to the clone (`umask 077; mkdir .along-env`) with:
   - `agent-harness.env`: start from `Agent Harness/.env.example` and set `PORT=3003`,
     `PHOTON_AGENT_API_KEY` (any random secret), `PHOTON_MANAGER_PHONE` (your iPhone, +1…),
     `BUSINESS_ENABLED=true`, `BUSINESS_EMAIL=mock`
   - `interaction-interface.env`: `SPECTRUM_PROJECT_ID`, `SPECTRUM_PROJECT_SECRET` (Photon Stable dashboard),
     `ALLOWED_PHONE_NUMBERS` (same phone), `PHOTON_AGENT_API_KEY` (same secret)
3. Install Ollama and `ollama pull qwen3.5:4b`, and install Python 3.12.
4. `Along/launch.sh main`
