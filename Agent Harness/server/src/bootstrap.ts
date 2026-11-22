/**
 * Composition root: the one place that decides WHICH implementation backs each
 * contract (local mocks or HTTP engine clients), seeds demo data, and wires the
 * harness. Nothing else needs to change when a real engine is connected.
 */
import type { AppConfig } from "./config";
import type { Actor, CompanyProfile, CompanyProfileService, ServiceContext } from "./contracts";
import { companyIdSchema, timezoneSchema } from "./contracts/schemas";
import { createContextBuilder } from "./context/contextBuilder";
import { AgentHarness } from "./harness/agent";
import { ToolRegistry } from "./harness/toolRegistry";
import type { AgentTurnResult, LLMClient, SessionKey, TraceEvent } from "./harness/types";
import { OllamaClient } from "./llm/ollamaClient";
import { openDatabase, type DB } from "./local/db";
import { LocalDirectory } from "./local/localDirectory";
import { LocalSchedulingService } from "./local/scheduler/localSchedulingService";
import { loadCompanySeeds } from "./local/seeds";
import { SqliteCompanyProfileService } from "./local/sqliteCompanyProfileService";
import { SqliteSessionStore } from "./local/sqliteSessionStore";
import { SqliteTicketService } from "./local/sqliteTicketService";
import { createHttpServices } from "./adapters/http";
import { SchedulingApi } from "./adapters/scheduling";
import { projectScheduleThread } from "./scheduling/intake/transcript";
import { createIntakeService, type IntakeService } from "./scheduling/intake/service";
import { registerDefaultTools, type Services } from "./tools";
import { checkSchedulingReply } from "./tools/scheduleTool";
import { focusScheduleTools } from "./tools/scheduleFromMessagesTool";

export interface ChatRequest {
  /** Authenticated user id (Photon: resolved from the sender's phone number; playground: a testing identity). */
  userId: string;
  sessionId: string;
  message: string;
  /** Idempotency key for redelivered messages. */
  messageId?: string;
}

export class UnknownUserError extends Error {
  readonly code = "unknown_user";
}

export interface Runtime {
  config: AppConfig;
  db: DB;
  services: Services;
  registry: ToolRegistry;
  llm: LLMClient;
  /** Staff messages / manager text → verified scheduling constraints → solver draft. */
  intake: IntakeService;
  harness: AgentHarness;
  clock: () => Date;
  /** Present when the mock adapters are in use (playground-only features). */
  local?: { directory: LocalDirectory; profiles: SqliteCompanyProfileService };
  /** The single entry point for any interaction channel (HTTP playground, Photon, tests). */
  chat(req: ChatRequest): Promise<AgentTurnResult>;
  resetChat(userId: string, sessionId: string): Promise<void>;
  /** Resolve a user to their trusted identity or throw UnknownUserError. */
  resolveActor(userId: string): Promise<Actor>;
  serviceContext(actor: Actor): ServiceContext;
  /** Playground: create an empty customer_supplied company for onboarding tests (mock mode only). */
  createOnboardingCompany(input: { businessName: string; timezone: string }): Promise<{ profile: CompanyProfile; manager: Actor }>;
}

export interface RuntimeOverrides {
  llm?: LLMClient;
  clock?: () => Date;
  services?: Partial<Services>;
  onTrace?: (sessionId: string, e: TraceEvent) => void;
}

export function createLocalServices(
  config: AppConfig, db: DB, clock: () => Date, schedulingProfiles?: CompanyProfileService,
) {
  const seeds = loadCompanySeeds(config.companiesDir);
  const profiles = new SqliteCompanyProfileService(db, clock);
  profiles.seed(seeds.map((s) => s.profile));
  const directory = new LocalDirectory(db);
  directory.seed(seeds);
  const services: Services = {
    scheduling: new LocalSchedulingService({
      db, directory, companyProfile: schedulingProfiles ?? profiles, clock, api: new SchedulingApi(config.scheduling),
    }),
    tickets: new SqliteTicketService(db, clock),
    employees: directory,
    companyProfile: profiles,
    identities: directory,
  };
  return { services, directory, profiles };
}

export function createRuntime(config: AppConfig, overrides: RuntimeOverrides = {}): Runtime {
  const clock = overrides.clock ?? (() => new Date());
  const db = openDatabase(config.dbPath);
  const http = createHttpServices(config);
  const profileSource = overrides.services?.companyProfile ??
    (config.adapters.memory === "http" ? http.companyProfile : undefined);
  const local = createLocalServices(config, db, clock, profileSource);
  const services: Services = {
    ...local.services,
    ...(config.adapters.action === "http" ? { scheduling: http.scheduling, tickets: http.tickets, employees: http.employees } : {}),
    ...(config.adapters.memory === "http" ? { companyProfile: http.companyProfile } : {}),
    ...overrides.services,
  };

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

  const intake = createIntakeService({
    scheduling: services.scheduling,
    employees: services.employees,
    companyProfile: services.companyProfile,
    // Extraction is a parsing task: use temperature 0 so the same thread gives the same
    // candidates (the chat model keeps its configured temperature).
    llm: overrides.llm ?? new OllamaClient({
      host: config.ollama.host,
      model: config.ollama.model,
      think: false,
      numCtx: config.ollama.numCtx,
      temperature: 0,
      timeoutMs: config.ollama.timeoutMs,
    }),
    clock,
    useModel: config.scheduleIntake.useModel,
  });
  const registry = registerDefaultTools(new ToolRegistry(), services, {
    profileMode: config.profileContextMode,
    defaultTimezone: config.defaultTimezone,
    intake,
  });

  const harness = new AgentHarness({
    llm,
    registry,
    clock,
    maxIterations: config.maxIterations,
    llmRetries: config.llmRetries,
    checkToolReply: checkSchedulingReply,
    focusTools: focusScheduleTools,
    projectUserMessage: projectScheduleThread,
    // Budget serialized bytes conservatively and leave room for completion tokens.
    promptBudgetBytes: config.ollama.numCtx * 1.5,
    sessions: new SqliteSessionStore(db, 40, clock),
    buildContext: createContextBuilder({
      companyProfile: services.companyProfile,
      defaultTimezone: config.defaultTimezone,
      profileMode: config.profileContextMode,
    }),
    onTrace: overrides.onTrace ?? (config.traceLog ? logTrace : undefined),
  });

  const resolveActor = async (userId: string): Promise<Actor> => {
    const actor = await services.identities.resolve(userId);
    if (!actor) throw new UnknownUserError(`Unknown user "${userId}".`);
    return actor;
  };

  return {
    config,
    db,
    services,
    registry,
    llm,
    intake,
    harness,
    clock,
    local: { directory: local.directory, profiles: local.profiles },
    resolveActor,
    serviceContext: (actor) => ({
      companyId: actor.companyId,
      actor: { userId: actor.userId, role: actor.role, employeeId: actor.employeeId },
    }),
    async chat(req) {
      const actor = await resolveActor(req.userId);
      return harness.handleMessage({ sessionId: req.sessionId, actor, text: req.message, messageId: req.messageId });
    },
    async resetChat(userId, sessionId) {
      const actor = await resolveActor(userId);
      const key: SessionKey = { companyId: actor.companyId, userId: actor.userId, sessionId };
      harness.resetSession(key);
    },
    async createOnboardingCompany({ businessName, timezone }) {
      const tz = timezoneSchema.parse(timezone);
      const slug = businessName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "")
        .slice(0, 40);
      const base = (slug.length === 1 ? `${slug}-company` : slug) || "company";

      return db.transaction(() => {
        const companyExists = db.prepare("SELECT 1 FROM company_profiles WHERE company_id = ?");
        const userExists = db.prepare("SELECT 1 FROM users WHERE user_id = ?");
        let companyId = base;
        for (let i = 2; companyExists.get(companyId) || userExists.get(`${companyId}-manager`); i++) {
          companyId = `${base}-${i}`;
        }
        companyIdSchema.parse(companyId);
        const ctx: ServiceContext = { companyId, actor: { userId: "system", role: "manager" } };
        const profile = local.profiles.writeProfile(ctx, {
          companyId,
          dataClassification: "customer_supplied",
          businessName: businessName.trim(),
          businessType: null,
          description: null,
          timezone: tz,
          operatingHours: [],
          locations: [],
          companyPolicies: [],
          relevantBusinessInformation: [],
        });
        const manager: Actor = {
          userId: `${companyId}-manager`,
          companyId,
          role: "manager",
          displayName: `Owner of ${profile.businessName} (testing identity)`,
        };
        local.directory.addUser(manager);
        return { profile, manager };
      }).immediate();
    },
  };
}

/** Compact one-line-per-event console trace. */
export function logTrace(sessionId: string, e: TraceEvent): void {
  const tag = `[trace ${sessionId.slice(0, 12)} #${e.seq}]`;
  const short = (v: unknown, n = 300) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s && s.length > n ? `${s.slice(0, n)}…` : s;
  };
  switch (e.type) {
    case "user_message":
      return console.log(`${tag} user: ${short(e.content)}`);
    case "context":
      return console.log(
        `${tag} context: ${e.actor.userId} (${e.actor.role}) @ ${e.actor.companyId}, profile ${String(e.info.profileStatus)}, ` +
          `${e.historyMessages} history msgs, tools [${e.allowedTools.join(", ")}]`,
      );
    case "llm_request":
      return console.log(`${tag} llm request (iteration ${e.iteration}, ${e.messageCount} msgs)`);
    case "llm_response":
      return console.log(
        `${tag} llm response in ${e.durationMs}ms: ` +
          (e.toolCalls.length
            ? `tool calls -> ${e.toolCalls.map((c) => `${c.name}(${short(c.arguments, 200)})`).join(", ")}`
            : `text: ${short(e.content, 200)}`),
      );
    case "llm_retry":
      return console.log(`${tag} llm retry #${e.attempt}: ${e.message}`);
    case "tool_http":
      return console.log(`${tag} ${e.exchange.method} ${e.exchange.path} ${e.exchange.status ?? "failed"} in ${e.exchange.durationMs}ms`);
    case "tool_call":
      return;
    case "tool_result":
      return console.log(`${tag} ✔ ${e.tool} ok in ${e.durationMs}ms: ${short(e.output, 200)}`);
    case "tool_error":
      return console.log(`${tag} ✖ ${e.tool} ${e.errorType}: ${e.message}`);
    case "max_iterations_reached":
      return console.log(`${tag} max iterations (${e.iterations}) reached; forcing final answer`);
    case "reply_guard":
      return console.log(`${tag} reply guard: ${e.reason}`);
    case "turn_replayed":
      return console.log(`${tag} replayed cached result for message ${e.messageId}`);
    case "final_response":
      return console.log(`${tag} reply (${e.totalDurationMs}ms): ${short(e.content, 200)}`);
    case "error":
      return console.log(`${tag} ERROR: ${e.message}`);
  }
}
