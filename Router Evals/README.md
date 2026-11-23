# along-evals

## What is this?

Along is a text-message assistant for small businesses with hourly staff. Workers text it things like "sick, can't come in today" or "running 15 min late."

When a text comes in, an AI model has to work out two things:

1. **What kind of message it is.** There are six kinds: calling out sick (`call_out`), asking for time off (`time_off`), running late (`late`), sharing when they can work (`availability`), asking a question (`question`), or none of these (`unknown`).
2. **What the details are.** That means dates, times, how many minutes late, which shift, which coworker.

Many AI models can do this job. This project tests several of them on the same messages and shows which one is the most accurate, fastest and cheapest. It doesn't build the Along app itself.

## How it works

1. **Test messages.** `data/messages.jsonl` holds 152 realistic texts, each saved with the correct answer. Some are deliberately tricky. Every answer starts out marked "unreviewed" until a person checks it by hand.
2. **Same instructions for every model.** `prompts/router.md` explains the job to the model. Every model gets exactly the same instructions.
3. **Same answer format.** `src/schema.ts` defines the shape every answer must have. The real app can copy this file and the prompt as they are.
4. **The models.** `models.json` lists the models being compared: Kimi K2.6, Claude Haiku 5.5, Gemini 3.1 Flash Lite, GPT-5.4 Nano and Ministral 8B. They're all called through OpenRouter, one service that reaches many AI providers.
5. **Run and score.** Each model answers every message, and its answers are compared with the correct ones.
6. **Report.** A summary is written to `reports/<date>.md`, with a recommendation for which model to use.

## What gets measured

- **Accuracy:** how often the model picked the right kind of message, including on the tricky ones.
- **Mix-ups:** which kinds of message get confused with each other (for example "late" mistaken for "call out").
- **Dates and times:** whether the model got the dates and times exactly right.
- **Valid answers:** how often the model returned an answer in the correct format.
- **Speed:** a typical response time, and the slowest 5%.
- **Cost:** what 1,000 messages would cost, based on live prices.

## Money safety

- **Saved answers.** Every model answer is saved in `cache/`. Running the test again reuses saved answers and costs nothing.
- **Spend cap.** By default the spend cap is **$0**, so only saved answers and free models run. To spend real money, set a limit, for example `--max-spend 2`. The tool won't send a request that could push spending past that limit.
- **Practice mode.** `--mock` runs everything against fake models, with no internet and no cost.

## Getting started

```sh
pnpm install
cp .env.example .env    # then paste your OpenRouter API key into .env
```

## Commands

| Command | What it does |
|---|---|
| `pnpm review` | Go through the test messages one at a time and approve, fix or skip each correct answer. |
| `pnpm validate` | Check the test messages for format errors and show how many have been reviewed. |
| `pnpm eval --mock` | Practice run with fake models. Free. |
| `pnpm eval` | Real run against all the models, writing a report. |

Useful options for `pnpm eval`:

- `--max-spend 2`: allow up to $2 of spending.
- `--limit 20`: only use the first 20 messages.
- `--models kimi,haiku`: only test models whose names contain these words.
- `--reviewed`: only use messages a person has approved.
