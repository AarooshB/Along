# iMessage channel

Staff and managers text the assistant from their phones. Each text goes through the same harness as the playground chat, with the same tools, permissions, grounding guards and solver. A text adds three deterministic steps:

- identifying the sender by phone number
- collecting availability texts for the next schedule
- saving the conversation to [long-term memory](memory.md)

```mermaid
flowchart LR
    P["iPhone (iMessage)"] --> Ph["Photon Spectrum"]
    Ph --> IE["Interaction Interface (MODE=harness)"]
    IE -->|"POST /api/channels/imessage/inbound"| G["ImessageGateway"]
    G --> ID["phone → Actor (company, role)"]
    G -->|"availability text"| ST["staff_texts (per company)"]
    G -->|"tickets, questions, manager requests"| H["Agent loop + tools"]
    G -->|"every text + reply"| M["Transcript → memory"]
    M -->|"recent messages, digests, facts"| H
    ST --> T["schedule_from_staff_texts"]
    H --> T
    T --> I["Schedule intake (rules + validation)"] --> S["CP-SAT solver → draft"]
```

## Routing

Routing is code in `server/src/channels/imessageGateway.ts`. The model doesn't make these decisions.

| Inbound text | What happens | Reply |
| --- | --- | --- |
| Unknown number, DM | Nothing runs | A fixed message asking them to have their number added |
| Unknown number, group | Nothing runs | None |
| Staff DM with scheduling content ("I can't work Saturday", "can I get the 28th off?", "I can cover Theo's Sunday") | Stored in `staff_texts` for the sender's company | A fixed acknowledgement of what the intake rules read, with no LLM call. Hedges, questions and swap offers are marked as needing the manager's confirmation. |
| Staff DM with scheduling content plus a problem report ("…also the grinder is broken") | Stored, and the agent handles the message | The acknowledgement followed by the agent's reply |
| Staff DM about anything else ("the dishwasher is leaking", "when am I working Friday?") | Agent turn as that employee | The agent's reply. A problem report with no assignee goes to the company's manager role, such as "Shift Manager". |
| Manager DM | Agent turn as the manager, never stored as availability | The agent's reply |
| Group text that doesn't address the assistant | Saved to the transcript. Also stored as a staff text if it has scheduling content. | None |
| Group text that reports a problem ("the grinder is jammed") or says a task is done ("fixed the grinder"), with or without the wake word | Agent turn. Code limits the tools to filing (`create_ticket`, `list_tickets`) or closing (`list_tickets`, `update_ticket`) | The agent's reply in the group |
| Group text starting with the wake word ("Along, who's on Friday?") | Agent turn, with the wake word removed. The model sees the group's recent messages from everyone. | The agent's reply |
| Staff correction ("actually I can work Saturday after all") after an earlier staff text | Stored with the staff texts, so the intake cancels the earlier absence | A fixed acknowledgement |

Scheduling content is decided by the same deterministic rules as [schedule intake](schedule-intake.md), run on that one message with a 28-day window. A question asking for information ("when am I working Friday?") is not stored. A question asking for a change ("can I get Saturday off?") is stored.

To set a [private task alert](task-alerts.md), DM `let me know when task #7 is done` or `notify me if task #7 becomes overdue`. On a reply-only line, the update comes with your next DM after the condition is met.

## Identity

- The sender's phone number is the only identity input. `IdentityService.resolvePhone` maps it to one `Actor`, and that actor's `companyId` scopes every read and write. The request body can't name a company: the endpoint's schema is strict, so an extra `companyId` field is rejected with 400.
- Seeded fictional numbers live in each company file under `contacts`, in the +1 …-555-01xx range. A contact links either to a testing user (`userId`) or to roster staff (`employeeId`). Roster staff without an account get an `employee` identity (`staff:<company>:<employeeId>`). Manager rights come only from a user account with the manager role.
- To text from your real phone as a seeded person, set `IMESSAGE_CONTACTS` in `.env`, for example `IMESSAGE_CONTACTS="+14155550123=cafe-manager, +14155550124=harbor-lane-cafe/cafe-3"`.
- Redelivered texts are idempotent. `staff_texts` and the transcript are unique per message id, and agent turns replay the stored result for `imessage:<messageId>`.

## Memory and context

Each conversation is one transcript, keyed by `conversationId` and shared by everyone in a group. On every agent turn the model gets the conversation's recent messages (the last 30, from everyone), the daily digests of earlier days, and the remembered facts the sender may see. It can call `search_memory` for anything older. A staff member's DM is visible only to them and to managers. See [long-term memory](memory.md).

## Building the schedule from texts

When a manager asks "make next week's schedule from the staff texts" (or mentions their availability, requests or messages), the harness withholds `generate_schedule` and `schedule_from_messages` for that turn. The model can then only call `schedule_from_staff_texts`. The tool:

1. Checks this company's [saved staff availability](staff-availability.md) through the time of the request. Standing rules can survive for months. A dated exception affects only its own date.
2. Resolves the sender by roster ID, checks each source separately with the intake rules and reconciles changes in send order. Coworker claims, tentative changes and partial withdrawals need manager confirmation.
3. Applies only the `apply` constraints, then sends the request to the solver and saves a draft.
4. Lists the constraints that need confirmation as questions. The reply guard writes the reply from the verified result.

The period defaults to next Monday through Sunday. The model's `weekStart` is used only when the manager named that period.

## HTTP

`POST /api/channels/imessage/inbound` with `Authorization: Bearer $CHANNEL_API_KEY` when `CHANNEL_API_KEY` is set:

```json
{ "conversationId": "space-id", "messageId": "provider-id", "sender": "+13105550103",
  "text": "I can't work Saturday", "sentAt": "2026-11-21T17:00:00Z", "chatType": "dm" }
```

The response is `{ reply: string | null, route, sender, staffText?, turn?, attachments? }`. A `null` reply means
stay silent. `attachments` (`{ id, name, mimeType }[]`) lists any files the turn created, for the channel to send
after the reply.

`GET /api/channels/imessage/artifacts/:id?sender=+1…` returns an attachment's bytes. The sender resolves to a
person and the read is scoped to that person's company, so a guessed id from another company is not found. When
business tools are enabled the harness `/api` is gated by the playground token, which channel calls present as
`x-along-business-token` (the `Authorization` bearer stays the channel key); the listener sends both.

Only a **manager** can use business tools (documents, spreadsheets, email) over the channel; staff keep the
availability and ticket tools. See [LAUNCH.md](../../LAUNCH.md) → *Several people texting one number* to run it.

### Messages and questions between people

Anyone mapped can send a message or a question to a teammate ("tell Maya her shift moved", "ask the manager if I can take
Friday off"). Leads and managers can also message everyone. A question is tracked until it is answered, and the answer goes
back to whoever asked. See [understanding](understanding.md).

With `IMESSAGE_RELAY=pending` (the default, needed on Photon's Free plan) a message waits in `pending_relays` until the
recipient's next text. With `instant` it is returned on `outbound: [{ toPhone, text }]` and the listener delivers it right away.

A manager can finish an approval in their own chat with `APPROVE` or `CANCEL`. It never works in a group or for staff.

Playground-only routes:

- `POST /api/playground/imessage`: the same handler without the key.
- `GET /api/playground/imessage/contacts?companyId=…`
- `GET /api/staff-texts`: managers only, scoped to their own company.

## Running with a real iPhone

1. Start the harness (`npm run dev`) with `CHANNEL_API_KEY` set in `.env`.
2. In `../Interaction Interface/.env`, set `MODE=harness`, `HARNESS_URL=http://127.0.0.1:3001` and `HARNESS_API_KEY` to the same key. Add every tester's number to `ALLOWED_PHONE_NUMBERS` and register them in Photon.
3. Map those numbers to people with `IMESSAGE_CONTACTS` in the harness `.env`, then run `npm start` in the Interaction Interface.

To try it without Photon, open the **iMessage** tab. Each of the two phones belongs to one person. Switch between a DM and the staff group chat, and send the sample texts. Both phones see the same group chat.

- Conversations are saved on the server, so they're still there after a reload. **New conversations** starts fresh threads, and the old ones stay in memory.
- The side panels refresh every 4 seconds: what the assistant did, tasks, the latest schedule draft, what the assistant remembers, and the staff texts saved for scheduling.
- Agent turns also appear in the Execution Inspector.

## Known limits

- Availability is read by the intake rules alone when the text arrives. The manager's run can also use the model extractor on texts the rules couldn't explain.
- A weekday ("Saturday") is acknowledged as a weekday. The manager's chosen period decides which date it lands on.
- Photon groups only reach the harness in `MODE=harness`, and every member must be registered with Photon and allowlisted.
- Confirming a "needs confirmation" item from a text isn't supported yet. Use **Schedule Planner → From text messages** to tick confirmations.
