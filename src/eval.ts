// pnpm eval [--limit N] [--models substr,substr] [--max-spend USD] [--concurrency N] [--mock] [--offline] [--reviewed] [--config models.json]
//
// Spend safety: default --max-spend is 0, so only cached responses and free models run.
// Any paid call must fit (worst case) inside the cap before it is sent.
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import pLimit from "p-limit";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { z } from "zod";
import type { LanguageModel } from "ai";
import { loadDataset, type DatasetRow } from "./dataset.js";
import { loadModels, type ModelConfig } from "./config.js";
import { getPricing, costUsd, type Price } from "./pricing.js";
import { cacheKey, readCache, writeCache } from "./cache.js";
import { Budget, lifetimeSpendUsd } from "./budget.js";
import { callWithRetry, describeError } from "./call.js";
import { loadSystemPrompt, userMessage } from "./prompt.js";
import { RouterOutput } from "./schema.js";
import { computeMetrics, type RowResult } from "./score.js";
import { renderReport, type ModelRun } from "./report.js";
import { MOCK_MODELS, mockModel } from "./mock.js";

const { values: args } = parseArgs({
  options: {
    limit: { type: "string" },
    models: { type: "string" },
    "max-spend": { type: "string", default: "0" },
    concurrency: { type: "string" },
    mock: { type: "boolean", default: false },
    offline: { type: "boolean", default: false },
    reviewed: { type: "boolean", default: false },
    config: { type: "string", default: "models.json" },
  },
});

const num = (s: string | undefined, name: string): number | null => {
  if (s === undefined) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number`);
  return n;
};

interface Target {
  cfg: ModelConfig;
  price: Price;
  model: LanguageModel | null; // null = no API key; only cached results available
  mock: boolean;
}

async function main(): Promise<void> {
  const limit = num(args.limit, "limit");
  const cap = num(args["max-spend"], "max-spend") ?? 0;
  const modelsFile = loadModels(args.config);
  const concurrency = num(args.concurrency, "concurrency") ?? modelsFile.concurrency;
  const system = loadSystemPrompt();

  let rows: DatasetRow[] = loadDataset();
  const totalRows = rows.length;
  if (args.reviewed) rows = rows.filter((r) => r.label_status === "reviewed");
  if (limit !== null) rows = rows.slice(0, limit);
  const reviewedRows = rows.filter((r) => r.label_status === "reviewed").length;

  const filters = args.models?.split(",").map((s) => s.trim()).filter(Boolean);
  const pick = (id: string) => !filters || filters.some((f) => id.includes(f));

  let targets: Target[];
  if (args.mock) {
    targets = MOCK_MODELS.filter((m) => pick(m.cfg.id)).map((m) => ({ cfg: m.cfg, price: m.price, model: mockModel(m.cfg.id, m.errRate, rows), mock: true }));
  } else {
    const pricing = await getPricing({ offline: args.offline });
    const apiKey = process.env.OPENROUTER_API_KEY?.trim();
    const openrouter = apiKey ? createOpenRouter({ apiKey, compatibility: "strict" }) : null;
    targets = modelsFile.models.filter((m) => pick(m.id)).map((cfg) => {
      const price = pricing[cfg.id];
      if (!price) throw new Error(`Model "${cfg.id}" is not on OpenRouter's current model list. Fix models.json.`);
      return { cfg, price, model: openrouter ? openrouter.chat(cfg.id, { usage: { include: true } }) : null, mock: false };
    });
    if (!openrouter) console.warn("OPENROUTER_API_KEY not set: using cached responses only.");
  }
  if (targets.length === 0) throw new Error("No models selected.");

  const budget = new Budget(args.mock ? Infinity : cap);
  const schemaJson = z.toJSONSchema(RouterOutput);
  const gate = pLimit(concurrency);
  let done = 0;
  const total = rows.length * targets.length;
  const tick = () => {
    done++;
    if (process.stderr.isTTY) process.stderr.write(`\r${done}/${total} calls`);
  };

  const runs: ModelRun[] = await Promise.all(
    targets.map(async (t): Promise<ModelRun> => {
      const results = await Promise.all(
        rows.map((row) =>
          gate(async (): Promise<RowResult> => {
            const prompt = userMessage(row);
            const key = cacheKey([t.cfg.id, t.cfg.mode, t.cfg.temperature ?? null, t.cfg.providerOptions, modelsFile.maxOutputTokens, system, prompt, schemaJson]);
            const base = { row, reasoningTokens: 0, costUsd: 0 };
            const cached = t.mock ? null : readCache(t.cfg.id, key);
            if (cached) {
              tick();
              const parsed = cached.output === null ? null : RouterOutput.safeParse(cached.output);
              const output = parsed?.success ? parsed.data : null;
              return {
                ...base,
                status: output ? "ok" : "invalid",
                output,
                rawText: cached.rawText,
                detail: cached.parseError,
                latencyMs: cached.latencyMs,
                costUsd: costUsd(t.price, cached.usage),
                reasoningTokens: cached.usage.reasoning,
                cached: true,
              };
            }
            if (!t.model) {
              tick();
              return { ...base, status: "no_key", output: null, rawText: "", detail: null, latencyMs: null, cached: false };
            }
            const estimate = Budget.estimate(t.price, system.length + prompt.length, modelsFile.maxOutputTokens);
            if (!budget.tryReserve(estimate)) {
              tick();
              return { ...base, status: "budget", output: null, rawText: "", detail: `needs ≤$${estimate.toFixed(5)}`, latencyMs: null, cached: false };
            }
            let actual = 0;
            try {
              const call = await callWithRetry(t.model, t.cfg, system, prompt, modelsFile.maxOutputTokens);
              actual = costUsd(t.price, call.usage);
              if (!t.mock) {
                writeCache(t.cfg.id, key, { modelId: t.cfg.id, rowId: row.id, ...call, createdAt: new Date().toISOString() });
              }
              return {
                ...base,
                status: call.output ? "ok" : "invalid",
                output: call.output,
                rawText: call.rawText,
                detail: call.parseError,
                latencyMs: call.latencyMs,
                costUsd: actual,
                reasoningTokens: call.usage.reasoning,
                cached: false,
              };
            } catch (err) {
              return { ...base, status: "error", output: null, rawText: "", detail: describeError(err), latencyMs: null, cached: false };
            } finally {
              if (!t.mock) budget.settle(estimate, actual, { modelId: t.cfg.id, rowId: row.id });
              tick();
            }
          }),
        ),
      );
      return { id: t.cfg.id, label: t.cfg.label, results };
    }),
  );
  if (process.stderr.isTTY) process.stderr.write("\n");

  // Console summary
  for (const run of runs) {
    const m = computeMetrics(run.results);
    const fresh = run.results.filter((r) => !r.cached && (r.status === "ok" || r.status === "invalid")).length;
    const errs = run.results.filter((r) => r.status === "error");
    console.log(
      `${run.label.padEnd(28)} scored ${String(m.scored).padStart(3)}/${m.rows}  intent ${m.intentAcc === null ? "  –  " : (m.intentAcc * 100).toFixed(1) + "%"}  fresh ${fresh}  skipped ${m.skipped}  errors ${m.errors}`,
    );
    if (errs[0]) console.log(`  first error: ${errs[0].detail ?? ""}`);
  }
  const skippedBudget = runs.flatMap((r) => r.results).filter((r) => r.status === "budget").length;
  if (skippedBudget) console.log(`\n${skippedBudget} calls skipped by the $${cap} spend cap. Pass --max-spend <usd> to allow paid calls.`);
  if (!args.mock) console.log(`Spent this run: $${budget.spentUsd.toFixed(4)} | lifetime (cache/spend.jsonl): $${lifetimeSpendUsd().toFixed(4)}`);

  const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const md = renderReport({ date, runs, mock: args.mock, totalRows, reviewedRows, spentUsd: args.mock ? 0 : budget.spentUsd, capUsd: args.mock ? 0 : cap, limit });
  mkdirSync("reports", { recursive: true });
  const path = `reports/${date}${args.mock ? "-mock" : ""}.md`;
  writeFileSync(path, md);
  console.log(`Report: ${path}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
