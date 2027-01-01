# Understanding a text before acting on it

Until 2026-12-27 the staff channel guessed what a text meant from trigger words. "Ask the manager if I can take
Friday off" was logged as "unavailable Friday", and "tell maya yess" reached Maya as "your question has been addressed".
For direct messages that reach the interpreter, the flow has three steps.

```
text ─► 1. read it (exact read or model form) ─► 2. check it (code) ─► 3. do it (same tools and permissions) ─► reply built from the result
                                                                └► anything else: the agent, with only the tools that fit the topic
```

## 1. Read: `server/src/understanding/interpret.ts`

Exact direct-message reads such as “Is task #4 done?”, “Which of my tasks are overdue?”, and “Are we open on
Saturday?” use authorized records without a model call. “Do I work Friday or Saturday?”, “Any messages from
Kai?” and mixed requests still use the interpreter. See [the offline comparison](prompt-efficiency.md) for
measured request sizes.

“Show #4” reads the numbered ticket even after it is completed. Task lists and counts use the company time
zone. A timed deadline earlier today is overdue, and a date-only deadline passes at the end of its local day.
“This week” runs Monday through Sunday. Priority views put the earliest recorded deadlines first. The
SQLite task service applies assignment, dates and visibility before counting or limiting results. If a provider
returns only a capped page, the reply identifies that limit and uses a lower bound where possible.
The private inbox form “my task #4” checks open assignments without recording their details in chat memory.

“Show my tasks” includes work assigned to the sender and shared tasks for their role. “Assigned to me” uses their
individual roster ID. Leads and managers can ask “How many open tasks does each person have?” or “Which
tasks are assigned to Maya tomorrow?” Team skill lookups such as “Who can teach science?” also require
schedule-read permission and use recorded skills. Staff can ask about their own roster skills.

Regular hours, rates and cancellation policy come from the saved company profile. Short follow-ups such as
“And Friday?” and “How about group classes?” keep their topic within a recent DM with the same sender on
the same channel. A newer message delivered into the chat can provide an exception to the regular profile.
Private task and roster answers belong in direct messages.

Other messages use one short, schema-constrained call through the configured model client. The model sees who is
writing, the last six texts, up to twelve questions waiting for their answer, questions they asked, and open tasks.
It receives the full new text, including any correction at the end. It returns up to
three acts (`pass_message`, `ask_person`, `answer_request`, `create_task`, `change_task`, `list_tasks`, `check_messages`,
`availability`, `other`) and a topic. Choices that can't be true aren't offered: no answering when nothing waits, and only
real teammates as `person`. "hi" and "thanks" skip the model. If the call fails, the older keyword routing takes over.

## 2. Check: `grounding.ts` and `actions.ts`

The model's reading is a suggestion. What the person actually wrote decides:

- A relay needs an affirmative request directed to the recipient. In “tell Maya Jordan is late”, only Maya receives
  the message. When one text gives separate messages for two people, each receives their own clause. “Everyone
  except Maya” cannot use the whole-team broadcast.
- The sender's message takes precedence over a model rewrite that drops a condition or changes a number.
  A privacy caveat such as “but don't tell Jordan” remains part of the message to Maya.
- The sender's words decide yes or no. Conditional, tentative and conflicting decisions such as “yes if she
  finds coverage” require clarification before a day off or task handoff can be approved.
- A task needs a name the sender said. "She's not able to do it" is not a name.
- If the classifier fails, `ticketIntent.ts` also checks the staff DM or group message for each task write.
  In “give Maya a task to call Jordan”, Maya owns the task and Jordan is the person to call.
  Closing a task cannot silently change its owner, title or deadline. If two open tasks match a
  completion, the assistant asks for the task number. In groups only tasks shared in that room qualify.
- In a private chat, “Mark #7 done and move #9 to Friday at noon” names two separate task updates. Along
  checks both task IDs, permissions and the deadline before applying them. An ambiguous target or conditional
  date needs clarification. After a verified assignment, a short correction in the same conversation can
  change the named assignee or deadline on that task.
- With several people waiting, a bare "yes" is asked about unless the text or the last reply singles one out.
- "Make a doc", "make the schedule" and "email …" are never filed as tasks. "Delete" never marks a task done.

## 3. Do it

Actions run through `ToolRegistry`, so roles, access levels, validation and verification apply as they do for the agent.
Replies are built from the result. The agent's own replies are also checked: "I'll ask Alex" with no message sent is replaced.

Within staff chat, only a manager DM can approve a tool proposal. Groups and employee DMs cannot invoke
tools that require approval. For `message_person` the preview names the recipient and quotes the actual words to relay. The approval saves that
employee ID and those words. Repeated calls in the same turn use one approval, even if the model alternates
between a first name and a full name. Direct actions without an approval step cannot bypass this policy.

## Questions between people

`person_requests` stores each question, who it is for, whether it was shown, and the answer. It is answered once, by the
person it was put to, after they have seen it. A full day off requires an explicit personal request and a manager's
yes. It then goes in `approved_time_off`, which the solver treats as a hard rule. “The 5th” uses the next 5th in
the current or following month. The resolved date appears in the request before approval. Part-days, ranges
and questions about another person can be passed on without changing anyone's schedule.

Group replies use [the room's own context](memory.md) and a smaller list of tools even when the sender is the
owner. Approvals, open questions and private relays belong in direct messages.

## Who can do what

`server/src/access/levels.ts`. Levels come from the company's setup (`accessLevels` in the seed, or `ACCESS_LEVELS`), never
from a message or a job title.

| | staff | lead | manager | owner |
| --- | --- | --- | --- | --- |
| Own tasks, own chat, messages to one person | ✓ | ✓ | ✓ | ✓ |
| See, give and change the team's tasks; message everyone | | ✓ | ✓ | ✓ |
| Approve time off, make schedules, business tools, APPROVE | | | ✓ | ✓ |
| Remember staff members' private chats | | | ✓ | ✓ |
| Remember the owner's private chat | | | | ✓ |

## Testing it

- `server/tests/r-understanding.test.ts` and `t-live-model.test.ts`: every live failure, with the reading scripted.
- `server/tests/harness-reliability.test.ts` exercises recipient selection, redelivery, duplicate proposals and decisions.
- `server/tests/ticket-intent.test.ts` exercises task writes from a mistaken fallback model in both staff DMs and groups.
- `server/tests/prompt-efficiency.test.ts` covers exact reads, ambiguous fallbacks, privacy and context budgets.
- `server/tests/staff-fact-answers.test.ts` checks task IDs, counts, local deadlines, same-chat follow-ups and roster
  access without calling a model.
- `server/tests/provider-reliability.test.ts` uses offline HTTP fixtures for cache boundaries, tool continuations and retries.
- `npx tsx scripts/eval-understanding.ts --split dev|holdout`: the real model's reading alone. Don't tune on `holdout`.
- `npx tsx scripts/live-channel.ts bench/live-channel/people.json` (also `people-2`, `people-3`, `conversations`): whole
  conversations with the real model on a throwaway database.

2026-12-27: the reading alone chose the right action in 25/28 dev and 28/32 holdout cases. The checks in step 2 are what
make up the difference, and the four live scripts pass. Those scripts were used to find and fix problems, so a pass
means "these stay fixed", not a measure of new phrasing.

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `UNDERSTANDING` | `on` | `off` goes back to keyword routing |
| `MEMORY_ENRICH` | `on` | `off` stops the background job from adding search words to facts |
| `ACCESS_LEVELS` | | `company/employee=staff\|lead\|manager\|owner`, comma-separated |

## Ideas used

- Offering a small model fewer tools improves its choices and speed: [Less is More](https://arxiv.org/abs/2411.15399).
- Shared memory with per-person access: [Collaborative Memory](https://arxiv.org/abs/2505.18279).
- Extra search keys per fact and time-aware search: [LongMemEval](https://arxiv.org/abs/2410.10813).
- Background-only writing and plain keyword search: [Reverse-engineering Instinct's memory](https://supermemory.ai/blog/reverse-engineering-instinct-memory/).

These were applied from the papers' abstracts and summaries, not reproduced.
