/**
 * HTTP adapter for the playground. The Photon Interaction Engine replaces this
 * later: it only needs `runtime.chat({ userId, sessionId, message, messageId })`.
 *
 * Identity: playground requests name a TESTING identity via `userId` (body) or
 * the `x-user-id` header. The server resolves it to { companyId, role } — the
 * client never sends a companyId for business data.
 */
import { businessHealth } from "./business";
import { teamCommand } from "./channels/telegramTeam";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { UnknownUserError, type Runtime } from "./bootstrap";
import { canReadArtifacts, sendArtifact } from "./adapters/http/businessArtifacts";
import { createChatStream } from "./adapters/http/chatStream";
import { telegramUploads } from "./adapters/http/telegramUploads";
import { MAX_ARTIFACT_BYTES } from "./business/workspace";
import type { Actor } from "./contracts";
import { schedulePeriodSchema } from "./contracts/schemas";
import { isServiceError } from "./contracts/errors";
import { missingProfileFields } from "./context/profileText";
import { OllamaClient } from "./llm/ollamaClient";
import { INLINE_CHAT_CHARS, MAX_INTAKE_CHARS } from "./scheduling/intake/limits";
import { looksLikeThread } from "./scheduling/intake/transcript";
import { analyzeBodySchema, generateBodySchema } from "./scheduling/intake/service";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { AccessLevel } from "./access/levels";
import { imessageInboundSchema } from "./channels/imessageGateway";
import { ChannelBusyError } from "./channels/receipts";
import { parseToolApprovalCommand, resolveToolApproval } from "./harness/approvalCommands";
import type { ToolExecutionResult } from "./harness/types";
import { PHOTON_MANAGER_CHANNEL } from "./memory/extract";

const chatBody = z.object({
  userId: z.string().min(1).max(100),
  sessionId: z.string().min(1).max(100),
  message: z.string().trim().min(1).max(MAX_INTAKE_CHARS)
    .refine((text) => text.length <= INLINE_CHAT_CHARS || looksLikeThread(text),
      "Long chat messages must be staff threads with lines labeled by speaker."),
  messageId: z.string().min(1).max(200).optional(),
});
const streamChatBody = chatBody.extend({
  messageId: z.string().min(1).max(200),
  sessionId: chatBody.shape.sessionId.refine(
    (id) => id !== PHOTON_MANAGER_CHANNEL && !id.startsWith("imessage:"),
    "Choose a playground session.",
  ),
});

const newCompanyBody = z.object({
  businessName: z.string().trim().min(1).max(200),
  timezone: z.string().min(1),
});

const STATUS_FOR_ERROR: Record<string, number> = {
  unknown_tool: 404,
  validation_error: 400,
  permission_denied: 403,
  not_found: 404,
  execution_error: 500,
  conflict: 409,
  provider_unavailable: 503,
  provider_unconfigured: 503,
  timeout: 504,
  cancelled: 408,
};

function toolHttpStatus(result: ToolExecutionResult): number {
  if (result.approval) return 202;
  if (result.ok) return 200;
  if (result.status === "uncertain" || result.status === "partial") return 409;
  return STATUS_FOR_ERROR[result.errorType] ?? 500;
}

export function createApp(rt: Runtime) {
  const app = express();
  const dedicated = rt.config.staffChannel;
  const channelPath = /^\/channels\/imessage\/(inbound|team|artifacts(?:\/[^/]+)?|outbox\/claim|outbox\/\d+\/result)\/?$/i;
  if (dedicated) {
    if (!["imessage", "whatsapp", "telegram"].includes(dedicated) || !rt.config.imessage.apiKey) {
      throw new Error("A staff server needs a supported STAFF_CHANNEL and CHANNEL_API_KEY.");
    }
    app.use("/api", (req, res, next) => {
      res.set("Cache-Control", "no-store");
      if (!channelPath.test(req.path)) {
        return void res.sendStatus(404);
      }
      next();
    });
  }
  if (rt.config.business?.enabled) {
    // A playground token grants access to its testing identities. Check it before reading
    // bodies, resolving a user, or returning any data from the shared workspace/transcript.
    const key = rt.config.business.apiToken?.trim();
    app.use("/api", (req, res, next) => {
      res.set("Cache-Control", "no-store");
      if (!key) {
        return void res.status(503).json({ code: "business_api_unconfigured", error: "Set BUSINESS_API_TOKEN to open the business playground." });
      }
      // Channel routes (inbound text, artifact download) are a trusted server-to-server path: the
      // listener proves itself to this middleware with the business token header and to the route with
      // the channel key. The browser playground uses the Authorization bearer instead.
      const usesChannelKey = !!rt.config.imessage.apiKey && channelPath.test(req.path);
      const supplied = usesChannelKey ? req.header("x-along-business-token")
        : /^Bearer ([^\s]+)$/i.exec(req.header("authorization") ?? "")?.[1];
      if (!matchesSecret(supplied, key)) {
        return void res.status(401).json({ code: "business_api_unauthorized", error: "A playground access token is required." });
      }
      next();
    });
  }
  app.use(express.json({ limit: "1mb" }));

  /** Resolve the testing identity from the header (or body.userId). 401 if unknown. */
  const actorOf = async (req: Request): Promise<Actor> => {
    const userId = req.header("x-user-id") ?? (typeof req.body?.userId === "string" ? req.body.userId : "");
    if (!userId) throw new UnknownUserError("Missing x-user-id header (choose a testing identity).");
    return rt.resolveActor(userId);
  };

  app.get("/api/health", async (_req, res) => {
    const llm = rt.llm instanceof OllamaClient ? await rt.llm.health() : { ok: true, message: rt.llm.name };
    res.json({
      ok: true,
      llm: { name: rt.llm.name, ...llm },
      tools: rt.registry.names(),
      profileContextMode: rt.config.profileContextMode,
      adapters: { action: rt.config.adapters.action, memory: rt.config.adapters.memory },
      ...(rt.config.business?.enabled ? { businessEnabled: true } : {}),
      ...(rt.business ? { providers: await businessHealth(rt.business) } : {}),
    });
  });

  // ── Companies & testing identities (playground) ──
  app.get("/api/companies", async (_req, res) => {
    res.json(await rt.services.companyProfile.listCompanies());
  });

  app.get("/api/identities", async (req, res) => {
    const companyId = typeof req.query.companyId === "string" ? req.query.companyId : undefined;
    res.json(await rt.services.identities.list(companyId));
  });

  app.post("/api/companies", async (req, res) => {
    const body = newCompanyBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "Body must be { businessName, timezone }" });
      return;
    }
    res.status(201).json(await rt.createOnboardingCompany(body.data));
  });

  /** The current identity's company profile (the source of truth the agent sees). */
  app.get("/api/company-profile", async (req, res) => {
    const actor = await actorOf(req);
    const profile = await rt.services.companyProfile.getCompanyProfile(rt.serviceContext(actor));
    if (!profile) {
      res.status(404).json({ error: "No profile for this company" });
      return;
    }
    res.json({ profile, missingFields: missingProfileFields(profile) });
  });

  /** Dashboard editor: managers replace their OWN company's profile. */
  app.put("/api/company-profile", async (req, res) => {
    const actor = await actorOf(req);
    if (actor.role !== "manager") {
      res.status(403).json({ error: "Only managers can edit the company profile." });
      return;
    }
    const profile = req.body?.profile;
    if (!profile || typeof profile !== "object") {
      res.status(400).json({ error: "Body must be { profile }" });
      return;
    }
    // companyId always comes from the identity; a body that names another company is rejected.
    if (profile.companyId !== undefined && profile.companyId !== actor.companyId) {
      res.status(403).json({ error: "You can only edit your own company's profile." });
      return;
    }
    const saved = await rt.services.companyProfile.replaceCompanyProfile(rt.serviceContext(actor), {
      ...profile,
      companyId: actor.companyId,
    });
    res.json({ profile: saved, missingFields: missingProfileFields(saved) });
  });

  // ── Agent chat ──
  app.post("/api/chat", async (req, res) => {
    const body = chatBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((issue) => issue.message).join(". ") });
      return;
    }
    const result = await rt.chat(body.data);
    res.status(result.failed ? 502 : 200).json(result);
  });

  const streamChat = createChatStream(rt);
  app.post("/api/chat/stream", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const body = streamChatBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((issue) => issue.message).join(". ") });
      return;
    }
    await streamChat(body.data, res);
  });

  app.post("/api/chat/reset", async (req, res) => {
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "";
    const userId = typeof req.body?.userId === "string" ? req.body.userId : "";
    if (!sessionId || !userId) {
      res.status(400).json({ error: "userId and sessionId required" });
      return;
    }
    await rt.resetChat(userId, sessionId);
    res.json({ ok: true });
  });

  // ── Direct tool calls (no LLM), executed AS the chosen identity ──
  app.get("/api/tools", (_req, res) => {
    res.json(rt.registry.describe());
  });

  if (rt.config.business?.enabled) app.post("/api/tools/approvals", async (req, res) => {
    const body = z.strictObject({ command: z.string().max(80) }).safeParse(req.body);
    const command = body.success && parseToolApprovalCommand(body.data.command);
    if (!command) return void res.status(400).json({ error: "Use the exact APPROVE or CANCEL command shown in the proposal." });
    const actor = await actorOf(req);
    const outcome = await resolveToolApproval(rt.registry, command, {
      sessionId: "direct", source: "direct", actor, now: rt.clock(), turnId: randomUUID(), signal: disconnectSignal(res),
    });
    const status = outcome.toolResult ? toolHttpStatus(outcome.toolResult) : (command.action === "invalid" ? 400 : outcome.state === "missing" ? 404 : 200);
    res.status(status).json(outcome);
  });

  app.post("/api/tools/:name", async (req, res) => {
    const actor = await actorOf(req);
    const key = z.string().min(1).max(200).optional().parse(req.header("idempotency-key"));
    const name = rt.registry.resolveName(req.params.name) ?? req.params.name;
    const result = await rt.registry.execute(req.params.name, req.body ?? {}, {
      sessionId: "direct",
      now: rt.clock(),
      actor,
      source: "direct",
      ...(rt.registry.get(name)?.metadata.business ? { turnId: randomUUID() } : {}),
      signal: disconnectSignal(res),
      idempotencyKey: key === undefined ? undefined : `http:${key}`,
    });
    res.status(toolHttpStatus(result)).json(result);
  });

  const business = rt.business;
  if (business) {
    const authorizeRead = async (req: Request, res: Response, tool: "file_list" | "file_read") => {
      const actor = await actorOf(req);
      if (canReadArtifacts(rt, actor, "direct", tool)) return actor;
      res.status(403).json({ error: "This identity cannot read business artifacts." });
      return undefined;
    };
    app.get("/api/business/artifacts", async (req, res) => {
      const actor = await authorizeRead(req, res, "file_list");
      if (actor) res.json(business.workspace.list(actor));
    });
    app.get("/api/business/artifacts/:id", async (req, res) => {
      const actor = await authorizeRead(req, res, "file_read");
      if (actor) sendArtifact(res, business.workspace, actor, req.params.id);
    });
    app.post("/api/business/artifacts",
      express.raw({ type: "application/octet-stream", limit: MAX_ARTIFACT_BYTES, inflate: false }),
      async (req, res) => {
        const actor = await actorOf(req);
        const canUpload = rt.registry.allowsAccess("upload_file", {
          access: "business_write", effect: "local_write", approval: "never",
        }, actor);
        if (actor.role !== "manager" || !canUpload) {
          return void res.status(403).json({ error: "This identity cannot upload business files." });
        }
        if (!Buffer.isBuffer(req.body)) {
          return void res.status(415).json({ error: "Upload the file as application/octet-stream." });
        }
        let name: string;
        try {
          name = decodeURIComponent(req.header("x-artifact-name") ?? "");
        } catch {
          return void res.status(400).json({ error: "The file name header is invalid." });
        }
        const bytes: Buffer = req.body;
        const sessionId = req.header("x-playground-session");
        const signal = disconnectSignal(res);
        const prepared = await business.files.prepare(name, bytes, signal);
        const suggestion = await rt.harness.fileRequests?.uploadSuggestion(actor, prepared, rt.clock());
        signal.throwIfAborted();
        const ref = rt.db.transaction(() => {
          const artifact = business.workspace.put(actor, { name, mimeType: prepared.mimeType, bytes, kind: "upload" });
          business.files.commitIndex(actor, artifact.id, prepared);
          if (sessionId && /^web-[a-f\d]{8}$/i.test(sessionId)) {
            rt.harness.fileRequests?.focus(actor, sessionId, artifact.id, rt.clock());
          }
          return artifact;
        }).immediate();
        res.status(201).json({ ...ref, metadata: prepared.metadata, suggestion });
      },
    );
  }

  // ── Read-only data for the results panel (scoped to the identity's company) ──
  app.get("/api/tickets", async (req, res) => {
    const actor = await actorOf(req);
    res.json(await rt.services.tickets.listTickets(rt.serviceContext(actor), { limit: 100 }));
  });

  app.get("/api/schedules/inputs", async (req, res) => {
    const actor = await actorOf(req);
    res.json(await rt.services.scheduling.getInputs(rt.serviceContext(actor), schedulePeriodSchema.parse(req.query)));
  });

  app.get("/api/schedules", async (req, res) => {
    const actor = await actorOf(req);
    res.json(await rt.services.scheduling.listDrafts(rt.serviceContext(actor), 10));
  });

  // ── Schedule intake (staff messages → constraints → draft). Managers only; company from x-user-id. ──
  //
  // POST /api/schedules/intake
  //   body: { mode?: "manager_request" | "group_thread",
  //           text?: string,                                   // exactly one of text / messages
  //           messages?: { speaker: string; text: string; sentAt?: string }[],
  //           weekStart?: "YYYY-MM-DD", periodEnd?: "YYYY-MM-DD", // default: next Monday .. +6 days
  //           useModel?: boolean }                             // false = rules only
  //   200: IntakeResult (server/src/scheduling/intake/types.ts):
  //        { mode, messages: {index, speaker, sentAt?, text}[], period: {weekStart, periodEnd},
  //          constraints: ExtractedConstraint[], questions: {messageIndex, text}[], ignoredMessageIndexes: number[],
  //          request: ScheduleRequest, model: {used, messagesSent, error?} }
  //   400 bad body ({ error }), 401 unknown identity, 403 not a manager.
  //
  // POST /api/schedules/intake/generate
  //   body: { intake: IntakeResult, confirmedConstraintIds?: string[] }
  //   200: { request: ScheduleRequest, schedule: ScheduleResult, dropped: { id: string; reason: string }[] }
  //        Uses status "apply" constraints plus confirmed ids; every used constraint is re-checked (current company
  //        roster, evidence quoted from its message, not swap_or_cover, not rejected) and failures land in `dropped`.
  //   400 bad body / invalid request, 401, 403 not a manager.
  const managerFor = async (req: Request, res: Response): Promise<Actor | null> => {
    const actor = await actorOf(req);
    if (actor.role !== "manager") {
      res.status(403).json({ error: "Only managers can turn staff messages into a schedule." });
      return null;
    }
    return actor;
  };

  app.post("/api/schedules/intake", async (req, res) => {
    const actor = await managerFor(req, res);
    if (!actor) return;
    const body = analyzeBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });
      return;
    }
    res.json(await rt.intake.analyze(rt.serviceContext(actor), { ...body.data, actorName: actor.displayName }));
  });

  app.post("/api/schedules/intake/generate", async (req, res) => {
    const actor = await managerFor(req, res);
    if (!actor) return;
    const body = generateBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });
      return;
    }
    res.json(await rt.intake.generate(rt.serviceContext(actor), body.data));
  });

  // ── iMessage channel ──
  //
  // POST /api/channels/imessage/inbound   (called by the Photon Interaction Engine)
  //   headers: Authorization: Bearer <CHANNEL_API_KEY>   (required when CHANNEL_API_KEY is set)
  //   body: { conversationId, messageId, sender: "+14155550123", text, sentAt?: ISO, chatType?: "dm" | "group" }
  //   200: { reply: string | null, route, sender, staffText?, turn? }   reply null = stay silent
  // The sender's phone number is the only identity input: it resolves to one person and company.
  const inbound = async (req: Request, res: Response, queueRelays = false) => {
    const body = imessageInboundSchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });
      return;
    }
    if (dedicated && body.data.channel !== dedicated) return void res.sendStatus(403);
    res.json(await rt.imessage.handle(body.data, { queueRelays }));
  };

  app.post("/api/channels/imessage/inbound", async (req, res) => {
    const key = rt.config.imessage.apiKey;
    if (key && !bearerMatches(req.header("authorization"), key)) {
      res.status(401).json({ error: "Missing or wrong channel API key." });
      return;
    }
    await inbound(req, res, !!key);
  });

  // Listeners claim due messages by channel and report { status, attempt, deliveryId }
  // against the numeric ID. A legacy WhatsApp listener only knows the ID.
  // Always needs the channel key: the answer holds people's numbers.
  const channelSchema = z.enum(["imessage", "whatsapp", "telegram"]);
  const channelOnly = (req: Request, res: Response): boolean => {
    const key = rt.config.imessage.apiKey;
    if (key && bearerMatches(req.header("authorization"), key)) return true;
    res.status(401).json({ error: "Missing or wrong channel API key." });
    return false;
  };
  if (dedicated === "telegram" && business) {
    const upload = telegramUploads(rt);
    app.head("/api/channels/imessage/artifacts", (req, res) => {
      if (channelOnly(req, res)) return upload(req, res, disconnectSignal(res));
    });
    app.post("/api/channels/imessage/artifacts", (req, res, next) => {
      if (channelOnly(req, res)) next();
    }, express.raw({ type: "application/octet-stream", limit: MAX_ARTIFACT_BYTES, inflate: false }),
    (req, res) => upload(req, res, disconnectSignal(res)));
  }
  app.post("/api/channels/imessage/team", (req, res) => {
    if (!channelOnly(req, res)) return;
    if (!rt.telegramTeam || dedicated !== "telegram") return void res.sendStatus(404);
    const command = teamCommand.safeParse(req.body);
    if (!command.success) return void res.sendStatus(400);
    res.json(rt.telegramTeam.handle(command.data));
  });
  app.post("/api/channels/imessage/outbox/claim", async (req, res) => {
    if (!channelOnly(req, res)) return;
    const claim = z.strictObject({ channel: channelSchema.optional() }).safeParse(req.body ?? {});
    if (!claim.success) return void res.status(400).json({ error: "Unknown messaging channel." });
    const channel = claim.data.channel ?? "whatsapp";
    if (dedicated && channel !== dedicated) return void res.sendStatus(403);
    res.json({ messages: await rt.imessage.outbox(channel, 2, claim.data.channel === undefined) });
  });
  app.post("/api/channels/imessage/outbox/:id/result", async (req, res) => {
    if (!channelOnly(req, res)) return;
    const report = z.strictObject({
      status: z.enum(["accepted", "failed", "uncertain", "retry", "paused"]),
      attempt: z.number().int().positive().optional(),
      deliveryId: z.string().uuid().optional(),
      channel: channelSchema.optional(),
    }).safeParse(req.body);
    const id = Number(req.params.id);
    if (!report.success || !/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(id)) {
      return void res.status(400).json({ error: "Unknown result." });
    }
    // A header also works with older servers that only accept the original result body.
    const header = req.header("x-along-channel");
    const { status, channel, ...receipt } = report.data;
    if (header !== undefined && channel && channel !== header) return void res.status(400).json({ error: "Conflicting channel." });
    const source = channelSchema.optional().safeParse(header ?? channel ?? dedicated);
    if (!source.success) return void res.status(400).json({ error: "Unknown messaging channel." });
    if (dedicated && source.data !== dedicated) return void res.sendStatus(403);
    if (status === "paused" && source.data !== "telegram") return void res.sendStatus(400);
    await rt.imessage.outboxResult(id, status, { ...receipt, channel: source.data, fromListener: true });
    res.json({ ok: true });
  });

  // GET /api/channels/imessage/artifacts/:id?sender=+1...   (called by the Photon Interaction Engine)
  //   headers: Authorization: Bearer <CHANNEL_API_KEY>   (required when set)
  // Serves a file a channel turn created, scoped to the sender's company: the sender phone resolves to
  // an identity, which must be allowed to read artifacts, and the workspace read is tenant-filtered — a
  // guessed id from another company is not found.
  app.get("/api/channels/imessage/artifacts/:id", async (req, res) => {
    const key = rt.config.imessage.apiKey;
    if (key && !bearerMatches(req.header("authorization"), key)) {
      return void res.status(401).json({ error: "Missing or wrong channel API key." });
    }
    if (!rt.business) return void res.status(404).json({ error: "Artifact not found." });
    const sender = typeof req.query.sender === "string" ? req.query.sender : "";
    const actor = rt.services.identities.resolvePhone ? await rt.services.identities.resolvePhone(sender) : null;
    if (!actor || !canReadArtifacts(rt, actor, "imessage", "file_read")) {
      return void res.status(403).json({ error: "This sender cannot read this file." });
    }
    sendArtifact(res, rt.business.workspace, actor, req.params.id);
  });

  // Playground simulator: same handler, for texting as a seeded phone number from the dashboard.
  app.post("/api/playground/imessage", (req, res) => inbound(req, res));

  app.get("/api/playground/imessage/contacts", async (req, res) => {
    const companyId = typeof req.query.companyId === "string" ? req.query.companyId : "";
    if (!companyId || !rt.local) {
      res.status(400).json({ error: "companyId query parameter required (mock mode only)." });
      return;
    }
    res.json(await rt.local.directory.listContacts(companyId));
  });

  /** Staff availability texts received for the identity's company (managers only). */
  app.get("/api/staff-texts", async (req, res) => {
    const actor = await actorOf(req);
    if (actor.role !== "manager") {
      res.status(403).json({ error: "Only managers can read staff texts." });
      return;
    }
    res.json(rt.staffTexts.list(actor.companyId, { limit: 100 }));
  });

  // ── Long-term memory (read-only views; see docs/memory.md) ──
  const viewerOf = (actor: { companyId: string; role: string; employeeId?: string; level?: AccessLevel }) =>
    ({ companyId: actor.companyId, role: actor.role, employeeId: actor.employeeId, level: actor.level });

  /** Filter conversations before returning any metadata, including titles and counts. */
  app.get("/api/conversations", async (req, res) => {
    const actor = await actorOf(req);
    if (!rt.memory) return void res.json([]);
    const prefix = typeof req.query.prefix === "string" ? req.query.prefix : "";
    res.json(rt.memory.transcript.conversations(actor.companyId, viewerOf(actor))
      .filter((c) => c.conversationId.startsWith(prefix)));
  });

  /** One conversation's saved messages, oldest first (newest `limit`). */
  app.get("/api/conversations/:id/messages", async (req, res) => {
    const actor = await actorOf(req);
    if (!rt.memory) return void res.json([]);
    const limit = Math.max(1, Math.min(Math.floor(Number(req.query.limit)) || 200, 1000));
    res.json(rt.memory.transcript.list(actor.companyId, String(req.params.id), { limit, viewer: viewerOf(actor) }));
  });

  /** Remembered facts and digests the identity may see. */
  app.get("/api/memory", async (req, res) => {
    const actor = await actorOf(req);
    if (!rt.memory) return void res.json({ enabled: false, records: [], digests: [] });
    const viewer = viewerOf(actor);
    const records = rt.memory.recall.visibleRecords(viewer);
    const digests = rt.memory.store.listDigests(actor.companyId, { limit: 30, viewer });
    res.json({ enabled: true, records, digests });
  });

  app.get("/api/memory/search", async (req, res) => {
    const actor = await actorOf(req);
    if (!rt.memory) return void res.json({ terms: [], records: [], messages: [] });
    const profile = await rt.services.companyProfile.getCompanyProfile(rt.serviceContext(actor));
    res.json(rt.memory.recall.search(viewerOf(actor), String(req.query.q ?? "").slice(0, 200), {
      now: rt.clock(), timezone: profile?.timezone ?? rt.config.defaultTimezone,
    }));
  });

  /** Run the consolidation job now (managers). It also runs after each text and on a timer. */
  app.post("/api/memory/consolidate", async (req, res) => {
    const actor = await actorOf(req);
    if (actor.role !== "manager") return void res.status(403).json({ error: "Only managers can run memory consolidation." });
    if (!rt.memory) return void res.status(404).json({ error: "Long-term memory is off (MEMORY=off)." });
    const rebuild = req.query.rebuild === "1" || req.body?.rebuild === true;
    res.json(await (rebuild ? rt.memory.rebuild(actor.companyId) : rt.memory.consolidate(actor.companyId)));
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof ChannelBusyError) {
      res.set("Retry-After", "1").status(409).json({ code: "busy", error: message });
      return;
    }
    if (err instanceof UnknownUserError) {
      res.status(401).json({ error: message });
      return;
    }
    if (isServiceError(err)) {
      const status = { invalid_input: 400, permission_denied: 403, not_found: 404, conflict: 409, unavailable: 503 }[err.code];
      res.status(status).json({ error: message, code: err.code });
      return;
    }
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues.map((i) => i.message).join("; ") });
      return;
    }
    if (rt.config.business?.enabled) {
      const status = (err as { status?: number })?.status;
      if (status === 400 || status === 413 || status === 415) {
        return void res.status(status).json({ error: "Invalid or oversized request body." });
      }
      console.error("[http] A business playground request failed.");
      return void res.status(500).json({ error: "The playground request failed." });
    }
    console.error("[http] error:", message);
    res.status(500).json({ error: message });
  });

  return app;
}

function bearerMatches(header: string | undefined, key: string): boolean {
  return matchesSecret(header?.replace(/^Bearer\s+/i, ""), key);
}

function matchesSecret(value: string | undefined, key: string): boolean {
  const given = Buffer.from(value ?? "");
  const expected = Buffer.from(key);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function disconnectSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  res.once("close", () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}
