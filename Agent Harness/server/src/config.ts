import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Optional .env support without extra dependencies (Node >= 20.12).
if (existsSync(".env")) process.loadEnvFile(".env");

const env = process.env;
const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : /^(1|true|yes)$/i.test(v));
const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export const config = {
  port: num(env.PORT, 3001),
  host: env.HARNESS_HOST || "127.0.0.1",
  ollama: {
    host: (env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/$/, ""),
    model: env.OLLAMA_MODEL ?? "qwen3.5:4b",
    think: bool(env.OLLAMA_THINK, false),
    numCtx: num(env.OLLAMA_NUM_CTX, 16384),
    temperature: num(env.OLLAMA_TEMPERATURE, 0.2),
    timeoutMs: num(env.OLLAMA_TIMEOUT_MS, 120_000),
  },
  scheduling: {
    baseUrl: (env.SCHEDULING_API_URL ?? "http://127.0.0.1:8001").replace(/\/$/, ""),
    apiKey: env.SCHEDULING_API_KEY || undefined,
    timeoutMs: num(env.SCHEDULING_API_TIMEOUT_MS, 10_000),
  },
  /** Schedule intake: let the LLM propose constraints for messages the rules did not explain (always re-validated). */
  scheduleIntake: {
    useModel: bool(env.SCHEDULE_INTAKE_MODEL, true),
  },
  /**
   * iMessage channel (Photon Interaction Engine → POST /api/channels/imessage/inbound).
   *   IMESSAGE_CONTACTS: link real phones to people, overriding seeds, e.g.
   *     "+14155550123=cafe-manager, +14155550124=harbor-lane-cafe/cafe-3"
   *     (phone=userId, or phone=companyId/employeeId for roster staff without an account)
   *   CHANNEL_API_KEY: bearer token the Interaction Engine must send (required when set).
   *   IMESSAGE_WAKE_WORD: addresses the assistant in a group chat ("Along, who's on Friday?").
   */
  imessage: {
    contacts: env.IMESSAGE_CONTACTS ?? "",
    apiKey: env.CHANNEL_API_KEY || undefined,
    wakeWord: env.IMESSAGE_WAKE_WORD?.trim() || "along",
  },
  /**
   * Long-term memory (docs/memory.md): transcript of every text conversation, consolidated facts
   * and daily digests. MEMORY=off disables it. The consolidation job runs after each text and
   * every MEMORY_CONSOLIDATE_MINUTES (expiry of dated facts).
   */
  memory: {
    enabled: (env.MEMORY ?? "on").toLowerCase() !== "off",
    consolidateEveryMinutes: num(env.MEMORY_CONSOLIDATE_MINUTES, 10),
  },
  dbPath: resolve(env.DB_PATH ?? "server/data/harness.db"),
  /** Seed files for the fictional demo companies (copied into SQLite on first run). */
  companiesDir: resolve(env.COMPANIES_DIR ?? "server/data/companies"),
  maxIterations: num(env.AGENT_MAX_ITERATIONS, 5),
  /** Extra attempts for retryable LLM errors (connection refused, 5xx). */
  llmRetries: num(env.LLM_RETRIES, 1),
  /** "full": stored profile is rendered into every system prompt; "tool": model must call get_company_profile. */
  profileContextMode: (env.PROFILE_CONTEXT_MODE === "tool" ? "tool" : "full") as "full" | "tool",
  traceLog: bool(env.TRACE_LOG, true),
  /** Fallback timezone if a company profile can't be read. */
  defaultTimezone: env.APP_TIMEZONE ?? "America/Los_Angeles",
  /**
   * Which implementations back the contracts:
   *   mock: local SQLite/JSON mocks (default)
   *   http: HTTP clients for the real engines (see docs/architecture.md)
   */
  adapters: {
    action: (env.ACTION_ENGINE_MODE === "http" ? "http" : "mock") as "mock" | "http",
    memory: (env.MEMORY_ENGINE_MODE === "http" ? "http" : "mock") as "mock" | "http",
    actionEngineUrl: env.ACTION_ENGINE_URL ?? "",
    memoryEngineUrl: env.MEMORY_ENGINE_URL ?? "",
    apiKey: env.ENGINE_API_KEY ?? "",
    timeoutMs: num(env.ENGINE_TIMEOUT_MS, 10_000),
  },
};

export type AppConfig = typeof config;
