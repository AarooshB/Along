import type { Act } from "./types";

const LEAD = /^(?:(?:also|and|then|plus|please|pls|can you|could you|would you)[\s,]+)*/i;
const NEW_TASK = /^(?:(?:add|create|make|set|give|assign|log|file)\b.{0,28}\b(?:task|to-?do|ticket)\b|(?:a|another) (?:task|to-?do|ticket)\s+(?:to|for)\b|remind me to\b)/i;
const TASK_UPDATE = /^(?:mark|move|update|rename|change|close|reopen|finish|complete|assign|reassign)\s+(?:the\s+)?(?:(?:task|ticket)\s+(?:(?:number|no\.?)\s+)?)?#?\s*\d+\b/i;
const QUESTION = /^(?:what|who|why|when|where|which|how|is|are|am|do|does|did|can i)\b/i;
const LOOKUP = /^(?:show|list|read|check)\s+(?:me\s+)?(?:(?:my|the|our|team|current|open|next|all)\s+)*(?:tasks?|tickets?|messages?|hours|shifts?|schedules?|bookings?|reminders?|files?)\b/i;
const AVAILABILITY = /^i\b.{0,28}\b(?:can['’]?t|can only|cannot|won['’]?t|available|unavailable|off|free)\b.{0,36}\b(?:work|come|do|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|today|tomorrow)\b/i;
const RELAY = /^(?:tell|ask|text|message|notify|inform|let)\s+\S/i;
const CHATTER = /^(?:(?:ok(?:ay)?|got it|sounds good|will do|thanks?(?: you)?|thx|hey|hi|hello|great|cool)[\s,.!]+)*?(?:ok(?:ay)?|got it|sounds good|will do|thanks?(?: you)?|thx|hey|hi|hello|great|cool)[\s.!]*$/i;
const QUOTES = /"[^"]*"|“[^”]*”|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])|‘[^’\n]+’|^>.*$/gmu;
const BOUNDARY = /[;.!?\n]+[ \t]*|(?:,\s*|\s+)(?:and|also|then|plus)\b[\s,]+|,\s*/gi;

function start(part: string): string {
  return part.trim().replace(LEAD, "");
}

function canonical(part: string): string {
  return start(part).toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").replace(/[.!?,;]+$/, "").trim();
}

export function explicitTaskPart(intent: Act["intent"], part: string): boolean {
  if (intent === "create_task") return NEW_TASK.test(start(part));
  if (intent === "change_task") return TASK_UPDATE.test(start(part));
  return false;
}

/** Split only at a visible boundary before a recognizable second request. Keep quoted text whole. */
export function requestParts(text: string): string[] {
  const masked = text.replace(QUOTES, (quote) => "_".repeat(quote.length));
  const parts: string[] = [];
  let cursor = 0;
  for (const boundary of masked.matchAll(BOUNDARY)) {
    const end = boundary.index;
    const begin = end + boundary[0].length;
    const left = text.slice(cursor, end).trim();
    const next = start(text.slice(begin));
    if (!left || !next || CHATTER.test(left) || masked[begin] === "_") continue;
    const independent = NEW_TASK.test(next) || TASK_UPDATE.test(next) || QUESTION.test(next)
      || LOOKUP.test(next) || AVAILABILITY.test(next) || RELAY.test(next);
    if (!independent) continue;
    // Keep a single relay payload intact if a conjunction joins ordinary prose to a question.
    if (RELAY.test(start(left)) && QUESTION.test(next) && !/[.!?;\n]|\balso\b/i.test(boundary[0])) continue;
    // A comma inside a message or a title does not turn the following text into a command.
    if (/^,\s*$/.test(boundary[0]) && !/^(?:also|and|then|plus)\b/i.test(text.slice(begin))) continue;
    const stop = /^[.!?]/.test(boundary[0]) ? end + 1 : end;
    parts.push(text.slice(cursor, stop).trim());
    cursor = begin;
  }
  parts.push(text.slice(cursor).trim());
  return parts;
}

/** An act may point at a whole clause or at a title/record number unique to one explicit task clause. */
export function groundRequestPart(act: Act, parts: string[]): string | undefined {
  if (parts.length <= 1) return undefined;
  const exact = act.text && parts.filter((p) => canonical(p) === canonical(act.text));
  if (exact && exact.length === 1) return exact[0];
  const task = canonical(act.task);
  if (!task || !["create_task", "change_task"].includes(act.intent)) return undefined;
  const grounded = parts.filter((part) => explicitTaskPart(act.intent, part) && ` ${canonical(part)} `.includes(` ${task} `));
  return grounded.length === 1 ? grounded[0] : undefined;
}

/** A fragment passed to the fallback agent cannot authorize writes. */
export function readOnlyPart(part: string): boolean {
  const text = start(part);
  return LOOKUP.test(text) || QUESTION.test(text) && !/\b(?:off|cover|swap|leave early|for me to)\b/i.test(text);
}

export function statesAvailability(part: string): boolean {
  return AVAILABILITY.test(start(part));
}
