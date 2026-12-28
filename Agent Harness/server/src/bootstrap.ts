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
import { PermissionPolicy, SqliteApprovalStore, parseCompanyPolicies } from "./harness/permissions";
import { SqliteExecutionLedger } from "./harness/executionLedger";
import { redactTrace } from "./harness/traceRedaction";
import type { AgentTurnResult, LLMClient, SessionKey, TraceEvent } from "./harness/types";
import { createLLM } from "./llm/createLLM";
import { openDatabase, type DB } from "./local/db";
import { LocalDirectory } from "./local/localDirectory";
import { LocalSchedulingService } from "./local/scheduler/localSchedulingService";
import { loadCompanySeeds, type CompanySeed } from "./local/seeds";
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
import { focusTicketTools } from "./tools/ticketTools";
import { ImessageGateway } from "./channels/imessageGateway";
import { SqliteStaffTextStore, type StaffTextStore } from "./channels/staffTexts";
import { SqlitePendingRelayStore } from "./channels/pendingRelays";
import { OutboxStore } from "./channels/outbox";
import { Reminders } from "./reminders/service";
import { PeopleMessenger } from "./channels/messenger";
import { RequestStore } from "./channels/requests";
import { parseAccessLevels } from "./access/levels";
import { ModelInterpreter } from "./understanding/interpret";
import type { Interpreter } from "./understanding/types";
import { dateInTimezone } from "./util/dates";
import { LongTermMemory } from "./memory";
import { suggestAliases } from "./memory/enrich";
import { registerExternalTools, type ExternalOverrides } from "./tools/externalTools";
import { missingBusinessOperand, routeExternal } from "./tools/externalRouting";
import { createBusinessIntegrations, type BusinessIntegrations, type BusinessOverrides } from "./business";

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
  /** Inbound iMessage texts → identity → staff-text capture / agent turn → reply. */
  imessage: ImessageGateway;
  /** Staff availability texts collected from the text channel (company-scoped). */
  staffTexts: StaffTextStore;
  /** Long-term memory (transcripts, consolidated facts, digests), or undefined when MEMORY=off. */
  memory?: LongTermMemory;
  business?: BusinessIntegrations;
  /** Start the periodic consolidation timer (server only; tests call memory.consolidate()). */
  startMemoryJobs(): () => void;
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
  /** Consolidate memory automatically after each text (default: on, except under vitest). */
  memoryAutoConsolidate?: boolean;
  /** Reads each direct text before anything acts on it (default: the model, except under vitest). null turns it off. */
  interpreter?: Interpreter | null;
  /** Isolate tool selection from context compaction during evaluation. */
  compactContext?: boolean;
  /** A dedicated manager process provisions a single explicit seed, or opens an existing DB. */
  companySeeds?: CompanySeed[];
  managerOnly?: boolean;
  /** Local debugging only (scripts/live-manager.ts): keep message text in traces. */
  redactTraces?: boolean;
  /** Web provider / network fakes for tests and the offline evaluation. */
  external?: ExternalOverrides;
  business?: BusinessOverrides;
}

export function createLocalServices(
  config: AppConfig, db: DB, clock: () => Date, schedulingProfiles?: CompanyProfileService,
  seeds = loadCompanySeeds(config.companiesDir),
) {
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
  const local = createLocalServices(config, db, clock, profileSource, overrides.companySeeds);
  const services: Services = {
    ...local.services,
    ...(config.adapters.action === "http" ? { scheduling: http.scheduling, tickets: http.tickets, employees: http.employees } : {}),
    ...(config.adapters.memory === "http" ? { companyProfile: http.companyProfile } : {}),
    ...overrides.services,
  };

  /** Parsing and reading tasks run at temperature 0 on the local model, so the same text gives the same result. */
  const precise = () => overrides.llm ?? createLLM(config, { precise: true });
  const llm = overrides.llm ?? createLLM(config);

  const intake = createIntakeService({
    scheduling: services.scheduling,
    employees: services.employees,
    companyProfile: services.companyProfile,
    llm: precise(),
    clock,
    useModel: config.scheduleIntake.useModel,
  });
  if (!overrides.managerOnly && config.imessage.contactsOnly) local.directory.clearContacts();
  if (!overrides.managerOnly) applyContactOverrides(local.directory, config.imessage.contacts);
  const staffTexts = new SqliteStaffTextStore(db, clock);
  for (const { companyId, employeeId, level } of parseAccessLevels(config.accessLevels)) local.directory.setLevel(companyId, employeeId, level);
  const timezoneOf = async (companyId: string) =>
    (await services.companyProfile.getCompanyProfile({ companyId, actor: { userId: "system", role: "manager" } }).catch(() => null))?.timezone ?? config.defaultTimezone;
  const messenger = new PeopleMessenger({
    identities: services.identities,
    employees: services.employees,
    pendingRelays: new SqlitePendingRelayStore(db, clock),
    requests: new RequestStore(db, clock),
    delivery: config.imessage.relay,
    clock,
    timezoneToday: async (companyId) => dateInTimezone(clock(), await timezoneOf(companyId)),
    // A remote roster can't be written from here: the manager is then not told it was marked off.
    approveTimeOff: services.employees === local.directory
      ? (companyId, employeeId, date, by) => local.directory.approveTimeOff(companyId, employeeId, date, by, clock()) : undefined,
    revokeTimeOff: services.employees === local.directory
      ? (companyId, employeeId, date) => local.directory.revokeTimeOff(companyId, employeeId, date) : undefined,
  });
  // Reminders need a channel that can text first; elsewhere "remind me" stays a task.
  const reminders = config.imessage.relay === "instant" && !overrides.managerOnly
    ? new Reminders({
        outbox: new OutboxStore(db, clock), messenger, clock, timezoneOf,
        phoneFor: (companyId, employeeId) => services.identities.phoneFor?.(companyId, { employeeId }),
      })
    : undefined;
  const memory = config.memory.enabled
    ? new LongTermMemory({
        db,
        employees: services.employees,
        companyProfile: services.companyProfile,
        defaultTimezone: config.defaultTimezone,
        clock,
        autoConsolidate: overrides.memoryAutoConsolidate ?? !process.env.VITEST,
        log: config.traceLog ? (line) => console.log(`[memory] ${line}`) : undefined,
      })
    : undefined;
  const registry = registerDefaultTools(new ToolRegistry({
    policy: new PermissionPolicy(parseCompanyPolicies(config.business?.companyPolicies)),
    approvals: new SqliteApprovalStore(db),
    ledger: new SqliteExecutionLedger(db),
  }), services, {
    profileMode: config.profileContextMode,
    defaultTimezone: config.defaultTimezone,
    intake,
    staffTexts: overrides.managerOnly ? undefined : staffTexts,
    memory: memory?.recall,
    messenger,
  });
  // Optional tools: calculator, dates, and (when configured) web search / fetch / research.
  registerExternalTools(registry, services, config, overrides.external);
  const business = config.business?.enabled ? createBusinessIntegrations(config.business, db, registry, clock, overrides.business) : undefined;
  for (const name of config.external.disabledTools) registry.unregister(name);

  const harness = new AgentHarness({
    llm,
    registry,
    clock,
    maxIterations: config.maxIterations,
    maxToolCallsPerRound: overrides.managerOnly ? 4 : undefined,
    llmRetries: config.llmRetries,
    checkToolReply: (reply, results, text) => {
      const missing = missingBusinessOperand(text);
      if (missing && !results.some((r) => r.tool === "sheet_query" && r.ok)) {
        return { reply: `What was your ${missing}?`, reason: "requested the missing calculation operand" };
      }
      return checkSchedulingReply(reply, results, text);
    },
    // Scheduling routing first (pasted threads, staff texts), then task texts (report / resolve).
    focusTools: (input) => focusScheduleTools(input) ?? focusTicketTools(input),
    // Unambiguous outside lookups (a URL, explicit research, pure arithmetic) run before the model.
    preRoute: async (input) => (config.external.routing ? routeExternal(input) : undefined) ?? await business?.routeNamedSource(input),
    projectUserMessage: projectScheduleThread,
    // Budget serialized bytes conservatively and leave room for completion tokens.
    promptBudgetBytes: config.ollama.numCtx * 1.5,
    maxOutputTokens: 1200,
    dynamicToolSelection: config.dynamicToolSelection,
    redactTraces: overrides.redactTraces ?? (config.business?.enabled || overrides.managerOnly || config.adapters.action === "http" || config.adapters.memory === "http"),
    selectionHints: (actor) => local.profiles.selectionHints(actor.companyId),
    // Enough stored turns for the "earlier in this conversation" note; the model sees older ones folded (shapeHistory).
    sessions: new SqliteSessionStore(db, 240, clock),
    buildContext: createContextBuilder({
      companyProfile: services.companyProfile,
      defaultTimezone: config.defaultTimezone,
      profileMode: config.profileContextMode,
      employees: services.employees,
      memory,
      openRequests: (actor) => messenger.status(actor),
      managerOnly: overrides.managerOnly,
      compact: overrides.compactContext ?? config.dynamicToolSelection,
    }),
    onTrace: overrides.onTrace ?? (config.traceLog ? logTrace : undefined),
  });

  const imessage = new ImessageGateway({
    // Phone lookup comes from the identity service when it supports it, else the local contact table.
    identities: services.identities.resolvePhone ? services.identities : local.directory,
    employees: services.employees,
    companyProfile: services.companyProfile,
    harness,
    staffTexts,
    memory,
    messenger,
    reminders,
    registry,
    db,
    interpreter: overrides.interpreter !== undefined ? overrides.interpreter ?? undefined
      : config.understanding.enabled && !process.env.VITEST
        ? new ModelInterpreter(precise(), { log: config.traceLog ? (line) => console.log(`[imessage] ${line}`) : undefined }) : undefined,
    clock,
    wakeWord: config.imessage.wakeWord,
    defaultTimezone: config.defaultTimezone,
    log: config.traceLog ? (line) => console.log(`[imessage] ${line}`) : undefined,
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
    imessage,
    business,
    staffTexts,
    memory,
    startMemoryJobs() {
      if (!memory) return () => {};
      const companies = () => (db.prepare(`SELECT DISTINCT company_id FROM channel_messages`).all() as { company_id: string }[]).map((r) => r.company_id);
      const tick = () => {
        for (const id of companies()) {
          memory.consolidate(id).then(() => (config.understanding.enrichMemory ? memory.enrich(id, suggestAliases(precise())) : 0))
            .catch((err) => console.error(`[memory] ${id}: ${String(err)}`));
        }
      };
      tick();
      const timer = setInterval(tick, Math.max(1, config.memory.consolidateEveryMinutes) * 60_000);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    clock,
    local: { directory: local.directory, profiles: local.profiles },
    resolveActor,
    serviceContext: (actor) => ({
      companyId: actor.companyId,
      actor: { userId: actor.userId, role: actor.role, employeeId: actor.employeeId, ...(actor.level ? { level: actor.level } : {}) },
    }),
    async chat(req) {
      const actor = await resolveActor(req.userId);
      const result = await harness.handleMessage({ sessionId: req.sessionId, actor, text: req.message, messageId: req.messageId });
      // Playground chats are remembered too (as a DM with the assistant), so facts said there carry over.
      if (memory && !result.replayed) {
        memory.recordExchange({
          actor,
          channel: "playground",
          conversationId: `playground:${req.sessionId}`,
          chatType: "dm",
          messageId: req.messageId ?? result.turnId,
          text: req.message,
          sentAt: clock().toISOString(),
          reply: result.failed ? null : result.reply,
        });
      }
      return result;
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

/**
 * IMESSAGE_CONTACTS="+14155550123=cafe-manager, +14155550124=harbor-lane-cafe/cafe-3".
 * Lets a tester text from their real phone as a seeded person without editing seed files.
 */
export function applyContactOverrides(directory: LocalDirectory, spec: string): void {
  for (const entry of spec.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const [phone, target] = entry.split("=").map((s) => s.trim());
    if (!phone || !target) throw new Error(`IMESSAGE_CONTACTS entry "${entry}" must look like +14155550123=userId`);
    const user = directory.userCompany(target);
    if (user) {
      directory.addContact({ phone, companyId: user, userId: target });
      continue;
    }
    const [companyId, employeeId] = target.split("/");
    if (!companyId || !employeeId || !directory.roster(companyId)?.employees.some((e) => e.id === employeeId)) {
      throw new Error(`IMESSAGE_CONTACTS: "${target}" is neither a user id nor companyId/employeeId on a roster.`);
    }
    directory.addContact({ phone, companyId, employeeId });
  }
}

/** Compact one-line-per-event console trace. */
export function logTrace(sessionId: string, e: TraceEvent): void {
  e = redactTrace(e);
  const tag = `[trace ${e.correlationId?.slice(0, 12) ?? "turn"} #${e.seq}]`;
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
      return console.log(`${tag} ${e.exchange.method} ${e.tool} ${e.exchange.status ?? "failed"} in ${e.exchange.durationMs}ms`);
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
    case "pre_route":
      return console.log(`${tag} routed in code: ${e.tools.join(", ")}`);
    case "loop_guard":
      return console.log(`${tag} loop guard: ${e.reason}${e.tool ? ` (${e.tool})` : ""}`);
    case "citation_guard":
      return console.log(`${tag} citation guard: ${e.reason}`);
    case "turn_replayed":
      return console.log(`${tag} replayed cached result for message ${e.messageId}`);
    case "final_response":
      return console.log(`${tag} reply (${e.totalDurationMs}ms): ${short(e.content, 200)}`);
    case "error":
      return console.log(`${tag} ERROR: ${e.message}`);
  }
}
