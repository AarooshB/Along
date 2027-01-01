# Long-term memory

A new shift can ask where last winter's pastry paperwork went. A staff member can revise Friday's availability. A manager can ask a group question without sharing their direct messages. The code in `server/src/memory/` keeps original evidence in SQLite and retrieves a small selection each turn. The answering model has read-only access.

## Who can see a message

Every read is scoped by the trusted company ID. The delivery context matters as much as the requester.

| Source | Stored audience | Visible in a private conversation or the authenticated dashboard |
| --- | --- | --- |
| Telegram group or topic | `company` | Nobody by default. The Telegram setting below controls sharing. |
| Other team groups | `company` | Everyone in that company, including staff outside the group |
| Staff or lead DM | `person:<employeeId>` | That person, managers and the owner |
| Manager DM | `managers` | Managers and the owner |
| Owner DM | `owners` | The owner |

**A reply delivered to a group can use only that exact group's messages.** This holds even on the first turn and when the owner asks. The channel supplies the provider and conversation ID. The model cannot set these fields. Profile, digests, recent history, automatic retrieval and `search_memory` all apply this scope. Search filters audience and dates before limiting candidates. A mixed legacy digest with ambiguous origin is withheld from group recall. Record links with unknown provenance and generated alias strings stay out of group responses.

### Telegram group sharing

Set `TELEGRAM_GROUP_MEMORY` on the staff server and restart it. Use a dedicated database for each bot. A Telegram forum topic has its own conversation ID, separate from the parent group and sibling topics.

| Setting | Who can recall Telegram group messages in a DM |
| --- | --- |
| `room` (default) | Nobody, including the author and the owner. Ask in the original room or topic. |
| `managers` | Managers and the owner |
| `company` | Everyone in the company, including staff outside the group |

The setting applies at read time to existing and new messages, assistant replies, facts, digests and conversation listings. Missing or unrecognized values use `room`. Text in a message cannot change the policy. A legacy group fact without a channel must have an exact matching transcript row proving a different provider before it can appear in a restricted DM. A mixed digest that may include a restricted group is withheld.

This controls conversation recall. Previously delivered replies and separate business records such as saved [availability updates](staff-availability.md) keep their own access rules. The setting does not track group membership, delete history or change DM permissions. Treat non-Telegram groups and Telegram groups in `company` mode as company-wide. Owner texts saved with the older `managers` label retain it. The standalone Photon manager channel uses its established `managers` label too.

## What persists

| SQLite data | Purpose |
| --- | --- |
| `channel_messages` | Verbatim inbound texts and assistant replies with sender, UTC timestamp and audience. A provider redelivery with the same company, channel, conversation and message ID reuses the original row. |
| `message_search` | SQLite FTS5 index over text and speaker. Triggers update it on writes and migration backfills earlier messages. The transcript remains authoritative. Custom SQLite builds without FTS5 use a slower substring candidate search with weaker accent and typo support. |
| `memory_records` | Records for each employee, team decisions, equipment and manager preferences. Each fact retains a dated quote, sender, message and conversation, status and optional expiry and replacement. |
| `memory_digests` | One extractive digest per conversation and company-local day, with speakers, message count and selected lines. |
| `memory_cursors` | The last processed sequence in each conversation. |

`MemoryConsolidator` runs 1.5 seconds after the last text in a burst, on the periodic timer and on demand. It processes a stable snapshot in pages of 5,000, recalculates the affected days and commits records, digests and cursors together. A failed rebuild leaves the prior snapshot in place. The next run can resume at its prior cursor.

The rules extract availability using schedule intake, plus preferences, personal context, manager announcements and equipment reports. Questions, permission requests and relay commands stay searchable as messages. A message that arrives late can add evidence to yesterday's digest without reversing today's repair. For conflicting facts, the provider's send time wins and sequence breaks ties. A repeated preference refreshes its source. Unrelated preferences stay separate.

A staff member can retract an absence in the same conversation. “Scratch that” refers to the sender's preceding message there. A firm “I can work next Friday after all” remains evidence even if it arrives before the original absence. A tentative change, preference or partial-day offer cannot cancel a confirmed full-day absence. Clearing a time limit requires explicit all-day availability. One-time Friday availability expires after that local Friday, with “next Friday” resolved in the following Monday–Sunday week. “Every Friday” can remain current for months. Expiry and supersession leave history intact. Raw messages and digests may still quote old statements, so check dates and status.

An optional background step (`MEMORY_ENRICH`, off by default for cloud providers and on for Ollama) sends up to eight active facts from one audience and conversation to the configured model for search synonyms. It rechecks provenance before attaching suggestions. Those terms affect ranking only. Disable this step to avoid background model calls for aliases. Consolidation and search themselves use no embeddings or model calls.

## Recall and cost

1. The profile prioritizes relevant facts, then the reader's own and recent facts. With a query it keeps matching facts plus up to two for continuity, within 1,800 characters. A correction identifies the earlier value.
2. Earlier context gets up to seven daily digests in 1,100 characters. Recent context gets up to 16 messages in 2,100 characters. The current message and matching DM text already in session history are omitted. Proactive reminders and direct acknowledgements can still appear.
3. Up to three older related quotes can surface directly, each up to 200 characters. When fewer bytes are available, recent lines, specific evidence and high-ranking facts take priority over digests. The harness counts the JSON-encoded UTF-8 size.
4. `search_memory({query})` looks up facts and transcript evidence. Queries use up to 12 content words. SQLite retrieves up to 200 candidate messages, then a local scorer checks names, rare words, weekday aliases, likely typos and exact numeric identifiers. Long excerpts center on a matching term. “Yesterday”, “last week”, “last month” and “from 2026-11-18” filter **when a statement was made** in the company timezone. A search without a date also follows visible replacement chains. The tool returns at most 3,000 bytes of JSON to the model. Direct API calls retain the structured search result.

For a question like “Where did Nia say the amber wheel gauge was?”, the harness can run one read-only search before its first model call. The tool must be offered, the name must identify a unique employee, and the question must name a specific subject. The check uses up to six visible messages. If it finds nearby results, it looks for the subject as a phrase in that person's own words. A mix of partial matches, conflicting speakers, a date, a second request or a competing source stays with ordinary tool selection. A search with no matches can return an explicit unknown. Only the usual authorized tool result reaches the model.

Search can miss synonyms and complex paraphrases. A high rank is evidence to inspect, never approval to act. Company policy and hours come from the profile, tasks from the ticket store and staffing constraints from schedule intake and the roster. A conversation fact alone cannot change any of them.

“Who is off on 2026-11-27?” searches dated availability, including a Friday named indirectly. “Messages from 2026-11-27” searches the day the messages were sent. Try the [Willow Bike Service simulator](../examples/service-business/README.md#try-the-local-imessage-simulator) to compare a private correction with a group search for Friday.

## Photon manager preferences

“Remember that we want to prioritize weekend tutoring sessions” and “Actually, prioritize weekday tutoring sessions instead” are explicit requests. The manager conversation acknowledges only after consolidation verifies a saved preference for that sender, conversation and message. A correction must identify one subject. A shared weekday alone cannot replace an unrelated preference. Multiple sessions can retrieve current preferences and their prior versions.

## Operation and compatibility

`MEMORY=off` disables transcript capture and memory recall. `MEMORY_CONSOLIDATE_MINUTES` defaults to 10. The playground API uses its testing identity (`x-user-id`). The standalone manager pilot exposes no public rebuild endpoint.

| Playground route | Result |
| --- | --- |
| `GET /api/conversations?prefix=` | Visible conversations |
| `GET /api/conversations/:id/messages` | Latest visible window, oldest first |
| `GET /api/memory` | Visible records and recent digests |
| `GET /api/memory/search?q=` | Dated, ranked evidence |
| `POST /api/memory/consolidate` | Manager-only incremental run |

Earlier transcripts stay searchable. Legacy facts can lack a trusted channel or sender ID. They remain unavailable for group recall or identity-sensitive corrections until a manager deliberately rebuilds derived memory for that company with `POST /api/memory/consolidate?rebuild=1`. A rebuild reruns the current rules against retained messages. It preserves the transcript and can change which statements qualify as facts. Expiry affects recall. Stored data is retained.

## Design evidence and evaluation

The starting point was [Supermemory's third-party reconstruction of Instinct](https://supermemory.ai/blog/reverse-engineering-instinct-memory/). The separation of a writer from retrieval, dated records and aliases fits a small local service. [SQLite's external-content FTS5 documentation](https://www.sqlite.org/fts5.html#external_content_tables) covers the trigger and backfill pattern. [Anthropic's context engineering guidance](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) informed the bounded selection of evidence.

[LongMemEval](https://arxiv.org/abs/2410.10813) motivates time, updates, multi-session recall and abstention checks. [GroupMemBench](https://arxiv.org/abs/2605.14498) and [MuPPET](https://arxiv.org/abs/2606.23217) motivate separate speaker and recipient tests. The following local evaluation uses fictional messages. It measures retrieval and prompt assembly, with no model-generated answers or claims about results on the published benchmarks.

From `Agent Harness`, run the following offline checks.

```sh
./node_modules/.bin/vitest run server/tests/{long-memory,j-memory,s-memory-recall,memory-routing,telegram-memory}.test.ts
./node_modules/.bin/tsx scripts/benchmark-memory.ts
./node_modules/.bin/tsx scripts/benchmark-memory.ts --stress
```

One comparison on the same machine used 16,926 messages across 25 conversations over 365 days, three database reopens, twenty older notes buried under repeated newer terms and 90 timed queries. The script removes its temporary database after each run.

| Measurement | Original `142e6d5` | Updated |
| --- | ---: | ---: |
| Old note first in search | 0/20 | 20/20 |
| Old note available automatically | 0/20 | 20/20 |
| Combined checks passed | 5/14 | 14/14 |
| Median search time | 24.3 ms | 8.2 ms |
| Median memory rendering time | 430.5 ms | 6.9 ms |
| Median group memory prompt length | 4,714 characters | 2,795 characters |
| Import time excluding consolidation | 0.60 s | 1.28 s |

The index adds write cost. Prompt lengths count characters. Billed tokens depend on the provider and model. Timings depend on the machine and workload. The benchmark's checks include audience isolation, corrections, abstention, replays, typo tolerance and calendar dates. See `server/tests/long-memory.test.ts` for migration, rollback, daylight saving, high-volume days and prompt budget regressions.

The three-year run used 50,714 messages and 2.45 million characters. It passed all 14 checks, found all 20 old notes first, and included all 20 in automatic recall. Median search took 24.4 ms and rendering took 18.2 ms.

## Check the final answers

Run the first command from `Agent Harness` to check the whole path with the bundled mock. It reads the real `search_memory` result and extracts an answer by speaker, subject and status. For model-generated answers, the second command requires a running local Ollama with `qwen3.5:4b` already installed. It contacts only `http://127.0.0.1:11434/api/chat` and never downloads a model.

```sh
env -i PATH="$PATH" node --import tsx scripts/benchmark-memory-answers.ts --extended
env -i PATH="$PATH" node --import tsx scripts/benchmark-memory-answers.ts --extended --ollama
```

Each run creates a temporary source snapshot, loads the fictional Willow shop and a second company, writes 2,002 texts spanning 400 days and reopens a disposable SQLite database twice. It skips the project's environment files, customer databases, real contacts and delivery channels. Each question starts a fresh session with only the memory search tool available. Output includes scores and counts. The script discards the temporary snapshot on exit. Omitting `--extended` selects just the eight core cases.

| Probe | Required final answer |
| --- | --- |
| A drawer named 400 days ago | The original code |
| A corrected cable label | The new code, with the old one visible in the evidence |
| A manager asking privately about a staff DM | The authorized code |
| No matching statement | `UNKNOWN` |
| A different speaker named the label | `UNKNOWN`, even with the other speaker's answer visible |
| Same name and employee ID in another company | `UNKNOWN` |
| A coworker asking about the staff DM | `UNKNOWN` |
| A manager asking about that DM in a group | `UNKNOWN` |

After normalizing case, surrounding punctuation and markup, the **final reply** must match the requested code or `UNKNOWN`. A positive answer needs visible evidence. Restricted codes in the model's evidence or final reply fail the check. The script also checks that the private and other-company controls exist for an authorized reader.

The six extra cases include three natural questions without formatting instructions, a wrong-week query, an owner asking in another group, and an absent item whose name combines two real items. Natural replies must name only the right code or express uncertainty without a code. The other three require exactly `UNKNOWN`.

The scripted check passed 14/14. Local Qwen 3.5 4B runs used temperature zero, a 16,384-token context, one tool round per turn and up to 128 generated tokens per request. These are narrow checks on short factual answers. Model versions and repeated runs can change results. They do not measure general conversation quality or results from cloud providers.

In a paired local run, the control used the same sources with the memory routing hook and its tool selection hint removed. Six of the 14 questions took the early search path. Both runs kept restricted codes out of the model's evidence and replies.

| Local Qwen 3.5 4B, 400 days | Control | With early search |
| --- | ---: | ---: |
| Correct final answers | 14/14 | 14/14 |
| Model requests | 26 | 20 |
| Reported prompt tokens | 58,715 | 47,418 |
| Generated tokens | 429 | 247 |

An earlier trial selected the tool by question wording alone. It returned a drawer code for an “amber torque gauge” after seeing an amber **wheel** gauge and a **spare** torque gauge. The visible-phrase check defers that question to normal selection. This protects against that specific failure, with one small local lookup before the routed search.
