import type { ChatMessage, LLMToolSpec } from "./types";

export function payloadBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function clip(value: string, bytes: number): string {
  if (Buffer.byteLength(value) <= bytes) return value;
  if (bytes <= 8) return "";
  return `${Buffer.from(value).subarray(0, bytes - 4).toString().replace(/\uFFFD$/, "")}…`;
}

/** Limit the serialized content too. Control characters, quotes and backslashes expand in JSON. */
function jsonClip(value: string, bytes: number): string {
  let candidate = clip(value, bytes);
  while (candidate && payloadBytes(candidate) > bytes) {
    candidate = clip(candidate, Math.floor(Buffer.byteLength(candidate) * (bytes - 2) / payloadBytes(candidate)));
  }
  return candidate;
}

/** Compose complete tool exchanges, leaving a separate model completion allowance. */
export function budgetContext(input: {
  system: ChatMessage;
  user: ChatMessage;
  history: ChatMessage[];
  current: ChatMessage[];
  tools: LLMToolSpec[];
  final?: ChatMessage;
  bytes: number;
}) {
  const { bytes, history, current, final } = input;
  if (!Number.isFinite(bytes)) {
    return { messages: [input.system, ...history, input.user, ...current, ...(final ? [final] : [])], tools: input.tools };
  }
  const cap = Math.max(2048, bytes);
  const system = { ...input.system, content: jsonClip(input.system.content, Math.floor(cap * 0.40) - 64) };
  const user = { ...input.user, content: jsonClip(input.user.content, Math.floor(cap * 0.22) - 64) };
  const fixed = [system, user, ...(final ? [final] : [])];
  const tools: LLMToolSpec[] = [];
  let remaining = cap - payloadBytes(fixed) - 16;
  const toolLimit = Math.min(remaining, Math.floor(cap * (current.length ? 0.32 : 0.53)));
  let definitionBytes = 0;
  for (const tool of input.tools) {
    const size = payloadBytes(tool) + 1;
    if (definitionBytes + size > toolLimit) continue;
    definitionBytes += size;
    tools.push(tool);
  }
  remaining -= definitionBytes;
  const exchanges = currentExchanges(current);
  const kept: ChatMessage[] = [];
  const perResult = Math.min(4300, Math.max(400, Math.floor(remaining / Math.max(2, current.length))));
  for (const exchange of exchanges.reverse()) {
    const small = exchange.map((m): ChatMessage => {
      if (m.role === "tool") {
        return { ...m, content: jsonClip(m.content, perResult) };
      }
      if (m.role === "assistant" && m.toolCalls) {
        return { ...m, content: clip(m.content, 200), toolCalls: m.toolCalls.map((call) => ({
          ...call,
          arguments: payloadBytes(call.arguments ?? {}) <= perResult ? call.arguments : {},
        })) };
      }
      return m;
    });
    const size = payloadBytes(small) + 1;
    if (size > remaining) break;
    remaining -= size;
    kept.unshift(...small);
  }
  // Older history is expendable. Keep a contiguous suffix beginning at a user message.
  let start = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    remaining -= payloadBytes(history[i]) + 1;
    if (remaining < 0) break;
    if (history[i].role === "user") start = i;
  }
  return { messages: [system, ...history.slice(start), user, ...kept, ...(final ? [final] : [])], tools };
}

function currentExchanges(current: ChatMessage[]): ChatMessage[][] {
  const batches: ChatMessage[][] = [];
  for (const message of current) {
    if (message.role === "assistant" || !batches.length) batches.push([message]);
    else batches.at(-1)!.push(message);
  }
  return batches;
}
