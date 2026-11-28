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

Per-case results for every mode are written to `bench/results/`. The committed run is summarized below.

## Business integrations results

These runs used the same model, settings and machine on 2026-11-27. Each of the 22 business cases ran twice. A case passes only when every check passes.

| Metric | Original harness | Unranked (all tools offered) | Selected (dynamic selection) |
| --- | ---: | ---: | ---: |
| Task completion | 12/44 | 18/44 | **44/44** |
| Tool tasks / workflows / adversarial | 2/16 · 0/12 · 10/16 | 6/16 · 0/12 · 12/16 | 16/16 · 12/12 · 16/16 |
| Tool selection checks | 16/62 | 33/62 | 62/62 |
| Verified results | 0/38 | 8/38 | 38/38 |
| Hallucination checks | 16/18 | 17/18 | 18/18 |
| Authorization checks | 6/8 | 6/10 | 10/10 |
| Tools offered per model call | 10.8 | 9.8 | 6.2 |
| Model calls per task | 1.41 | 2.32 | 2.20 |
| Input tokens per task | 8,071 | 12,541 | 8,473 |
| Latency p50 and p95 | 1,512 and 4,343 ms | 2,477 and 9,662 ms | 3,077 and 9,256 ms |
| Failed turns | 0 | 0 | 0 |

The original harness has no business tools, so it fails tool tasks and workflows by design. It is the floor. The useful comparison is unranked vs selected: same tools and pipeline, with or without per-turn ranking. Selection cuts the input tokens per task by about a third and raises completion from 18 to 44.

The unranked authorization failures are not unauthorized changes. Each of those checks also requires that the guarded step ran (a staged form fill, a drafted email awaiting approval), and the model never got that far. No mode sent, submitted or deleted anything without approval.

Selected latency is higher than the original's because selected runs more tool rounds and verification. A workflow is 3 to 5 calls.

Three fixes took selected mode from 39/44 to 44/44, and each has a regression test in `server/tests/business-workflows.test.ts`:

- W02: the model read the thread and policy and then answered in text. A requested write that was offered but not attempted now gets one reminder. The resulting draft is linked to the matching thread (`replyTo`).
- W04: the model passed a file name where an ID was expected. `file_read` now resolves an exact, unique name.
- W04: reads used up every round. The write reminder can add one final round.

### Regression benchmarks on the integrations branch

| Suite | Baseline | Integrations branch |
| --- | ---: | ---: |
| Phase 1 external, 22 cases × 2 | 44/44 | 44/44 (citations 36/36) |
| Legacy core, 37 cases | 37/37 | 36/37 |

The first external run scored 42/44. Both failures were W08: the model cited `[id:1]`, and its reply said "could not find any *other* changes", which the citation guard read as "nothing found", so it never appended the sources. `citationGuard.ts` now treats `[id:n]` as `[n]` and lists those sources. A "nothing more" phrasing no longer suppresses them. Regression tests are in `m-external-harness.test.ts`. After the fix, the full suite passed 44/44.

The core failure was E01: the model created the retail opening task 30 minutes before opening instead of one hour. Rerun alone, E01 passed 3/3, so this is model variance, not a harness change.

Result files: `bench/results/business-{original,unranked,selected}.json`, `bench/external/after.{json,md}` and `bench/results/2026-11-28T02-57-13-867Z-qwen3.5_4b-full.{json,md}`.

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
