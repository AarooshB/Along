import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Optional .env support without extra dependencies (Node >= 20.12).
if (existsSync(".env")) process.loadEnvFile(".env");

const env = process.env;
const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : /^(1|true|yes)$/i.test(v));
const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export const config = {
  port: num(env.PORT, 3001),
  ollama: {
    host: (env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/$/, ""),
    model: env.OLLAMA_MODEL ?? "qwen3.5:4b",
    think: bool(env.OLLAMA_THINK, false),
    numCtx: num(env.OLLAMA_NUM_CTX, 16384),
    temperature: num(env.OLLAMA_TEMPERATURE, 0.2),
    timeoutMs: num(env.OLLAMA_TIMEOUT_MS, 180_000),
  },
  dbPath: resolve(env.DB_PATH ?? "server/data/harness.db"),
  companyProfilePath: resolve(env.COMPANY_PROFILE_PATH ?? "server/data/company-profile.json"),
  sampleBusinessPath: resolve(env.SAMPLE_BUSINESS_PATH ?? "server/data/sample-business.json"),
  maxIterations: num(env.AGENT_MAX_ITERATIONS, 5),
  traceLog: bool(env.TRACE_LOG, true),
  /** Fallback timezone if the company profile can't be read. */
  defaultTimezone: env.APP_TIMEZONE ?? "America/Los_Angeles",
};

export type AppConfig = typeof config;
