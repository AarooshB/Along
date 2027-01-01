# Along: read this first

Along is an agent harness for small businesses. Staff can text it through Photon iMessage, Telegram or WhatsApp.
Managers can also use the browser workspace to check work, read files and review proposed changes. Code handles
permissions, calculations and execution. A local Qwen model or configured Claude model handles open-ended requests.
See [README.md](README.md).

## The owner's rules (always)

1. **"Test it" means test it on Photon.** Run the automated tests, then launch the branch with
   `./launch.sh <branch>`, then give the owner the exact texts to send from their iPhone. Read the logs
   (`./launch.sh logs agent`) when they report back. Playground-only testing doesn't count.
2. **You launch things. The owner doesn't.** Use `./launch.sh`. Don't ask them to copy `.env` files,
   start terminals or install things.
3. **Keep it short and plain.** One clear path, not a list of options. Say what you did and what to text.
4. **Don't lose the thread.** At the start of a chat, run `./launch.sh status` and
   `git log --oneline -5` in the branch folder you're working on. Before you finish, record what changed
   in this file's *Current state* section on that branch if it affects how things run.

## Where things are on the owner's Mac

```
~/Desktop/HarnessPlaygroundAlong/
├── Along/                          main git checkout (branch harness-draft2)
├── Along-Business-Integrations/    worktree: reliability-autonomy
├── Along-full-optimization/        worktree: full-optimization
├── Along-whatsapp/                 worktree: multi-channel (existing Photon and Telegram pilot)
├── Along-main/                     worktree: main (local integration)
├── Along-AgentTest1/               worktree: agenttest1
├── Along-Scheduling-Long-Context/  worktree: rawharness-scheduling-long-context
├── Along-<branch>/                 created by ./launch.sh for any other branch
├── .along-env/                     the owner's keys (Photon, manager phone, web search). Never print them.
├── .along-run/                     pids and logs of the running launch
├── launch.sh → Along/launch.sh     shortcut
└── server/ web/ docs/ …            OLD standalone copy with no Photon. Don't use it.
```

Each branch has its own folder (a git worktree). **Edit and commit in the folder for the branch you mean.**
`./launch.sh branches` shows which folder holds which branch.

## Branches (oldest → newest; each builds on the one before)

| Branch | What it adds |
| --- | --- |
| `rawharness-scheduling-long-context` | Early Agent Harness snapshot, long staff threads through scheduling intake (not on GitHub) |
| `imessage-channel` | Staff iMessage channel: phone identity, availability texts, schedule from texts, iMessage studio |
| `agenttest1` | Photon **manager** API: one manager texts the assistant (Crunch Tutor demo) |
| `rawharness` | Manager conversation code organized and documented |
| `harness-draft2` | Natural manager texting, web research and utility tools |
| `business_integrations` | Documents, files, spreadsheets, mock email, restricted browser, approval-gated pipeline |
| `reliability-autonomy` | Reliability and autonomy work (39/40 held-out), files sent to the iPhone as attachments |
| `full-optimization` | Understands each text before acting, questions and answers between people, access levels, better memory |
| `haiku` | Runs on Claude Haiku 5.5 (or the local model), plus fixes from two realistic weeks of texts |
| `multi-channel` | Telegram, WhatsApp through GREEN-API and iMessage, messages sent first, timed reminders |
| `main` | Current integration of the multichannel pilot, work checks and alerts, sourced file answers, private approvals and the browser workspace |

Other GitHub branches (`along-evals`, `milestone-t-tickets`, `codex/interaction-interface`) are separate
experiments: Router Evals and Along Platform work. Leave them alone unless asked.

When you fix something on one branch and newer branches have the same code, port the fix forward
(cherry-pick) and say which branches got it.

## Running (details: [LAUNCH.md](LAUNCH.md))

```bash
cd ~/Desktop/HarnessPlaygroundAlong
./launch.sh reliability-autonomy          # manager mode: text the Photon number
./launch.sh <branch> staff                # staff DMs + group chats
./launch.sh <branch> paired               # Photon staff and Telegram together
./launch.sh <branch> playground           # browser only, http://localhost:5173
./launch.sh status | logs agent | stop | branches
```

Never POST test messages to the manager API (`/api/manager/messages`). The first conversation it receives
becomes the only allowed thread, which locks out the owner's iPhone. To reset it, stop and delete
`Agent Harness/.data/crunch-tutor.db`.

## Code rules

Each project has its own guide. Follow it when you edit:
- [Agent Harness/CLAUDE.md](Agent%20Harness/CLAUDE.md): tenant isolation, permissions at execution,
  no invented facts, solver-only schedules, replay every live failure as a test.
- `Interaction Interface/`: Node 24. Run tests with `npx -y -p node@24 npm test`.
- Offline verification: run `./tests/check.sh` from the repository root after installing the harness, solver and listener dependencies. It uses an isolated temporary workspace and ignores live configuration.

## Current state

- 2027-01-01. This release adds [private completion and overdue alerts](Agent%20Harness/docs/task-alerts.md), grounded staff reads and separate updates to two numbered tasks, date-checked schedule drafts, [sourced file conversations and reviewed appends](Agent%20Harness/docs/business-integrations.md), and streamed progress in the browser workspace.
- Planned local cutover after the merge is `./Along-whatsapp/launch.sh pilot-20270101 paired` from `~/Desktop/HarnessPlaygroundAlong`. Prepare `pilot-20270101` in the existing `Along-whatsapp` worktree first. That checkout holds the pilot's Photon and Telegram databases. The launcher creates a separate worktree for a branch it cannot find in an existing one. Check `status` and both listener logs after startup, then verify with the authorized testers.
- 2027-01-01. `./launch.sh <branch> paired` runs Photon staff and Telegram together. Each keeps its
  configured identities and database, and both use the same local scheduling solver. Use
  `./launch.sh logs telegram-listener` for the Telegram connection. See [Launching Along](LAUNCH.md).
- 2026-12-31. Local `main` in `Along-main` supports opt-in [private briefings and task reminders](Agent%20Harness/docs/telegram.md#private-checks-and-uploads) and [file questions and approvals](Agent%20Harness/docs/business-integrations.md#reading-a-file). Manager uploads in the playground and Telegram need business mode and a business API token. Printed English scans use local Tesseract and Poppler. A clear invoice can suggest a reminder. It requires a separate DM to schedule. No payments are made.
- Verification used a temporary playground in Chrome, PDF and image fixtures, the local model and simulated messaging transports. Live services remain in `Along-whatsapp` with their existing databases. No push or live cutover was performed.
- 2026-12-31. Local `main` includes `multi-channel` through `1fe92c2`. Fixes cover Telegram profiles and replies, busy message retries, reminder times, bookings, swap requests, task visibility and deadlines. Exact business questions can use saved profile facts directly. Numbered message search and large staff histories are faster.
- Verification used isolated databases, simulated messaging providers, the local solver and Ollama. The existing Photon and Telegram processes continued on `Along-whatsapp`. Each checkout has its own data. Starting a different checkout stops the running services and does not transfer their databases.

In Crunch Tutor Telegram staff groups the linked manager sends /setup@A1ong_bot once to enable staff actions and shared group history, or /disconnect@A1ong_bot to revoke. Use /remind@A1ong_bot us in 5 minutes to check in with privacy enabled. Disable Group Privacy in BotFather and re-add the bot for ordinary requests.

- 2026-12-01: `reliability-autonomy` sends created documents and spreadsheets to the iPhone as Photon
  attachments, and "send it here" re-sends the latest file. `./launch.sh` and these docs were added to
  every branch.
- 2026-12-13: local live testing. `npx tsx scripts/live-manager.ts bench/live-manager/conversations.json`
  (in `Agent Harness/`) texts the real model through the manager app on a throwaway database. It never
  touches the iPhone thread. See `Agent Harness/bench/live-manager/README.md`. Run it before handing the owner texts.
  Fixed from that run, each with a regression test: quoted texts, leaked guard text, follow-up due dates
  ("for next week"), tasks for teammates ("Jamie needs to…", "have jordan…"), "jot down", "did I … yet?",
  "never mind …", made-up task titles, someone's tasks/shifts ("what does jamie have", "when is maya working"),
  "who can tutor science", one day's hours, team texts with days off, sheet row follow-ups, email with no
  address, "send it" → approval, bare APPROVE/CANCEL, "try again" resends a file, phone/address changes
  (CONFIRM), "what can you do", holidays and "weeks until", web for exam dates/books, receipts without ids,
  and an unparseable tool call no longer fails the turn.
- 2026-12-13: `reliability-autonomy` merged into `main`. Keep working on `reliability-autonomy` (its folder is
  `Along-Business-Integrations/`) and merge again when the owner asks.
- 2026-12-13: long conversations. The model now sees the last 8 turns word for word, old tool output as a
  placeholder, and older turns folded into a short "Earlier in this conversation" note written by code (not the
  model). 240 messages are stored. See `Agent Harness/docs/manager-conversation.md` → *Long conversations*.
  Also: "how much is unpaid?" filters the Paid column in code, and "what was the first thing I asked you today?"
  is answered from the transcript. Test it with `bench/live-manager/long.json`.
- 2026-12-19: multi-number texting. Several people text one Photon number in **staff mode**
  (`./launch.sh reliability-autonomy staff`); each is identified by their phone (`IMESSAGE_CONTACTS`), gets
  their persona's permissions, and keeps a separate memory. Files a **manager** asks for now come back as
  attachments over the channel (a manager may use business tools over iMessage; staff may not). `launch.sh`
  staff mode derives the listener allow-list from `IMESSAGE_CONTACTS` and forwards `BUSINESS_API_TOKEN`.
  Verify off Photon with `npx tsx scripts/live-channel.ts bench/live-channel/conversations.json` (needs Ollama).
  Design/plan under `Agent Harness/docs/superpowers/`. Switched on Photon in staff mode (manager mode is off);
  the launch.sh change was ported to `Along/launch.sh`.
- 2026-12-19: relay between people. The `message_person` tool lets anyone ask the assistant to pass a message
  to anyone else in the company ("ask the manager if I can take Friday off", "tell Maya yes") — delivered into
  the recipient's own thread via `imessage(app).space.create(phone)`, naming the sender; both directions.
  Relaying is open to all; only *changing* company data stays manager-only. Code: `tools/messagePersonTool.ts`,
  `IdentityService.phoneFor`, `channels/relays.ts` → `ImessageOutcome.outbound`, and the listener's
  `sendTo`/`HarnessReply.outbound`. A relay request routes to the agent even when it reads as availability.
  Design/plan under `Agent Harness/docs/superpowers/` (`*-manager-staff-relay*`). Verify off Photon with
  `scripts/live-channel.ts`. Limit: no cross-turn relay rate-limit; recipient-side recall of a relayed message
  isn't stored.
- 2026-12-19: relay delivery mode. Photon's Free plan can't initiate messages (sends fail
  "Target not allowed for this project"), so the default is **`IMESSAGE_RELAY=pending`**: a relay is held in
  `pending_relays` and delivered on the recipient's **next** text (inside their own thread, which Photon
  allows). The instant/proactive path (Option A) is built and tested — set **`IMESSAGE_RELAY=instant`** in
  `.along-env/agent-harness.env` once the Photon plan allows agent-initiated sends.
  **TODO (owner, after paying for Photon): upgrade the plan, then set `IMESSAGE_RELAY=instant` for instant relay.**
- 2026-12-27: `full-optimization` (from `main`). In **staff mode** every direct text is read by the model into a small form, checked
  against the sender's words, then acted on by code. See `Agent Harness/docs/understanding.md`. Adds tracked questions between
  people (a manager's yes books the day off), access levels (staff < lead < manager < owner), "tell everyone", schedule and task
  questions answered from the data, `APPROVE` in a manager's own chat, and ranked, typo-tolerant memory search. Run
  `./launch.sh full-optimization staff`. Check it off Photon with `scripts/live-channel.ts` and the `bench/live-channel/people*.json`
  scripts (needs Ollama and the solver). Not yet tested on Photon.
- 2026-12-27: `haiku` (from `full-optimization`). `LLM_PROVIDER=anthropic` in `.along-env/agent-harness.env` runs every model call on Claude
  Haiku 5.5 (`server/src/llm/anthropicClient.ts`, picked in `createLLM.ts`); `ollama` goes back to the local model. There is no automatic
  fallback. Texts then go to Anthropic. The live scripts and `scripts/eval-understanding.ts` print what they spent. New behaviour, all in code with tests in
  `server/tests/u-week-at-work.test.ts`: a manager can take back or change an answer (the day off is unbooked), staff can ask to hand a task
  over (a yes moves it), "when can Maya work" and "who's off Friday", only the message itself is passed on, and the assistant knows
  what it just delivered. Known gaps: no hand edits to a schedule ("swap Maya and Lucas"), and a "from now on" availability text is
  only read for 28 days. Try `bench/live-channel/week.json` and `week-2.json` and read the transcripts: they have few automatic checks.
- 2026-12-28: `whatsapp` (from `haiku`). `./launch.sh multi-channel whatsapp` runs the staff channel over WhatsApp with GREEN-API (polling, no
  webhook). Settings and the three testers' numbers are in `.along-env/whatsapp.env`, read on every launch. It has its own database
  (`server/data/whatsapp.db`). Messages between people arrive right away and one-time reminders go out on their own; Photon keeps
  its old behaviour. Setup, limits and the live checklist: `Agent Harness/docs/whatsapp.md`. The launch.sh change is ported to `Along/launch.sh`.
  Tested with a pretend GREEN-API only. **Send no live WhatsApp message until the owner says testing may start.**
- 2026-12-30: On `multi-channel`, use this checkout's launcher. `./Along-whatsapp/launch.sh multi-channel staff` runs the existing Photon staff line. Its default reply-only mode holds messages until a DM. `./Along-whatsapp/launch.sh multi-channel telegram` supports new outbound messages, group topics and recurring reminders after bot setup. The owner chose shared staff-group recall by DM, set locally with `TELEGRAM_GROUP_MEMORY=company`. See [Telegram setup](Agent%20Harness/docs/telegram.md), [pilot tests and research](Agent%20Harness/docs/agent-reliability.md), the Willow service demo and the staff booking guide. Only staff contact Along. Do not send live WhatsApp tests.
