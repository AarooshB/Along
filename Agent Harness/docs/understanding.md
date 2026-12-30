# Understanding a text before acting on it

Until 2026-12-27 the staff channel guessed what a text meant from trigger words. "Ask the manager if I can take
Friday off" was logged as "unavailable Friday", and "tell maya yess" reached Maya as "your question has been addressed".
Now every direct text goes through three steps.

```
text ─► 1. read it (model fills in a form) ─► 2. check it (code) ─► 3. do it (same tools and permissions) ─► reply built from the result
                                                                └► anything else: the agent, with only the tools that fit the topic
```

## 1. Read: `server/src/understanding/interpret.ts`

One short call (about 1.3 s with `qwen3.5:4b`, temperature 0) with a JSON schema as Ollama's `format`. The model sees who is
writing, the last six texts, questions waiting for their answer, questions they asked, and open tasks. It returns up to
three acts (`pass_message`, `ask_person`, `answer_request`, `create_task`, `change_task`, `list_tasks`, `check_messages`,
`availability`, `other`) and a topic. Choices that can't be true aren't offered: no answering when nothing waits, and only
real teammates as `person`. "hi" and "thanks" skip the model. If the call fails, the older keyword routing takes over.

## 2. Check: `grounding.ts` and `actions.ts`

The model's reading is a suggestion. What the person actually wrote decides:

- Passed-on words are the sender's own. A rewrite that adds something, or gains or loses a "not", is thrown away.
- Yes or no comes from the words, never from the model's label alone.
- A task needs a name the sender said. "She's not able to do it" is not a name.
- With several people waiting, a bare "yes" is asked about unless the text or the last reply singles one out.
- "Make a doc", "make the schedule" and "email …" are never filed as tasks. "Delete" never marks a task done.

## 3. Do it

Actions run through `ToolRegistry`, so roles, access levels, validation and verification apply as they do for the agent.
Replies are built from the result. The agent's own replies are also checked: "I'll ask Alex" with no message sent is replaced.

## Questions between people

`person_requests` stores each question, who it is for, whether it was shown, and the answer. It is answered once, by the
person it was put to, after they have seen it. A full day off is approved only by a manager's yes. It then goes in
`approved_time_off`, which the solver treats as a hard rule. Part-days and ranges are asked and answered but not booked.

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
