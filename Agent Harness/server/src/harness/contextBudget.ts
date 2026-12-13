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
  /** Folded older turns (shapeHistory), sent as a second system message. */
  earlier?: string;
  current: ChatMessage[];
  tools: LLMToolSpec[];
  final?: ChatMessage;
  bytes: number;
}) {
  const { bytes, history, current, final } = input;
  const earlierMessage: ChatMessage[] = input.earlier ? [{ role: "system", content: input.earlier }] : [];
  if (!Number.isFinite(bytes)) {
    return { messages: [input.system, ...earlierMessage, ...history, input.user, ...current, ...(final ? [final] : [])], tools: input.tools };
  }
  const cap = Math.max(2048, bytes);
  const system = { ...input.system, content: jsonClip(input.system.content, Math.floor(cap * 0.40) - 64) };
  const earlier = earlierMessage.map((m) => ({ ...m, content: jsonClip(m.content, Math.floor(cap * 0.14) - 64) }));
  const user = { ...input.user, content: jsonClip(input.user.content, Math.floor(cap * 0.22) - 64) };
  const fixed = [system, ...earlier, user, ...(final ? [final] : [])];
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
  return { messages: [system, ...earlier, ...history.slice(start), user, ...kept, ...(final ? [final] : [])], tools };
}

function currentExchanges(current: ChatMessage[]): ChatMessage[][] {
  const batches: ChatMessage[][] = [];
  for (const message of current) {
    if (message.role === "assistant" || !batches.length) batches.push([message]);
    else batches.at(-1)!.push(message);
  }
  return batches;
}

/**
 * Long conversations (2026-12-13). A small model answers worse as its prompt grows ("context rot"), and old
 * tool output is most of that growth. Following observation masking (Lindenbauer et al., "The Complexity
 * Trap", 2025) and tool-result clearing (Anthropic, "Effective context engineering for AI agents"):
 *   - the last `verbatimTurns` user turns stay word for word;
 *   - tool results older than the last `toolTurns` turns become a one-line placeholder (the call stays);
 *   - turns before that are folded into a short, deterministic "earlier in this conversation" note:
 *     the user's words and the assistant's final reply, clipped. No model writes it, so nothing is invented.
 */
export const OMITTED_RESULT = JSON.stringify({ omitted: "Older tool result removed to save space. Call the tool again if you need it." });

export function shapeHistory(
  history: ChatMessage[],
  opts: { verbatimTurns?: number; toolTurns?: number; earlierChars?: number } = {},
): { recent: ChatMessage[]; earlier?: string } {
  const verbatimTurns = opts.verbatimTurns ?? 8;
  const toolTurns = opts.toolTurns ?? 2;
  const users = history.flatMap((m, i) => (m.role === "user" ? [i] : []));
  const split = users.length > verbatimTurns ? users[users.length - verbatimTurns] : 0;
  const toolFrom = users.length > toolTurns ? users[users.length - toolTurns] : 0;
  const recent = history.slice(split).map((m, j) =>
    m.role === "tool" && split + j < toolFrom ? { ...m, content: OMITTED_RESULT } : m);
  if (!split) return { recent };

  const turns: string[] = [];
  let current: { user?: string; reply?: string } | undefined;
  const flush = () => {
    if (!current?.user) return;
    turns.push(`you: ${oneLine(current.user, 180)}${current.reply ? `\nme: ${oneLine(current.reply, 320)}` : ""}`);
  };
  for (const m of history.slice(0, split)) {
    if (m.role === "user") { flush(); current = { user: m.content }; }
    else if (m.role === "assistant" && !m.toolCalls?.length && m.content.trim() && current) current.reply = m.content;
  }
  flush();
  return { recent, earlier: fitTurns(turns, opts.earlierChars ?? 3000) };
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s*\n\s*/g, " / ").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** Keep the first two turns (how the conversation started) and as many of the newest as fit. */
function fitTurns(turns: string[], max: number): string {
  const header =
    "Earlier in this conversation (older turns, shortened, oldest first; the full recent messages follow). " +
    "Use it when asked what was said or done before. If a detail is not here, say so; don't guess.";
  const size = (lines: string[]) => lines.reduce((n, l) => n + l.length + 1, header.length);
  if (size(turns) <= max) return [header, ...turns].join("\n");
  const head = turns.slice(0, 2);
  const tail: string[] = [];
  for (let i = turns.length - 1; i >= head.length; i--) {
    if (size([...head, "…", ...tail, turns[i]]) > max) break;
    tail.unshift(turns[i]);
  }
  return [header, ...head, `… (${turns.length - head.length - tail.length} turns left out) …`, ...tail].join("\n");
}
