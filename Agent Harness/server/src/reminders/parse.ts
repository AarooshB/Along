/**
 * Reads "remind me tomorrow at 4 to call the supplier" without a model: who, what and when come from the
 * sender's own words, so a reminder can't be invented. Anything that isn't clearly a timed reminder returns
 * undefined and takes the usual route (a task, a message, a question).
 */
import { resolveRelativeDate } from "../utility/dateTime";
import { addDays, dateInTimezone, fromMinutes, timeInTimezone, toMinutes, zonedToUtc } from "../util/dates";

export type ReminderCommand =
  | { kind: "set"; who: string; what: string; at: Date; date: string; time: string; rest?: string }
  | { kind: "problem"; reply: string }
  | { kind: "list" }
  | { kind: "cancel"; id?: number; all?: boolean; words?: string };

const LEAD = /^\W*(?:(?:hey|hi|ok(?:ay)?|along|please|pls|can|could|would|will|you|u|also|and|just)\b[\s,]*)*/i;
const DAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?";
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DATE = `(?:today|tonight|tomorrow|tmrw|tmr|(?:(?:this|next|coming)\\s+)?${DAY}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}/\\d{1,2}|in\\s+(?:\\d+|a|one|two|three|four|five|six|seven)\\s+(?:days?|weeks?))`;
const CLOCK = "(?:(?:at|@|around)\\s*)?(?:\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a\\.m\\.?|p\\.m\\.?|a|p)|noon|midnight)|(?:at|@|around)\\s*\\d{1,2}(?::\\d{2})?";
const PART = "(?:(?:in\\s+the|this)\\s+)?(?:morning|afternoon|evening)";
const RELATIVE = "in\\s+(?:about\\s+)?(?:half\\s+an|\\d+(?:\\.\\d+)?|an?|one|two|three|five|ten|fifteen|twenty|thirty)\\s*(?:minutes?|mins?|hours?|hrs?|hr)(?:\\s+from\\s+now)?";
const PIECE = `(?:${RELATIVE}|(?:on\\s+)?${DATE}|${CLOCK}|${PART})`;
const AT_START = new RegExp(`^\\s*,?\\s*(${PIECE})(?=$|[\\s,.!?;:])[\\s,]*`, "i");
const AT_END = new RegExp(`(?:^|[\\s,]+)(${PIECE})[\\s.!?,]*$`, "i");
const NEXT = new RegExp(`(?=(?:to|about|that|for|every|each|daily|weekly|${PIECE})(?:$|[\\s,:]))`, "i");
const NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, five: 5, ten: 10, fifteen: 15, twenty: 20, thirty: 30, "half an": 0.5 };
const PART_HOURS: Record<string, string> = { morning: "09:00", afternoon: "14:00", evening: "18:00", tonight: "19:00" };
/** Without a time of day, a reminder for a date goes out in the morning. The reply says so. */
const DEFAULT_TIME = "09:00";
const REPEATS = /\b(?:every|each)\s+(?:day|week|month|morning|night|evening|weekday|other|mon|tue|wed|thu|fri|sat|sun)|\b(?:daily|weekly|monthly)\b/i;
/** A second request after the reminder: ". Also tell Maya …", " and ask Jordan …". */
const SECOND = /(?:[.!?;\n]+\s*|,?\s+)(?:and|also|then|plus)\s+(?=(?:also\s+)?(?:tell|ask|let|text|message|remind|add|make|build|cancel)\b)|(?<=\w[.!?])\s+(?=\w)|\n+/i;
const SELF = /^(?:me|myself)$/i;

export function parseReminder(raw: string, now: Date, timezone: string): ReminderCommand | undefined {
  const text = raw.trim().replace(LEAD, "");
  if (/^(?:what|which|show|list|any|do i have|got any|see)\b.{0,30}\breminders?\b/i.test(text) && !/\btasks?\b/i.test(text)) return { kind: "list" };
  const cancel = /^(?:cancel|delete|remove|stop|drop|forget|scrap|never ?mind)\s+(.*\breminders?\b.*)$/is.exec(text);
  if (cancel) return cancelCommand(cancel[1]);

  const body = opening(text);
  if (!body) return undefined;
  const [first, ...others] = splitOnce(body.rest);
  if (REPEATS.test(first)) return { kind: "problem", reply: "I can only do one-time reminders so far. Tell me the next day and time and I'll set that one." };

  const when: string[] = [];
  let what = first;
  for (let m = AT_START.exec(what); m; m = AT_START.exec(what)) { when.push(m[1]); what = what.slice(m[0].length); }
  const early = when.length > 0;
  // "submit payroll by friday" is a deadline, not a time to be reminded.
  for (let m = AT_END.exec(what); m && !/\b(?:by|before|until|for|since|from)$/i.test(what.slice(0, m.index).trim()); m = AT_END.exec(what)) {
    when.push(m[1]); what = what.slice(0, m.index);
  }
  what = what.replace(/^\s*(?:to|about|that|of)\b\s*/i, "").replace(/^[\s:,–-]+|[\s,.!]+$/g, "");
  if (!when.length || /^(?:what|when|who|where|how|why|if|which)\b/i.test(what)) return undefined;
  if (!what) return { kind: "problem", reply: "What's the reminder for? Send it in one text, like \"remind me at 4 to call the supplier\"." };

  const timed = when.some((w) => new RegExp(`^(?:${CLOCK}|${PART}|${RELATIVE}|tonight)$`, "i").test(w.trim()));
  // "remind jordan to bring the calculators tomorrow" says when to bring them, so it goes out as a message now.
  if (!SELF.test(body.who) && !timed && !early) return undefined;
  const at = moment(when, now, timezone);
  if (!at) return undefined;
  if ("passed" in at) return { kind: "problem", reply: "That time has already passed. When should I send the reminder?" };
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
  const id = /(?:#\s*|\breminder\s+)(\d+)\b/i.exec(words)?.[1];
  if (id) return { kind: "cancel", id: Number(id) };
  if (/\b(?:all|every)\b|\breminders\b/i.test(words)) return { kind: "cancel", all: true };
  const about = words.replace(/\b(?:the|my|that|this|a|reminder|about|to|for|please)\b/gi, " ").replace(/\s+/g, " ").trim();
  return { kind: "cancel", ...(about ? { words: about } : {}) };
}

function moment(pieces: string[], now: Date, timezone: string): { at: Date; date: string; time: string } | { passed: true } | undefined {
  const today = dateInTimezone(now, timezone);
  const clockNow = toMinutes(timeInTimezone(now, timezone));
  let date: string | undefined, time: string | undefined, part: string | undefined, bare = false;
  for (const raw of pieces) {
    const p = raw.trim().toLowerCase().replace(/\s+/g, " ");
    const relative = /^in (?:about )?(half an|[\d.]+|\w+) ?(m|h)/.exec(p);
    if (relative && new RegExp(`^${RELATIVE}$`, "i").test(p)) {
      const amount = Number(relative[1]) || NUMBERS[relative[1]];
      if (!amount) return undefined;
      const at = new Date(now.getTime() + amount * (relative[2] === "h" ? 60 : 1) * 60_000);
      return { at, date: dateInTimezone(at, timezone), time: timeInTimezone(at, timezone) };
    }
    const dayPart = /(morning|afternoon|evening)$/.exec(p)?.[1];
    if (dayPart) { part = dayPart; continue; }
    if (p === "tonight") { part = "tonight"; date = today; continue; }
    const day = resolveRelativeDate(p.replace(/^on /, "").replace(/^(?:tmrw|tmr)$/, "tomorrow").replace(/(\d)(?:st|nd|rd|th)$/, "$1").replace(/^this (?=\w+day$)/, ""), today);
    if (day && !new RegExp(`^(?:${CLOCK})$`, "i").test(p)) { date = day.date; continue; }
    const c = /^(?:(?:at|@|around) ?)?(?:(\d{1,2})(?::(\d{2}))? ?([ap])?|(noon)|(midnight))/.exec(p);
    if (!c) return undefined;
    let hour = c[4] ? 12 : c[5] ? 0 : Number(c[1]);
    const minute = Number(c[2] ?? 0);
    if (hour > 23 || minute > 59) return undefined;
    if (c[3]) hour = (hour % 12) + (c[3] === "p" ? 12 : 0);
    else if (!c[4] && !c[5] && hour >= 1 && hour <= 12) bare = true;
    time = fromMinutes(hour * 60 + minute);
  }
  if (time && bare) {
    const early = toMinutes(time) % 720, late = early + 720;
    // "at 4" is the afternoon, "at 9" the morning, unless the text or the hour already gone says otherwise.
    const morning = part === "morning" || (!part && early >= 480 && early < 720 && ((date && date !== today) || early > clockNow || late <= clockNow));
    time = fromMinutes(morning ? early : late);
  }
  time ??= part ? PART_HOURS[part] : DEFAULT_TIME;
  let day = date ?? today;
  if (day === today && toMinutes(time) <= clockNow) {
    if (date) return { passed: true };
    day = addDays(today, 1);
  }
  if (day < today) return { passed: true };
  return { at: zonedToUtc(day, time, timezone), date: day, time };
}
