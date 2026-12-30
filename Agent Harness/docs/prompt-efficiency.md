# Staff messages, context size and model usage

## What changed

Simple, self-contained staff reads can skip the classifier. “Show my open tasks”, “Any replies?” and
“Do I work Friday?” still go through the normal actions and permission checks. “What is our company
called?” goes to the agent with company context so recent corrections can inform the answer. A mixed
request, a named coworker, a change of mind or an unfamiliar phrase still goes through the interpreter.
The shortcut never grants permission or performs a write.

Each agent request starts with the sender, audience, local date, instructions and company facts. The
clock, recent conversations, outstanding questions and older notes come after the reusable prefix.
If the full profile won't fit, the prompt keeps whole lines and directs the model to look up omitted
facts. Oversized user requests must be split when even the projected text won't fit. Cutting off a
last sentence like “don't send it” can change the meaning.

The session store keeps the original turns. The model sees up to eight recent turns and a short
record of earlier questions and replies. Older tool calls and their arguments drop out together
with their results. If a newer tool exchange crowds out its own question, the question and reply
take priority. A system instruction such as “call this tool now” expires at the end of its turn.

DM recall skips exact messages already in recent session history and keeps reminders and updates
that arrived outside the session. Group recall preserves other speakers and uses the channel and
room supplied by the gateway, even before the first transcript row exists. Private requests stay
out of group prompts. An old group session cannot inherit private tools or history from the sender.
Ambiguous historical room IDs require the original channel.

## Reproduce the comparison

Run these commands from `Agent Harness` after installing dependencies. The benchmark uses the real
staff gateway, company fixture, tools and SQLite in memory. A scripted client supplies decisions. No
model, network, solver, customer database or API key is needed.

```sh
node_modules/.bin/tsx scripts/benchmark-prompts.ts
```

To run the same script against the original branch, use an isolated copy of the baseline.

```sh
(
  set -eu
  before=$(mktemp -d)
  trap 'rm -rf "$before"' EXIT
  git archive 142e6d5 server/src server/data/companies server/tests/helpers.ts package.json tsconfig.json |
    tar -x -C "$before"
  ln -s "$PWD/node_modules" "$before/node_modules"
  mkdir "$before/scripts"
  cp scripts/benchmark-prompts.ts "$before/scripts/"
  cd "$before"
  node_modules/.bin/tsx scripts/benchmark-prompts.ts
)
```

The fixture advances the clock by 61 seconds per text. It asserts that the expected replies are
present, tool calls succeed, no outbound messages are generated and recent questions remain visible
after adding 18 prior profile lookups with large results.

| Scripted workload | Texts | Model calls before → after | Input bytes before → after | Reduction |
| --- | ---: | ---: | ---: | ---: |
| Everyday reads, including two indirect questions | 12 | 12 → 2 | 57,458 → 9,646 | 83.2% |
| Company questions | 3 | 9 → 6 | 78,879 → 53,097 | 32.7% |
| Follow-ups after 18 profile lookups | 4 | 12 → 12 | 153,589 → 129,385 | 15.8% |
| Total | 19 | 33 → 20 | 289,926 → 192,128 | 33.7% |

The largest request fell from 19,051 to 16,446 bytes. For the five follow-ups in the two agent
workloads, the same first-round tools and cacheable system text recurred five times, up from zero.
Actual cache reuse depends on the provider, token minimum, elapsed time and exact prefix.

Bytes measure the UTF-8 JSON representation of `[messages, tools, format]` before provider
translation. The selection of mostly read-only questions favors direct routing. These results
do not estimate live token counts, response quality, monthly spending or a production hit rate.

The separate deterministic tool-selection check, `VITEST=1 node_modules/.bin/tsx scripts/eval-selection.ts --split all`,
returned the same scores on both revisions. Development was 26/26, test 31/31 and the two holdouts
19/20 and 22/22. H01 still missed `sheet_query` in the first round. No holdout-specific rule was added.

## Checking an actual provider

`AgentTurnResult.usage` reports the agent loop's provider-reported input and output tokens.
`cachedTokens` and `cacheWriteTokens` are included in `promptTokens`. Scripts using Claude summarize
process-wide calls, including the classifier. Estimates use the response model and the standard
global [Claude API pricing](https://platform.claude.com/docs/en/about-claude/pricing) checked on
2026-12-29. Unknown models are marked unpriced. Provider invoices remain authoritative.

* [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
  requires an exact prefix. The five-minute cache breakpoint follows stable text. Haiku 5.5
  requires at least 512 tokens, while Haiku 4.5 requires 4,096. A cold write can cost more than
  ordinary input, so compare completed-workflow cost, including writes and reads.
* [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort) varies by model.
  Haiku 5.5 defaults here to low effort with thinking off. Sonnet 5.6 and Opus 5.6 require adaptive
  thinking. The client keeps [signed tool continuations](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use)
  in memory for the current turn only. They never enter chat history or execution traces.
  On models without [mid-conversation system messages](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages),
  turn-specific instructions go at the end of the top-level system prompt, after the cache breakpoint.
* The harness owns retries. It observes a short [Retry-After](https://platform.claude.com/docs/en/api/rate-limits)
  delay and stops on longer waits or a 429 with no delay. A [truncated tool response](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons)
  cannot run a partial action batch. The [Ollama chat adapter](https://docs.ollama.com/api/chat) also rejects
  incomplete responses.

The design follows Anthropic's guidance on [routing predictable work](https://www.anthropic.com/research/building-effective-agents)
and [keeping high-signal context](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents).
The tests check outcomes such as the actual number of queued messages and the retained conversation
evidence, following [tool evaluation](https://www.anthropic.com/research/writing-tools-for-agents)
and [agent evaluation](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) guidance.
