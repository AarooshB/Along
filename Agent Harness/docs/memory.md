# Long-term memory

## Photon manager preferences

The manager API records direct messages in the existing transcript. The consolidation job recognizes explicit requests such as “Remember that we want to prioritize weekend tutoring sessions” and a correction such as “Actually, prioritize weekday tutoring sessions instead.” It stores the active preference with the original message ID, quote, manager identity and conversation. A correction needs an identifiable preference on the same subject. A reaffirmation retains one active record. The manager only receives an acknowledgment after consolidation verifies the saved fact.

“Keep in mind that I prefer parent orientation on Fridays” and similar direct requests also work. A recalled active preference ranks ahead of its superseded versions. A shared weekday alone cannot make a correction replace an unrelated preference. Delayed messages stay in the transcript while a newer active preference retains its source. The manager prompt keeps the short conversation history and can draw on bounded daily digests from the same company and manager channel after a restart. Search checks audience visibility before applying result limits.

Existing records and transcripts are compatible with these rules. A message skipped under the earlier parser remains searchable as a message. Recovering it as a structured preference requires a deliberate company-scoped rebuild of derived memory. The manager pilot has no public rebuild route.

Company policies and hours live in the profile. Tickets and staffing drafts live in their action stores. The model receives bounded session history and read-only memory recall. A preference informs conversation and remains distinct from the roster and solver constraints.

The assistant remembers what people text it, across conversations, days and restarts. A staff member can say "I can't work Saturday" on Monday and "actually I can" on Wednesday. The manager who asks on Thursday then gets the corrected answer. The group chat keeps its context, so "that" and "the one Sam mentioned" make sense to the assistant.

The design follows Supermemory's [reverse-engineering of Instinct's memory](https://supermemory.ai/blog/reverse-engineering-instinct-memory/). Like Instinct, it uses dated records with aliases and links, keyword search with no vectors, a background writer, and a read-only agent. The differences are listed [below](#differences-from-instinct). The code is in `server/src/memory/`.

```mermaid
flowchart LR
    T["Text (iMessage DM / group, playground chat)"] --> G["ImessageGateway / Runtime.chat"]
    G -->|"every text + reply"| TR[("channel_messages<br/>transcript")]
    TR --> C["Consolidation job<br/>(after each text + every 10 min)"]
    C --> R[("memory_records<br/>dated facts, aliases, links")]
    C --> D[("memory_digests<br/>one per conversation per day")]
    R --> P["Profile in the system prompt"]
    D --> P
    TR -->|"recent messages"| P
    R --> S["search_memory tool"]
    TR --> S
    P --> A["Agent (read-only)"]
    S --> A
```

## Layers

| Layer | Table | What it holds |
| --- | --- | --- |
| Transcript | `channel_messages` | Every text from a known sender and every reply, word for word. It's idempotent per company, channel, conversation and message id. Each row has the sender (from the trusted actor), the time, and the conversation's audience. |
| Records | `memory_records` | One record per subject: `person-<employeeId>`, `decisions` and `operations`. A record has `id`, `type`, `title`, `aliases` and `links` (`[[id]]`), plus a list of facts. |
| Facts | inside a record | `kind` (availability, preference, personal, decision, operations or correction), `text`, `keys`, `statedOn`, `audience`, `status` (current, superseded or expired), optional `validUntil` and `supersededBy`, and `source` (conversation, message, speaker, quote). |
| Digests | `memory_digests` | One per conversation per local day: who talked, how many messages, and the lines that mattered (facts and assistant actions). This compacts older messages. |
| Cursors | `memory_cursors` | How far the consolidation job has read each conversation. |

## Writing: the consolidation job

`MemoryConsolidator` (`consolidate.ts`) is the only code that writes records and digests. The agent never writes memory. The job runs 1.5 seconds after the last text in a burst, every `MEMORY_CONSOLIDATE_MINUTES` (default 10), and on demand. Runs for the same company never overlap. For every conversation it reads only the messages after the cursor, then:

1. **Extracts facts** deterministically (`extract.ts`):
   - **Availability** comes from the same rules the schedule intake uses (`classifyStaffText`), so memory and the schedule agree.
   - **Preferences** ("I prefer mornings"), **personal context** ("I have exams next week"), **manager decisions** ("From now on we close at 9 on Sundays") and **equipment** ("the grinder is jammed", "fixed the grinder") come from fixed patterns.
   - Questions are never stored as facts.
   - A fact's text is either the speaker's own words or the intake's description of them. Nothing is invented.
2. **Deduplicates** identical current facts.
3. **Supersedes**:
   - A newer fact replaces an older current fact on the same record, of the same kind or a correction, when they share a key (a weekday, a date or a topic word).
   - For equipment, "fixed" replaces "broken" and a new "broken" replaces "fixed". Two separate problem reports both stay.
4. **Applies corrections.** "Actually I can work Saturday after all", "never mind" and "scratch that" become a dated `correction` fact. It supersedes what the same person said before on that topic, or their latest fact if no topic is named. Old facts are marked `superseded` with `supersededBy`. They are never deleted.
5. **Rewrites the digest** for each day the batch touched.
6. **Expires** facts whose `validUntil` has passed. "Saturday" is remembered until that Saturday. "This weekend" lasts until Sunday. "Saturdays" and "every Saturday" don't expire.

7. **Adds search words** (`enrich.ts`, periodic run only). The model suggests other words for each new fact ("pasta": italian, noodles). They are search keys only and are never shown or treated as something a person said.

"Ask the manager if I can take Friday off" is a question for someone else, so it is not stored as availability.

`POST /api/memory/consolidate?rebuild=1` drops the records, digests and cursors and recomputes them from the transcript. Use it after changing the extraction rules.

## Reading: profile, recent messages, search

`MemoryRecall` (`recall.ts`) builds what the model sees on each turn, and the context builder adds it to the system prompt:

- **Team memory.** These are the current facts the actor may see, those related to the new text first, then their own, then newest, each dated with where it was said. About 2,500 characters at most; anything over is left for `search_memory`. A correction names the fact it replaces ("this REPLACES the earlier …"). The model is told that memory beats its own earlier replies.
- **Earlier in this conversation.** For an iMessage conversation, the last 7 daily digests before today.
- **Recent messages in this conversation.** The last 30 messages, from everyone in a group chat, at most about 4,000 characters. The message being answered isn't included here, because it is the user turn.
- **Older related texts.** Up to three older texts that share words with the new one, so the model doesn't have to think of searching.
- **`search_memory({query})`.** A ranked keyword search over facts and the transcript (`match.ts`). Rare words count for more than common ones, a likely typo still matches ("pazta"), and a time in the question ("yesterday", "last week", "3 days ago") limits the dates. When nothing matches, the result tells the model to say it doesn't know.

## Privacy

Code decides who sees what (`visibility.ts`), not the prompt.

| Said in | Audience | Who can see it |
| --- | --- | --- |
| Group chat | `company` | Everyone in the company |
| A staff member's DM | `person:<employeeId>` | That person and managers |
| A manager's DM | `managers` | Managers and the owner |
| The owner's DM | `owners` | The owner. Texts saved before 2026-12-27 keep the `managers` audience. |

The profile, the recent messages, the digests, `search_memory` and the `/api/memory` and `/api/conversations` routes all filter by audience. A fact keeps the audience of the message it came from. So Priya's DM about her exams never reaches a coworker, even though it is about scheduling. Every query is also scoped by the trusted `companyId`.

## The group chat

- Every group text is saved, even when the assistant stays silent, so it has the whole conversation when someone addresses it.
- Problem reports ("the dishwasher is leaking") and finished tasks ("fixed the dishwasher") reach the assistant without the wake word. A code guard (`focusTicketTools`) then gives the model only the tools to file the task, or only the tools to close it. This means a new report is filed even when memory says that machine was fixed before.
- Staff can close tickets they reported, as well as ones assigned to them.
- A staff member's correction ("actually I can work Saturday") is also saved with their staff texts, so `schedule_from_staff_texts` cancels the earlier absence.

## API

All routes take the testing identity in `x-user-id`.

| Route | What it does |
| --- | --- |
| `GET /api/conversations?prefix=` | Saved conversations the identity may see |
| `GET /api/conversations/:id/messages` | One conversation, oldest first |
| `GET /api/memory` | Records (with the facts the identity may see) and recent digests |
| `GET /api/memory/search?q=` | The same search as `search_memory` |
| `POST /api/memory/consolidate` (managers) | Run the job now. Add `?rebuild=1` to recompute everything. |

The iMessage studio reads its threads from these routes, so conversations survive reloads. It polls every 4 seconds, so texts from a real phone appear too. Its side panels show tasks, the latest draft and what the assistant remembers.

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `MEMORY` | `on` | `off` disables the transcript, memory, `search_memory` and the memory prompt sections |
| `MEMORY_CONSOLIDATE_MINUTES` | `10` | Interval of the background run that also expires dated facts |

## Differences from Instinct

| Instinct (as reverse-engineered) | Here | Why |
| --- | --- | --- |
| Markdown files in git | SQLite rows, with old facts kept as `superseded` or `expired` | The harness already stores everything in SQLite. This gives the same history with no second store. |
| A model writes the memory once a day | Deterministic rules after every text | A 4B local model is unreliable at writing memory, and the repo's rule is to prefer code over prompts. Writing is cheap, so there's no 24-hour lag. |
| One user's memory | One company's memory with per-message audiences | Group chats and DMs share a team, so privacy has to be enforced per fact. |
| Forgetting isn't automatic | Dated facts expire | The article calls the lack of automatic forgetting a gap. |

## Limits

- Extraction is pattern-based. Facts the patterns don't cover stay in the transcript, where `search_memory` and the recent-messages window still find them, but they don't become records.
- Supersession uses shared keys. "I can't do the 28th" and "I can do Saturday" only match when the rules resolve both to the same date.
- Digests are extractive (quoted lines), not prose summaries.
