# Reliability-autonomy benchmarks

Live `qwen3.5:4b` (Ollama 0.40.17, temperature 0, thinking off, 16,384-token context) on the same Apple M5 Pro used
for the earlier business benchmark. Every case runs twice. A case passes only when every check passes. The baseline
arm is `business_integrations` at `15f8b17`, run with the same benchmark script.

## Files

| File | What it is |
| --- | --- |
| `fresh-before.json` / `fresh-after.json` | Fresh suite S01–S08. Written after every fix, run once per arm. **The honest number.** |
| `heldout-before.log`, `heldout-before-r20.json` | Held-out R01–R20 on the baseline (R01–R19 from the log, R20 from the JSON) |
| `heldout-after.log`, `heldout-after-pass2.json`, `heldout-after-pass3.json` | Held-out passes while fixing (see the checklist for each fix) |
| `heldout-after-final.json` | Held-out R01–R20 in one run on the final commit |
| `core-after-final.json` | The original 22 business cases on the final commit (regression) |
| `business-selected-after.json` | The 22 core cases after the selection changes only (first regression check) |
| `external-after.log` | Phase 1 external suite (`bench/external/reliability-after.{json,md}`) |

## Summary

| Suite | business_integrations | reliability-autonomy |
| --- | ---: | ---: |
| Fresh S01–S08 | 6/16 | **14/16** |
| Held-out R01–R20 (one run on the final commit; 9 cases fixed after their first run) | 20/40 | 39/40 |
| Core 22 | 44/44 | 43/44 (F08 #1 is document wording, model variance) |
| Phase 1 external 22 | 44/44 | 44/44 |

Deterministic selection eval (`npx tsx scripts/eval-selection.ts`, no model): unseen holdout2 11/22 → 21/22 on the
first run. Dev, test and holdout were seen while tuning and are reported only for regressions.

## Reproduce

```bash
git worktree add --detach /tmp/base business_integrations
ln -s "$PWD/node_modules" "/tmp/base/Agent Harness/node_modules"
cp scripts/benchmark-business.ts scripts/eval-selection.ts "/tmp/base/Agent Harness/scripts/"
export OLLAMA_HOST=http://127.0.0.1:11434 SCHEDULING_API_URL=http://127.0.0.1:8001
for suite in fresh heldout core; do
  npx tsx scripts/benchmark-business.ts --suite $suite --repeat 2 --out bench/reliability/$suite-after.json
  (cd "/tmp/base/Agent Harness" && npx tsx scripts/benchmark-business.ts --suite $suite --repeat 2 --out /tmp/$suite-before.json)
done
npx tsx scripts/eval-selection.ts            # seeded workspace
npx tsx scripts/eval-selection.ts --empty    # no company data
```

Mocked unit and integration tests (`npm test`) are separate from these live runs and are not evidence of task
completion with the real model.
