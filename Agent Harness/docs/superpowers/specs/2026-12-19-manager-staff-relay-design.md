# One company brain: relaying messages between the people it knows

Design doc — 2026-12-19 — branch `reliability-autonomy` (`Along-Business-Integrations/`)

## Intent and why

Multi-number texting already gives the assistant one **company brain**: it knows who each person is from
their phone, enforces each persona's permissions, and keeps one shared company memory that is read through a
per-person visibility filter. What's missing is **communication between the people**: today the assistant can
only answer whoever texted it. The owner wants the brain to **carry a message from one person to another** —
a staff member asks the assistant to put something to the manager, the manager answers back through the
assistant — in both directions, with the same identity and protections, and the exchange **remembered** as
part of the company brain.

This is not a dumb message pipe and not a group chat. It is the one brain, which already knows both people,
passing something between them and remembering it under the company's visibility rules.

## What already exists (the foundation; not rebuilt)

- **Single company brain:** one company memory; every fact/message carries an `audience`
  (`company` / `managers` / `person:<employeeId>`); every read filters with `canSee()`
  (`server/src/memory/`). A manager sees everything; staff see `company` + their own `person:` facts.
- **Identity + permissions:** sender phone → `Actor` (`resolvePhone`); permissions enforced at execution.
- **Outbound-to-a-thread, proven feasible:** Spectrum exposes `app.space.create(userOrPhone)` (resolve/create
  a 1:1) and `app.space.get(id)` (a known space) — confirmed in `@spectrum-ts/core` `SpaceNamespace`. The
  listener owns the Photon connection.
- **A directive surfaced on the channel response, acted on by the listener:** this is exactly how attachments
  already work (`turnAttachments` → `ImessageOutcome.attachments` → listener sends the file). The relay reuses
  that shape.

## Goals

- **Anyone mapped can relay to anyone else in the company** — staff↔manager and staff↔staff, both ways —
  through their own 1:1 threads with the assistant. Communicating is open to all; the permission line is on
  *changing company data*, not on talking (see Protections).
- Relay is **addressed explicitly** ("ask the manager …", "tell Maya …"); the assistant names the sender when
  it delivers ("Maya asks: …", "Alex says: …").
- The relayed message and its answer are **remembered in the company brain** with the right audience, so the
  two people (and the manager) can recall it later.
- **Protections hold:** only allowed senders may relay, only to allowed recipients; a relay never exposes a
  person's private notes to someone who may not see them.
- Verifiable **off Photon** (tests + the live script), then the owner tests on Photon.

## Non-goals

- A **group-chat bridge** (putting both people in one room) — changes the model and the privacy.
- **Auto-relay** of every request. v1 relays only when a person **explicitly** directs it at someone
  ("ask the manager", "tell Maya"). Auto-notifying the manager about things that need approval is a later step.
- The **implicit shortcut** (manager replies bare "yes" and the assistant infers which pending request it
  answers) — v1 uses explicit addressing; the pending-state machine for the shortcut is a later step.
- A different iMessage API — staying on Spectrum/Photon.

## Anti-goals (failure even if it "works")

- The assistant **spamming the manager** (relaying chatter, or re-sending on provider redelivery).
- Relaying to the **wrong person**, or delivering a message that **leaks a private note**.
- The **model inventing a relay** the user didn't ask for (code, not prompt wording, gates who may relay to
  whom; the model only fills in the recipient and text from what the user said).
- Disturbing the owner's live thread, or sending during tests.

## Constraints

- Recipient identity/`companyId` come from the trusted `Actor`; the relay target is resolved to a phone by
  the harness (it holds the directory), and the listener only ever sends to a phone it was handed.
- The listener owns Photon; the harness reaches other people **only** by emitting an outbound directive on the
  channel response. No second Photon connection.
- Code decides who may relay to whom and recognises the relay intent; keep routing in code, add a regression
  test per behaviour (`server/tests/i-imessage-channel.test.ts`), and never call Photon in tests.
- Outbound is **idempotent**: a redelivered inbound must not resend the relay.

## Approaches considered

1. **Harness emits outbound directives; the listener delivers them (chosen).** A permission-gated
   `message_person` tool records, in the turn, a relay `{ toPhone, text }`; the gateway surfaces these as
   `ImessageOutcome.outbound`; the channel response carries them; the listener sends each via
   `app.space.create(toPhone)` (or `app.space.get(storedSpaceId)`), after its reply. The manager answering is
   just another `message_person` call addressed to the staff member — so **two-way falls out** with no pending
   state. Mirrors the attachments path exactly.
   - *Trade-off:* new outbound path in the listener + a tool and a reverse person→phone lookup in the harness.
     Contained, and reuses a proven pattern.

2. **The harness opens its own Photon connection and sends.** *Rejected* — the listener owns Photon (Node 24);
   a second connection splits the session and duplicates auth/retry.

3. **A shared group chat bridging the two people.** *Rejected* — it's a different product (one room, shared
   visibility) and drops the per-person protections that are the point.

## The how (decided)

### The relay tool
- A `message_person` tool: input `{ to: "manager" | "<person name>", message: string }`. The model calls it
  when the user explicitly asks to pass something on. **Relaying is open to anyone mapped in the company, in
  any direction** — the tool is not role-gated. (The gate is on *changing* data, enforced elsewhere; see
  Protections.) A relay to someone outside the sender's company, or to a person who isn't mapped, is refused.
- The tool resolves `to` → an employee/role → that person's **phone** via the directory's `phone_contacts`
  (a reverse lookup to add), scoped to the actor's company. It returns a result the gateway turns into an
  outbound directive. The delivered text names the sender: `"{SenderName} asks: {message}"` (to a manager) or
  `"{SenderName} says: {message}"` (to staff). *(Builder: exact wording.)*
- If the target has **no phone mapped** (e.g. the manager isn't in `IMESSAGE_CONTACTS`), the tool emits no
  outbound and returns a can't-reach result, so the assistant tells the sender it can't reach that person
  rather than silently dropping it.

### Surfacing + delivery (mirrors attachments)
- `ImessageOutcome.outbound?: { toPhone: string; text: string }[]`, populated from the turn's `message_person`
  results; included on the `/api/channels/imessage/inbound` response.
- The listener parses `outbound` and, for each, delivers via `app.space.create(toPhone)` then `space.send(text)`
  (persist/reuse the space id for `app.space.get` if cheap). Delivery is best-effort with a log line, like
  attachments. Guarded by the channel key + business token exactly like the artifact path.

### Memory (the shared brain)
- The relay is recorded in company memory: the request with audience `person:<senderEmployeeId>` (so the
  sender and the manager can recall it) and, when the manager replies to a staff member, with audience
  `person:<recipientEmployeeId>`. Managers see all by the existing filter; peers do not see each other's.
  *(Builder: reuse `memory.recordExchange`/record facts; no new audience kinds.)*

### Protections / safety
- **The permission line is on changing company data, not on talking.** Communicating (`message_person`) is
  open to any mapped person in the company. **Changing company state — schedules, company profile, business
  writes/documents, approvals — stays manager-only**, enforced at execution by the existing permission policy;
  this feature does not grant staff any new write ability. (Staff keep what they already have: reporting
  problems and availability; they cannot alter company configuration or run the planner.)
- Relay permission is enforced in code at tool execution (not prompt): cross-company or unmapped targets are
  refused and nothing is sent.
- Idempotency: the outbound directive is tied to the inbound `messageId`; redelivery replays the stored turn
  result (existing `getProcessed`), so the relay is not sent twice. The listener also dedupes inbound.

## What's left to the builder

- Exact `message_person` tool name, Zod schema, and the delivered-text wording.
- The reverse **employeeId/role → phone** lookup on the local directory (there is a forward `phone_contacts`).
- Whether the listener persists space ids (`app.space.get`) or always `app.space.create` — either is fine if
  delivery is idempotent and best-effort.
- A light **rate-limit / anti-spam** guard on relays per sender (note; a simple per-turn cap is enough for v1).
- Resolving a staff **name** the manager typed to an employee (fuzzy/first-name match within the company),
  reusing any existing name resolution in the ticket/schedule tools.
