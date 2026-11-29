# reliability-autonomy — live checklist

Branch `reliability-autonomy` (from `business_integrations` @ 15f8b17). Scope: the Phase 2 + Phase 4 brief
(harness reliability + business integrations). `business_integrations` already shipped a first pass
(registry metadata, ranking, approvals, ledger, providers, 22-case benchmark at 44/44). This branch
hardens it where the brief and an independent review find gaps, and measures honestly.

Each item is committed when done. To resume: read this file, pick the first unchecked item.

Legend: `[x]` done and committed · `[~]` in progress · `[ ]` not started

## Stage A — review and baseline
- [x] Create branch, baseline `npm test` (32 files / 666 tests pass) and `npm run typecheck` (clean)
- [ ] Architecture review: list real gaps against the brief (written below under "Gaps found")
- [ ] Held-out tool-selection eval (paraphrases not written against the ranker) — deterministic, no model
- [ ] Improve selection robustness on the held-out set without regressing existing suites

## Stage B — execution reliability
- [ ] Uncertain-write reconciliation: a pending/uncertain ledger entry is verified before any re-run
- [ ] Malformed tool-call recovery tests (bad JSON, wrong types, unknown tool, string-encoded args)
- [ ] Tool timeout / provider-unavailable / cancellation behaviour covered by tests
- [ ] Turn-level execution budget + loop detection covered (repeated failing write, ping-pong)
- [ ] Token accounting in traces (per-turn input/output totals, context section sizes)

## Stage C/D — integrations
- [ ] Gaps in documents/files/spreadsheets/email/browser found in review fixed (see list)
- [ ] Provider health / capability endpoint covers every provider

## Stage E — evaluation
- [ ] New adversarial benchmark cases (timeouts, malformed calls, conflicting info, large docs, partial
      workflows, wrong verification, token blow-up, second company profile)
- [ ] New metrics in the business benchmark (duplicate execution, failure recovery, unnecessary
      clarification, hallucinated success, context bytes)
- [ ] Live `qwen3.5:4b` run: before (business_integrations HEAD) vs after (this branch)
- [ ] Full regression: `npm test`, typecheck, build:web, external benchmark
- [ ] Docs: business-integrations.md, architecture.md, CLAUDE.md, known limitations, next steps

## Gaps found
(filled in during review)

## Log
- 2026-11-28: branch created, baseline green.
