# Launching Along (any branch, texting through Photon)

`launch.sh` is at the top of the repo on every branch. Run it from `~/Desktop/HarnessPlaygroundAlong`
(the shortcut there points to `Along/launch.sh`) or from any branch folder. Same result.

```bash
./launch.sh <branch>               # manager mode: text the Photon number as the manager
./launch.sh <branch> staff         # staff iMessage channel (DMs + group chats)
./launch.sh <branch> playground    # browser playground at http://localhost:5173, no Photon

./launch.sh status                 # what's running, from which folder
./launch.sh logs agent             # also: solver, listener
./launch.sh stop
./launch.sh branches               # every branch and the folder it lives in
```

Example: `./launch.sh reliability-autonomy` (business integrations + reliability work).

## What the script does

1. **Folder.** The git repo is `Along/`. Each branch runs from its own git worktree folder
   (`Along-<branch>`). If the branch has no folder yet, the script creates one.
2. **Keys.** Your keys are kept once in `.along-env/` (private, `chmod 600`):
   - `agent-harness.env` → copied to `<folder>/Agent Harness/.env`
     (Photon manager key + phone, `BUSINESS_ENABLED=true`, web search key, `PORT=3003`)
   - `interaction-interface.env` → copied to `<folder>/Interaction Interface/.env`
     (Photon 2.0 project ID/key and agent number, allowed phone, manager key)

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
   - `interaction-interface.env`: `PHOTON_PROJECT_ID`, `PHOTON_API_KEY`, `PHOTON_AGENT_HANDLE` (Photon 2.0 dashboard),
     `ALLOWED_PHONE_NUMBERS` (same phone), `PHOTON_AGENT_API_KEY` (same secret)
3. Install Ollama and `ollama pull qwen3.5:4b`, and install Python 3.12.
4. `Along/launch.sh reliability-autonomy`
