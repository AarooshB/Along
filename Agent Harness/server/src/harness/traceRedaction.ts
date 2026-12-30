import type { TraceEvent, ToolVerification } from "./types";

/** Structural trace data is sufficient to diagnose routing and execution in customer workspaces. */
export function redactTrace(event: TraceEvent): TraceEvent {
  const hidden = "[redacted]";
  const verification = (value?: ToolVerification) => value && ({ status: value.status, evidence: publicShape(value.evidence) });
  switch (event.type) {
    case "user_message":
    case "final_response": return { ...event, content: hidden };
    case "context":
      return { ...event, sessionId: hidden, actor: { userId: hidden, companyId: hidden, role: event.actor.role, displayName: hidden },
        info: Object.fromEntries(Object.entries(event.info).filter(([name]) => [
          "profileStatus", "memoryChars", "profileMode", "offeredTools", "focusedTools", "probedTools", "chatType", "missingProfileFields",
        ].includes(name))) };
    case "llm_response": {
      const meta = event.meta ?? {};
      return { ...event, content: hidden, toolCalls: event.toolCalls.map((c) => ({ ...c, arguments: publicShape(c.arguments) })),
        meta: Object.fromEntries(Object.entries(meta).filter(([k, value]) =>
          ["promptTokens", "outputTokens", "cachedTokens", "cacheWriteTokens", "costUsd", "totalDurationMs", "providerCalls", "httpAttempts"]
            .includes(k) && typeof value === "number" && Number.isFinite(value))) };
    }
    case "tool_call": return { ...event, arguments: publicShape(event.arguments) };
    case "tool_result": return { ...event, input: publicShape(event.input), output: publicShape(event.output), verification: verification(event.verification) };
    case "tool_error": return { ...event, message: event.errorType,
      input: publicShape(event.input), issues: event.issues?.map(({ path }) => ({ path, message: hidden })), verification: verification(event.verification) };
    case "tool_http": return { ...event, exchange: {
      ...event.exchange, path: hidden, request: undefined, response: undefined, error: event.exchange.error ? hidden : undefined,
    } };
    case "citation_guard": return { ...event, removedUrls: event.removedUrls.map(() => hidden) };
    case "reply_guard": return { ...event, originalReply: hidden };
    case "turn_replayed": return { ...event, messageId: hidden };
    case "llm_retry":
    case "error": return { ...event, message: hidden };
    default: return event;
  }
}

function publicShape(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    return { type: Array.isArray(value) ? "array" : typeof value };
  }
  const keys = Object.keys(value).filter((key) => /^[a-zA-Z][\w]{0,49}$/.test(key)).slice(0, 24);
  return { fields: keys };
}
