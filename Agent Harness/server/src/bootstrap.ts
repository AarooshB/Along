/**
 * Composition root: the one place that decides WHICH implementation backs each
 * capability. To integrate a real engine, construct its client here instead of
 * the local class; nothing else changes.
 */
import type { AppConfig } from "./config";
import { AgentHarness } from "./harness/agent";
import { ToolRegistry } from "./harness/toolRegistry";
import type { LLMClient, TraceEvent } from "./harness/types";
import { OllamaClient } from "./llm/ollamaClient";
import { openDatabase, type DB } from "./local/db";
import { JsonCompanyProfileService } from "./local/jsonCompanyProfileService";
import { LocalSchedulingService } from "./local/scheduler/localSchedulingService";
import { loadSampleBusiness } from "./local/scheduler/sampleBusiness";
import { SqliteTicketService } from "./local/sqliteTicketService";
import { createSystemPrompt } from "./systemPrompt";
import { registerDefaultTools, type Services } from "./tools";

export interface Runtime {
  config: AppConfig;
  db: DB;
  services: Services;
  registry: ToolRegistry;
  llm: LLMClient;
  harness: AgentHarness;
  clock: () => Date;
}

export interface RuntimeOverrides {
  llm?: LLMClient;
  clock?: () => Date;
  services?: Partial<Services>;
  onTrace?: (sessionId: string, e: TraceEvent) => void;
}

export function createLocalServices(config: AppConfig, db: DB, clock: () => Date): Services {
  const companyProfile = new JsonCompanyProfileService(config.companyProfilePath);
  return {
    // TODO(Action Engine): replace with an ActionEngineSchedulingService implementing SchedulingService.
    scheduling: new LocalSchedulingService({
      db,
      business: loadSampleBusiness(config.sampleBusinessPath),
      timezone: config.defaultTimezone,
      clock,
    }),
    // TODO(Action Engine): replace with an ActionEngineTicketService implementing TicketService.
    tickets: new SqliteTicketService(db, clock),
    // TODO(Memory Engine): replace with a MemoryEngineCompanyProfileService implementing CompanyProfileService.
    companyProfile,
  };
}

export function createRuntime(config: AppConfig, overrides: RuntimeOverrides = {}): Runtime {
  const clock = overrides.clock ?? (() => new Date());
  const db = openDatabase(config.dbPath);
  const services: Services = { ...createLocalServices(config, db, clock), ...overrides.services };

  const registry = registerDefaultTools(new ToolRegistry(), services);
  const llm =
    overrides.llm ??
    new OllamaClient({
      host: config.ollama.host,
      model: config.ollama.model,
      think: config.ollama.think,
      numCtx: config.ollama.numCtx,
      temperature: config.ollama.temperature,
      timeoutMs: config.ollama.timeoutMs,
    });

  const harness = new AgentHarness({
    llm,
    registry,
    clock,
    maxIterations: config.maxIterations,
    systemPrompt: createSystemPrompt({
      companyProfile: services.companyProfile,
      defaultTimezone: config.defaultTimezone,
    }),
    onTrace: overrides.onTrace ?? (config.traceLog ? logTrace : undefined),
  });

  return { config, db, services, registry, llm, harness, clock };
}

/** Compact one-line-per-event console trace. */
export function logTrace(sessionId: string, e: TraceEvent): void {
  const tag = `[trace ${sessionId.slice(0, 8)} #${e.seq}]`;
  const short = (v: unknown, n = 300) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s && s.length > n ? `${s.slice(0, n)}…` : s;
  };
  switch (e.type) {
    case "user_message":
      return console.log(`${tag} user: ${short(e.content)}`);
    case "llm_request":
      return console.log(`${tag} llm request (iteration ${e.iteration}, ${e.messageCount} msgs)`);
    case "llm_response":
      return console.log(
        `${tag} llm response in ${e.durationMs}ms: ` +
          (e.toolCalls.length
            ? `tool calls -> ${e.toolCalls.map((c) => `${c.name}(${short(c.arguments, 200)})`).join(", ")}`
            : `text: ${short(e.content, 200)}`),
      );
    case "tool_call":
      return; // covered by llm_response + tool_result/tool_error
    case "tool_result":
      return console.log(`${tag} ✔ ${e.tool} ok in ${e.durationMs}ms: ${short(e.output, 200)}`);
    case "tool_error":
      return console.log(`${tag} ✖ ${e.tool} ${e.errorType}: ${e.message}`);
    case "max_iterations_reached":
      return console.log(`${tag} max iterations (${e.iterations}) reached; forcing final answer`);
    case "final_response":
      return console.log(`${tag} reply: ${short(e.content, 200)}`);
    case "error":
      return console.log(`${tag} ERROR: ${e.message}`);
  }
}
