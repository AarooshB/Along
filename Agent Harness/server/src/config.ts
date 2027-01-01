import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { TelegramGroupMemory } from "./memory/visibility";

// Optional .env support without extra dependencies (Node >= 20.12).
// Tests stay hermetic: a developer's local .env (business mode, ports, keys) must not change them.
if (!process.env.VITEST && existsSync(".env")) process.loadEnvFile(".env");

const env = process.env;
const telegramGroupMemory = env.TELEGRAM_GROUP_MEMORY?.trim().toLowerCase();
const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : /^(1|true|yes)$/i.test(v));
const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export const config = {
  port: num(env.PORT, 3001),
  /** Set only by a dedicated staff listener. Disable every playground and testing-identity route. */
  telegramRoster: env.TELEGRAM_ROSTER,
  staffChannel: env.STAFF_CHANNEL?.trim() || undefined,
  host: env.HARNESS_HOST || "127.0.0.1",
  /** Which model answers: the local one (ollama) or Claude (anthropic). */
  llm: {
    provider: env.LLM_PROVIDER || "ollama",
    anthropic: {
      apiKey: env.ANTHROPIC_API_KEY || undefined,
      model: env.ANTHROPIC_MODEL || "claude-haiku-5-5",
      effort: env.ANTHROPIC_EFFORT || "low",
      think: bool(env.ANTHROPIC_THINK, false),
      timeoutMs: num(env.ANTHROPIC_TIMEOUT_MS, 30_000),
    },
  },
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
    /** Use only the current roster and IMESSAGE_CONTACTS on this connection. Never text saved or demo contacts. */
    contactsOnly: bool(env.IMESSAGE_CONTACTS_ONLY, false),
    apiKey: env.CHANNEL_API_KEY || undefined,
    wakeWord: env.IMESSAGE_WAKE_WORD?.trim() || "along",
    /**
     * How a relayed message reaches its recipient. "pending" (default) holds it and delivers it the next
     * time the recipient texts the assistant — works on Photon plans that can't initiate conversations.
     * "instant" sends it to their thread right away (needs a Photon plan that allows agent-initiated sends).
     */
    relay: /^instant$/i.test(env.IMESSAGE_RELAY ?? "") ? ("instant" as const) : ("pending" as const),
  },
  /** Read each direct text with the model before acting on it (docs/understanding.md). UNDERSTANDING=off uses keyword routing only. */
  understanding: {
    enabled: bool(env.UNDERSTANDING, true),
    /** Alias suggestions are optional. Avoid unattended cloud model spend unless explicitly enabled. */
    enrichMemory: bool(env.MEMORY_ENRICH, (env.LLM_PROVIDER || "ollama") === "ollama"),
  },
  /** Hierarchy overrides: ACCESS_LEVELS="companyId/employeeId=owner|manager|lead|staff, …" (access/levels.ts). */
  accessLevels: env.ACCESS_LEVELS ?? "",
  /**
   * Long-term memory (docs/memory.md): transcript of every text conversation, consolidated facts
   * and daily digests. MEMORY=off disables it. The consolidation job runs after each text and
   * every MEMORY_CONSOLIDATE_MINUTES (expiry of dated facts).
   */
  memory: {
    enabled: (env.MEMORY ?? "on").toLowerCase() !== "off",
    consolidateEveryMinutes: num(env.MEMORY_CONSOLIDATE_MINUTES, 10),
    // A misspelling must never widen the audience of an existing conversation.
    ...((telegramGroupMemory === "managers" || telegramGroupMemory === "company")
      ? { telegramGroupMemory: telegramGroupMemory as TelegramGroupMemory } : {}),
  },
  /**
   * Optional external knowledge and utility tools (docs/external-tools.md). Everything here is
   * optional: with no provider/key the web tools are simply not registered and the harness works
   * offline. TOOLS_DISABLED removes any tool by name (comma-separated).
   */
  external: {
    disabledTools: (env.TOOLS_DISABLED ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    /** Dynamic tool selection + deterministic pre-routing for the optional tools (EXTERNAL_ROUTING=off offers them every turn). */
    routing: bool(env.EXTERNAL_ROUTING, true),
    search: {
      enabled: (env.WEB ?? "on").toLowerCase() !== "off",
      provider: searchProvider(env.WEB_SEARCH_PROVIDER),
      tavilyApiKey: env.TAVILY_API_KEY || undefined,
      braveApiKey: env.BRAVE_API_KEY || undefined,
      searxngUrl: env.SEARXNG_URL?.replace(/\/$/, "") || undefined,
      maxResults: num(env.WEB_SEARCH_MAX_RESULTS, 5),
      timeoutMs: num(env.WEB_SEARCH_TIMEOUT_MS, 8_000),
      cacheTtlMs: num(env.WEB_CACHE_TTL_MINUTES, 60) * 60_000,
      cacheMaxEntries: 200,
    },
    fetch: {
      enabled: (env.WEB ?? "on").toLowerCase() !== "off" && bool(env.WEB_FETCH_ENABLED, true),
      maxChars: num(env.WEB_FETCH_MAX_CHARS, 2_000),
      maxBytes: num(env.WEB_FETCH_MAX_BYTES, 1_500_000),
      timeoutMs: num(env.WEB_FETCH_TIMEOUT_MS, 8_000),
      maxRedirects: num(env.WEB_FETCH_MAX_REDIRECTS, 3),
      cacheTtlMs: num(env.WEB_CACHE_TTL_MINUTES, 60) * 60_000,
      cacheMaxEntries: 100,
    },
    research: {
      maxSearches: num(env.RESEARCH_MAX_SEARCHES, 2),
      maxPages: num(env.RESEARCH_MAX_PAGES, 3),
      maxChars: num(env.RESEARCH_MAX_CHARS, 3_000),
      timeoutMs: num(env.RESEARCH_TIMEOUT_MS, 20_000),
      staleAfterDays: num(env.RESEARCH_STALE_AFTER_DAYS, 730),
    },
  },
  dbPath: resolve(env.DB_PATH ?? "server/data/harness.db"),
  /** Seed files for the fictional demo companies (copied into SQLite on first run). */
  companiesDir: resolve(env.COMPANIES_DIR ?? "server/data/companies"),
  maxIterations: num(env.AGENT_MAX_ITERATIONS, 5),
  dynamicToolSelection: bool(env.AGENT_TOOL_SELECTION, true),
  business: {
    enabled: bool(env.BUSINESS_ENABLED, false),
    apiToken: env.BUSINESS_API_TOKEN || undefined,
    companyPolicies: env.BUSINESS_TOOL_POLICIES,
    email: env.BUSINESS_EMAIL === "mock" ? "mock" as const : "off" as const,
    browser: env.BUSINESS_BROWSER === "playwright" ? "playwright" as const : env.BUSINESS_BROWSER === "fixture" ? "fixture" as const : "off" as const,
    browserHosts: env.BUSINESS_BROWSER_HOSTS,
    browserExecutable: env.BUSINESS_BROWSER_EXECUTABLE,
  },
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

/** WEB_SEARCH_PROVIDER, or the first provider whose credentials are present. */
function searchProvider(v: string | undefined): "tavily" | "brave" | "searxng" | "none" {
  const p = v?.trim().toLowerCase();
  if (p === "tavily" || p === "brave" || p === "searxng" || p === "none") return p;
  if (env.TAVILY_API_KEY) return "tavily";
  if (env.BRAVE_API_KEY) return "brave";
  if (env.SEARXNG_URL) return "searxng";
  return "none";
}
