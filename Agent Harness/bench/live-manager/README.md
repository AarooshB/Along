# Local live manager runs

`scripts/live-manager.ts` texts the real manager conversation locally: the real `qwen3.5:4b` model, the real
solver, the Crunch Tutor seed and the business tools from `.env`. Each conversation gets a fresh temporary
database and its own in-process manager app and key, so it never touches the Photon thread or
`.data/crunch-tutor.db`. Use it before asking the owner to test on the phone.

```bash
# Ollama and the solver must be up (./launch.sh reliability-autonomy starts the solver on :8001)
npx tsx scripts/live-manager.ts bench/live-manager/conversations.json --out bench/live-manager/runN
npx tsx scripts/live-manager.ts bench/live-manager/heldout.json --out bench/live-manager/heldout-runN
npx tsx scripts/live-manager.ts <file> --only sheet-steps,email-draft --events   # full trace per turn
```

Each run writes `transcript.md` (read this: every reply, the tools used, errors, and the reply guard with
what the model originally said) and `results.json`.

- `conversations.json` covers every feature, including the owner's real failed texts. The fixes on
  2026-12-13 were written against it.
- `long.json` is one 31-text day that asks about early details at the end (long-context check).
  The transcript shows each turn's prompt size and stored history length.
- `heldout.json` uses wording the fixes were *not* written against. Don't tune code to it; use it to
  check that fixes generalize.

Every failure found here gets a regression test (`server/tests/manager-crunch-tutor.test.ts`,
`business-entrance.test.ts`) before the fix.
