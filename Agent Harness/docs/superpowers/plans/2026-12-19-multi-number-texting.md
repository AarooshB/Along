# Multi-number texting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let several mapped people text one Photon number, each identified by their own phone with their persona's permissions, with memory retained across conversations and created files sent back as attachments — proven off Photon, then run on Photon.

**Architecture:** Reuse the existing staff/`harness` channel path (sender-phone → `Actor`, permissions at execution, audience-filtered long-term memory). The only new code closes the file-attachment gap: the channel inbound response surfaces the turn's created artifacts; a new channel-key-guarded, sender-scoped download endpoint serves their bytes; the Photon listener downloads and sends them in `harness` mode. Config maps the two real numbers to personas.

**Tech Stack:** TypeScript, Express 5, Zod 4, better-sqlite3, Vitest (harness, mock LLM); the Interaction Interface runs on Node 24 with its own Vitest suite; Photon via `spectrum-ts`.

**Spec:** `Agent Harness/docs/superpowers/specs/2026-12-19-multi-number-texting-design.md`

## Global Constraints

- One Photon **agent** number serves everyone; each person uses their own phone. No per-person agent number.
- Identity/`companyId` come only from the trusted `Actor` resolved from the sender phone; tools never take tenant args.
- Artifact download must be **tenant-safe**: a guessed cross-company artifact id must fail (404), and the channel `CHANNEL_API_KEY` bearer is required.
- Artifact read permission is manager-only (`canReadArtifacts` → `actor.role === "manager"` + registry allow). Do not loosen it.
- Tests never read `.env`, never call real providers/Photon, and never POST to the manager API or touch the live manager DB.
- Interaction Interface code and tests require Node 24 (`npx -y -p node@24 npm test` there).
- Keep routing in code, not prompts. Code (not the model) decides identity, permissions, and schedules.
- Demo company is **crunch-tutor**: `+15109631068 → crunch-manager` (manager), `+15104613107 → crunch-employee` (employee).

## Review Focus

- **Employee asks to create/receive a business file** → denied at execution (manager-only); no attachment is surfaced. → Task 1.
- **Download request for an artifact id of another company** (guessed/stale id, or right id wrong sender) → 404, no bytes. → Task 2.
- **Photon redelivers the same channel `messageId`** → the turn is not re-run and the file is not sent twice. → Task 1 (harness replay) + Task 3 (listener `recordInbound` dedupe).
- **Person B tries to recall person A's private fact** over the channel → `search_memory` returns nothing of A's; A's manager can see it. → Task 4.
- **Unknown / unmapped sender texts the number** → DM gets the polite refusal, group stays silent; nothing is stored. → Task 1.

---

### Task 1: Channel inbound response surfaces the turn's attachments

**Files:**
- Create: `server/src/business/attachments.ts` (shared `turnAttachments`)
- Modify: `server/src/manager/app.ts:242-250` (import shared `turnAttachments`, delete the local copy)
- Modify: `server/src/channels/imessageGateway.ts` (add `attachments` to `ImessageOutcome`; populate from the agent turn)
- Test: `server/tests/i-imessage-channel.test.ts`

**Interfaces:**
- Produces: `type Attachment = { id: string; name: string; mimeType: string }` and
  `turnAttachments(result: AgentTurnResult): Attachment[]` in `server/src/business/attachments.ts`
  (same logic as today's `manager/app.ts`: dedupe by id over `result.toolResults` where
  `call.ok && call.resultKind === "artifact" && call.status !== "failed"`, parsed by `artifactRefSchema`).
- Produces: `ImessageOutcome.attachments?: Attachment[]` — present (possibly `[]`) whenever `turn` is present.
- Consumes: `AgentTurnResult` (`harness/types`), `artifactRefSchema` (`business/workspace`).

- [ ] **Step 1: Write the failing tests** in `i-imessage-channel.test.ts`, describe block "I channel attachments":
  - `it("surfaces a document a manager created in a channel turn as an attachment")`: build a runtime whose mock LLM calls the document tool (follow the business-tool mock pattern in `server/tests` for a tool with `resultKind: "artifact"`); POST `text(PHONES_CRUNCH.manager, "make a PDF of my open tasks")` through the gateway; assert `outcome.route === "agent"` and `outcome.attachments` has one entry with a truthy `id`, `name`, and a `mimeType` containing `/`.
  - `it("returns no attachments for a plain text turn")`: a question turn → `outcome.attachments` is `undefined` or `[]`.
  - `it("surfaces no attachment when an employee asks for a file")`: same document request as `crunch-employee`; assert no artifact in `outcome.attachments` (the business write is denied at execution).
  - `it("does not re-run or re-attach on redelivery of the same messageId")`: POST the create request twice with the same `messageId`; assert the artifact tool ran once (spy/among `turn.toolResults`) and the second response carries the same single attachment (replayed, not regenerated).
  - `it("ignores an unmapped sender")`: `text("+19995550000", "make a PDF")` → `route === "unknown_sender"`, `attachments` empty, DM reply is `UNKNOWN_SENDER_REPLY`.
  - Add `PHONES_CRUNCH = { manager: "+13105550401", employee: "+13105550403" }` (seeded crunch-tutor contacts).
- [ ] **Step 2: Run to verify they fail** — Run: `npm test -- i-imessage-channel` · Expected: FAIL (`attachments` undefined / property missing).
- [ ] **Step 3: Implement.** Create `business/attachments.ts` with `Attachment` + `turnAttachments`; repoint `manager/app.ts` to it (keep `ManagerAttachment` as `= Attachment`). In `imessageGateway.ts`, add `attachments?: Attachment[]` to `ImessageOutcome`, and in `route()` set `attachments: turnAttachments(turn)` on every branch that returns a `turn`.
- [ ] **Step 4: Run to verify they pass** — Run: `npm test -- i-imessage-channel` · Expected: PASS.
- [ ] **Step 5: Run `npm run typecheck`** · Expected: clean.
- [ ] **Step 6: Commit** — `feat(channel): surface created files as attachments on the iMessage response`.

---

### Task 2: Sender-scoped channel artifact download endpoint

**Files:**
- Modify: `server/src/app.ts` (near the existing `/api/channels/imessage/inbound` route, ~line 345)
- Test: `server/tests/i-imessage-channel.test.ts`

**Interfaces:**
- Produces: `GET /api/channels/imessage/artifacts/:id?sender=<E.164>` — requires `Authorization: Bearer <CHANNEL_API_KEY>` when a key is configured (reuse `bearerMatches`); resolves the sender with `rt.identities.resolvePhone(sender)`; returns 401 on bad key, 403 on unknown sender or when `canReadArtifacts(rt, actor, "imessage", "file_read")` is false, else `sendArtifact(res, rt.business.workspace, actor, id)`.
- Consumes: `canReadArtifacts`, `sendArtifact` (`adapters/http/businessArtifacts`), `rt.business.workspace`.

- [ ] **Step 1: Write the failing tests** (HTTP, via `createApp` + `applyContactOverrides`, same style as existing channel HTTP tests), describe "I channel artifact download":
  - manager creates a file through `POST /api/channels/imessage/inbound`, take the returned `attachments[0].id`; `GET /api/channels/imessage/artifacts/:id?sender=<manager phone>` with the channel key → 200, `content-disposition` attachment, non-empty body.
  - same id with `sender=<a different company's phone>` → 404 (tenant-scoped `workspace.read` throws `not_found`).
  - unknown `sender=+19995550000` → 403.
  - missing/wrong bearer when a key is set → 401.
  - a well-formed but nonexistent id → 404.
- [ ] **Step 2: Run to verify they fail** — Run: `npm test -- i-imessage-channel` · Expected: FAIL (404 route-not-found for all).
- [ ] **Step 3: Implement** the route in `app.ts` guarded like the inbound route; business-off (`!rt.business`) → 404.
- [ ] **Step 4: Run to verify they pass** — Run: `npm test -- i-imessage-channel` · Expected: PASS.
- [ ] **Step 5: `npm run typecheck`** · Expected: clean.
- [ ] **Step 6: Commit** — `feat(channel): sender-scoped artifact download for the iMessage channel`.

---

### Task 3: Listener relays and sends attachments in `harness` mode

**Files:**
- Modify: `Interaction Interface/src/harness.ts` (`relayOnce` attachment parse; `download`)
- Modify: `Interaction Interface/src/engine.ts:120-139` (pass the sender to `download`)
- Test: `Interaction Interface/test/harness.test.ts`, `Interaction Interface/test/engine.test.ts`

**Interfaces:**
- Changes: `HarnessRelay.download?(attachment: HarnessAttachment, signal: AbortSignal, sender?: string): Promise<OutboundFile>`.
- In `harness` mode, `download` GETs `${baseUrl}/api/channels/imessage/artifacts/${attachment.id}?sender=${encodeURIComponent(sender)}` with the channel-key bearer; in `agenttest1` mode it is unchanged (manager artifacts, no sender).
- `relayOnce` parses `data.attachments` in **both** `harness` and `agenttest1` modes.
- `engine.sendAttachments` calls `harness.download(attachment, signal, incoming.message.senderId)`.

- [ ] **Step 1: Write the failing tests** (Node 24 Vitest):
  - harness.test: a `harness`-mode relay whose fake `fetch` returns `{ reply, attachments: [{id: <uuid>, name, mimeType}] }` → `relay()` resolves to `{ text, attachments }` (today it drops them).
  - harness.test: `download(att, signal, "+15109631068")` in harness mode requests the channel artifact URL with `?sender=+15109631068` and the bearer key, and returns the bytes; assert the requested URL and header.
  - engine.test: in harness mode with a reply carrying one attachment and a stub `incoming.sendFile`, `respond()` calls `download` with the inbound `senderId` and then `incoming.sendFile` once.
- [ ] **Step 2: Run to verify they fail** — Run (in `Interaction Interface/`): `npx -y -p node@24 npm test` · Expected: FAIL.
- [ ] **Step 3: Implement** the three changes above; keep `agenttest1` behavior byte-for-byte unchanged.
- [ ] **Step 4: Run to verify they pass** — Run: `npx -y -p node@24 npm test` · Expected: PASS.
- [ ] **Step 5: Commit** — `feat(listener): download and send channel attachments in harness mode`.

---

### Task 4: Cross-conversation memory recall and per-person isolation over the channel

**Files:**
- Test only: `server/tests/j-memory.test.ts`

**Interfaces:**
- Consumes: the gateway (`rt.imessage.handle`), `rt.memory`, and `search_memory` recall — all existing. This task pins required behavior; if any test is red, fix the underlying code red-green before moving on.

- [ ] **Step 1: Write the tests**, describe "J channel memory":
  - cross-conversation recall: as `crunch-manager`, send a stated fact in conversation `dm-A1` (e.g. "remember our refund window is 14 days"); in a **later** turn in a different conversation `dm-A2`, a mock-LLM `search_memory` call for "refund window" returns the earlier fact; assert it is recalled.
  - per-person isolation: `crunch-employee` (Maya) states a private availability fact; then a `search_memory` turn run as a **different employee** (a second crunch tutor phone) returns none of Maya's private facts (`canSee` audience filter); a `search_memory` turn as `crunch-manager` **does** see it.
  - unknown sender is never recorded: after a `text("+19995550000", ...)`, `rt.memory.transcript.conversations("crunch-tutor")` contains nothing from that handle.
- [ ] **Step 2: Run** — Run: `npm test -- j-memory` · Expected: PASS (behavior exists). If any FAIL, treat as a real bug: fix in code, re-run.
- [ ] **Step 3: Commit** — `test(memory): pin cross-conversation recall and per-person isolation over the channel`.

---

### Task 5: Multi-person live verification script (real model, throwaway DB, off Photon)

**Files:**
- Create: `scripts/live-channel.ts`
- Create: `bench/live-channel/conversations.json`, `bench/live-channel/README.md`

**Interfaces:**
- Produces: `npx tsx scripts/live-channel.ts bench/live-channel/conversations.json` — drives scripted turns from two personas through the **real** model and the real gateway on a throwaway SQLite DB (model after `scripts/live-manager.ts`; never touches the iPhone thread or the manager DB), printing each reply and asserting the checks below; non-zero exit on failure.

- [ ] **Step 1:** Write `conversations.json`: an ordered list of `{ sender, conversationId, text, expect }` turns for `+15109631068` (manager) and `+15104613107` (employee) covering: identity (each persona greeted/handled as itself), an employee being refused a manager-only action, a fact stated by one persona and later recalled for that persona but not the other, and the manager creating a file (assert an attachment id comes back).
- [ ] **Step 2:** Write `scripts/live-channel.ts` to load the seeds, apply the two contact overrides, run each turn through `rt.imessage.handle`, and assert each `expect` (route, non-empty reply, attachment presence, recall/denial). Print a PASS/FAIL summary.
- [ ] **Step 3: Run it** (Ollama up): `npx tsx scripts/live-channel.ts bench/live-channel/conversations.json` · Expected: all turns PASS. Fix any real failure red-green (add the regression to Task 1/2/4's suite, then fix).
- [ ] **Step 4: Commit** — `test(channel): multi-person live verification script`.

---

### Task 6: Photon setup + run instructions for the two real numbers

**Files:**
- Modify: `LAUNCH.md` (top-of-repo) and `Agent Harness/docs/imessage-channel.md`
- Modify (at run time, not committed; secrets): `.along-env/agent-harness.env`, `.along-env/interaction-interface.env`

- [ ] **Step 1:** Document, and set in `.along-env`, the multi-persona config: `IMESSAGE_CONTACTS=+15109631068=crunch-manager, +15104613107=crunch-employee` in `agent-harness.env`; `ALLOWED_PHONE_NUMBERS=+15109631068,+15104613107` in `interaction-interface.env`; note that deleting the branch `.env` copies forces a re-copy. Confirm `./launch.sh reliability-autonomy staff` carries both through (it copies `.along-env` → branch `.env` and sets `MODE=harness` + `CHANNEL_API_KEY`); if a value is not carried, add the one line to `launch.sh` and note it.
- [ ] **Step 2:** Write the exact texts to send: from the manager phone ("make a PDF of my open tasks", then "what's our refund policy") and from the employee phone (an availability text, then a manager-only request that should be refused), plus a next-day recall check — each with what the owner should see (reply, file arriving, refusal, recalled fact).
- [ ] **Step 3: Commit** the doc changes — `docs: multi-number Photon setup and test script`.

---

## Notes carried from the spec

- "Send it here"/"try again" bare re-send is a **manager-app route** (`manager/routes.ts`), not on the channel; file *creation* hand-back (Task 1) is the in-scope path. Porting the bare re-send to the channel is a possible follow-up, out of scope here.
- No `launch.sh` change is expected (env copy already covers the new values); Task 6 Step 1 verifies this and only edits the script if a value fails to carry.
