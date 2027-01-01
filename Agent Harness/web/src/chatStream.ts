import type { AgentTurnResult } from "./api";

const STAGES = ["accepted", "thinking", "reading", "working", "retrying", "checking"] as const;
const MAX_RECORD_LENGTH = 16 * 1024 * 1024;

export interface ChatProgress {
  type: "progress";
  stage: (typeof STAGES)[number];
  label: string;
}

export class ChatConnectionError extends Error {
  constructor(message = "The connection ended before Along sent a reply.") {
    super(message);
  }
}

type Terminal = { type: "result"; result: AgentTurnResult } | { type: "error"; error: string };

function decodeLine(line: string): ChatProgress | Terminal {
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== "object" || !("type" in value)) throw new ChatConnectionError();
  if (value.type === "progress" && "stage" in value &&
      STAGES.some((stage) => stage === value.stage) && "label" in value &&
      typeof value.label === "string" && value.label.length <= 120) return value as ChatProgress;
  if (value.type === "error" && "error" in value && typeof value.error === "string") return { type: "error", error: value.error };
  if (value.type === "result" && "result" in value && value.result && typeof value.result === "object") {
    const result = value.result as Partial<AgentTurnResult>;
    if (typeof result.reply === "string" && typeof result.turnId === "string" &&
        typeof result.sessionId === "string" && typeof result.actor?.userId === "string" &&
        Array.isArray(result.toolResults) && typeof result.failed === "boolean") {
      return { type: "result", result: result as AgentTurnResult };
    }
  }
  throw new ChatConnectionError();
}

export async function readChatStream(body: ReadableStream<Uint8Array>, onProgress: (event: ChatProgress) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let scanned = 0;
  let terminal: Terminal | undefined;

  function consume() {
    let from = 0;
    for (let newline = pending.indexOf("\n", scanned); newline !== -1; newline = pending.indexOf("\n", from)) {
      if (newline - from > MAX_RECORD_LENGTH) throw new ChatConnectionError();
      const line = pending.slice(from, newline).trim();
      from = newline + 1;
      if (!line) continue;
      if (terminal) throw new ChatConnectionError();
      const event = decodeLine(line);
      if (event.type === "progress") onProgress(event);
      else terminal = event;
    }
    pending = pending.slice(from);
    scanned = pending.length;
    if (pending.length > MAX_RECORD_LENGTH) throw new ChatConnectionError();
  }

  try {
    while (!terminal) {
      const { value, done } = await reader.read();
      if (done) {
        pending += decoder.decode();
        consume();
        break;
      }
      pending += decoder.decode(value, { stream: true });
      consume();
    }
  } catch {
    throw new ChatConnectionError();
  } finally {
    // The terminal record commits the response. Release the browser connection even if
    // a proxy keeps it open after delivering that record.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (terminal?.type === "result") return terminal.result;
  throw new ChatConnectionError(terminal?.error);
}
