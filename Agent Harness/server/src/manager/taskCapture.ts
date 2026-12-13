/**
 * Clear task texts handled in code, so the small model can't ask "who should do it?",
 * pick the wrong date, or create a task when the manager said they finished one.
 *
 *   add   "need to order new whiteboards", "remind me to call the Johnsons tomorrow at 4",
 *         "don't forget to pay tutors friday", "add a task to …", "todo: …"
 *   done  "done with the whiteboards", "finished the invoices", "check off whiteboards", "mark #3 done"
 *   move  "move that to wednesday", "push the invoices to friday"
 *
 * Only the manager's own tasks are added here. A text that names someone else, asks a
 * question, or mentions schedules or company info goes to the model as before.
 */
import type { Weekday } from "../contracts";
import { addDays, weekdayOf } from "../util/dates";

export type TaskCommand =
  | { kind: "add"; title: string; dueDate?: string; dueTime?: string; assignee?: string }
  | { kind: "done"; target: Target }
  | { kind: "drop"; target: Target }
  | { kind: "check"; target: Target }
  | { kind: "move"; target: Target; dueDate: string; dueTime?: string };

/** A task named by number, by words from its title, or as "that/it" (the last one we talked about). */
export type Target = { id: number } | { words: string } | { last: true };

const DAYS: Record<string, Weekday> = {
  mon: "monday", tue: "tuesday", wed: "wednesday", thu: "thursday", fri: "friday", sat: "saturday", sun: "sunday",
};
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_DAY = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? \d{1,2}(?:st|nd|rd|th)?`;
const WEEKDAY = String.raw`(?:mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thu(?:rs?)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)`;
const TIME = String.raw`(?:\s*(?:at|@|by)\s*(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?m?\.?)?`;
const WHEN = new RegExp(String.raw`\s*(?:,\s*)?(?:(?:by|on|for|before|due|this|next|until)\s+)*(today|tonight|tomorrow|tmrw|tmr|${WEEKDAY}|(?:next|the following) week|(?:this |the )?weekend|end of (?:the )?week|in (?:\d+|one|two|three|four|five|six|seven|a couple(?: of)?) days?|${MONTH_DAY}|the \d{1,2}(?:st|nd|rd|th)|\d{1,2}\/\d{1,2})\b${TIME}`, "gi");
const AT_ONLY = new RegExp(String.raw`\s+(?:at|@)\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?`, "i");

const ADD = [
  // "can you set a task for something in two days for me called explode", "add another task … which is take out the dishes"
  /^(?:add|create|make|set(?: up)?|put|start)\s+(?:a|an|another|one more|new)?\s*(?:new\s+)?(?:task|reminder|to-?do)\b.*?\b(?:cal+ed|named|titled|that says|which is|saying)\s+(.+)$/i,
  /^(?:i\s+)?(?:really\s+)?(?:need to|have to|got to|gotta|must|should)\s+(.+)$/i,
  /^remind me to\s+(.+)$/i,
  /^(?:jot|note|write|put)\s+down(?:\s+(?:that\s+)?(?:i\s+need\s+to|to))?\s*:?\s+(.+)$/i,
  /^(?:add|put)\s+(.+?)\s+(?:to|on)\s+(?:the|my)\s+list$/i,
  /^(?:don['’]?t|do not) (?:let me )?forget to\s+(.+)$/i,
  /^(?:add|create|make|put|set)\s+(?:a\s+)?(?:new\s+)?(?:task|reminder|to-?do)(?:\s+(?:on|to|in)\s+my\s+(?:task\s+|to-?do\s+)?list)?(?:\s+(?:to|for me to|for me))?\s*:?\s+(.+)$/i,
  /^(?:add|put)\s+(.+?)\s+(?:to|on)\s+my\s+(?:list|tasks|task list|to-?do(?:\s+list)?)$/i,
  /^(?:to-?do|task|reminder)\s*[:\-–]\s*(.+)$/i,
];
const DONE = [
  /^(?:i(?:['’]m| am)?\s+)?(?:all\s+)?(?:done with|finished(?: with)?|completed|wrapped up)\s+(.+)$/i,
  /^(?:mark|check off|cross off|close(?: out)?)\s+(.+?)(?:\s+(?:as\s+)?(?:done|complete|completed|finished))?$/i,
  /^(.+?)\s+(?:is|are)\s+(?:done|finished|complete|taken care of)$/i,
];
const MOVE = /^(?:can you\s+|please\s+)?(?:move|push|change|reschedule|bump)\s+(.+?)\s+(?:to|till|until)\s+(.+)$/i;
const CHECK = /^(?:did|has|have)\s+(?:i|we|[a-z]+)\s+(?:already\s+)?(.+?)(?:\s+(?:yet|already))\s*\??$|^(?:did|have)\s+(?:i|we)\s+(?:already\s+)?(.+?)\s*\??$/i;
const DROP = /^(?:(?:never ?mind|nvm|forget(?: about)?|scratch)\s+(?:the\s+|that\s+|my\s+)?(.+?)|(?:remove|delete|take|cross|drop)\s+(?:the\s+|my\s+)?(.+?)\s+(?:from|off)\s+(?:of\s+)?(?:my|the)\s+(?:list|tasks|to-?do list|task list))$/i;
const NAME = String.raw`([a-z]+(?:\s+[a-z]+)?)`;
// "have jordan call the lee parents": one-word name, then the task.
const HAVE_DO = /^(?:have|get)\s+([a-z]+)\s+(?!to\b)([a-z].+)$/i;
const DELEGATE = new RegExp(String.raw`^(?:${NAME}\s+(?:needs to|has to|should|must|gotta|is going to|will)\s+(.+)|(?:have|ask|tell|get)\s+${NAME}\s+to\s+(.+))$`, "i");

// Words that mean the text is about something other than the manager's own to-do list.
const OTHER_TOPIC = /\b(?:schedul\w*|shifts?|roster|polic(?:y|ies)|hours|pricing|prices?|profile|remember|appointments?|bookings?|calendar)\b/i;
const QUESTION = /\?\s*$|^(?:what|who|when|where|why|how|which|is|are|do|does|did|can i|should i)\b/i;
const FOR_SOMEONE = /\b(?:for|assign(?:ed)? to|tell|ask|have)\s+(?!me\b|myself\b)[A-Z][a-z]+/;
const FILLER_END = /[\s,.!]*(?:please|pls|plz|thanks|thank you|thx|ty|asap|lol|ok|okay)?[\s,.!]*$/i;
const LAST = /^(?:that|it|this|that one|this one|that task|this task|the task|that reminder)$/i;

export function taskCommand(text: string, today: string): TaskCommand | undefined {
  const t = text.trim().replace(/\s+/g, " ").replace(/[.!]+$/, "")
    .replace(/^(?:(?:ok(?:ay)?|yeah|yes|ya|so|hey|also|and|um|alright|actually|no|nah|wait|oh|hmm)(?: of ?c(?:ourse)?)?[,\s]+)*(?:(?:can|could|would|will) you\s+|please\s+|pls\s+)*/i, "");
  if (!t || OTHER_TOPIC.test(t) || t.length > 160) return undefined;

  // "did I pay the tutors yet?" is answered from the list, never guessed.
  const check = CHECK.exec(t);
  if (check) return { kind: "check", target: target((check[1] ?? check[2]).replace(FILLER_END, "")) };
  if (QUESTION.test(t)) return undefined;

  // "never mind the landlord thing", "scratch the whiteboards": take it off the list.
  const drop = DROP.exec(t);
  if (drop) return { kind: "drop", target: target((drop[1] ?? drop[2]).replace(/\s+(?:thing|stuff|one|task|reminder)$/i, "").replace(FILLER_END, "")) };

  // "Jamie needs to order whiteboards by Friday", "have Jordan call the Lees": a task for someone else.
  // The route only uses it when the name is on the roster.
  const delegated = DELEGATE.exec(t);
  const had = delegated ? undefined : HAVE_DO.exec(t);
  if (delegated || had) {
    const [, name, body] = delegated ? [delegated[0], delegated[1] ?? delegated[3], delegated[2] ?? delegated[4]] : had!;
    const add = addCommand(body, t, today);
    if (add) return { ...add, assignee: name.trim() };
  }

  const move = MOVE.exec(t);
  if (move) {
    const when = parseWhen(` ${move[2]}`, today);
    if (!when?.dueDate) return undefined;
    return { kind: "move", target: target(move[1]), dueDate: when.dueDate, ...(when.dueTime ? { dueTime: when.dueTime } : {}) };
  }

  for (const pattern of DONE) {
    const match = pattern.exec(t);
    if (match) return { kind: "done", target: target(match[1].replace(FILLER_END, "")) };
  }

  if (FOR_SOMEONE.test(t)) return undefined;
  for (const pattern of ADD) {
    const match = pattern.exec(t);
    if (match) return addCommand(match[1], t, today);
  }
  return undefined;
}

function addCommand(raw: string, text: string, today: string): Extract<TaskCommand, { kind: "add" }> | undefined {
  let body = raw.replace(FILLER_END, "");
  const inBody = parseWhen(body, today);
  if (inBody) body = (body.slice(0, inBody.index) + body.slice(inBody.index + inBody.length)).trim();
  // "… tonight at 12pm which is take out the dishes": the date can come before the title.
  const when = inBody ?? parseWhen(text.slice(0, text.length - raw.length), today);
  body = body.replace(/^(?:to\s+)/i, "").replace(/[\s,;:–-]+$/, "");
  if (body.split(/\s+/).length > 12 || body.length < 3) return undefined;
  return {
    kind: "add",
    title: body.charAt(0).toUpperCase() + body.slice(1),
    ...(when?.dueDate ? { dueDate: when.dueDate } : {}),
    ...(when?.dueTime ? { dueTime: when.dueTime } : {}),
  };
}

/**
 * A bare due date sent right after a task was discussed: "for next week", "friday", "make it tomorrow at 4",
 * "due monday". Returns the new date, or undefined when the text is more than a date.
 */
export function bareDue(text: string, today: string): { dueDate?: string; dueTime?: string } | undefined {
  const t = text.trim().replace(/[.!]+$/, "")
    .replace(/^(?:(?:ok(?:ay)?|actually|oh|and|no|wait|sorry)[,\s]+)*(?:(?:make|set|change|move) (?:it|that)(?: (?:to|for))?|(?:have it|it(?:['’]s| is)) due|due|it['’]?s for)?\s*/i, "");
  const when = parseWhen(` ${t}`, today);
  if (!when?.dueDate && !when?.dueTime) return undefined;
  const rest = ` ${t}`.slice(0, when.index) + ` ${t}`.slice(when.index + when.length);
  if (rest.replace(/\b(?:please|pls|instead|then|thanks?)\b/gi, "").trim()) return undefined;
  return { ...(when.dueDate ? { dueDate: when.dueDate } : {}), ...(when.dueTime ? { dueTime: when.dueTime } : {}) };
}

function target(words: string): Target {
  const w = words.trim().replace(/^(?:the|my|our)\s+/i, "");
  const id = /^(?:task\s+|ticket\s+)?#\s*(\d+)$/i.exec(w)?.[1];
  if (id) return { id: Number(id) };
  return LAST.test(w) ? { last: true } : { words: w };
}

function parseWhen(text: string, today: string): { dueDate?: string; dueTime?: string; index: number; length: number } | undefined {
  // "prep the SAT packets by thursday": capital SAT/SUN is the test or a name, not the day (live 2026-12-13).
  // With several dates, the one after "by/on/for/due" wins.
  const all = [...text.matchAll(WHEN)].filter((m) => !/^(?:SAT|SUN|MAR|MAY|JUNE?|AUG)$/.test(m[1]));
  const match = all.find((m) => /^\s*(?:,\s*)?(?:by|on|for|before|due|until)\b/i.test(m[0])) ?? all[0];
  if (match) {
    return { dueDate: dateFor(match[1], today), dueTime: timeOf(match[2], match[3], match[4], match[1]), index: match.index, length: match[0].length };
  }
  const at = AT_ONLY.exec(text);
  return at ? { dueTime: timeOf(at[1], at[2], at[3]), index: at.index, length: at[0].length } : undefined;
}

/** "the 20th", "dec 20", "12/20": the next such date on or after today. */
function monthDay(w: string, today: string): string | undefined {
  const [ty, tm, td] = today.split("-").map(Number);
  let month: number | undefined;
  let day: number | undefined;
  const nth = /^the (\d{1,2})(?:st|nd|rd|th)$/.exec(w);
  const named = /^([a-z]+)\.? (\d{1,2})/.exec(w);
  const slash = /^(\d{1,2})\/(\d{1,2})$/.exec(w);
  if (nth) day = Number(nth[1]);
  else if (slash) { month = Number(slash[1]); day = Number(slash[2]); }
  else if (named && MONTH_NAMES.includes(named[1].slice(0, 3))) { month = MONTH_NAMES.indexOf(named[1].slice(0, 3)) + 1; day = Number(named[2]); }
  if (!day || day > 31 || (month !== undefined && (month < 1 || month > 12))) return undefined;
  const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (month === undefined) {
    const thisMonth = iso(ty, tm, day);
    return day >= td ? thisMonth : tm === 12 ? iso(ty + 1, 1, day) : iso(ty, tm + 1, day);
  }
  const candidate = iso(ty, month, day);
  return candidate >= today ? candidate : iso(ty + 1, month, day);
}

function dateFor(word: string, today: string): string {
  const w = word.toLowerCase();
  const exact = monthDay(w, today);
  if (exact) return exact;
  const inDays = /^in (\d+|one|two|three|four|five|six|seven|a couple(?: of)?) days?$/.exec(w)?.[1];
  if (inDays) return addDays(today, Number(inDays) || IN_WORDS[inDays.replace(/ of$/, "")]);
  if (w === "today" || w === "tonight") return today;
  // "next week" is next Monday, "the weekend" the coming Saturday, "end of the week" the coming Friday.
  if (/week$/.test(w) && !/end/.test(w)) return nextWeekday(today, "monday");
  if (/weekend$/.test(w)) return weekdayOf(today) === "saturday" ? today : nextWeekday(today, "saturday");
  if (/^end of/.test(w)) return weekdayOf(today) === "friday" ? today : nextWeekday(today, "friday");
  if (w.startsWith("tom") || w === "tmr" || w === "tmrw") return addDays(today, 1);
  const day = DAYS[w.slice(0, 3)];
  let date = addDays(today, 1);
  while (weekdayOf(date) !== day) date = addDays(date, 1);
  return date;
}

/** "4" → 16:00 (business hours read as afternoon for 1–7), "9" → 09:00, "4:30p" → 16:30. */
function timeOf(hour?: string, minute?: string, half?: string, day?: string): string | undefined {
  if (!hour) return day?.toLowerCase() === "tonight" ? undefined : undefined;
  let h = Number(hour);
  if (h > 23) return undefined;
  if (half?.toLowerCase() === "p" && h < 12) h += 12;
  else if (half?.toLowerCase() === "a" && h === 12) h = 0;
  else if (!half && h >= 1 && h <= 7) h += 12;
  return `${String(h).padStart(2, "0")}:${minute ?? "00"}`;
}

function nextWeekday(today: string, day: Weekday): string {
  let date = addDays(today, 1);
  while (weekdayOf(date) !== day) date = addDays(date, 1);
  return date;
}

const IN_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, "a couple": 2 };

const STOP = new Set(["the", "a", "an", "my", "our", "to", "for", "of", "on", "with", "and", "task", "reminder", "it", "that"]);

/** Open tasks whose titles share the most words (by 4-letter stem) with the manager's words. */
export function bestMatches<T extends { title: string }>(words: string, tickets: T[]): T[] {
  const stems = (s: string) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w)).map((w) => w.slice(0, 4)));
  const wanted = stems(words);
  const scored = tickets.map((ticket) => ({ ticket, score: [...stems(ticket.title)].filter((s) => wanted.has(s)).length }));
  const top = Math.max(0, ...scored.map((s) => s.score));
  return top ? scored.filter((s) => s.score === top).map((s) => s.ticket) : [];
}
