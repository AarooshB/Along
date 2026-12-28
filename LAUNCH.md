# Launching Along (any branch, texting through Photon)

`launch.sh` is at the top of the repo on every branch. Run it from `~/Desktop/HarnessPlaygroundAlong`
(the shortcut there points to `Along/launch.sh`) or from any branch folder. Same result.

```bash
./launch.sh <branch>               # manager mode: text the Photon number as the manager
./launch.sh <branch> staff         # staff iMessage channel (DMs + group chats)
./launch.sh whatsapp whatsapp      # the same over WhatsApp (GREEN-API); see Agent Harness/docs/whatsapp.md
./launch.sh <branch> playground    # browser playground at http://localhost:5173, no Photon

./launch.sh status                 # what's running, from which folder
./launch.sh logs agent             # also: solver, listener
./launch.sh stop
./launch.sh branches               # every branch and the folder it lives in
```

Example: `./launch.sh reliability-autonomy` (business integrations + reliability work).

## Several people texting one number (staff mode)

One Photon number serves everyone. Each person texts it from their own phone; the assistant knows who they
are from their number, applies that person's permissions, and keeps a separate memory per person (managers
see everyone's, staff see their own). Files a manager asks for come back as attachments.

**Set once in `.along-env/agent-harness.env`** (private; the launcher copies it into the branch on launch):

```
IMESSAGE_CONTACTS=+13105550401=crunch-manager, +13105550403=crunch-employee
```

`phone=userId` (an account) or `phone=companyId/employeeId` (roster staff). The listener's allow-list is
taken from these phones automatically — you do **not** set `ALLOWED_PHONE_NUMBERS` for staff mode (that one
is only for manager mode, which needs a single phone). `BUSINESS_API_TOKEN` (already in that file) is passed
to the listener so files work when business tools are on.

```bash
./launch.sh reliability-autonomy staff
```

If this branch was already launched in another mode, its `.env` files exist and won't be refreshed from
`.along-env`; delete `Along-Business-Integrations/Agent Harness/.env` and
`Along-Business-Integrations/Interaction Interface/.env` first so the new `IMESSAGE_CONTACTS` is picked up.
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

Anyone can ask the assistant to carry a message to anyone else in the company — it delivers it to that
person's own thread and names the sender. Changing company data stays manager-only; passing a message is open
to everyone.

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
   To change a key everywhere, edit `.along-env/` and delete the branch's `.env` files.
3. **Installs** Node packages and the Python solver environment if they're missing.
4. **Starts**, with logs in `.along-run/logs/`:
   - solver: `uvicorn` on :8001 (CP-SAT scheduler)
   - agent: `npm run start:crunch` (manager), `dev:server` (staff) or `dev` (playground), on :3003
   - listener: the Photon Interaction Interface, run with Node 24 (`npx node@24` because this Mac has Node 20)
5. The listener's `MODE` and `HARNESS_URL` are set by the script, so ports can't drift apart.

## Things to know

- **Ollama** must be running (`ollama serve`) with `qwen3.5:4b`.
- **Manager thread binding.** The manager API locks onto the *first* conversation it receives
  (stored in `Agent Harness/.data/crunch-tutor.db`). Never send fake test messages to
  `/api/manager/messages`, or your real iPhone thread gets rejected. To reset it, stop and delete that `.db`.
- **Files over iMessage.** Documents and spreadsheets the agent creates are sent to your phone as
  attachments. "send it here" or "send me the PDF" re-sends the latest file.
- **Tests** never read `.env` (the harness skips it under Vitest). Run them from `Agent Harness/`:
  `npm test`, `npm run typecheck`. Listener tests: `npx -y -p node@24 npm test` in `Interaction Interface/`.
- The top-level `server/`, `web/`, `docs/` in `HarnessPlaygroundAlong/` are an **old copy**. Don't run or edit them.

## First-time setup on a new Mac

1. Clone into a folder of your choice: `git clone https://github.com/AarooshB/Along.git Along`
2. Create `.along-env/` next to the clone (`umask 077; mkdir .along-env`) with:
   - `agent-harness.env`: start from `Agent Harness/.env.example` and set `PORT=3003`,
     `PHOTON_AGENT_API_KEY` (any random secret), `PHOTON_MANAGER_PHONE` (your iPhone, +1…),
     `BUSINESS_ENABLED=true`, `BUSINESS_EMAIL=mock`
   - `interaction-interface.env`: `SPECTRUM_PROJECT_ID`, `SPECTRUM_PROJECT_SECRET` (Photon Stable dashboard),
     `ALLOWED_PHONE_NUMBERS` (same phone), `PHOTON_AGENT_API_KEY` (same secret)
3. Install Ollama and `ollama pull qwen3.5:4b`, and install Python 3.12.
4. `Along/launch.sh reliability-autonomy`
