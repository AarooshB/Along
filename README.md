# along-evals

Picks the LLMs Along uses for intent routing and entity extraction. This is a model eval only: no app code.

## Setup

```sh
pnpm install
cp .env.example .env   # add OPENROUTER_API_KEY (only needed for uncached calls)
```

## Commands

| Command | What it does |
|---|---|
| `pnpm review` | Walk unreviewed/skipped rows: **a**ccept, **e**dit in `$EDITOR` (zod-validated), **s**kip, **q**uit. Saves after every row. `--hard` shows only hard rows, `--all` includes reviewed ones, `--id m042` shows a single row. |
| `pnpm validate` | Schema-check the dataset and show review progress. |
| `pnpm eval` | Run every model in `models.json` and write `reports/<date>.md`. |
| `pnpm eval --mock` | Full pipeline against fake models. No network, no cost. Writes `reports/<date>-mock.md`. |

### `pnpm eval` flags

- `--max-spend <usd>`: hard spend cap for the run. **Default 0**: only cached responses and free (`:free`) models run, and paid calls are reported as "Skipped". A call is sent only if its worst-case cost (prompt + `maxOutputTokens`) still fits under the cap.
- `--limit N`: first N rows only.
- `--models kimi,haiku`: substring filter on model IDs.
- `--reviewed`: only rows you've approved.
- `--concurrency N`: overrides `models.json` (default 4).
- `--config path.json`: an alternate models file.
- `--offline`: use cached pricing.

Responses are cached in `cache/responses/`, keyed by model, settings, system prompt, message and schema. A rerun costs nothing unless one of those changed. Every paid call is appended to `cache/spend.jsonl`.

## Files

- `src/schema.ts`: the router output schema `{ intent, entities, confidence }`. Depends only on zod and is meant to be copied into the app.
- `prompts/router.md`: the system prompt, identical for every model. It also defines the date conventions the labels follow (e.g. "next fri" = nearest upcoming Friday).
- `data/messages.jsonl`: 152 labeled messages. Every label starts as `unreviewed`. Rows whose `notes` start with `[hard]` are deliberately ambiguous.
- `src/scripts/build-dataset.ts`: generates the dataset, computing dates from each row's reference time (America/Los_Angeles, DST-aware). It refuses to overwrite existing reviews without `--force`.
- `models.json`: the candidate models. The IDs were checked against OpenRouter's live `/api/v1/models` on 2026-11-21.

## Metrics

Intent accuracy, accuracy on hard rows, a per-intent confusion matrix, date/time exact match (the date set and the start/end instants must all match), JSON validity rate, p50/p95 latency, cost per 1,000 messages (token usage × live OpenRouter pricing), and reasoning tokens per message (to confirm "non-thinking" is really off). Each is reported for reviewed rows and for all rows.
