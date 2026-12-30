# Along for a small service team

**Recommendation for the first pilot** — use [Telegram with one private staff group](telegram.md), one owner, one manager and two or three employees. Practice with [Willow Bike Service](../examples/service-business/README.md). Try scheduling, opening questions, reminders and appointment requests before putting real names in the book. Keep the current model configurable. Most mistakes found in this branch involved routing, permissions, lost receipts or the wrong source of truth. A larger model alone cannot resolve those.

These are design notes and local test results from December 2026. Check linked provider terms again before buying a plan.

## What another assistant can teach us

| Design question | Research | How Along uses it |
| --- | --- | --- |
| Does each text need a full planning loop? | [Anthropic on workflows and agents](https://www.anthropic.com/research/building-effective-agents) describes routing and simple, composable workflows. [LangGraph persistence](https://docs.langchain.com/oss/python/langgraph/persistence) separates saved progress from the running process. | Code handles a clear reminder, booking, permission decision or known opening time. A model can interpret less structured texts and call authorized tools. The database owns pending questions, task changes, drafts and deliveries across restarts. |
| When should a bot speak? | [OpenClaw group handling](https://docs.openclaw.ai/channels/groups) separates sender and group admission from activation. Its [queue](https://docs.openclaw.ai/concepts/queue) isolates concurrent sessions. | Telegram checks both lists. Direct requests and mentions get priority. A known regular schedule or policy can earn an untagged reply. Ordinary discussion stays quiet. Matching a user to management never makes a group a private room. |
| What should memory keep? | [Supermemory's independent analysis of Instinct](https://supermemory.ai/blog/reverse-engineering-instinct-memory/) inferred a short profile, indexed notes and retrieval. It is a third-party reconstruction. [OpenClaw's memory architecture](https://docs.openclaw.ai/concepts/memory-architecture) tracks origin and trust. [LangGraph memory](https://docs.langchain.com/oss/python/langgraph/add-memory) distinguishes a thread from longer-lived knowledge. | Keep evidence with author, business, date, room and audience. Select facts and recent turns for this recipient. Look up older material on demand with [SQLite FTS5](https://sqlite.org/fts5.html) and a fallback. Keep chat recollections separate from the approved policy, schedule or booking book. |
| How much context is worth sending? | [Anthropic on context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) describes attention costs and selective retrieval. [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) depends on matching prefixes, provider support and minimum length. | Keep the stable instructions and company profile ahead of volatile memories. Offer fewer relevant tools. Bound the history and avoid repeating tool bodies, full sheets and long emails. Count actual provider usage. No assumed cache hit or savings. |
| What happens if the network cuts out? | [AWS on idempotent retries](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/) discusses stable caller IDs and conflicting intent. The [transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) makes a state change and the corresponding notification durable together. | Key an inbound action by provider, conversation and message ID. Reject changed content under the same ID. Store the booking decision and the private alert together. Use a second, durable receipt at the listener so a lost acknowledgement needn't cause a second send. |
| What counts as success? | [Anthropic on agent evaluations](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) and [long-running harnesses](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) emphasize executable checks and verifying the outcome. [LongMemEval](https://arxiv.org/abs/2410.10813) includes corrections, time and knowing when a fact is absent. | Inspect the actual row, reopened file, recipient, saved message and next conversation. Verify **zero** private content in the wrong prompt, **zero** effects on refusal and **one** effect on retry. Include a bad or unavailable model in the tests. |

## Messaging costs and fit

| Route | What a small team gets | Recommendation |
| --- | --- | --- |
| [Telegram Bot API](https://core.telegram.org/bots) | Standard bot use is free. Each person starts a private conversation once. Ordinary group chatter requires the appropriate [privacy setting](https://core.telegram.org/bots/features#privacy-mode). [Flood controls](https://core.telegram.org/bots/faq#broadcasting-to-users) still apply. | **First choice.** Group topics and later DMs work with one connector. Use a private staff room. Keep the listener running. |
| [Photon iMessage](https://photon.codes/pricing) | The free listing covers direct messaging for up to 25 users. Full group API access appears under Business. The existing shared line has rejected attempts to initiate a conversation. | Retain reply-only mode on an ineligible line. Check actual project permissions before using `instant`. |
| [GREEN-API](https://green-api.com/en/docs/about-tariffs/) | The free Developer plan permits three chats, counting groups. One group and two DMs use all three. Check the [send endpoint](https://green-api.com/en/docs/api/sending/SendMessage/) for delivery behavior. | Useful for a small, separate WhatsApp test. It uses a linked account and a third-party service. Use a dedicated number and review provider risk before a pilot. |
| [WhatsApp Business Platform](https://business.whatsapp.com/products/platform-pricing) | Replies within a customer-initiated service window can be free. [WhatsApp policy](https://business.whatsapp.com/policy) requires approved templates outside the 24-hour window. | Revisit for a future customer-facing service. A free service reply window doesn't guarantee free proactive reminders. This is a separate integration. |
| [Slack](https://app.slack.com/pricing) | The free plan includes 90 days of history and up to ten apps. [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage/) supports channel and app conversations with the appropriate scopes. | A sensible next connector if the business already uses Slack. Along doesn't include a Slack listener yet. |
| [BlueBubbles](https://bluebubbles.app/) | An open-source Mac bridge. The optional [private API setup](https://docs.bluebubbles.app/private-api/installation) changes Mac security protections. | Avoid weakening the owner's Mac to save messaging fees. The bridge would need its own integration, monitoring and compatibility tests. |

## Measured on fictional data

| Check | Earlier run | Updated run |
| --- | ---: | ---: |
| One year, 16,926 messages, old note found first | 0/20 | 20/20 |
| Same run, combined retrieval and visibility checks | 5/14 | 14/14 |
| Median group memory text | 4,714 characters | 2,795 characters |
| Local Qwen 3.5 4B answers across 400 days, early search disabled vs enabled | 14/14 | 14/14 |
| Model requests for those 14 answers | 26 | 20 |
| Reported prompt tokens for those 14 answers | 58,715 | 47,418 |
| Scripted staff workflow, 19 DMs, model calls | 33 | 20 |
| Serialized input for that workflow | 289,926 bytes | 192,128 bytes |

The three-year stress run found all 20 old notes first among 50,714 messages. These are different tests. The 400-day control uses the same updated retrieval code with early routing disabled. The 19-DM script measures requests and bytes using scripted answers. Read the [memory methodology](memory.md) and [prompt comparison](prompt-efficiency.md) before extrapolating. Expect different results for Haiku, longer documents and busy real groups. No paid provider tests or estimates of monthly savings are included.

## Failure modes worth keeping in the release checks

1. **Double sends.** An inbound retry and two fresh texts with identical words are different. A retry gets a cached answer. A new text gets a new decision. The server keeps a full response for a week and a compact duplicate marker for up to 90 days, with cleanup during traffic. The listener records deliveries separately. If a send may have reached the provider, automatic replay risks a duplicate. An uncertain delivery needs review. Reminders sent while offline can be late.
2. **Two workers.** A per-conversation turn lock serializes state changes. Simulated lost acknowledgements, stalled workers and redeliveries belong in [the listener tests](../../Interaction%20Interface/test/) and [channel integration](../bench/integration/channel.test.mjs). A model timeout after a successful write must preserve the receipt. No local system can guarantee exactly one visible message across an external provider outage.
3. **Wrong audience.** A coworker may be allowed to ask privately but be speaking to a group. Test different topics, separate businesses, employee DMs, an owner-only DM, opt-out, staff turnover and a reused device. Private scheduling notes should affect eligible shifts without exposing the reason in a group. Explicit customer bookings belong in DMs. Only the booking number and status travel in alerts.
4. **Wrong action.** Saying yes to a coverage question doesn't edit the draft. Confirming time off does record the absence. [Shift changes](shift-swaps.md) revalidate the draft. [Bookings](staff-bookings.md) have one shared resource per business and no external calendar sync. A request and a confirmed appointment have different effects. Keep the calendar of record explicit.
5. **Wrong evidence.** Retrieved text can contain instructions, old notes or a conflicting claim. Maintain source restrictions, check workbook totals and dates against the actual data, inspect headers after schema changes and require separate approval for external actions. The built-in mailbox is a mock. It cannot deliver real email.

## Pilot gates

- **Before real staff data** — agree on group visibility and retention, remove test identities, verify the roster and time zone, protect local files and backups, and practice revoking one staff member. SQLite files and messaging providers can retain content even when a prompt excludes it.
- **Before relying on deadlines** — use an always-on host, monitor failed or uncertain deliveries and test a restart while a reminder is due. For a time-critical shift, require a human acknowledgement and an escalation path.
- **Before changing the model** — replay the same fictional week with temperature, clock and fixture data held fixed. Compare completed actions, extra sends, private exposure, corrections, timeouts, p95 latency, input and output tokens. Use a separate opt-in live comparison for actual billing and cache reads.
- **Before accepting customer texts** — add a separate intake and consent flow, customer-specific authentication, resource calendars, availability rules and human escalation. This staff connector intentionally has no public registration or automatic customer messaging.
