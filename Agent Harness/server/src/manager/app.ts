import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Runtime } from "../bootstrap";
import type { Actor } from "../contracts";
import type { AgentTurnResult, ChatMessage, ToolExecutionResult } from "../harness/types";
import { extractManagerPreference, PHOTON_MANAGER_CHANNEL } from "../memory";
import { INLINE_CHAT_CHARS, MAX_INTAKE_CHARS } from "../scheduling/intake/limits";
import { looksLikeThread } from "../scheduling/intake/transcript";
import { confirmedReply, isAppointmentRequest, managerActions } from "./actions";
import { answerSchedule, answerTasks, scheduleQuery, taskQuery } from "./reads";
import { asksForSchedule, mentionsSchedule, parseTeam, planTeamSchedule, teamScheduleReply, teamScheduleRequest } from "./teamSchedule";
import type { ScheduleResult } from "../contracts";
import { ManagerStore, type ManagerConnection, type ManagerMessage, type Receipt, type TurnStatus } from "./store";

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
  } = {}) => {
    rt.db.transaction(() => {
      if (opts.proposal) store.propose(id, opts.proposal);
      store.finish(id, status, reply, opts.toolResult);
      rt.harness.sessions.append(sessionKey, opts.messages ?? [
        { role: "user", content: input.text },
        { role: "assistant", content: reply },
      ]);
      if (opts.result) rt.harness.sessions.putProcessed?.(sessionKey, sourceId(input.messageId), opts.result);
      record(actor, input, reply);
    }).immediate();
    return { reply, status, executionId: id, replayed: false };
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
      return void res.json({ reply, status, executionId, replayed: true });
    }
    if (start.finished) return void res.json(start.finished);
    const id = start.ref;
    activeExecutions.add(id);
    try {
      const command = /^(confirm|cancel)\s+([a-f0-9]{8})$/i.exec(input.text);
      if (command) {
        const action = command[1].toLowerCase() === "confirm" ? "confirm" : "cancel";
        const proposal = store.claim(id, command[2].toUpperCase(), action, rt.clock());
        if (!proposal || action === "cancel") {
          const reply = proposal ? "Cancelled that proposed change." : "That confirmation code is no longer active. You can check the current records or request a new proposal.";
          return void res.json(finish(actor, input, id, "completed", reply));
        }
        const result = await rt.registry.execute(proposal.tool, proposal.args, {
          actor,
          sessionId: SESSION_ID,
          source: "agent",
          now: rt.clock(),
          conversation: proposal.conversation,
          turnId: id,
          idempotencyKey: `photon-manager:${id}`,
          confirmedProposal: true,
          proposalTime: new Date(proposal.now),
        });
        return void res.json(finish(actor, input, id, result.ok ? "completed" : "failed",
          confirmedReply(result, proposal.conversation.userMessage), { toolResult: result }));
      }

      const preference = extractManagerPreference(input.text);
      if (preference) {
        await memory.consolidate(actor.companyId);
        const saved = memory.findManagerPreference(actor, SESSION_ID, sourceId(input.messageId));
        const reply = saved
          ? `I’ll remember this preference: ${saved.text}`
          : "Which saved preference should I replace? Include the subject and the new preference.";
        return void res.json(finish(actor, input, id, "completed", reply));
      }
      // Reads are answered in code from the stored records (see reads.ts).
      const tasks = taskQuery(input.text);
      const schedule = tasks || isAppointmentRequest(input.text) ? undefined : scheduleQuery(input.text);
      if (tasks || schedule) {
        const deps = {
          registry: rt.registry, actor, profile,
          ctx: { actor, sessionId: SESSION_ID, source: "direct" as const, now: rt.clock(), turnId: id },
        };
        const reply = tasks ? await answerTasks(tasks, deps) : await answerSchedule(schedule!, deps);
        return void res.json(finish(actor, input, id, "completed", reply));
      }
      // A team described in the text ("I got 3 employees A, B and C …") is scheduled in code.
      const recent = rt.harness.sessions.get(sessionKey);
      const priorUserTexts = recent.filter((m) => m.role === "user").slice(-3).map((m) => m.content);
      const listedTeam = parseTeam(input.text);
      if (listedTeam) store.saveTeam(listedTeam);
      const team = listedTeam ?? store.team();
      const wantsSchedule = listedTeam
        ? mentionsSchedule(input.text) || priorUserTexts.some(mentionsSchedule)
        : asksForSchedule(input.text);
      if (listedTeam && !wantsSchedule) {
        return void res.json(finish(actor, input, id, "completed",
          `Got it, your team is ${listedTeam.join(", ")}. Text “make this week’s schedule” and tell me who’s off which day.`));
      }
      if (team && wantsSchedule && !isAppointmentRequest(input.text)) {
        const plan = planTeamSchedule(input.text, team, profile, rt.clock());
        const result = await rt.registry.execute("generate_schedule", teamScheduleRequest(plan, profile), {
          actor, sessionId: SESSION_ID, source: "direct", now: rt.clock(), turnId: id, idempotencyKey: `photon-team:${id}`,
        });
        const reply = result.ok
          ? teamScheduleReply(plan, { id: (result.output as ScheduleResult).draftId, result: result.output as ScheduleResult })
          : "I couldn’t reach the scheduler just now, so nothing was saved. Please try again in a minute.";
        return void res.json(finish(actor, input, id, result.ok ? "completed" : "failed", reply, { toolResult: result }));
      }
      if (isAppointmentRequest(input.text)) {
        return void res.json(finish(actor, input, id, "completed",
          "I can work with staffing drafts here. Appointment lookup, booking and changes aren’t available."));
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
        saveTurn: (result, messages) => {
          finish(actor, input, id, "completed", result.reply, { result, messages, proposal: actions.proposal() });
        },
      });
      if (result.failed) {
        const safeResult = { ...result, reply: FAILED };
        return void res.json(finish(actor, input, id, "failed", FAILED, { result: safeResult }));
      }
      return void res.json({ reply: result.reply, status: "completed", executionId: id, replayed: false });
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

function sourceId(messageId: string): string {
  return `photon:${messageId}`;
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
