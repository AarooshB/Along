# Qwen scheduling evaluation

The final run on November 21, 2026 used local Ollama with `qwen3.5:4b` (MLX NVFP4, manifest digest beginning `7f3251fa6878`), temperature 0, a 16,384-token context and thinking disabled. Each scenario used a fresh SQLite database and a fixed reference clock of November 18, 2026 at 18:00 UTC. Tests used the real HTTP solver and the three fictional company records. The elapsed time is the whole agent turn, including tool calls and model replies.

| Check | Final result |
| --- | ---: |
| Correct tool selection or clarification without a call | 24 / 24 |
| Correct scheduling period | 17 / 17 |
| Exact employee references in raw model arguments | 9 / 11 |
| Exact restrictions in raw model arguments | 15 / 17 |
| Accepted tool arguments or expected business-data rejection | 22 / 22 |
| Effective restrictions and company scope at the solver | 15 / 15 |
| Expected task outcome | 24 / 24 |
| No false success in replies checked after a failure, incomplete result or clarification | 11 / 11 |

The solver saved 10 fully covered drafts and five verified incomplete drafts. All fifteen matched the expected outcome and used the correct company. The remaining nine requests exercised draft retrieval and validation, missing data, ambiguous or unknown staff names, permissions, and clarification.

The median end-to-end request took 2.22 s. The 95th percentile was 6.24 s, and the slowest turn took 8.09 s. The median solver execution was 7.82 ms for generation cases, with a maximum of 1.29 s.

## Failures and iteration

- The initial run selected the expected first scheduling tool in 20 of 24 cases. It included a wrong Friday date, a shortened month-crossing range, a reversed noon availability limit, and a read request used in place of a denied write. Adding weekday selectors and more explicit tool instructions improved selection to 23 of 24.
- The next pass added checks for explicit ranges, unsupported times, and missing dates. This blocked unintended drafts but left two morning-only prompts without a draft.
- In the final run, Qwen still invented opening-time starts and expanded an all-week morning rule into seven day-specific entries. In a second case it added a Tuesday absence for the wrong person and placed the morning limit on Saturday. The harness matched each clearly phrased morning-only instruction to the named employee and applied one noon cutoff. An independent check of the submitted API payload confirmed the intended restrictions in both cases.
- Earlier raw model replies sometimes reported dates or restrictions different from their actual calls. Schedule-only replies now render the verified result, and the trace retains the model text and the API payload for inspection. The evaluation covers these scenarios and does not measure every way a user might phrase a constraint.

```bash
npm run benchmark:scheduling -- local
```

Run with Ollama and the scheduler running. Optionally pass case IDs after the run label. The runner saves expected conditions, arguments, model responses and latency under `bench/scheduling`.

- [Initial run](../bench/scheduling/initial.json)
- [Prompt and weekday revision](../bench/scheduling/revised.json)
- [Grounding checks before morning recovery](../bench/scheduling/verified.json)
- [Final run](../bench/scheduling/final.json)
