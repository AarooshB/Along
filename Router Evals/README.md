# Router Evals (`along-evals`)

**Which AI model should read Along's staff texts?** When an hourly worker texts "sick, can't come in today" or "running 15 min late", a model has to classify the message and pull out its details. This project runs several candidate models on the same labeled texts and reports which is the most accurate, fastest and cheapest.

It only evaluates models. It doesn't build the Along app.

## The task

For every message, a model returns `{ intent, entities, confidence }`:

| Intent | Example |
| --- | --- |
| `call_out` | "hey i cant make it in today, been throwing up all night" |
| `time_off` | "can I have the 14th off? doctors appt" |
| `late` | "gonna be like 15 min late sorry traffic" |
| `availability` | "i can only work mornings now bc of school" |
| `question` | "whos closing saturday" |
| `unknown` | "thanks!!" |

Entities include dates, start and end times, minutes late, the shift and the coworker. All dates are resolved in the business's timezone (`America/Los_Angeles` in the test data).

## Quick start

```sh
pnpm install
cp .env.example .env     # paste your OpenRouter API key
pnpm eval --mock         # free practice run with fake models, no network
```

## How it works

| Step | Where | Notes |
| --- | --- | --- |
| **1. Dataset** | `data/messages.jsonl` | 152 realistic texts with expected answers, some of them deliberately tricky. Every label starts as `unreviewed` until a person checks it. |
| **2. Prompt** | `prompts/router.md` | Every model gets exactly the same instructions. |
| **3. Schema** | `src/schema.ts` | The Zod output shape. Portable: the real app can copy it and the prompt as-is. |
| **4. Models** | `models.json` | Kimi K2.6 (non-thinking), Claude Haiku 5.5, Gemini 3.1 Flash Lite, GPT-5.4 Nano and Ministral 3 8B, all called through [OpenRouter](https://openrouter.ai) with the Vercel AI SDK |
| **5. Score** | `src/score.ts` | Compares every answer with the label |
| **6. Report** | `reports/<date>.md` | Summary tables and a recommendation |

## What gets measured

- **Intent accuracy:** overall, and on the tricky messages
- **Confusions:** which intents get mixed up (for example `late` mistaken for `call_out`)
- **Entity accuracy:** exact dates and times
- **Valid output:** how often the answer matches the schema
- **Latency:** median and p95
- **Cost:** per 1,000 messages, from live OpenRouter prices

## Spending safety

- **Spend cap, $0 by default.** Only cached answers and free models run unless you pass `--max-spend`. No request is sent that could push spending past the cap.
- **Response cache.** Every answer is saved in `cache/`, so re-running costs nothing.
- **Mock mode.** `--mock` uses fake models, with no network and no cost.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm review` | Step through messages and approve, fix or skip each label |
| `pnpm validate` | Check the dataset format and count reviewed labels |
| `pnpm eval --mock` | Practice run with fake models (free) |
| `pnpm eval` | Real run against every model in `models.json`, and writes a report |
| `pnpm typecheck` · `pnpm lint` | Code quality |

`pnpm eval` options:

| Option | Effect |
| --- | --- |
| `--max-spend 2` | Allow up to $2 of paid calls |
| `--limit 20` | Use only the first 20 messages |
| `--models kimi,haiku` | Only models whose names contain these words |
| `--reviewed` | Only human-approved messages |
| `--concurrency 4` | Parallel requests (default from `models.json`) |
| `--offline` | Use cached model prices instead of fetching live ones |
| `--config other.json` | Use a different model list |

## Adding a model

Add an entry to `models.json` with its OpenRouter `id`, a `label`, and optional `temperature` and `providerOptions`. Then run `pnpm eval --models <name> --max-spend 1`.
