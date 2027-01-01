import type { Response } from "express";
import { z } from "zod";
import type { ChatRequest, Runtime } from "../../bootstrap";
import type { Actor } from "../../contracts";
import { actorSchema } from "../../contracts/schemas";
import { ChatStreamBusyError, MessageIdConflictError } from "../../harness/agent";
import type { TurnStage } from "../../harness/turnProgress";
import type { AgentTurnResult } from "../../harness/types";

const MAX_OPEN_RESPONSES = 24;
const MAX_PROGRESS_EVENTS = 24;
const MAX_FINAL_BYTES = 8 * 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 185_000;
const FINAL_FLUSH_TIMEOUT_MS = 10_000;

const labels = {
  accepted: "Message received…",
  thinking: "Preparing a response…",
  reading: "Looking up information…",
  working: "Working on your request…",
  retrying: "Retrying an interrupted step…",
  checking: "Checking the reply…",
} satisfies Record<TurnStage | "accepted", string>;

const deliveryError = "The playground could not deliver this reply. Reconnect to check the same message.";
const executionStatus = z.enum(["succeeded", "failed", "partial", "uncertain", "awaiting_approval"]);
const proposalId = z.string().regex(/^[a-f\d]{64}$/);
const approvalSchema = z.object({
  token: z.string().regex(/^[a-f\d]{32}$/i), summary: z.string(), expiresAt: z.iso.datetime(), proposalId: proposalId.optional(),
});
const sheetPreview = z.object({
  source: z.object({ kind: z.enum(["file", "email"]), name: z.string(), details: z.string() }),
  destination: z.object({ name: z.string(), tab: z.string(), revision: z.int().positive() }),
  headers: z.array(z.string()).min(1),
  rows: z.array(z.object({
    number: z.int().positive(),
    cells: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
  })).min(1),
});
const resultEnvelope = z.looseObject({
  sessionId: z.string(),
  turnId: z.string().min(1),
  actor: actorSchema,
  reply: z.string(),
  iterations: z.int().nonnegative(),
  trace: z.array(z.object({ seq: z.int().positive(), timestamp: z.string(), type: z.string() })),
  toolResults: z.array(z.object({
    callId: z.string(),
    tool: z.string(),
    ok: z.boolean(),
    status: executionStatus.optional(),
    approval: approvalSchema.optional(),
  })),
  durationMs: z.number().nonnegative(),
  failed: z.boolean(),
  status: executionStatus.optional(),
  replayed: z.boolean().optional(),
  approvalReview: z.literal(true).optional(),
  approvalDecision: z.object({
    state: z.enum(["completed", "failed", "cancelled", "missing"]),
    number: z.int().positive().optional(),
    proposalIds: z.array(proposalId).max(8).optional(),
  }).optional(),
  fileReview: z.object({
    proposals: z.object({
      heading: z.string(), items: z.array(approvalSchema.extend({ sheetPreview: sheetPreview.optional() })), note: z.string(),
    }).optional(),
  }).optional(),
});

type ChatStreamRequest = ChatRequest & { messageId: string };
type Terminal = { type: "result"; result: AgentTurnResult } | { type: "error"; error: string };

function terminalLine(terminal: Terminal, actor: Actor, sessionId: string): string {
  if (terminal.type === "result") {
    const { result } = terminal;
    if (result.actor.userId !== actor.userId || result.actor.companyId !== actor.companyId ||
        result.actor.role !== actor.role || result.actor.employeeId !== actor.employeeId ||
        result.actor.level !== actor.level || result.sessionId !== sessionId || !resultEnvelope.safeParse(result).success) {
      throw new Error("Turn result does not match the stream.");
    }
  }
  const line = JSON.stringify(terminal) + "\n";
  if (Buffer.byteLength(line) > MAX_FINAL_BYTES) throw new Error("Turn result is too large to stream.");
  return line;
}

function flushFinal(res: Response, line: string): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => res.destroy(), FINAL_FLUSH_TIMEOUT_MS);
    timer.unref();
    const release = () => {
      clearTimeout(timer);
      res.off("close", release);
      res.off("finish", release);
      resolve();
    };
    res.once("close", release);
    res.once("finish", release);
    res.end(line);
  });
}

/** Observe one playground turn. Closing the response only releases its observer. */
export function createChatStream(rt: Runtime) {
  let openResponses = 0;
  return async (req: ChatStreamRequest, res: Response): Promise<void> => {
    const actor = await rt.resolveActor(req.userId);
    if (res.destroyed) return;
    const busy = (error: string) => {
      res.set("Retry-After", "2").status(429).json({ code: "busy", error });
    };
    if (openResponses >= MAX_OPEN_RESPONSES) {
      return busy("There are too many open chat connections. Try reconnecting shortly.");
    }

    let run;
    try {
      run = rt.streamChat(actor, req);
    } catch (error) {
      if (error instanceof MessageIdConflictError) {
        res.status(409).json({ code: "message_id_conflict", error: error.message });
        return;
      }
      if (error instanceof ChatStreamBusyError) return busy(error.message);
      throw error;
    }

    openResponses++;
    let unsubscribe = () => {};
    const detach = () => {
      unsubscribe();
      unsubscribe = () => {};
    };
    let onClose: () => void = () => {};
    let timer: NodeJS.Timeout | undefined;
    const stopped = new Promise<Terminal | undefined>((resolve) => {
      onClose = () => {
        detach();
        resolve(undefined);
      };
      res.once("close", onClose);
      timer = setTimeout(() => resolve({ type: "error", error: deliveryError }), RESPONSE_TIMEOUT_MS);
      timer.unref();
    });
    const result = run.result.then<Terminal, Terminal>(
      (final) => ({ type: "result", result: final }),
      () => ({ type: "error", error: deliveryError }),
    );
    try {
      res.status(200).set({
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
      });
      let sent = 0;
      const progress = (stage: keyof typeof labels) => {
        // A slow reader can skip progress, but still receives the final receipt.
        if (sent >= MAX_PROGRESS_EVENTS || res.destroyed || res.writableNeedDrain) return;
        sent++;
        res.write(JSON.stringify({ type: "progress", stage, label: labels[stage] }) + "\n");
      };
      progress("accepted");
      unsubscribe = run.subscribe(progress);
      const terminal = await Promise.race([result, stopped]);
      detach();
      if (terminal && !res.destroyed) {
        let line: string;
        try {
          line = terminalLine(terminal, actor, req.sessionId);
        } catch {
          line = JSON.stringify({ type: "error", error: deliveryError }) + "\n";
        }
        await flushFinal(res, line);
      }
    } finally {
      detach();
      res.off("close", onClose);
      if (timer) clearTimeout(timer);
      openResponses--;
    }
  };
}
