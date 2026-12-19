# Multi-number texting: many people, one assistant, shared memory

Design doc — 2026-12-19 — branch `reliability-autonomy` (`Along-Business-Integrations/`)

## Intent and why

Today the owner texts Along from one iPhone through **manager mode**, which is locked to a single
conversation thread. The owner wants several different people to be able to text the assistant — each
from their own phone, in their own chat — and have the assistant:

- know **who** each person is (the sender's phone number identifies them),
- apply the **permissions of that persona** (a manager can do things an employee can't),
- **retain information between conversations** (what someone told it yesterday is available today, and
  one person's private facts are not leaked to another), and
- deliver the **full feature set** of the latest branch over this channel, including **files**
  (created PDFs/spreadsheets) sent back to the person who asked.

The plan is to get this working and tested **off Photon first** (with the owner, using the playground
simulator and an automated multi-person script), then give the owner exact steps to run it on Photon.

**Key fact, confirmed from the code (`Interaction Interface/src/photon.ts`):** this needs **one** Photon
agent number, not one per person. Photon reports every inbound text with the sender's own phone number
(`message.sender.id`) and a per-person thread (`space.id`), and the reply goes straight back into that
thread. Each *person* uses their own phone; the *assistant* has a single number everyone texts, like a
business's main line that recognises each caller. A separate agent number per person is possible but is
pure extra work and buys nothing here, so it is out of scope.

## What already exists (so it is not rebuilt)

The staff / `harness` path already implements most of this:

- **`Interaction Interface` `MODE=harness`** accepts a comma-separated `ALLOWED_PHONE_NUMBERS` set and
  relays every allowed sender's text to the Agent Harness channel endpoint, replying in the same thread.
- **`POST /api/channels/imessage/inbound`** → `ImessageGateway` resolves the sender's phone to an `Actor`
  (persona + role + company) via `IdentityService.resolvePhone`
  (`server/src/local/localDirectory.ts`), refuses unknown numbers, and routes to staff-text capture,
  group observation, or the normal agent loop — all in deterministic code.
- **Permissions** are enforced at tool execution by role (`server/src/harness/permissions.ts`), not by
  prompt wording.
- **Long-term memory** records every exchange (`memory.recordExchange`), consolidates it, and recalls it
  through the `search_memory` tool with an **audience filter** (`canSee()`), so each person's facts stay
  theirs (and visible to managers). Long single threads already get folded context
  (`server/src/harness/contextBudget.ts`).
- **Phone → persona mapping** is seeded per company (e.g. `crunch-tutor.json` maps `+1310555040x` to
  the manager, the admin, and tutors) and overridable at runtime with `IMESSAGE_CONTACTS`.
- `./launch.sh <branch> staff` already starts this mode and generates a `CHANNEL_API_KEY`.

## The gap to close

**Created files are sent to the phone only through the single-manager API.** In the channel path:

1. `POST /api/channels/imessage/inbound` returns the `ImessageOutcome`, which does **not** include the
   turn's created artifacts (manager mode computes these with `turnAttachments()` in
   `server/src/manager/app.ts`).
2. The listener only parses/downloads attachments in `agenttest1` (manager) mode
   (`Interaction Interface/src/harness.ts`: "Attachments come only from the manager API."), downloading
   from `/api/manager/artifacts/:id`.

So in multi-person mode today, the agent would describe a file it made but never attach it.

## Goals

- Several mapped people can text one Photon number; each is identified by their phone and gets their
  persona's permissions.
- Memory persists across conversations and days, per person, with audience isolation.
- Full feature parity with manager mode over this channel, **including files sent back as attachments**
  to the person who asked (and "send it here" style re-sends).
- Everything is verifiable **off Photon** by the owner and in automated tests, before Photon.
- Red-green TDD: a failing test precedes every behaviour change; broad coverage of identity,
  permissions, memory isolation, and attachments.

## Non-goals

- A separate Photon/agent number per person (one shared agent number is the design).
- Changing the single-manager mode's thread-lock safety or its endpoints.
- New agent frameworks, multiple agents, embeddings/vector memory, or Docker (barred by the harness
  rules).
- Changing the LLM's role: code still does the real work; the model only picks tools and writes replies.

## Anti-goals (these would make it a failure even if it "works")

- One person seeing another person's private memory, tasks, or files (cross-tenant or cross-audience
  leak).
- A persona gaining a permission it should not have because routing happened over the channel.
- The owner's real iPhone manager thread being disturbed by this work (never POST to the manager API;
  never touch the live manager DB).
- The model, rather than code, deciding identity, permissions, or schedules.

## Constraints

- `companyId`/identity come only from the trusted `Actor` resolved from the sender phone; tools never
  accept tenant args.
- The Photon listener runs on Node 24; the harness on the repo's Node. Tests must not read `.env` and
  must not call real providers or Photon.
- Attachment download over the channel must be **tenant/audience-safe**: a person may only fetch files
  their own turn produced (or that their persona may read), never by guessing another company's id.
- Keep routing in code, add a regression test for every behaviour, per the branch rules
  (`server/tests/i-imessage-channel.test.ts`, `j-memory.test.ts`).

## Approaches considered

1. **Extend the channel path to full parity (chosen).** Surface the turn's attachments on the channel
   response; add a channel artifact download that is authorised by the channel key *and* scoped to the
   resolved sender's company; teach the listener to send files via the already-present Photon
   `space.sendFile` in `harness` mode. Make multi-persona setup a first-class, documented config.
   - *Trade-off:* touches the channel route, the gateway outcome, a new artifact endpoint, and the
     listener relay. Moderate, well-contained surface; this is the natural home for channel behaviour.

2. **Reuse the single-manager API for every person.** It already sends attachments.
   - *Rejected:* it is built around one trusted manager thread with manager-only semantics and a
     "first thread wins" lock. Multiplexing it to arbitrary personas/roles would undermine the
     permission model and that safety, and the owner's live manager thread rides on it.

## The how (decided)

### Identity, permissions, memory — reuse as-is
No code change to resolution, permission enforcement, or memory. The design relies on them and adds
tests that pin the multi-person behaviour (below).

### Attachments over the channel — the one real code change
- **Gateway/outcome:** when the agent loop ran, compute the turn's artifacts (reuse the existing
  `turnAttachments(result)` logic, lifted to a shared location so both the manager app and the channel
  use one implementation) and include them on `ImessageOutcome` / the inbound JSON response.
- **Download endpoint:** add `GET /api/channels/imessage/artifacts/:id`, guarded by the same
  `CHANNEL_API_KEY` bearer as the inbound endpoint, that serves the artifact **only** after re-checking
  it belongs to a company the request is allowed to read. The id alone must not be enough to read
  another company's file; the endpoint resolves the owning company from the artifact ref and the
  request must carry the sender context that produced it (carried back from the inbound response, e.g. a
  short opaque token minted per turn that binds artifact-id → companyId/audience). *Builder's call:
  token vs. signed id vs. sender-phone re-resolution, as long as guessing another company's id fails.*
- **Listener:** in `harness` mode, parse attachments from the inbound response and, for each, download
  from the channel artifact endpoint (with the channel key) and send with the existing Photon
  `space.sendFile`. Keep the existing manager-mode path untouched.
- **"Send it here" re-send:** confirm the latest-file re-send tool works for a channel actor the same
  way it does for the manager; add a test. (Builder: verify the tool is identity-scoped, not
  manager-only.)

### Multi-persona configuration & launch
- Document and exercise mapping the owner's **real phone numbers** to personas via `IMESSAGE_CONTACTS`
  (phone=userId, or phone=companyId/employeeId for roster staff), and listing all of them in the
  listener's `ALLOWED_PHONE_NUMBERS`.
- Decide how `./launch.sh staff` gets the multi-persona set. Preferred: read both values from
  `.along-env` (so secrets/config stay in one private place) and copy them into the branch `.env`s the
  same way keys are copied today. *Builder: a tiny launch.sh addition if the current copy doesn't carry
  these through.*

### Verification off Photon (before any phone)
- **Automated (primary):** TDD tests in `server/tests/`:
  - two different sender phones → two personas, two companies kept isolated;
  - an employee is denied a manager-only action over the channel (permission at execution);
  - person A's remembered fact is recalled for A and for A's manager, and **not** for person B
    (audience isolation);
  - a document created in a channel turn appears as an attachment on the response and downloads only
    with the right company scope; a cross-company id is refused;
  - redelivery of a message id is idempotent (no double work/send);
  - listener unit test: `harness` mode relays attachments and calls `sendFile`.
- **Owner-in-the-loop, no Photon:** the playground iMessage simulator (`/api/playground/imessage`,
  dashboard contact picker) lets the owner "text as" any seeded persona from the browser and watch
  identity, permissions, memory, and file creation. Plus a **multi-person live script** (modeled on
  `scripts/live-manager.ts` + `bench/live-manager/`) that drives several personas through the real
  model on a throwaway DB and asserts isolation + a file hand-back — run before handing over Photon
  steps.

### Then: Photon
Exact steps for the owner: which real numbers map to which persona, what to put in `.along-env`,
`./launch.sh reliability-autonomy staff`, and the precise texts to send from each phone to see identity,
permissions, memory recall across a gap, and a file arriving.

## What's left to the builder

- The artifact-download authorisation mechanism (token vs. signed id vs. re-resolution) — any is fine if
  a guessed cross-company id fails and the channel key is required.
- Whether `turnAttachments` is lifted to a shared module or imported from the manager app.
- Whether `./launch.sh staff` needs a change to carry `ALLOWED_PHONE_NUMBERS`/`IMESSAGE_CONTACTS` from
  `.along-env`, or the existing copy already suffices.
- Exact placement of the new live multi-person script under `scripts/` + `bench/`.
- Confirming "send it here" re-send is identity-scoped for channel actors.
