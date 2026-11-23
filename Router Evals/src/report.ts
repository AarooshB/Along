import { INTENTS } from "./schema.js";
import { computeMetrics, worstFailures, type Metrics, type Predicted, type RowResult } from "./score.js";

export interface ModelRun {
  id: string;
  label: string;
  results: RowResult[];
}

const pc = (x: number | null) => (x === null ? "–" : `${(x * 100).toFixed(1)}%`);
const ms = (x: number | null) => (x === null ? "–" : `${Math.round(x)} ms`);
const usd = (x: number | null) => (x === null ? "–" : `$${x < 0.1 ? x.toFixed(4) : x.toFixed(2)}`);
const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

function table(runs: ModelRun[], filter: (r: RowResult) => boolean): string {
  const head =
    "| Model | n scored | Intent acc | Hard acc | Date/time exact | JSON valid | p50 | p95 | $ / 1k msgs | Reasoning tok/msg | Errors | Skipped |\n" +
    "|---|---|---|---|---|---|---|---|---|---|---|---|";
  const lines = runs.map((run) => {
    const m = computeMetrics(run.results.filter((r) => filter(r)));
    return `| ${run.label} | ${m.scored} | ${pc(m.intentAcc)} | ${pc(m.hardAcc)} (n=${m.hardN}) | ${pc(m.temporalExact)} (n=${m.temporalN}) | ${pc(m.jsonValid)} | ${ms(m.p50Ms)} | ${ms(m.p95Ms)} | ${usd(m.costPer1k)} | ${m.reasoningPerMsg === null ? "–" : m.reasoningPerMsg.toFixed(0)} | ${m.errors} | ${m.skipped} |`;
  });
  return [head, ...lines].join("\n");
}

function confusionTable(m: Metrics): string {
  const cols: Predicted[] = [...INTENTS, "invalid"];
  const head = `| expected \\ predicted | ${cols.join(" | ")} |\n|---|${cols.map(() => "---").join("|")}|`;
  const lines = INTENTS.map((e) => `| **${e}** | ${cols.map((p) => (m.confusion[e][p] === 0 ? "·" : String(m.confusion[e][p]))).join(" | ")} |`);
  return [head, ...lines].join("\n");
}

interface Pick {
  label: string;
  reason: string;
}

/** Router: cheapest model within 3 pts of the best intent accuracy (JSON valid ≥95%). Agent: best intent+date/time average. */
export function recommend(runs: ModelRun[], filter: (r: RowResult) => boolean): { router: Pick | null; agent: Pick | null } {
  const scoredRuns = runs
    .map((run) => ({ run, m: computeMetrics(run.results.filter((r) => filter(r))) }))
    .filter(({ m }) => m.scored > 0 && m.scored >= 0.9 * (m.scored + m.errors + m.skipped) && m.intentAcc !== null);
  if (scoredRuns.length === 0) return { router: null, agent: null };

  const valid = scoredRuns.filter(({ m }) => (m.jsonValid ?? 0) >= 0.95);
  const pool = valid.length ? valid : scoredRuns;
  const best = Math.max(...pool.map(({ m }) => m.intentAcc ?? 0));
  const near = pool
    .filter(({ m }) => (m.intentAcc ?? 0) >= best - 0.03)
    .sort((a, b) => (a.m.costPer1k ?? Infinity) - (b.m.costPer1k ?? Infinity) || (a.m.p95Ms ?? Infinity) - (b.m.p95Ms ?? Infinity));
  const r = near[0];

  const agentScore = (m: Metrics) => ((m.intentAcc ?? 0) + (m.temporalExact ?? 0)) / 2;
  const a = [...pool].sort((x, y) => agentScore(y.m) - agentScore(x.m) || (y.m.hardAcc ?? 0) - (x.m.hardAcc ?? 0))[0];

  return {
    router: r
      ? {
          label: r.run.label,
          reason: `${pc(r.m.intentAcc)} intent accuracy (best is ${pc(best)}) at ${usd(r.m.costPer1k)}/1k msgs, p95 ${ms(r.m.p95Ms)}, ${pc(r.m.jsonValid)} valid JSON.`,
        }
      : null,
    agent: a
      ? {
          label: a.run.label,
          reason: `Highest combined intent (${pc(a.m.intentAcc)}) and date/time exact match (${pc(a.m.temporalExact)}), hard-row accuracy ${pc(a.m.hardAcc)}.`,
        }
      : null,
  };
}

export function renderReport(opts: {
  date: string;
  runs: ModelRun[];
  mock: boolean;
  totalRows: number;
  reviewedRows: number;
  spentUsd: number;
  capUsd: number;
  limit: number | null;
}): string {
  const { runs, reviewedRows } = opts;
  const reviewed = (r: RowResult) => r.row.label_status === "reviewed";
  const allRows = () => true;
  const recBasis = reviewedRows >= 30 ? reviewed : allRows;
  const rec = recommend(runs, recBasis);

  const out: string[] = [];
  out.push(`# Router model eval — ${opts.date}${opts.mock ? " (MOCK DATA)" : ""}`);
  out.push("");
  if (opts.mock) out.push("> **Mock run.** These numbers come from fake models in `src/mock.ts` and only verify the pipeline. They say nothing about real models.\n");
  out.push(`- Dataset: ${opts.totalRows} rows${opts.limit ? ` (run limited to first ${opts.limit})` : ""}, **${reviewedRows} reviewed** by hand.`);
  out.push(`- Prompt: \`prompts/router.md\`, schema: \`src/schema.ts\` (same for every model).`);
  out.push(`- Spend this run: $${opts.spentUsd.toFixed(4)} of a $${opts.capUsd.toFixed(2)} cap. Cached responses cost nothing; "Skipped" = not run because of the spend cap or a missing API key.`);
  out.push(`- Cost per 1k is computed from token usage × live OpenRouter pricing. Latency is wall-clock from the original (uncached) call.`);
  if (reviewedRows < 30) out.push(`- ⚠️ Fewer than 30 rows are reviewed, so recommendations use **unreviewed** labels and are provisional.`);
  out.push("");

  out.push("## Recommendation\n");
  if (!rec.router || !rec.agent) {
    out.push("No recommendation: no model has results for at least 90% of rows. Raise `--max-spend` or populate the cache.\n");
  } else {
    out.push(`- **Router tier:** ${rec.router.label}. ${rec.router.reason}`);
    out.push(`- **Agent tier:** ${rec.agent.label}. ${rec.agent.reason}`);
    out.push("");
  }

  out.push("## Results: reviewed rows\n");
  out.push(reviewedRows === 0 ? "_No reviewed rows yet. Run `pnpm review`._\n" : table(runs, reviewed) + "\n");
  out.push("## Results: all rows\n");
  out.push(table(runs, allRows) + "\n");
  out.push("Date/time exact: rows whose label has dates/start/end. The dates must match as a set, and start/end must match as instants. Invalid JSON counts as a miss everywhere.\n");

  out.push("## Confusion matrices (all rows)\n");
  for (const run of runs) {
    const m = computeMetrics(run.results);
    if (m.scored === 0) continue;
    out.push(`### ${run.label}\n`);
    out.push(confusionTable(m) + "\n");
  }

  out.push("## 20 worst failures per model (all rows)\n");
  for (const run of runs) {
    const fails = worstFailures(run.results, 20);
    out.push(`### ${run.label}\n`);
    if (fails.length === 0) {
      out.push(computeMetrics(run.results).scored === 0 ? "_Not run._\n" : "_No failures._\n");
      continue;
    }
    out.push("| id | text | expected | problems | label |\n|---|---|---|---|---|");
    for (const f of fails) {
      const r = f.result.row;
      out.push(`| ${r.id} | ${esc(r.text)} | ${r.expected_intent} | ${esc(f.issues.join("; "))} | ${r.label_status}${r.notes.startsWith("[hard]") ? ", hard" : ""} |`);
    }
    out.push("");
  }
  return out.join("\n");
}
