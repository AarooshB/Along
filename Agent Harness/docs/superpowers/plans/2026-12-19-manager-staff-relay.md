# Manager/Staff Relay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the one company brain carry an explicitly-addressed message from any person to any other mapped person in the company (staff↔manager, staff↔staff, both ways), delivered into the recipient's own iMessage thread.

**Architecture:** A permission-neutral `message_person` tool resolves the target to a phone and returns a relay directive; the iMessage gateway surfaces the turn's relays as `outbound` on the channel response (the same pattern attachments use); the Photon listener delivers each via Spectrum `app.space.create(phone)`. Communicating is open to all; changing company data stays manager-only via the existing permission policy (unchanged).

**Tech Stack:** TypeScript, Express 5, Zod 4, better-sqlite3, Vitest (harness); the Interaction Interface runs on Node 24 with `node:test`; Photon via `spectrum-ts` (`app.space`).

**Spec:** `Agent Harness/docs/superpowers/specs/2026-12-19-manager-staff-relay-design.md`

## Global Constraints

- One shared company database/brain; identity and `companyId` come from the trusted `Actor`.
- **Relaying is open to any mapped person in the company, any direction; it is not role-gated.** The gate is on *changing* company data (schedules, profile, business writes, approvals) — manager-only, enforced by the existing permission policy, unchanged by this work.
- The relay target is resolved to a phone by the **harness**; the listener only ever sends to a phone it was handed. No second Photon connection.
- Outbound is **idempotent**: a redelivered inbound must not resend the relay (rely on the existing `messageId` → `getProcessed` replay).
- The agent never writes long-term memory facts; the relay records nothing new there (the sender's request + reply are already captured by the gateway's existing `recordExchange`).
- Keep routing in code; never call Photon in tests; Interaction Interface tests run with `npx -y -p node@24 npm test`.
- Demo: crunch-tutor, `+13105550401`=manager (Alex), `+13105550403`=Maya (ct-t1), `+13105550404`=Jordan (ct-t2).

## Review Focus

- **Relay to someone not mapped / no phone on file** → the assistant says it can't reach them; nothing is sent. → Task 1.
- **Cross-company target** → refused; nothing sent. → Task 1.
- **Photon redelivers the relay request** (same `messageId`) → the relay is not sent twice. → Task 2.
- **A normal, non-relay turn** → no `outbound` emitted (the feature doesn't fire unless `message_person` ran). → Task 2.
- **A staff member tries to change company data** ("relay" is communication, not a write) → still denied by the existing policy; `message_person` performs no mutation. → Task 1.

---

### Task 1: `message_person` relay tool + reverse phone lookup

**Files:**
- Create: `server/src/tools/messagePersonTool.ts`
- Modify: `server/src/local/localDirectory.ts` (add a reverse `phoneFor` lookup)
- Modify: `server/src/tools/index.ts` (register the tool)
- Test: `server/tests/i-imessage-channel.test.ts`

**Interfaces:**
- Produces: `createMessagePersonTool(opts: { directory: { phoneFor }, employees: EmployeeDirectory }): Tool`.
- Produces: a tool named `message_person`, `inputSchema = z.strictObject({ to: z.string().min(1), message: z.string().trim().min(1).max(600) })`, `resultKind: "relay"`, output
  `{ delivered: boolean; toPhone?: string; toName: string; text?: string; reason?: "unknown_person" | "no_phone" }`.
  On success `delivered:true` with `toPhone` + the composed `text`; when the person isn't found or has no phone, `delivered:false` with `reason` and no `toPhone`/`text`.
- Produces: `phoneFor(companyId: string, target: { employeeId?: string; role?: string }): string | undefined` on `LocalDirectory` — reverse `phone_contacts` lookup within the company (role resolves through the `users` table to an employeeId/userId).
- Consumes: `EmployeeDirectory.listEmployees` (name→employee), `ctx.actor` (sender company + display name).

- [ ] **Step 1: Write the failing tests** in `i-imessage-channel.test.ts`, describe "I relay tool" (drive the tool through the agent loop with a scripted `callTools(["message_person", …])`, as the business tests do, then inspect `out.turn.toolResults`):
  - staff→manager: as `crunch-employee`, `message_person({ to: "manager", message: "can I take Friday off?" })` → the relay result has `delivered:true`, `toPhone === "+13105550401"`, and `text` contains the sender's name and the message (e.g. matches `/Maya.*Friday/`).
  - manager→staff by name: as `crunch-manager`, `{ to: "Maya", message: "shift moved to 5pm" }` → `delivered:true`, `toPhone === "+13105550403"`.
  - staff→staff: as `crunch-employee`, `{ to: "Jordan", message: "cover me?" }` → `delivered:true`, `toPhone === "+13105550404"` (relay is not role-gated).
  - unknown person: `{ to: "Zzz", message: "hi" }` → `delivered:false`, `reason === "unknown_person"`, no `toPhone`.
  - no phone mapped: a seeded employee with no contact → `delivered:false`, `reason === "no_phone"`.
  - no mutation: after any of the above, the company's tickets/profile are unchanged (assert via the services) — relaying changes nothing.
- [ ] **Step 2: Run to verify they fail** — Run: `npm test -- i-imessage-channel` · Expected: FAIL (`message_person` not registered / `phoneFor` missing).
- [ ] **Step 3: Implement** `phoneFor` on `LocalDirectory`, then `messagePersonTool.ts` (resolve `to`: literal `manager` → the company's manager role; otherwise case-insensitive first/display-name match over `listEmployees`; then `phoneFor`; compose `text` as `"{senderFirstName} asks: {message}"` when the recipient is a manager, else `"{senderFirstName} says: {message}"`). Register in `index.ts` with keywords `["tell","ask","message","let","pass","relay"]`. No writes anywhere.
- [ ] **Step 4: Run to verify they pass** — Run: `npm test -- i-imessage-channel` · Expected: PASS.
- [ ] **Step 5: `npm run typecheck`** · Expected: clean.
- [ ] **Step 6: Commit** — `feat(relay): message_person tool to address another person in the company`.

---

### Task 2: Gateway surfaces outbound relays on the channel response

**Files:**
- Create: `server/src/channels/relays.ts` (`turnRelays`)
- Modify: `server/src/channels/imessageGateway.ts` (`ImessageOutcome.outbound`, populate it)
- Test: `server/tests/i-imessage-channel.test.ts`

**Interfaces:**
- Consumes: Task 1's relay tool output (`resultKind === "relay"`, `delivered`, `toPhone`, `text`).
- Produces: `type Outbound = { toPhone: string; text: string }` and `turnRelays(result: AgentTurnResult): Outbound[]` in `channels/relays.ts` (collect tool results where `resultKind === "relay"` and `delivered`, deduped by `toPhone+text`).
- Produces: `ImessageOutcome.outbound?: Outbound[]`, populated on every agent-turn return (alongside `attachments`).

- [ ] **Step 1: Write the failing tests** ("I relay delivery"):
  - a `crunch-employee` turn that calls `message_person({to:"manager",…})` through `rt.imessage.handle` → `out.outbound` has one entry with `toPhone === "+13105550401"` and the composed text.
  - a plain turn (no `message_person`) → `out.outbound` is `undefined` or `[]`.
  - an unreachable relay (`reason: "no_phone"`) → `out.outbound` is empty (nothing to send).
  - redelivery: same `messageId` twice → the second `out.outbound` equals the first and the relay tool ran once (replayed), so it won't be sent twice.
- [ ] **Step 2: Run to verify they fail** — Run: `npm test -- i-imessage-channel` · Expected: FAIL (`outbound` undefined).
- [ ] **Step 3: Implement** `turnRelays` and set `outbound: turnRelays(turn)` on the agent-turn returns in `imessageGateway.ts` (mirror the existing `attachments: turnAttachments(turn)`).
- [ ] **Step 4: Run to verify they pass** — Run: `npm test -- i-imessage-channel` · Expected: PASS.
- [ ] **Step 5: `npm run typecheck`** · Expected: clean.
- [ ] **Step 6: Commit** — `feat(channel): surface relay directives as outbound on the iMessage response`.

---

### Task 3: Listener delivers outbound relays via Spectrum `app.space`

**Files:**
- Modify: `Interaction Interface/src/messaging.ts` (`IncomingMessage.sendTo?`)
- Modify: `Interaction Interface/src/photon.ts` (provide `sendTo` from `app.space.create`)
- Modify: `Interaction Interface/src/harness.ts` (`HarnessReply.outbound`; parse it)
- Modify: `Interaction Interface/src/engine.ts` (deliver `outbound` after the reply)
- Test: `Interaction Interface/test/harness.test.ts`, `Interaction Interface/test/photon.test.ts`

**Interfaces:**
- Produces: `IncomingMessage.sendTo?(handle: string, text: string): Promise<SendResult["status"]>`.
- Changes: `HarnessReply` gains `outbound?: { toPhone: string; text: string }[]`; `relayOnce` parses `data.outbound` (array of `{toPhone,text}` with E.164 `toPhone` and non-empty `text`) in harness mode.
- In `photon.ts`, each `incoming` carries `sendTo = (handle, text) => app.space.create(handle).then(s => s.send(text))` mapped to a `SendResult["status"]`; `connectSpectrum` exposes the `app` (or a `sendTo`) through `PhotonConnection`.
- `engine.respond`: after a successful reply, for each `outbound` entry call `incoming.sendTo(entry.toPhone, entry.text)` (best-effort, one log line each), like `sendAttachments`.

- [ ] **Step 1: Write the failing tests** (Node 24):
  - harness.test: a harness relay whose fake `fetch` returns `{ reply, outbound: [{ toPhone: "+13105550401", text: "Maya asks: Friday off?" }] }` → `relay()` resolves to a `HarnessReply` whose `outbound` carries that entry.
  - engine.test (in harness.test.ts, where the helpers live): a harness stub returning that `outbound`, plus an `incoming` with a stub `sendTo` → `respond()` calls `sendTo("+13105550401", "Maya asks: Friday off?")` once, after the reply.
  - photon.test: a fake Spectrum `app` whose `space.create` records the handle and whose `space.send` records the text → the `sendTo` the provider builds calls `app.space.create` with the handle and sends the text, returning `accepted`.
- [ ] **Step 2: Run to verify they fail** — Run (in `Interaction Interface/`): `npx -y -p node@24 npm test` · Expected: FAIL.
- [ ] **Step 3: Implement** the four changes; keep manager mode and existing reply/attachment behavior unchanged.
- [ ] **Step 4: Run to verify they pass** — Run: `npx -y -p node@24 npm test` · Expected: PASS.
- [ ] **Step 5: Commit** — `feat(listener): deliver relay directives to another person via app.space`.

---

### Task 4: Live multi-person relay verification (off Photon)

**Files:**
- Modify: `scripts/live-channel.ts`, `bench/live-channel/conversations.json`

**Interfaces:** Consumes `ImessageOutcome.outbound` (Task 2). Adds relay turns and asserts the directives in-process (no real Photon send).

- [ ] **Step 1:** Add turns: Maya (`+13105550403`) → `"ask the manager if I can take Friday off"`; then Alex (`+13105550401`) → `"tell Maya yes"`. Extend the script to assert each turn's `outbound`: Maya's turn targets the manager's phone and names Maya; Alex's turn targets Maya's phone and names Alex.
- [ ] **Step 2: Run it** (Ollama up): `npx tsx scripts/live-channel.ts bench/live-channel/conversations.json` · Expected: all checks PASS. Fix any real failure red-green against Task 1/2's suites.
- [ ] **Step 3: Commit** — `test(relay): live multi-person relay round-trip checks`.

---

### Task 5: Docs — relay behavior and test texts

**Files:**
- Modify: `Agent Harness/docs/imessage-channel.md`, `LAUNCH.md`

- [ ] **Step 1:** Document the relay: anyone mapped can ask the assistant to pass a message to anyone else in the company ("ask the manager …", "tell Maya …"); communicating is open to all, changing company data stays manager-only; the assistant delivers into the recipient's thread and names the sender. Add the exact texts to try from each phone (Maya asks → Alex receives → Alex replies "tell Maya yes" → Maya receives), and note the cold-start caveat (the recipient should have an existing thread with the Photon number).
- [ ] **Step 2: Commit** — `docs: manager/staff relay behavior and test texts`.

---

## Notes carried from the spec

- Recipient-side long-term recall of a relayed message (the manager later asking "what did Maya ask me?") is a limit, not a goal: the sender's request + the assistant's confirmation are in the transcript; the agent does not write memory facts.
- The bare-"yes" implicit shortcut (manager answers without naming the person) is deferred; v1 is explicit addressing.
- Real delivery via `app.space.create` to a cold number is provider-dependent and only fully verifiable on Photon; Tasks 1–4 verify everything up to the send.
