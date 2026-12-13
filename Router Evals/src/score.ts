import type { DatasetRow } from "./dataset.js";
import { isHard } from "./dataset.js";
import { INTENTS, type Entities, type Intent, type RouterOutput } from "./schema.js";

export type RowStatus = "ok" | "invalid" | "error" | "budget" | "no_key";

export interface RowResult {
  row: DatasetRow;
  status: RowStatus;
  output: RouterOutput | null;
  rawText: string;
  detail: string | null; // parse error or API error
  latencyMs: number | null;
  costUsd: number;
  reasoningTokens: number;
  cached: boolean;
}

export type Predicted = Intent | "invalid";
export type Confusion = Record<Intent, Record<Predicted, number>>;

export interface Metrics {
  rows: number;
  scored: number; // ok + invalid
  errors: number;
  skipped: number; // budget / no key
  intentAcc: number | null;
  hardAcc: number | null;
  hardN: number;
  temporalN: number;
  temporalExact: number | null;
  jsonValid: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  costPer1k: number | null;
  reasoningPerMsg: number | null;
  confusion: Confusion;
}

const sameInstant = (a: string | null, b: string | null): boolean =>
  a === null || b === null ? a === b : Date.parse(a) === Date.parse(b);

const sameDates = (a: string[], b: string[]): boolean => {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((d, i) => d === sb[i]);
};

export function hasTemporal(e: Entities): boolean {
  return e.dates.length > 0 || e.start !== null || e.end !== null;
}

/** Dates (as a set) and start/end (as instants) must all match. */
export function temporalMatch(expected: Entities, got: Entities | undefined): boolean {
  if (!got) return false;
  return sameDates(expected.dates, got.dates) && sameInstant(expected.start, got.start) && sameInstant(expected.end, got.end);
}

function pct(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx] ?? null;
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : num / den);

export function emptyConfusion(): Confusion {
  const c = {} as Confusion;
  for (const e of INTENTS) {
    const row = {} as Record<Predicted, number>;
    for (const p of [...INTENTS, "invalid" as const]) row[p] = 0;
    c[e] = row;
  }
  return c;
}

export function computeMetrics(results: RowResult[]): Metrics {
  const scored = results.filter((r) => r.status === "ok" || r.status === "invalid");
  const correct = (r: RowResult) => r.status === "ok" && r.output?.intent === r.row.expected_intent;
  const hard = scored.filter((r) => isHard(r.row));
  const temporal = scored.filter((r) => hasTemporal(r.row.expected_entities));
  const confusion = emptyConfusion();
  for (const r of scored) {
    const pred: Predicted = r.status === "ok" && r.output ? r.output.intent : "invalid";
    confusion[r.row.expected_intent][pred] += 1;
  }
  const lat = scored.map((r) => r.latencyMs).filter((x): x is number => x !== null);
  return {
    rows: results.length,
    scored: scored.length,
    errors: results.filter((r) => r.status === "error").length,
    skipped: results.filter((r) => r.status === "budget" || r.status === "no_key").length,
    intentAcc: ratio(scored.filter(correct).length, scored.length),
    hardAcc: ratio(hard.filter(correct).length, hard.length),
    hardN: hard.length,
    temporalN: temporal.length,
    temporalExact: ratio(
      temporal.filter((r) => r.status === "ok" && temporalMatch(r.row.expected_entities, r.output?.entities)).length,
      temporal.length,
    ),
    jsonValid: ratio(scored.filter((r) => r.status === "ok").length, scored.length),
    p50Ms: pct(lat, 50),
    p95Ms: pct(lat, 95),
    costPer1k: scored.length ? (scored.reduce((s, r) => s + r.costUsd, 0) / scored.length) * 1000 : null,
    reasoningPerMsg: scored.length ? scored.reduce((s, r) => s + r.reasoningTokens, 0) / scored.length : null,
    confusion,
  };
}

export interface Failure {
  result: RowResult;
  severity: number;
  issues: string[];
}

/** Ranks failures: invalid JSON > confidently wrong intent > wrong intent > wrong dates/times > wrong other entities. */
export function worstFailures(results: RowResult[], n: number): Failure[] {
  const out: Failure[] = [];
  for (const r of results) {
    if (r.status !== "ok" && r.status !== "invalid") continue;
    const exp = r.row.expected_entities;
    const got = r.output;
    const issues: string[] = [];
    let severity = 0;
    if (r.status === "invalid" || !got) {
      issues.push(`invalid output: ${(r.detail ?? "").split("\n")[0]?.slice(0, 80) ?? ""}`);
      severity = 10;
    } else {
      if (got.intent !== r.row.expected_intent) {
        issues.push(`intent ${got.intent} (conf ${got.confidence.toFixed(2)})`);
        severity += 5 + 3 * got.confidence;
      }
      if (hasTemporal(exp) || hasTemporal(got.entities)) {
        if (!temporalMatch(exp, got.entities)) {
          const parts: string[] = [];
          if (!sameDates(exp.dates, got.entities.dates)) parts.push(`dates [${got.entities.dates.join(",")}]`);
          if (!sameInstant(exp.start, got.entities.start)) parts.push(`start ${got.entities.start ?? "null"}`);
          if (!sameInstant(exp.end, got.entities.end)) parts.push(`end ${got.entities.end ?? "null"}`);
          issues.push(parts.join("; "));
          severity += 2;
        }
      }
      if (exp.minutes_late !== got.entities.minutes_late) {
        issues.push(`minutes_late ${got.entities.minutes_late ?? "null"}`);
        severity += 1;
      }
      if ((exp.coworker ?? "").toLowerCase() !== (got.entities.coworker ?? "").toLowerCase()) {
        issues.push(`coworker ${got.entities.coworker ?? "null"}`);
        severity += 0.5;
      }
    }
    if (severity > 0) out.push({ result: r, severity, issues });
  }
  return out.sort((a, b) => b.severity - a.severity || a.result.row.id.localeCompare(b.result.row.id)).slice(0, n);
}
