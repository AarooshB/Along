// Hard spend cap. A call may only start if (spent + in-flight reservations + its own
// worst-case estimate) stays within the cap. With cap = 0 only free models can run.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import type { Price } from "./pricing.js";

const LEDGER = "cache/spend.jsonl";

export class Budget {
  private spent = 0;
  private reserved = 0;
  constructor(readonly capUsd: number) {}

  static estimate(price: Price, promptChars: number, maxOutputTokens: number): number {
    // ~3 chars/token is conservative for English and Spanish SMS-sized text.
    const inTok = Math.ceil(promptChars / 3);
    return inTok * price.prompt + maxOutputTokens * Math.max(price.completion, price.reasoning);
  }

  tryReserve(estimate: number): boolean {
    if (this.spent + this.reserved + estimate > this.capUsd) return false;
    this.reserved += estimate;
    return true;
  }

  settle(estimate: number, actual: number, meta: { modelId: string; rowId: string }): void {
    this.reserved -= estimate;
    this.spent += actual;
    mkdirSync("cache", { recursive: true });
    appendFileSync(LEDGER, JSON.stringify({ at: new Date().toISOString(), usd: actual, ...meta }) + "\n");
  }

  get spentUsd(): number {
    return this.spent;
  }
}

export function lifetimeSpendUsd(): number {
  if (!existsSync(LEDGER)) return 0;
  return readFileSync(LEDGER, "utf8")
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => {
      const v: unknown = JSON.parse(line);
      return sum + (typeof v === "object" && v !== null && "usd" in v && typeof v.usd === "number" ? v.usd : 0);
    }, 0);
}
