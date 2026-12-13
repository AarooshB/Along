/**
 * Optional model step for schedule intake: one tool-free LLM call per batch of messages that the
 * deterministic rules could not fully explain. The model only PROPOSES candidates; every candidate
 * is re-checked by `validateCandidates` (verbatim evidence, roster match, stated times, period).
 *
 * Each batch sees exact source text. When a batch fails, intake can keep candidates from
 * successful batches and show that its review may be incomplete.
 */
import { z } from "zod";
import type { LLMClient } from "../../harness/types";
import { addDays, weekdayOf } from "../../util/dates";
import type { IntakeContext, IntakeMessage, ModelExtractor, RawCandidate } from "./types";

const DEFAULT_MAX_MESSAGES = 20;
const MAX_EVIDENCE_CHARS = 500;
const WINDOW_CHARS = 1200;
const BATCH_BYTES = 8_000;

const time = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/);
const candidateSchema = z.object({
  messageIndex: z.number().int().min(0),
  kind: z.enum(["unavailable", "available_only", "prefers", "avoids", "swap_or_cover"]),
  employeeRef: z.string().trim().min(1).max(160),
  evidence: z.string().trim().min(1).max(MAX_EVIDENCE_CHARS),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  weekday: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]).nullish(),
  relativeDay: z.enum(["today", "tomorrow"]).nullish(),
  start: time.nullish(),
  end: time.nullish(),
  hedged: z.boolean().nullish(),
});

const SYSTEM_PROMPT = [
  "You extract staff scheduling constraints from text messages. Output ONLY a JSON array, no prose.",
  "Each item: {\"messageIndex\":n,\"kind\":k,\"employeeRef\":who,\"evidence\":quote,\"date\"?,\"weekday\"?,\"relativeDay\"?,\"start\"?,\"end\"?,\"hedged\"?}",
  "kind: unavailable = cannot work (whole day if no times); available_only = can ONLY work start-end;",
  "prefers = would like these hours; avoids = would rather not work these hours; swap_or_cover = offers to swap or cover someone.",
  "employeeRef: \"self\" when the speaker means themself (I/me/my), otherwise the name exactly as written.",
  "evidence: copy the exact words from that message. date: YYYY-MM-DD from the date list. weekday: lowercase day name.",
  "Some entries are excerpts from longer messages. Use only the evidence shown in the entry.",
  "relativeDay: \"today\" or \"tomorrow\" only if those words are used. start/end: HH:MM 24h, only if stated.",
  "hedged: true for maybe/might/not sure/if needed. Never invent names, dates or times. No constraints -> [].",
].join("\n");

const EXAMPLES = [
  "Example messages:",
  "[0] Sam: I can't work Saturday",
  "[1] Priya: Theo is out on Tuesday after 2pm",
  "[2] Lena: maybe I could only do mornings Friday, not sure",
  "Example output:",
  '[{"messageIndex":0,"kind":"unavailable","employeeRef":"self","evidence":"I can\'t work Saturday","weekday":"saturday"},' +
    '{"messageIndex":1,"kind":"unavailable","employeeRef":"Theo","evidence":"Theo is out on Tuesday after 2pm","weekday":"tuesday","start":"14:00"},' +
    '{"messageIndex":2,"kind":"available_only","employeeRef":"self","evidence":"only do mornings Friday","weekday":"friday","end":"12:00","hedged":true}]',
].join("\n");

export function createModelExtractor(llm: LLMClient, opts: { maxMessages?: number } = {}): ModelExtractor {
  const batchSize = Math.max(1, opts.maxMessages ?? DEFAULT_MAX_MESSAGES);
  return async (messages, ctx, onBatchError) => {
    const out: RawCandidate[] = [];
    for (const batch of modelBatches(messages, ctx, batchSize)) {
      try {
        const response = await llm.chat({
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userPrompt(batch, ctx) },
          ],
          tools: [],
        });
        const items = parseModelArray(response.content);
        if (!items) {
          onBatchError?.("A scheduling batch did not return a JSON array.");
          continue;
        }
        out.push(...parseItems(items, batch).filter((c) =>
          batch.some((m) => m.index === c.messageIndex && m.text.includes(c.evidence))));
      } catch (err) {
        if (!onBatchError) throw err;
        onBatchError(err instanceof Error ? err.message : String(err));
        break; // Avoid repeating a provider timeout across the rest of the thread.
      }
    }
    return out;
  };
}

function messageLine(m: IntakeMessage, ctx: IntakeContext): string {
  return `[${m.index}] ${m.speaker ?? ctx.actorName}: ${m.text}`;
}

/** Overlap so a verbatim quote up to MAX_EVIDENCE_CHARS fits even across a window boundary. */
function* modelBatches(messages: IntakeMessage[], ctx: IntakeContext, maxMessages: number): Generator<IntakeMessage[]> {
  let batch: IntakeMessage[] = [];
  let bytes = 0;
  for (const message of messages) {
    for (let start = 0; start < message.text.length; start += WINDOW_CHARS - MAX_EVIDENCE_CHARS) {
      const excerpt = { ...message, text: message.text.slice(start, start + WINDOW_CHARS) };
      const size = Buffer.byteLength(messageLine(excerpt, ctx)) + 1;
      // Give each excerpt an unambiguous source index within its request.
      if (batch.length && (batch.length >= maxMessages || bytes + size > BATCH_BYTES || batch.at(-1)?.index === excerpt.index)) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push(excerpt);
      bytes += size;
      if (start + WINDOW_CHARS >= message.text.length) break;
    }
  }
  if (batch.length) yield batch;
}

function userPrompt(batch: IntakeMessage[], ctx: IntakeContext): string {
  const days: string[] = [];
  for (let d = ctx.period.weekStart; d <= ctx.period.periodEnd && days.length < 28; d = addDays(d, 1)) {
    days.push(`${weekdayOf(d)} ${d}`);
  }
  return [
    `Schedule period ${ctx.period.weekStart} to ${ctx.period.periodEnd}. Dates: ${days.join(", ")}.`,
    EXAMPLES,
    "Messages:",
    ...batch.map((m) => messageLine(m, ctx)),
    "Output:",
  ].join("\n");
}

/** Robustly parse a model reply into candidates. Never throws; invalid items are dropped. */
export function parseModelCandidates(content: string, batch?: IntakeMessage[]): RawCandidate[] {
  return parseItems(parseModelArray(content) ?? [], batch);
}

function parseModelArray(content: string): unknown[] | undefined {
  const cleaned = content
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, "")
    .replace(/```(?:json)?/gi, "");
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start < 0 || end <= start) return;
  try {
    const data: unknown = JSON.parse(cleaned.slice(start, end + 1));
    if (Array.isArray(data)) return data;
  } catch {
    return;
  }
}

function parseItems(data: unknown[], batch?: IntakeMessage[]): RawCandidate[] {
  const allowed = batch ? new Set(batch.map((m) => m.index)) : undefined;
  const out: RawCandidate[] = [];
  for (const item of data) {
    const parsed = candidateSchema.safeParse(item);
    if (!parsed.success) continue;
    const c = parsed.data;
    if (allowed && !allowed.has(c.messageIndex)) continue;
    out.push({
      kind: c.kind,
      employeeRef: c.employeeRef,
      messageIndex: c.messageIndex,
      evidence: c.evidence,
      ...(c.date ? { date: c.date } : {}),
      ...(c.weekday ? { weekday: c.weekday } : {}),
      ...(c.relativeDay ? { relativeDay: c.relativeDay } : {}),
      ...(c.start ? { start: c.start } : {}),
      ...(c.end ? { end: c.end } : {}),
      ...(c.hedged ? { hedged: true } : {}),
      origin: "model",
    });
  }
  return out;
}
