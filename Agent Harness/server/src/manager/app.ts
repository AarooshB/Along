import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Runtime } from "../bootstrap";
import { canReadArtifacts, sendArtifact } from "../adapters/http/businessArtifacts";
import { artifactRefSchema } from "../business/workspace";
import type { Actor } from "../contracts";
import type { AgentTurnResult, ChatMessage, ToolExecutionResult } from "../harness/types";
import { PHOTON_MANAGER_CHANNEL } from "../memory";
import { INLINE_CHAT_CHARS, MAX_INTAKE_CHARS } from "../scheduling/intake/limits";
import { looksLikeThread } from "../scheduling/intake/transcript";
import { managerActions } from "./actions";
import { routeInCode, sourceId } from "./routes";
import { friendlyTimes, humanize, REFUSAL, tidyReceipts } from "./voice";
import { ManagerStore, type ManagerAttachment, type ManagerConnection, type ManagerMessage, type Receipt, type TurnStatus } from "./store";

export type { ManagerConnection } from "./store";

const SESSION_ID = PHOTON_MANAGER_CHANNEL;
const activeExecutions = new Set<string>();
const INTERRUPTED = "The earlier request was interrupted. I couldn’t verify its outcome. Check your current records before requesting it again.";
const FAILED = "I couldn’t finish that request. Your message is in the conversation history.";
const messageSchema = z.strictObject({
  conversationId: z.string().min(1).max(200),
  messageId: z.string().min(1).max(200),
  sender: z.string().regex(/^\+[1-9]\d{1,14}$/),
  text: z.string().trim().min(1).max(MAX_INTAKE_CHARS)
    .refine((text) => text.length <= INLINE_CHAT_CHARS || looksLikeThread(text)),
  sentAt: z.iso.datetime({ offset: true }),
});

export async function createManagerApp(rt: Runtime, connection: ManagerConnection) {
  const memory = rt.memory;
  if (!memory || rt.registry.has("schedule_from_staff_texts")) {
    throw new Error("Start the Photon manager API with its dedicated Harness runtime and memory enabled.");
  }
  if (!connection.apiKey.trim() || !/^\+[1-9]\d{1,14}$/.test(connection.phone)) {
    throw new Error("The manager API needs a bearer key and exactly one E.164 phone number.");
  }
  const resolveManager = async () => {
    const actor = await rt.resolveActor(connection.userId);
    if (actor.role !== "manager" || actor.companyId !== connection.companyId) {
      throw new Error("The configured user is not a manager of the configured company.");
    }
    const profile = await rt.services.companyProfile.getCompanyProfile(rt.serviceContext(actor));
    const classification = connection.dataMode === "fixture" ? "fictional_demo" : "customer_supplied";
    if (profile?.companyId !== actor.companyId || profile.dataClassification !== classification) {
      throw new Error("The configured company needs a stored profile matching PHOTON_DATA_MODE.");
    }
    return { actor, profile };
  };
  const { actor: initialActor } = await resolveManager();
  const store = new ManagerStore(rt.db, connection);
  const sessionKey = { companyId: connection.companyId, userId: connection.userId, sessionId: SESSION_ID };
  const record = (actor: Actor, input: ManagerMessage, reply?: string) => {
    memory.recordExchange({
      actor,
      conversationId: SESSION_ID,
      channel: PHOTON_MANAGER_CHANNEL,
      chatType: "dm",
      messageId: sourceId(input.messageId),
      sentAt: input.sentAt,
      text: input.text,
      reply,
    });
  };

  const finish = (actor: Actor, input: ManagerMessage, id: string, status: TurnStatus, reply: string, opts: {
    toolResult?: ToolExecutionResult;
    result?: AgentTurnResult;
    messages?: ChatMessage[];
    proposal?: ReturnType<ReturnType<typeof managerActions>["proposal"]>;
    attachments?: ManagerAttachment[];
  } = {}) => {
    const attachments = opts.attachments ?? (opts.result ? turnAttachments(opts.result) : []);
    rt.db.transaction(() => {
      if (opts.proposal) store.propose(id, opts.proposal);
      store.finish(id, status, reply, opts.toolResult, attachments);
      rt.harness.sessions.append(sessionKey, opts.messages ?? [
        { role: "user", content: input.text },
        { role: "assistant", content: reply },
      ]);
      if (opts.result) rt.harness.sessions.putProcessed?.(sessionKey, sourceId(input.messageId), opts.result);
      record(actor, input, reply);
    }).immediate();
    return { reply, status, executionId: id, replayed: false, attachments };
  };

  const app = express();
  app.disable("x-powered-by");
  const key = Buffer.from(connection.apiKey);
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const candidate = Buffer.from(/^Bearer ([^\s]+)$/i.exec(req.header("authorization") ?? "")?.[1] ?? "");
    if (candidate.length !== key.length || !timingSafeEqual(candidate, key)) {
      return void res.status(401).json({ code: "unauthorized", error: "Missing or invalid manager API key." });
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/manager/conversation", async (_req, res) => {
    await resolveManager();
    const messages = memory.transcript.list(connection.companyId, SESSION_ID, { limit: 200 })
      .filter((message) => message.channel === PHOTON_MANAGER_CHANNEL &&
        (message.senderKind === "assistant" || message.senderUserId === initialActor.userId))
      .map(({ messageId, senderKind, text, sentAt }) => ({
        messageId,
        role: senderKind === "assistant" ? "assistant" : "user",
        text,
        sentAt,
      }));
    res.json({ conversationId: store.conversationId(), messages });
  });

  const business = rt.business;
  if (business) {
    app.get("/api/manager/artifacts", async (_req, res) => {
      const { actor } = await resolveManager();
      if (!canReadArtifacts(rt, actor, SESSION_ID, "file_list")) {
        return void res.status(403).json({ error: "This identity cannot read business artifacts." });
      }
      res.json(business.workspace.list(actor));
    });
    app.get("/api/manager/artifacts/:id", async (req, res) => {
      const { actor } = await resolveManager();
      if (!canReadArtifacts(rt, actor, SESSION_ID, "file_read")) {
        return void res.status(403).json({ error: "This identity cannot read business artifacts." });
      }
      sendArtifact(res, business.workspace, actor, req.params.id);
    });
  }

  app.post("/api/manager/messages", async (req, res) => {
    const parsed = messageSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ code: "invalid_message", error: "Invalid manager message." });
    const input = parsed.data;
    if (input.sender !== connection.phone) {
      return void res.status(403).json({ code: "sender_mismatch", error: "This sender is not the configured manager." });
    }
    const { actor, profile } = await resolveManager();
    const start = rt.db.transaction(() => {
      const id = store.conversationId();
      if (id && id !== input.conversationId) return { error: "conversation_mismatch", text: "A different manager conversation is already linked." } as const;
      const previous = store.receipt(input.messageId);
      if (previous && previous.payload !== JSON.stringify(input)) {
        return { error: "message_conflict", text: "This message ID already has a different payload." } as const;
      }
      if (previous && previous.status !== "processing") return { replay: previous } as const;
      const running = store.processing();
      if (running) {
        if (isRunning(running)) return { error: "busy", text: "A manager turn is still running." } as const;
        const interruptedInput = JSON.parse(running.payload) as ManagerMessage;
        const resumed = finish(actor, interruptedInput, running.executionId, "interrupted", INTERRUPTED);
        if (previous) return { finished: { ...resumed, replayed: true } } as const;
      }
      store.bind(input.conversationId);
      const ref = store.start(input);
      record(actor, input);
      return { ref } as const;
    }).immediate();

    if (start.error) return void res.status(409).json({ code: start.error, error: start.text });
    if (start.replay) {
      const { executionId, reply, status } = start.replay;
      return void res.json({ reply, status, executionId, replayed: true, attachments: storedAttachments(start.replay) });
    }
    if (start.finished) return void res.json(start.finished);
    const id = start.ref;
    activeExecutions.add(id);
    try {
      const history = rt.harness.sessions.get(sessionKey);
      const priorUserTexts = history.filter((message) => message.role === "user").map((message) => message.content);
      const assistantTexts = history.filter((message) => message.role === "assistant").map((message) => message.content);
      const routed = await routeInCode({
        rt, store, actor, profile, id, text: input.text, messageId: input.messageId, priorUserTexts,
        lastAssistantText: assistantTexts.at(-1), assistantTexts,
      });
      if (routed) {
        return void res.json(finish(actor, input, id, routed.status ?? "completed", routed.reply, {
          toolResult: routed.toolResult,
          attachments: routed.attachments,
          proposal: routed.proposal,
        }));
      }
      const actions = managerActions(rt, profile, input.text);
      const result = await rt.harness.handleMessage({
        sessionId: SESSION_ID,
        actor,
        text: input.text,
        messageId: sourceId(input.messageId),
        turnId: id,
        signal: AbortSignal.timeout(100_000),
        authorizeTool: actions.authorize,
        selectReply: actions.selectReply,
        // Old refusals in history teach the model to refuse again; it never sees them.
        viewHistory: (message) => message.role === "assistant" && REFUSAL.test(message.content) ? undefined : message,
        saveTurn: (raw, messages) => {
          const reply = managerReply(rt, raw);
          const result = { ...raw, reply };
          const last = messages.map((message) => message.role).lastIndexOf("assistant");
          const spoken = last < 0 ? messages : messages.map((message, i) => i === last ? { ...message, content: reply } : message);
          finish(actor, input, id, "completed", reply, { result, messages: spoken, proposal: actions.proposal() });
        },
      });
      if (result.failed) {
        const safeResult = { ...result, reply: FAILED };
        return void res.json(finish(actor, input, id, "failed", FAILED, { result: safeResult }));
      }
      return void res.json({
        reply: managerReply(rt, result),
        status: "completed",
        executionId: id,
        replayed: false,
        attachments: turnAttachments(result),
      });
    } finally {
      activeExecutions.delete(id);
    }
  });

  app.use((_req, res) => { res.status(404).json({ code: "not_found", error: "Manager API route not found." }); });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: unknown })?.status;
    if (status === 400 || status === 413) {
      return void res.status(status).json({ code: "invalid_message", error: "Invalid manager request body." });
    }
    console.error("Photon manager request failed. Check manager configuration and database health.");
    return void res.status(503).json({ code: "unavailable", error: "The manager service is temporarily unavailable." });
  });
  return app;
}


function managerReply(rt: Runtime, result: AgentTurnResult): string {
  // Preserve the exact business preview and the evidence rendered by the execution pipeline.
  if (result.toolResults.some(({ tool }) => rt.registry.get(tool)?.metadata.business)) return tidyReceipts(result.reply);
  return humanize(friendlyTimes(result.reply));
}

/** Files a turn created (documents, spreadsheets, exports, charts), in creation order, once each. */
export function turnAttachments(result: AgentTurnResult): ManagerAttachment[] {
  const files = new Map<string, ManagerAttachment>();
  for (const call of result.toolResults) {
    if (!call.ok || call.resultKind !== "artifact" || call.status === "failed") continue;
    const parsed = artifactRefSchema.safeParse(call.output);
    if (parsed.success) files.set(parsed.data.id, { id: parsed.data.id, name: parsed.data.name, mimeType: parsed.data.mimeType });
  }
  return [...files.values()];
}

function storedAttachments(receipt: Receipt): ManagerAttachment[] {
  if (!receipt.attachments) return [];
  try {
    return JSON.parse(receipt.attachments) as ManagerAttachment[];
  } catch {
    return [];
  }
}

function isRunning(receipt: Receipt): boolean {
  if (receipt.ownerPid === process.pid) return activeExecutions.has(receipt.executionId);
  try {
    process.kill(receipt.ownerPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
