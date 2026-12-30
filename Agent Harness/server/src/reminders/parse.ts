/**
 * Reads "remind me tomorrow at 4 to call the supplier" without a model: who, what and when come from the
 * sender's own words, so a reminder can't be invented. Anything that isn't clearly a timed reminder returns
 * undefined and takes the usual route (a task, a message, a question).
 */
import { resolveRelativeDate } from "../utility/dateTime";
import { addDays, dateInTimezone, exactInstant, fromMinutes, timeInTimezone, toMinutes } from "../util/dates";
import { retractedInstruction } from "../understanding/staffIntent";
import { nextOccurrence, repeatDays, type ReminderRepeat } from "./repeat";

export type ReminderCommand =
  | { kind: "set"; who: string; what: string; at: Date; date: string; time: string; rest?: string; repeat?: ReminderRepeat }
  | { kind: "problem"; reply: string }
  | { kind: "list" }
  | { kind: "cancel"; id?: number; all?: boolean; words?: string };

// Leave quote and blockquote markers intact, even after a greeting.
const LEAD = /^(?:(?:hey|hi|ok(?:ay)?|@?along|please|pls|can|could|would|will|you|u|also|and|just)\b[\s,:!.-]*)*/i;
const QUOTE = /^[>"“‘'«\x60]+\s*/;
const HOLD = "I left reminders unchanged. Please send one clear reminder request.";
const DAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?";
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DATE = String.raw`(?:today|tonight|tomorrow|tmrw|tmr|(?:(?:this|next|coming)\s+)?${DAY}|\d{4}-\d{2}-\d{2}|${MONTH}\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,2}/\d{1,2}(?:/\d{4})?|in\s+(?:\d+|a|one|two|three|four|five|six|seven)\s+(?:days?|weeks?))`;
const REPEAT = String.raw`(?:(?:each|every)\s+(?:day|weekday|morning|afternoon|evening|${DAY})|daily|weekdays|weekly\s+on\s+${DAY})`;
const CLOCK = "(?:(?:at|@|around)\\s*)?(?:\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a\\.m\\.?|p\\.m\\.?|a|p)|noon|midnight)|(?:at|@|around)\\s*\\d{1,2}(?::\\d{2})?";
const PART = "(?:(?:in\\s+the|this)\\s+)?(?:morning|afternoon|evening)";
const RELATIVE = "in\\s+(?:about\\s+)?(?:half\\s+an|\\d+(?:\\.\\d+)?|an?|one|two|three|five|ten|fifteen|twenty|thirty)\\s*(?:minutes?|mins?|hours?|hrs?|hr)(?:\\s+from\\s+now)?";
const PIECE = `(?:${REPEAT}|${RELATIVE}|(?:on\\s+)?${DATE}|${CLOCK}|${PART})`;
const AT_START = new RegExp(`^\\s*,?\\s*(${PIECE})(?=$|[\\s,.!?;:])[\\s,]*`, "i");
const AT_END = new RegExp(`(?:^|[\\s,]+)(${PIECE})[\\s.!?,]*$`, "i");
const NEXT = new RegExp(`(?=(?:to|about|that|for|every|each|daily|weekly|${PIECE})(?:$|[\\s,:]))`, "i");
const NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, five: 5, ten: 10, fifteen: 15, twenty: 20, thirty: 30, "half an": 0.5 };
const PART_HOURS: Record<string, string> = { morning: "09:00", afternoon: "14:00", evening: "18:00", tonight: "19:00" };
/** Without a time of day, a reminder for a date goes out in the morning. The reply says so. */
const DEFAULT_TIME = "09:00";
const INVALID = "I couldn't find one valid reminder time. Try “tomorrow at 9am” or “every Monday at 9am”.";
const BAD_REPEAT = "I can repeat daily, every weekday or on one named weekday. Which day and time should I use?";
const problem = (reply: string): ReminderCommand => ({ kind: "problem", reply });
/** A second request after the reminder: ". Also tell Maya …", " and ask Jordan …". */
const SECOND = /(?:[.!?;\n]+\s*|,?\s+)(?:and|also|then|plus)\s+(?=(?:also\s+)?(?:tell|ask|let|text|message|remind|add|make|build|cancel)\b)|(?<=\w[.!?])\s+(?=\w)|\n+/i;
const SELF = /^(?:me|myself)$/i;
const RETIME = new RegExp(String.raw`(?:\b(?:actually|make (?:it|that)|i meant|not)\s+(?:${PIECE}|\d{1,2})\b|\b(?:${PIECE}|\d{1,2})\s+instead\b)`, "i");

/** Read through the end before splitting off a second request. A later correction
 * must not leave the original reminder scheduled or cancel an existing one. */
function revised(text: string) {
  return retractedInstruction(text) || RETIME.test(text) ||
    /\b(?:don['’]?t|do not|never)\s+(?:actually\s+)?(?:remind|schedule|(?:set|send|cancel|delete|move|rename) (?:it|this|that|(?:a |the )?reminder))\b/i.test(text) ||
    /\b(?:unless|only if)\b|(?:[.,;!?–—-]\s*|\bbut\s+)(?:actually|no|i meant|make (?:it|that)|cancel (?:the )?reminder)\b/i.test(text);
}

export function parseReminder(raw: string, now: Date, timezone: string): ReminderCommand | undefined {
  const text = raw.trim().replace(LEAD, "").replace(/\b([ap])\.m\.(?=\s|$)/gi, "$1m");
  if ((QUOTE.test(text) || /^(?:don['’]?t|do not|never|avoid)\s+/i.test(text)) && /\bremind(?:er|ers)?\b/i.test(text)) return problem(HOLD);
  if (/^(?:(?:my|our|group|the)\s+)?reminders[?.!]*$/i.test(text)) return { kind: "list" };
  if (/^(?:what|which|show|list|any|do i have|got any|see)\b.{0,30}\breminders?\b/i.test(text) && !/\btasks?\b/i.test(text)) return { kind: "list" };
  const cancel = /^(?:cancel|delete|remove|stop|drop|forget|scrap|never ?mind)\s+(.*\breminders?\b.*)$/is.exec(text);
  if (cancel) return cancelCommand(cancel[1]);

  const body = opening(text);
  if (!body) return undefined;
  if (revised(body.rest)) return problem(HOLD);
  const [first, ...others] = splitOnce(body.rest);
  if (/\b(?:at|@|around)\s*\d{1,2}:(?!\d{2}\b|\d{2}[ap])\d/i.test(first)) return problem(INVALID);

  const when: string[] = [];
  let what = first;
  for (let m = AT_START.exec(what); m; m = AT_START.exec(what)) { when.push(m[1]); what = what.slice(m[0].length); }
  const early = when.length > 0;
  // "submit payroll by friday" is a deadline, not a time to be reminded.
  for (let m = AT_END.exec(what); m && !/\b(?:by|before|until|for|since|from)$/i.test(what.slice(0, m.index).trim()); m = AT_END.exec(what)) {
    when.push(m[1]); what = what.slice(0, m.index);
  }
  const recurring = when.some((w) => repeatDays(w));
  if (/^(?:and|or)\b/i.test(what.trim()) || /\b(?:every|each)\s+(?:\d|other|day|week|month|year|morning|evening|night|mon|tue|wed|thu|fri|sat|sun|hour|minute)/i.test(what) ||
      /^(?:weekly|monthly|hourly|yearly)\b/i.test(what.trim()) || (recurring && /\b(?:except|until|through|starting|excluding|twice)\b/i.test(what))) {
    return problem(recurring || /\b(?:each|every|weekly|monthly)\b/i.test(what) ? BAD_REPEAT : INVALID);
  }
  what = what.replace(/^\s*(?:to|about|that|of)\b\s*/i, "").replace(/^[\s:,–-]+|[\s,.!]+$/g, "");
  if (!when.length || /^(?:what|when|who|where|how|why|if|which)\b/i.test(what)) return undefined;
  if (!what) return { kind: "problem", reply: "What's the reminder for? Send it in one text, like \"remind me at 4 to call the supplier\"." };

  const timed = when.some((w) => new RegExp(`^(?:${CLOCK}|${PART}|${RELATIVE}|tonight)$`, "i").test(w.trim()));
  // "remind jordan to bring the calculators tomorrow" says when to bring them, so it goes out as a message now.
  if (!SELF.test(body.who) && !timed && !early && !recurring) return undefined;
  const at = moment(when, now, timezone);
  if (!at) return problem(INVALID);
  if ("passed" in at) return { kind: "problem", reply: "That time has already passed. When should I send the reminder?" };
  if ("clockChange" in at) return problem("The clock changes at that time. Please choose a different time for this reminder.");
  const rest = others.join(" ").trim();
  return { kind: "set", who: body.who, what, ...at, ...(rest ? { rest } : {}) };
}

/** "remind maya to …", "set a reminder for 4pm to …" → who it is for and everything after. */
function opening(text: string): { who: string; rest: string } | undefined {
  const own = /^(?:set|create|add|make|give me|i need)\s+(?:me\s+)?(?:a\s+)?reminder\b\s*(?:for\s+me\b\s*)?(?:for\s+(?=\S))?(.*)$/is.exec(text);
  if (own) return { who: "me", rest: own[1] };
  const m = /^remind\s+(.*)$/is.exec(text);
  if (!m) return undefined;
  const words = m[1];
  const self = /^(me|myself|us|everyone|everybody|(?:the\s+)?(?:whole\s+)?(?:team|group|staff))\b\s*(.*)$/is.exec(words);
  if (self) return { who: self[1], rest: self[2] };
  // A name is at most three words and ends where "to", "about" or a time starts.
  const parts = words.split(/\s+/);
  for (let n = 1; n <= 3 && n < parts.length; n++) {
    const rest = parts.slice(n).join(" ");
    if (NEXT.exec(rest)?.index === 0) return { who: parts.slice(0, n).join(" ").replace(/[,:]$/, ""), rest };
  }
  return undefined;
}

function splitOnce(text: string): string[] {
  const m = SECOND.exec(text);
  return m && m.index > 0 ? [text.slice(0, m.index), text.slice(m.index + m[0].length)] : [text];
}

function cancelCommand(words: string): ReminderCommand {
  if (revised(words)) return problem(HOLD);
  if (/\b\d+\b.*\b\d+\b|\b(?:except|unless|but|instead|if)\b/i.test(words)) {
    return problem("Please cancel one reminder number at a time.");
  }
  const match = /(?:#\s*|\breminder\s+)(\d+)\b/i.exec(words);
  if (match) {
    if (!/^[\s,.!?]*(?:(?:please|pls|thanks|thank you)[\s,.!?]*)?$/i.test(words.slice(match.index + match[0].length))) return problem(HOLD);
    const id = Number(match[1]);
    return Number.isSafeInteger(id) && id > 0 ? { kind: "cancel", id } : problem("Which reminder number should I cancel?");
  }
  const all = /\b(?:all|every)\b/i.test(words);
  const about = words.replace(/\b(?:all|every|the|my|our|that|this|a|reminders?|about|to|for|please)\b/gi, " ").replace(/\s+/g, " ").trim();
  return { kind: "cancel", ...(about ? { words: about } : {}), ...(all ? { all } : {}) };
}

export type ReminderEdit = { id: number; name?: string; when?: string };

/** Short references are allowed only on a verified, immediately following private turn. */
export function reminderEdit(raw: string, previous?: number): ReminderEdit | { reply: string } | undefined {
  const request = raw.trim().replace(LEAD, "");
  const text = request.replace(QUOTE, "").replace(/^actually[,\s]+/i, "").replace(/[.!,\s]+$/, "");
  if (text.endsWith("?")) return;
  const explicit = /^(move|reschedule|change|rename)\s+(?:my\s+|the\s+)?reminder\s*#?(\d+)\s+(?:to\s+|for\s+)?(.+)$/i.exec(text);
  if (explicit) {
    if (QUOTE.test(request) || revised(explicit[3])) return { reply: HOLD };
    return /^rename$/i.test(explicit[1]) ? { id: Number(explicit[2]), name: explicit[3] } : { id: Number(explicit[2]), when: explicit[3] };
  }
  if (!previous) return;
  const change = /^(?:move|reschedule|make|change|call|rename)\s+(?:it|that|this|(?:that|the) reminder)\s+(?:to\s+|for\s+)?(.+?)(?:\s+instead)?$/i.exec(text);
  if (change && (QUOTE.test(request) || revised(change[1]))) return { reply: HOLD };
  if (change) return /^(?:call|rename)\b/i.test(text) ? { id: previous, name: change[1] } : { id: previous, when: change[1] };
}

/** Keep the existing clock for date-only edits, and the existing date for time-only edits. */
export function moveTime(raw: string, old: Date, now: Date, timezone: string): Date | undefined {
  let rest = raw.replace(/\b([ap])\.m\.(?=\s|$)/gi, "$1m").trim();
  const pieces: string[] = [];
  for (let m = AT_START.exec(rest); m; m = AT_START.exec(rest)) {
    pieces.push(m[1]);
    rest = rest.slice(m[0].length);
  }
  if (rest || !pieces.length || pieces.some((p) => repeatDays(p))) return;
  const has = (pattern: string) => pieces.some((p) => new RegExp(`^(?:${pattern})$`, "i").test(p));
  if (!has(RELATIVE)) {
    if (!has(`(?:on\\s+)?${DATE}`)) pieces.push(dateInTimezone(old, timezone));
    if (!has(`${CLOCK}|${PART}|tonight`)) {
      // A stored clock is exact. Don't reinterpret 07:00 as an informal "at 7" (evening).
      const [hour, minute] = timeInTimezone(old, timezone).split(":").map(Number);
      pieces.push(`at ${hour % 12 || 12}:${String(minute).padStart(2, "0")}${hour < 12 ? "am" : "pm"}`);
    }
  }
  const result = moment(pieces, now, timezone);
  return result && "at" in result ? result.at : undefined;
}

function moment(pieces: string[], now: Date, timezone: string): { at: Date; date: string; time: string; repeat?: ReminderRepeat } | { passed: true } | { clockChange: true } | undefined {
  const today = dateInTimezone(now, timezone);
  const clockNow = toMinutes(timeInTimezone(now, timezone));
  let days: ReminderRepeat["days"] | undefined;
  let date: string | undefined, time: string | undefined, part: string | undefined, bare = false;
  for (const raw of pieces) {
    const p = raw.trim().toLowerCase().replace(/\s+/g, " ");
    const pattern = repeatDays(p);
    if (pattern) {
      if (date || days) return;
      days = pattern;
      part = /(?:morning|afternoon|evening)$/.exec(p)?.[0] ?? part;
      continue;
    }
    const relative = /^in (?:about )?(half an|[\d.]+|\w+) ?(m|h)/.exec(p);
    if (relative && new RegExp(`^${RELATIVE}$`, "i").test(p)) {
      const amount = Number(relative[1]) || NUMBERS[relative[1]];
      if (!amount || pieces.length > 1 || amount > 525_600 || (relative[2] === "h" && amount > 8760)) return;
      const at = new Date(now.getTime() + amount * (relative[2] === "h" ? 60 : 1) * 60_000);
      return { at, date: dateInTimezone(at, timezone), time: timeInTimezone(at, timezone) };
    }
    const dayPart = /(morning|afternoon|evening)$/.exec(p)?.[1];
    if (dayPart) { if (part) return; part = dayPart; continue; }
    if (p === "tonight") { if (days || date || part) return; part = "tonight"; date = today; continue; }
    const day = resolveRelativeDate(p.replace(/^on /, "").replace(/^(?:tmrw|tmr)$/, "tomorrow").replace(/(\d)(?:st|nd|rd|th)$/, "$1").replace(/^this (?=\w+day$)/, ""), today);
    if (!new RegExp(`^(?:${CLOCK})$`, "i").test(p)) {
      if (!day || date || days) return;
      date = day.date;
      continue;
    }
    const c = /^(?:(?:at|@|around) ?)?(?:(\d{1,2})(?::(\d{2}))? ?([ap])?|(noon)|(midnight))/.exec(p);
    if (!c || time) return undefined;
    let hour = c[4] ? 12 : c[5] ? 0 : Number(c[1]);
    const minute = Number(c[2] ?? 0);
    if (hour > 23 || minute > 59 || (c[3] && (hour < 1 || hour > 12))) return undefined;
    if (c[3]) hour = (hour % 12) + (c[3] === "p" ? 12 : 0);
    else if (!c[4] && !c[5] && hour >= 1 && hour <= 12) bare = true;
    time = fromMinutes(hour * 60 + minute);
  }
  if (time && bare) {
    const early = toMinutes(time) % 720, late = early + 720;
    // "at 4" is the afternoon, "at 9" the morning, unless the text or the hour already gone says otherwise.
    const morning = part === "morning" || (!part && early >= 480 && early < 720 && (days || (date && date !== today) || early > clockNow || late <= clockNow));
    time = fromMinutes(morning ? early : late);
  }
  time ??= part ? PART_HOURS[part] : DEFAULT_TIME;
  if (days) {
    const repeat = { time, days, timezone };
    const at = nextOccurrence(repeat, now);
    return at ? { at, date: dateInTimezone(at, timezone), time, repeat } : undefined;
  }
  let day = date ?? today;
  if (day === today && toMinutes(time) <= clockNow) {
    if (date) return { passed: true };
    day = addDays(today, 1);
  }
  if (day < today) return { passed: true };
  const instant = exactInstant(day, time, timezone);
  return instant === undefined ? { clockChange: true } : { at: new Date(instant), date: day, time };
}
