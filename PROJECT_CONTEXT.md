# Along: project context (snapshot)

**Analysis date:** 2026-12-17. **Written from:** local branch `console` (`d101494`). Remote `aaroosh` (github.com/AarooshB/Along) fetched 2026-12-17. `git ls-remote` matched every remote-tracking ref.

This file describes the state of the whole repository across branches. Design rules for the Platform codebase stay in [CLAUDE.md](CLAUDE.md). Rules for the Agent Harness codebase are in `CLAUDE.md` and `Agent Harness/CLAUDE.md` **on the `aaroosh/reliability-autonomy` branch** (not in this checkout).

Labels: **[verified]** means checked in code or by running it during this analysis. **[per docs]** means stated in a branch's docs and not re-checked.

---

## 1. Overview: two codebases in one repo

Along is a text-message operations assistant for small businesses. The first vertical is a tutoring company. The repo holds **two independent implementations** that share no code, no database and no runtime:

| | **Along Platform** (Rishabh) | **Agent Harness + Interaction Interface** (Aaroosh) |
| --- | --- | --- |
| Where | Repo root on `main`, `milestone-t-tickets` and `console`. Also a frozen copy in the folder `Along Platform/` on Aaroosh's branches | Folders `Agent Harness/` and `Interaction Interface/` on Aaroosh's branches. Not present in this checkout |
| Stack | Node 26, pnpm monorepo, TypeScript 6, Hono, Drizzle, Postgres 16 + RLS (Docker), Inngest, Vitest, Vite/React console | Node ≥20 (tests ran on 26), npm, TypeScript 5.9, Express 5, better-sqlite3, Zod 4, React/Vite playground, Python OR-Tools CP-SAT (FastAPI). The listener uses Node 24 with `spectrum-ts` 12.16.0 and `node:sqlite` |
| LLM | **None.** Rule-based router plus chrono-node | **Local Ollama `qwen3.5:4b`** picks the tools and writes the reply. Code does the work |
| Real channel | **None.** FakeAdapter only (HMAC-signed fake webhook) | **Photon Spectrum iMessage** (real iPhone, DMs and groups) |
| Group chats | No. CLAUDE.md locks "1:1 only" for the MVP | Yes, in staff mode (`MODE=harness`). See §7 |
| Tenancy | Postgres RLS (`FORCE`), composite FKs, `withTenant` | `company_id` column on every table, filtered in SQL. No RLS (SQLite) |
| Audit / durability | `audit_log`, idempotent outbound queue, durable ticket timers (Inngest) | Idempotency receipts, an execution ledger for tool writes, a delivery-receipt store in the listener. No scheduled jobs except memory consolidation |
| Scheduling | Shifts stored. No solver. Applying changes isn't built | CP-SAT solver builds draft schedules from roster, profile and staff texts. Drafts are never published |

Also on the branches: **Router Evals** (`aaroosh/along-evals`, copied into `Router Evals/` on Aaroosh's branches; only the README differs). It is a pnpm benchmark of OpenRouter models (Kimi K2.6, Haiku 5.5, Gemini Flash Lite, GPT-5.4 Nano, Ministral 8B) on 152 labelled staff texts for intent routing. It is standalone.

## 2. Branches

| Branch | Tip | Date | Codebase | Status |
| --- | --- | --- | --- | --- |
| `console` (local only) | `d101494` | 11-21 | Platform M1 + T + **C** (test console) | **Never pushed.** Superset of `milestone-t-tickets` |
| `milestone-t-tickets` (local = remote) | `f53711e` | 11-21 | Platform M1 + T | Pushed. Merged into Aaroosh's lineage as the subtree `Along Platform/` (merge `e963716`) |
| `main` (local) | `12fd4e6` | 11-21 | Platform M1 | Ancestor of `milestone-t-tickets`. **Unrelated history to `aaroosh/main`.** Same name, different content |
| `aaroosh/main` | `e8434cd` | 12-01 | `Interaction Interface/` + `launch.sh` / `LAUNCH.md` / CLAUDE.md only | Does **not** contain the harness, despite docs claiming otherwise (see §6) |
| `aaroosh/reliability-autonomy` | `9a6ae30` | **12-13** | Harness + Interface (+ frozen Platform and Router Evals copies) | **Newest and a superset of all harness branches** [verified] |
| `aaroosh/business_integrations` | `0545f09` | 12-01 | Harness | Contained in reliability-autonomy, apart from a cherry-picked duplicate and a launch.sh commit |
| `aaroosh/harness-draft2` | `3114821` | 12-01 | Harness | Older. Only a launch.sh commit not in RA |
| `aaroosh/rawharness` | `5596b80` | 12-01 | Harness | Older. Same |
| `aaroosh/agenttest1` | `21a762b` | 12-01 | Harness | Older. Same |
| `aaroosh/imessage-channel` | `90bc524` | 12-01 | Harness | Older. Same |
| `aaroosh/rawharness-scheduling-long-context` | `1291cb0` | 12-01 | Harness | Older. Its `25f9880` is merged into RA |
| `aaroosh/along-evals` | `73a1551` | 11-21 | Router Evals | Standalone history. Copied into RA's `Router Evals/` (only README rewritten) |
| `aaroosh/codex/interaction-interface` | `f27787e` | 11-21 | Interface prototype | Merged (PR #1) |

Harness lineage, oldest to newest (each tip's parent is an ancestor of the next; verified with `merge-base`): `rawharness-scheduling-long-context → imessage-channel → agenttest1 → rawharness → harness-draft2 → business_integrations → reliability-autonomy`. Each older tip has only one extra commit ("Add launch.sh and a repo guide…"), applied separately to every branch on 12-01.

Authors since 2026-11-19: Aaroosh 56 commits, Rishabh 39. No other contributors.

## 3. What changed since Rishabh's last commit (2026-11-21, `d101494`)

All by Aaroosh, all on the harness lineage:

- **11-21 → 11-22:** Agent Harness added (multi-company context, CP-SAT scheduler, schedule intake). Then the **iMessage staff channel**: phone identity, availability texts, schedules from texts, a two-phone iMessage studio. Then **long-term memory** (transcript → consolidated facts → digests) with group chat keeping tasks current. Platform and Router Evals were merged in as folders.
- **11-22 → 11-23:** **Photon manager API** (`agenttest1`): one manager's iPhone thread is bound to the harness. Then the Crunch Tutor demo company, and `harness-draft2` (natural manager texting).
- **11-26:** web search, research, fetch, calculator and date tools (`harness-draft2`).
- **11-27:** **business integrations** (`business_integrations`): documents, files, spreadsheets, mock email and a restricted browser behind an approval-gated, permission-checked, idempotent tool pipeline. Off unless `BUSINESS_ENABLED=true`.
- **11-28:** **reliability-autonomy**: data-aware tool-selection probes, reconciliation of uncertain writes, per-turn usage accounting, held-out live suite. Docs claim 39/40 against a 20/40 baseline [per docs].
- **12-01:** created files sent to the iPhone as Photon attachments. `launch.sh` and `LAUNCH.md` added to every branch. `aaroosh/main` rebuilt as an Interface-only hub.
- **12-13 (latest, `518d542` + `9a6ae30`):** live-tested manager fixes (≈49 files, +8.9k lines, mostly bench transcripts). Long-conversation context management: last 8 turns verbatim, old tool output masked, code-written "Earlier in this conversation" note, 240 stored messages. CLAUDE.md note "merged into main".

**Platform since 11-21: no changes.** The `Along Platform/` copy on Aaroosh's branches is identical to `milestone-t-tickets` apart from a README rewrite (`664635f`). It lacks Milestone C.

## 4. Current functionality and test status

### Tests run during this analysis

| Suite | Where | Result |
| --- | --- | --- |
| Platform `pnpm test` | `console` worktree, Docker Postgres | **272 / 272 passed** (27 files) |
| Platform `pnpm typecheck`, `pnpm lint` | `console` | clean |
| Platform `pnpm scenarios` | `along_scenarios` DB | **25 / 25 passed** (24 repo + 1 local) |
| Platform `pnpm e2e` (Playwright) | — | not run (docs report 5/5) |
| Harness `npm test` (Vitest) | temp detached worktree of RA `9a6ae30`, Node 26 | **731 / 731 passed** (34 files) |
| Harness `npm run typecheck` | same | clean |
| Solver `pytest scheduling/tests` | Python **3.13** venv (docs ask for 3.12) | **44 / 44 passed** |
| Interface `npm test` | same worktree, Node 26 (docs ask for 24) | **32 / 32 passed**, typecheck clean |
| Live Ollama, Photon or iPhone runs | — | **not run.** They need Aaroosh's keys and phone. Live numbers (39/40, 44/44 business suite) are [per docs] |

The temp worktree was removed afterwards. Harness tests are hermetic: no `.env`, mock LLM, fixture web.

### Platform (`console`): functional, by tests

M1 pipeline (gateway → identity → consent → fast path → rule router → intents → guard → outbound). M1 intents: late, call-out, time off, escalation. Milestone T tickets (capture, duplicates, replies, reminders, digests, ping cap, quiet hours, escalation, Inngest timers). Milestone C console (Live, Scenarios, Import, Data). See CLAUDE.md §0, §0T and §0C.

**Missing:** LLM router and agent, any real channel adapter, coverage search, applying approved changes to shifts, a solver, onboarding, availability collection, the schedule link page, rate limits. Known misroutes are listed in `docs/console-status.md` ("car broke down" becomes an equipment ticket; friendly acks escalate; Spanglish dates; two intents in one text).

### Agent Harness (RA): functional, by tests; live behaviour per docs

- **Playground** (`npm run dev` / `dev:imessage`): chat as a testing identity, Schedule Planner, iMessage studio (two phones, DM + group), inspector panels.
- **Staff iMessage channel** (`POST /api/channels/imessage/inbound`, listener `MODE=harness`): phone → actor, staff-text capture for scheduling, tickets, questions. Group chats use the wake word "along" or problem/done hints.
- **Manager channel** (`npm run start:manager` / `start:crunch`, listener `MODE=manager`): one manager, one bound iPhone thread. Code routes answer first (`manager/routes.ts`, 15 ordered routes), then the model loop. Tasks and drafts apply at once; profile edits need `CONFIRM`; external sends need `APPROVE`.
- **Scheduling:** intake rules (+ an optional model step) → validated constraints → CP-SAT → saved draft. There is no publish step and no authoritative shift store.
- **Memory:** transcript (`channel_messages`), consolidated facts (`memory_records`), daily digests, audience privacy (`canSee`).
- **Optional tools:** web research/search/fetch, calculator, date_time. Business tools (docs, sheets, mock email, browser) behind `BUSINESS_ENABLED`.
- **Not built:** time-off/coverage request state machines, late alerts, consent/STOP/HELP handling, quiet hours, proactive (system-initiated) outbound, durable timers, Postgres/RLS, audit log in the Platform sense. Docs `progress.md` list "publish approved draft into an authoritative shift store" as the next boundary.

## 5. Key files

### Platform (this checkout)

See CLAUDE.md §0 "Layout". The most relevant for messaging:

- `packages/channels/src/types.ts`: `InboundMessage {provider, providerMessageId, from, to, text, media, replyToProviderMessageId}`, `ChannelAdapter`. There is no group/space id.
- `packages/core/src/pipeline/` (`gateway`, `processor.ts`), `outbound.ts`, `guard.ts`, `fast-path.ts`, `router.ts`.
- `packages/db/src/schema.ts`: `channel_lines` (number per tenant), `conversations` (per user + line), `messages` (provider id unique, `reply_to_provider_message_id`), `pending_prompts`, `outbound_messages`, `audit_log`.
- `packages/devkit`, `apps/console`: SimEngine, scenarios, import/replay.

### Agent Harness (`aaroosh/reliability-autonomy`, under `Agent Harness/server/src/`)

| Area | Files |
| --- | --- |
| Composition | `bootstrap.ts` (runtime, `managerOnly`, `IMESSAGE_CONTACTS` overrides), `app.ts` (playground + channel API), `config.ts` |
| Agent loop | `harness/agent.ts` (`AgentHarness.handleMessage`), `toolRegistry.ts`, `permissions.ts`, `toolSelection.ts`, `contextBudget.ts`, `executionLedger.ts`, `replyGuard.ts`, `citationGuard.ts`, `approvalCommands.ts` |
| LLM | `llm/ollamaClient.ts`, `llm/mockLlmClient.ts` |
| Channels | `channels/imessageGateway.ts`, `phone.ts`, `staffTexts.ts`, `classifyStaffText.ts` |
| Manager API | `manager/app.ts`, `routes.ts`, `actions.ts`, `store.ts` (thread binding, receipts, proposals), `reads.ts`, `taskCapture.ts`, `teamSchedule.ts`, `voice.ts` |
| Memory | `memory/transcript.ts`, `visibility.ts`, `consolidate.ts`, `extract.ts`, `recall.ts`, `store.ts`, `index.ts` (`LongTermMemory`, `ASSISTANT_NAME = "Along"`) |
| Context | `context/contextBuilder.ts` (system prompt, group-chat instructions, recent messages) |
| Storage | `local/db.ts` (SQLite schema), `localDirectory.ts` (`resolvePhone`), `sqliteSessionStore.ts`, `sqliteTicketService.ts` |
| Scheduling | `scheduling/intake/*`, `local/scheduler/*`, `adapters/scheduling`, Python `scheduling/scheduler/*` |
| Contracts | `contracts/index.ts` (`Actor`, `Role = manager \| employee`, `IdentityService`, `ServiceContext`) |

### Interaction Interface (`Interaction Interface/src/`)

`photon.ts` (Spectrum connect, DM/group, sender allowlist, send/sendFile), `engine.ts` (per-conversation serial queue, mode dispatch), `harness.ts` (HTTP relay, attachments), `store.ts` (receipts + 16-message history), `config.ts` (`MODE=echo|ai|harness|manager`).

### Ops

`launch.sh` / `LAUNCH.md` (all Aaroosh branches) assume Aaroosh's Mac layout `~/Desktop/HarnessPlaygroundAlong/` with worktrees and `.along-env/` keys. Not usable as-is on this machine.

## 6. Known issues, risks and inconsistencies

1. **"Merged into main" isn't on GitHub.** RA's CLAUDE.md (12-13) says `reliability-autonomy` was merged into `main`. `aaroosh/main` is `e8434cd` (12-01) and holds only the Interface. The merge is local to Aaroosh's machine or never happened.
2. **`console` (Milestone C) is unpushed.** It exists only on this laptop.
3. **Two branches named `main`.** Local `main` (Platform M1) and `aaroosh/main` (Interface hub) share no history. Pushing local `main` would conflict.
4. **The `Along Platform/` copy is stale** (no Milestone C). Any merge of `console` into Aaroosh's layout must target the subfolder (subtree), not the repo root.
5. **Design drift between CLAUDE.md (Platform) and what's built in the Harness:**
   - Models: OpenRouter Kimi/Router-Evals on the Platform side, local Qwen 4B in the Harness.
   - Solver: CP-SAT is "Phase 2" in the Platform design, but already built in the Harness.
   - Group chats: "1:1 only" on the Platform side, supported in the Harness.
   - Storage: Supabase/Postgres+RLS on the Platform side, SQLite in the Harness.
   - Consent/STOP/HELP and quiet hours: required by the Platform design, absent in the Harness.
6. **Runtime version spread:**
   - Platform needs Node 26.
   - The Interface declares `>=24.15 <25` (its tests pass on 26).
   - The Harness declares `>=20`.
   - The solver docs say Python 3.12 (3.13 works).
7. **Harness production gaps:**
   - Playground identity is chosen by the caller (`x-user-id`).
   - The channel key (`CHANNEL_API_KEY`) is optional.
   - The manager API supports one manager per process and one thread per DB.
   - The listener allowlist is static (`ALLOWED_PHONE_NUMBERS`).
   - There is no outbound queue for system-initiated messages; replies are only ever answers to an inbound text.
8. **Platform router quality issues** are listed in `docs/console-status.md`.

## 7. Infrastructure relevant to multi-user group chats and bot-to-bot messaging (future)

**Nothing in either codebase models per-user bots, bot identities or bot-to-bot messaging today.** Both assume one assistant per business ("Along") talking to humans. What exists and could be reused:

### Agent Harness / Interface (RA): has real iMessage groups

- **Group transport:**
  - `photon.ts` `normalizePhotonMessage` passes `space.type === "group"` when `allowGroups`. That is only in `MODE=harness`; manager mode drops groups in `engine.ts`.
  - `conversationId` = Photon space id. `space.send` / `sendFile` reply into the same space.
  - Inbound only. Photon's `direction: "outbound"` messages, i.e. the line's own, are filtered out.
- **Sender gate:**
  - Every sender must be in `ALLOWED_PHONE_NUMBERS` (listener) **and** resolve through `phone_contacts` / `IMESSAGE_CONTACTS` (harness).
  - Unknown group senders are ignored silently (`route: "unknown_sender"`).
  - Another bot's Photon line would therefore be dropped unless it is registered as a contact.
- **Addressing / turn-taking:**
  - `ImessageGateway` uses a wake-word regex (`IMESSAGE_WAKE_WORD`, default "along") and `GROUP_TASK_HINT` for unaddressed problem/done reports.
  - Everything else is `group_observed` (stored, no reply). This is the hook for "which bot should answer".
- **Concurrency:** the listener serializes turns per `(provider, conversationId)` (`engine.ts` `pending` map). The harness's manager API rejects concurrent turns with 409 `busy`.
- **Context:**
  - Short-term LLM history is keyed `(company, user, "imessage:<conversationId>")`, so it is **per sender even inside a group**.
  - The shared group context comes from the transcript: the last 30 messages from everyone (`memory/recall.ts` `recentMessages: 30`), via `contextBuilder.ts` + `memory/recall.ts`. The group prompt says "your reply goes to everyone".
- **Memory privacy:** audiences `company` (group), `managers`, `person:<id>`, enforced by `canSee()`. A group fact is visible to the whole company. The audience model is per company, not per group membership.
- **Idempotency:**
  - Listener: `inbound_receipts` (provider, conversation, message).
  - Harness: `processed_messages`, `staff_texts` and `channel_messages` are unique per message id.
  - Manager: `photon_manager_turns`.
- **Identity:**
  - `Actor {userId, companyId, role: manager|employee, displayName, employeeId}`. There is no `bot` role and no "owner of a bot" relation.
  - One phone maps to exactly one actor (`phone_contacts.phone` PK).
  - The assistant is a constant name (`ASSISTANT_NAME`) with `sender_kind = 'assistant'` in the transcript.
- **Testing:** the playground iMessage studio already simulates two phones in a shared group chat (`/api/playground/imessage`). The harness has a mock LLM client for hermetic tests.

### Platform (`console`): stronger plumbing, no group model

- `ChannelAdapter` / `AdapterRegistry`: a clean seam for a Photon adapter. Today `InboundMessage` has `from`/`to` only and would need a space/group id.
- `channel_lines`: a number per tenant. This could represent each bot's line.
- `messages`: global dedupe on `(provider, provider_message_id)`, plus `reply_to_provider_message_id`.
- `conversations` is per user + line and would need a group form.
- `outbound_messages`: an idempotent, guarded queue that supports system-initiated sends. That is useful for bot-initiated messages.
- `pending_prompts`: working memory for "who is this reply for". It could be extended to group-addressed prompts.
- `audit_log`, RLS and the `system` actor give a good fit for recording bot-to-bot actions.
- Ticket durable timers (`TicketScheduler`, Inngest) are a pattern for waits and timeouts between bots.
- Devkit `SimEngine`, scenarios and the console give multi-phone simulation against FakeAdapter. They are 1:1 only today.

### Built on `multi-bot-group-chat` (Phase 1, 2026-12-17)

Decided with the owner: one Photon line with personas; one personal assistant per person; assistants
share availability freely but commit a person only on their YES, and a manager approves; the first
flow is shift coverage. Implemented in the Agent Harness (`server/src/bots/`, see
`Agent Harness/docs/group-bots.md`) and the listener (multi-part replies). It is synchronous: lines
are sent only in reply to a group text. Live Photon group delivery is **not yet verified** (Phase 0).
Deviations from the plan: assistant personas are identified by transcript `senderName` (no
`bot_owner_employee_id` column), and the listener has no `outbound_parts` table (one receipt per
reply; harness mode never resends).

### Open design points (from the analysis; some now decided above)

- One Photon line per user-bot, or one shared line with personas?
- Can Photon put several of our own lines in one iMessage group?
- How do bots tell each other apart from humans? (A sender registry; loop prevention.)
- Per-group membership privacy, which neither codebase has.
- Which codebase hosts it (see the recommendation in the final report; **not decided**).

## 8. Open questions

1. Did Aaroosh merge `reliability-autonomy` into `main` locally? Should it be pushed?
2. Which codebase is the product going forward: the Harness (SQLite/Ollama/Photon), the Platform (Postgres/Inngest/RLS), or a port of one into the other? CLAUDE.md §3/§8/§14 and the Harness docs currently disagree.
3. Should `console` be pushed, and should `Along Platform/` on Aaroosh's branches be refreshed?
4. Is a local 4B model on a Mac the intended pilot runtime, or a dev stand-in for hosted models (Router Evals / OpenRouter)?
5. For multi-bot groups: one Photon project or line per bot? Photon limits (new-conversation caps, group membership of business lines)?
6. Do consent (STOP/HELP), quiet hours and 10DLC rules apply to group chats in the Harness path?
