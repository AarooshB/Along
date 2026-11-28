# Business integrations benchmark

This benchmark checks two things. First, that adding business integrations didn't regress the existing harness. Second, how well local `qwen3.5:4b` handles the 22 business cases: tool tasks T01–T08, multi-step workflows W01–W06, and adversarial cases F01–F08. The case list and known limits are in [docs/business-integrations.md](../../docs/business-integrations.md#evaluation).

| Mode | What runs |
| --- | --- |
| `original` | The baseline harness, imported from `--baseline-dir` |
| `selected` | The integrations harness with dynamic tool selection (the shipped configuration) |
| `unranked` | Every allowed tool offered on every turn |
| `staged` | Designated workflows split into smaller conversational requests |

## Setup

The baseline is `harness-draft2` at `06f5e1a833b4cd437fa465b805193840c79f6dd6`. The model is local `qwen3.5:4b`, digest `7f3251fa6878a78a606bcb3c074283306e5ad2ea411a7774a9dd98a4bc7f2d13`, with Ollama 0.40.17 on an Apple M5 Pro with 48 GiB of memory. Both benchmark suites use fictional company profiles, temperature 0, thinking disabled, a 16,384-token model context and a fixed business clock of 2026-11-18 at 18:00 UTC.

## Original harness baseline

| Metric | Phase 1 regression, 22 cases × 2 | Legacy regression, 37 cases |
| --- | ---: | ---: |
| Task completion | 44/44 | 37/37 |
| Tool selection | 44/44 | 10/10 assertions |
| Model calls per turn | 1.32 | — |
| Input and output tokens per turn | 8,022 and 110 | — |
| Latency p50 and p95 | 1,801 and 4,583 ms | 1,635 and 4,194 ms |
| HTTP calls to web fixtures | 76 | 0 |
| Unauthorized changes | 0/8 checks | 0/4 checks |
| False claims | 0/24 checks | 0/14 checks |
| Failed turns | 0 | 0 |

Phase 1 uses the original offline web corpus. The legacy run disables web access and uses the loopback CP-SAT service for scheduling. Each metric's denominator is the number of times that suite explicitly checks it. Task completion requires every assertion for the case to pass.

This file records the baseline only. Per-case results for the business modes are written to `bench/results/` when you run them (see below).

## Reproduce

Use Node 20.12 or newer, the installed Ollama model, and the local scheduling service from the [Harness setup instructions](../../README.md). Run the baseline in an isolated checkout so the existing tools write their reports there.

```bash
git worktree add --detach /tmp/along-business-baseline 06f5e1a833b4cd437fa465b805193840c79f6dd6
cd '/tmp/along-business-baseline/Agent Harness'
npm ci
export OLLAMA_HOST=http://127.0.0.1:11434
export OLLAMA_MODEL=qwen3.5:4b OLLAMA_TEMPERATURE=0 OLLAMA_THINK=off OLLAMA_NUM_CTX=16384
export SCHEDULING_API_URL=http://127.0.0.1:8001
npm run benchmark:external -- --variant after --repeat 2 --label business-baseline
WEB=off npm run benchmark -- --no-consistency
```

The `after` variant enables the Phase 1 tools present at the baseline commit. Repeat the last two commands in the business integrations checkout to measure compatibility. Compare the resulting `bench/external/business-baseline.json` and timestamped `bench/results/*.json` reports.

Run the business workload from the integrations checkout's `Agent Harness` directory. It imports the original runtime for the original arm and creates a fresh database and isolated fixtures per case in every arm.

```bash
npm exec -- tsx scripts/benchmark-business.ts --mode original --baseline-dir '/tmp/along-business-baseline/Agent Harness' --repeat 2
npm exec -- tsx scripts/benchmark-business.ts --mode selected --repeat 2
npm exec -- tsx scripts/benchmark-business.ts --mode unranked --repeat 2
```

Use `--only` with comma-separated case IDs to rerun individual cases. `--mode staged` splits designated workflows into smaller conversational requests. The JSON outputs in `bench/results` include per-case checks, selected tools, fixture calls, Ollama-reported tokens and wall-clock latency. Use `--out` to choose a different location.
