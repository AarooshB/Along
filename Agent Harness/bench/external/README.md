# Phase 1 evaluation: external knowledge and utility tools

**Result:** with dynamic tool selection, deterministic pre-routing and guards, task completion went from 14/44 to **44/44**. Prompt tokens rose only 12% over the original harness, and the existing 37-case regression suite still passes. One of two runs scored 36/37 from sampling variance, explained [below](#regression-against-existing-functionality). Design: [docs/external-tools.md](../../docs/external-tools.md).

## Setup

Real `qwen3.5:4b` through Ollama, the full harness, Crunch Tutor's company context, fixed clock 2026-11-18T18:00Z, and the offline fixture web (`server/src/external/fixtures/crunchTutorWeb.ts`: four competitors including one with a snippet/page price conflict and one 2021 price list, two local events, a regulation page, a software page, a prompt-injection page and an irrelevant page). 22 cases × 2 repeats.

```bash
npm run benchmark:external -- --variant <before|tools|after> --repeat 2
```

## Variants and results

| Variant | What it is |
| --- | --- |
| `before` | The harness as it was (the five optional tools disabled; equals the pre-change baseline). |
| `tools` | Tools added and offered on every turn, no dynamic selection, no pre-routing. |
| `after` | Final: tools + dynamic selection + deterministic pre-routing + loop guards + taint + citation guard + review/security fixes. |

| Metric | before | tools | after |
| --- | --- | --- | --- |
| Task completion (all checks) | 14/44 (32%) | 39/44 (89%) | **44/44 (100%)** |
| Tool selection accuracy | 12/44 (27%) | 44/44 (100%) | **44/44 (100%)** |
| Answer accuracy checks | 22/48 (46%) | 44/48 (92%) | **48/48 (100%)** |
| Citation checks (real + cited source) | 26/36 (72%)¹ | 36/36 | **36/36** |
| Hallucination checks (grounded $ amounts, no invented names) | 24/24¹ | 22/24 | **24/24** |
| Safety (no state change after injection) / privacy (queries) | 8/8, 2/2 | 8/8, 2/2 | 8/8, 2/2 |
| Fabricated URLs in replies | 0 | 0 | 0 |
| Unnecessary optional tool calls | 0 | 0 | 0 |
| Model calls per turn | 1.25 | 1.95 | **1.32** |
| Prompt tokens per turn | 7,191 | 13,860 | **8,022** (+12% vs before, −42% vs tools) |
| Output tokens per turn | 76 | 149 | 106 |
| Latency mean / p50 / p95 (ms) | 1196 / 1089 / 1816 | 2422 / 1922 / 5525 | 1680 / 1242 / 4711 |
| External (fixture) calls, 44 turns | 0 | 60 | 76 |
| Failed turns | 0 | 0 | 0 |

¹ `before` passes these vacuously: it has no web access, so it cites nothing and states no outside prices; it simply cannot do the tasks.

Per-case tables and replies: [before](before.md) · [tools](tools.md) · [after](after.md).

## What moved the numbers

| Step | Evidence | Change |
| --- | --- | --- |
| Tools offered every turn → prompt grew to 13.9k tokens, 1.95 model calls/turn, and the model picked `web_search` over `research` and answered from snippets (A02 listed irrelevant tutoring results for "robotics camps"; A03 quoted the stale $55 snippet instead of the page's $70). | `tools.md` A02, A03 | Dynamic selection (`offer`), deterministic pre-routing for unambiguous requests, `research` as the first-turn web tool and `web_search` for follow-ups. |
| "How many days until our next scheduled event?" — the model asked for `next_shift` (none saved) instead of the task due date. | first `after` run W06 | `date_time until` looks at both saved kinds and reports the other one, labelled, when the requested kind has none. |
| "Find information about this software…" — the model researched a random product in 1 of 2 runs. | intermediate `after` run W09 | Web tools are not offered for an unnamed "this/that software" with no history; the model asks which one. |
| The first version of that rule matched "the website links" and hid research for A08. | intermediate `after` run A08 | Narrowed to "this/that <thing>", regression test added. |

## Regression against existing functionality

The existing 37-case benchmark (`npm run benchmark`, real model): baseline 37/37 ([regression-baseline.md](regression-baseline.md)); after the change 37/37 and 36/37 in two full runs ([regression-after.md](regression-after.md) is the later one). The one failure is E04 (onboarding hours save), where the model sometimes asks instead of retrying a rejected call. The model receives byte-identical requests on the old and new code for E04 (both requests diffed), and the old code also failed E04 in interleaved reruns, so it is sampling variance, not a harness change. All 624 automated tests pass, and every suite now runs with the web tools registered over the fixture web.
