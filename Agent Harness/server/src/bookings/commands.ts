import { dateInTimezone, exactInstant, fromMinutes, isValidDate, timeInTimezone } from "../util/dates";
import { resolveRelativeDate } from "../utility/dateTime";

export interface Slot { starts_at: number; ends_at: number }
export const MAX_BOOKING_MINUTES = 1440;
interface When { day: string; time: string; duration?: string }
export type Command =
  | { kind: "book"; customer: string; service: string; requestOnly: boolean; when: When }
  | { kind: "list"; scope: string; page: number }
  | { kind: "lookup" | "confirm" | "cancel"; id: number }
  | { kind: "move"; id: number; when: When }
  | { kind: "apply"; code: string }
  | { kind: "help"; reply: string };

const EXAMPLE = "Try “book Nina Patel for a haircut tomorrow at 3pm for 45 minutes”.";
const EDIT = "Use the ID from “upcoming bookings”. Try “booking #12”, “confirm booking #12”, “cancel booking #12” or “move booking #12 to Friday at 4pm”.";
const SEPARATE = "For privacy, send one booking command per private message. I left everything unchanged. Try “booking help” for examples.";
const help = (reply: string): Command => ({ kind: "help", reply });

// A day must be explicit. The shared resolver also understands broad phrases like
// "next week" and "before Friday" that would be unsafe to turn into one appointment.
const DAY = /(?:^| )(?:on )?(today|tomorrow|day after tomorrow|yesterday|(?:(?:this|this coming|coming|next|last) )?(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}(?:\/(?:\d{2}|\d{4}))?|[a-z]{3,9}\.? \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?)$/i;

export function dayOf(phrase: string, today: string): string | undefined {
  const match = DAY.exec(phrase);
  if (match?.index !== 0) return undefined;
  const date = resolveRelativeDate(match[1], today)?.date;
  return date && isValidDate(date) && date >= "1000-01-01" && date < "9999-01-01" ? date : undefined;
}

const OTHER_BOOK = /^(?:club|reviews?|recommendations?|suggestions?|ideas?|titles?|orders?|(?:an?|the|my|our) (?:flights?|tables?|hotels?|rooms?|trips?|tickets?|cars?|rides?|venues?))\b/i;
const ANOTHER_REQUEST = /(?:\b(?:and|then|also|plus|but)|[.,;!?]) (?:please )?(?:book|schedule|move|reschedule|cancel|remind|text|tell|ask|notify|message|email|call|send|add|create|confirm)\b/i;
// "Wash and trim" is one service. "Wash and Jay for a trim" needs a separate request.
const ANOTHER_CUSTOMER = /(?:\b(?:and|then|also|plus)|[,&]) (?:[\p{L}\p{M}'’.-]+ ){1,4}for /iu;
const SECOND_DATE = /\b(?:\d{1,2}\/\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?|\d{1,2} (?:of )?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(?:this|next|last) (?:week|weekend|month)|\d+ (?:days?|weeks?)|\d{1,2}(?:st|nd|rd|th)|\d{1,2} ?[ap]\.?m|noon|midnight|(?:morning|afternoon|evening) and)\b/i;
const CONTACT = /\b(?:customer|client) (?:name|phone|email|is)\b|@[\w-]+\.\w|(?:\d[ .()-]*){8}\d|\b\d{3}[-. ]\d{4}\b/i;
const TIME_REFERENCE = /^(?:(?:at|on|by|in|before|after|for) )?(?:the )?(?:today|tomorrow|tonight|yesterday|this|next|last|weekend|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d+|noon|midnight|\d[\d:/.-]*(?:am|pm)?)\b/i;

/** A request to book a staff shift stays with the roster. A later clause
 * mentioning a shift must not divert a private customer booking. */
function staffingRequest(details: string): boolean {
  const first = details.split(/[;!?] | (?:also|then|and|but|plus) /i, 1)[0];
  const match = /(?:^|\bfor )(?:[\p{L}'’-]+ ){0,3}(?:shifts?|roster|time off|days? off|pto|vacation)\b/iu.exec(first);
  if (!match) return false;
  const rest = first.slice(match.index + match[0].length).trim();
  return !rest || TIME_REFERENCE.test(rest) || /^from /i.test(rest);
}

/** A reminder or task can reference a booking number. A customer-specific command
 * embedded in it must never be broadcast, passed to a model or saved to chat history.
 * This check can only refuse a mixed message, never authorize any action. */
function containsBookingDetails(text: string): boolean {
  if (/\b(?:book(?:ings?)?|appointments?)\s*[:=]/i.test(text) ||
      /\b(?:request|schedule|book) (?:an? )?(?:appointment|booking) for\b/i.test(text) ||
      /\b(?:confirm|cancel|move|reschedule) (?:an? |the )?(?:booking|appointment) #?\d/i.test(text)) return true;
  if (/\b(?:bookings?|appointments?)\b/i.test(text)) {
    if (CONTACT.test(text) || /\b(?:has|had|needs|wants) (?:an? )?(?:booking|appointment)\b/i.test(text) ||
        /\b(?:guest|client|customer) #\d+\b/i.test(text) ||
        /\b(?:call|contact|email|text|message) (?!back |(?:the )?(?:customer|client) |me |us )([\p{L}'’-]+ ){1,4}(?:about|regarding|for|re:?|to check) (?:the |their |his |her )?(?:booking|appointment)\b/iu.test(text)) return true;
    // "Check booking #12 at noon" is safe. "#12 (Nina)" is a customer detail.
    for (const match of text.matchAll(/\b(?:bookings?|appointments?) (?:#?\d+|for|with|under|named)\b/gi)) {
      const rest = text.slice(match.index + match[0].length).trim();
      if (rest && !TIME_REFERENCE.test(rest)) return true;
    }
    for (const match of text.matchAll(/([\p{L}-]+)['’]s (?:bookings?|appointments?)\b/giu)) {
      if (!/^(?:today|tomorrow|yesterday|(?:mon|tues|wednes|thurs|fri|satur|sun)day|week|month|customer|client|doctor|dentist)$/i.test(match[1])) return true;
    }
    for (const match of text.matchAll(/\b(?:booking|appointment) ((?:[\p{L}'’-]+ ){1,4}(?:for|at|with|today|tomorrow|on))\b/giu)) {
      if (!TIME_REFERENCE.test(match[1])) return true;
    }
  }
  for (const match of text.matchAll(/\bbook(?:ed)? /gi)) {
    const details = text.slice(match.index + match[0].length);
    if (OTHER_BOOK.test(details) || staffingRequest(details)) continue;
    if (CONTACT.test(details) || /\bfor\b|\bat (?:\d|noon|midnight)|\d{1,2} ?[ap]\.?m\b/i.test(details) ||
        (match.index === 0 && !/^(?:a|an|my|our|the|me|us) /i.test(details)) ||
        /^[\p{L}'’-]+ (?!today\b|tomorrow\b)[\p{L}'’-]+(?:$| (?:into|today|tomorrow|on|next|this)\b)/iu.test(details)) return true;
  }
  return false;
}

/** Parse the entire input before the gateway can split off a reminder or other task. */
export function parseCommand(raw: string): Command | undefined {
  const text = raw.trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "")
    .replace(/^(?:(?:hi|hey|hello)[, !]+)?(?:@?along[\s,:!]+)?(?:(?:can|could|would) you )?(?:please )?/i, "");
  // A quoted preview, question or another instruction cannot authorize a change.
  const change = /^confirm[ \t]+change[ \t]+([0-9a-f]{8})$/i.exec(raw.trim());
  if (change) return { kind: "apply", code: change[1].toUpperCase() };
  if (/\bconfirm[\s:_.-]*change(?:\b|[0-9a-f])|\b(?:confirm(?:ation)?|change|code)(?: is)?[:# ]+[\da-f]{8}\b|^[0-9a-f]{8}$/i.test(text)) {
    return help("Reply privately with just CONFIRM CHANGE and the eight characters in the booking preview.");
  }
  const command = directCommand(text);
  if (command) return /[\r\n]/.test(raw) ? help(SEPARATE) : command;
  if (containsBookingDetails(text)) return help(SEPARATE);
  return undefined;
}

function directCommand(text: string): Command | undefined {
  if (/^(?:booking|appointment)s? help$|^help (?:with )?(?:bookings|appointments)$/i.test(text)) {
    return help(`${EXAMPLE} Ask for “bookings tomorrow”, “pending bookings” or “upcoming bookings”. ${EDIT}`);
  }

  const item = /^(?:(show|view|confirm|cancel|move|reschedule) )?(?:booking|appointment) #?(\d{1,15})(?: (?:to|for) (.+))?$/i.exec(text);
  if (item) {
    const verb = item[1]?.toLowerCase();
    const id = Number(item[2]);
    if (verb === "move" || verb === "reschedule") {
      const move = /^(.+?) at (.+?)(?: for (.+))?$/i.exec(item[3] ?? "");
      return move ? { kind: "move", id, when: { day: move[1], time: move[2], duration: move[3] } } : help(EDIT);
    }
    if (item[3]) return help(EDIT);
    return { kind: verb === "confirm" || verb === "cancel" ? verb : "lookup", id };
  }
  if (/^(?:(?:confirm|cancel|move|reschedule) (?:booking|appointment)\b|(?:show )?(?:booking|appointment)(?: #|$))/i.test(text)) return help(EDIT);

  const list = /^(?:(list|show|show me|what are) )?(?:(upcoming|pending|today['’]s|tomorrow['’]s) )?(?:bookings|appointments)\b(.*)$/i.exec(text);
  if (list) {
    const [, verb, prefix, tail] = list;
    const [, rest, number] = /^(.*?)(?: page (\d{1,4}))?$/i.exec(tail)!;
    const page = Number(number ?? 1);
    if ((prefix && rest) || !page) return help("Try “bookings tomorrow” or “upcoming bookings page 2”.");
    const scope = prefix?.replace(/['’]s$/i, "") || rest.trim().replace(/^for /i, "") || "upcoming";
    if (!verb && !prefix && DAY.exec(scope)?.index !== 0 && !/^(?:pending|upcoming|this|next|last|on|page)\b/i.test(scope)) return undefined;
    return { kind: "list", scope: scope.toLowerCase(), page };
  }

  const explicit = /^(?:request|book|schedule) (?:an? )?(?:appointment|booking) for (.+)$/i.exec(text);
  const brief = /^book (.+? for .+)$/i.exec(text);
  if (!explicit && (!brief || OTHER_BOOK.test(brief[1]) || /^(?:an?|the|my|our|me|us) /i.test(brief[1]))) return undefined;
  const details = (explicit ?? brief)![1];
  if (!explicit && staffingRequest(details)) return undefined;
  if (ANOTHER_REQUEST.test(details)) return help(SEPARATE);
  const parts = /^(.{1,64}?) for (.{1,160}?) at (.+?) for (.+)$/i.exec(details);
  if (!parts) return help(EXAMPLE);
  const [, customer, description, time, duration] = parts;
  const day = DAY.exec(description);
  if (!day) return help(`Include a calendar day like tomorrow or YYYY-MM-DD. ${EXAMPLE}`);
  const service = description.slice(0, day.index);
  if (SECOND_DATE.test(service) || ANOTHER_CUSTOMER.test(service) || CONTACT.test(customer + " " + service) || /\b(?:and|then|also|plus)\b/i.test(customer) ||
      !/^[\p{L}][\p{L}\p{M}\p{N} '&.’-]*$/u.test(customer) ||
      !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} '&.’()+,/-]{0,95}$/u.test(service) ||
      /\b(?:not|never|don['’]t|maybe|unless|if|or|instead|before|after|by|until|except|around|between|at|today|tomorrow|yesterday|depending|just checking|possibly)\b/i.test(`${customer} ${service}`) ||
      /\b(?:every|each|weekly|daily|monthly|mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|\d{4}-\d{1,2}-\d{1,2})\b/i.test(service)) {
    return help(`Give one customer, service and exact time per text. ${EXAMPLE}`);
  }
  return { kind: "book", customer, service, requestOnly: /^request /i.test(text), when: { day: day[1], time, duration } };
}

function wallTime(value: string): string | undefined {
  if (/^noon$/i.test(value)) return "12:00";
  if (/^midnight$/i.test(value)) return "00:00";
  if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return value;
  const m = /^(0?[1-9]|1[012])(?::([0-5]\d))? ?([ap])\.?m\.?$/i.exec(value);
  if (!m) return undefined;
  return fromMinutes((+m[1] % 12 + (m[3].toLowerCase() === "p" ? 12 : 0)) * 60 + Number(m[2] ?? 0));
}

function minutes(value: string): number {
  const minutes = /^(\d{1,4}) ?(?:m|min(?:ute)?s?)$/i.exec(value);
  if (minutes) return +minutes[1];
  const hours = /^(\d{1,2}(?:\.\d{1,2})?|an?) ?(?:h|hrs?|hours?)(?: ?(?:and )?([0-5]?\d) ?(?:m|min(?:ute)?s?))?$/i.exec(value);
  if (!hours || (hours[1].includes(".") && hours[2])) return 0;
  const hundredths = /^a/i.test(hours[1]) ? 100 : Math.round(+hours[1] * 100);
  return hundredths * 60 / 100 + Number(hours[2] ?? 0);
}

/** For lists, a day starts at its first minute even if local midnight is skipped or repeated. */
export function startOfDay(date: string, tz: string): number {
  const midnight = exactInstant(date, "00:00", tz);
  if (midnight !== undefined) return midnight;
  const utc = Date.parse(`${date}T00:00:00Z`) / 60_000;
  let lo = utc - 1440;
  let hi = utc + 1440;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dateInTimezone(new Date(mid * 60_000), tz) < date) lo = mid;
    else hi = mid;
  }
  return hi * 60_000;
}

export function resolveSlot(when: When, tz: string, now: number, previous?: Slot): Slot | string {
  const date = dayOf(when.day, dateInTimezone(new Date(now), tz));
  if (!date) return "I need a valid calendar day like tomorrow or YYYY-MM-DD.";
  const time = wallTime(when.time);
  if (!time) return "Use a time like 3pm, 9:30am or 15:00.";
  const length = previous && !when.duration ? (previous.ends_at - previous.starts_at) / 60_000 : minutes(when.duration ?? "");
  if (!Number.isInteger(length) || length < 1 || length > MAX_BOOKING_MINUTES) {
    return `Give a duration of 1–${MAX_BOOKING_MINUTES} whole minutes, like 45 minutes or 1h 30m.`;
  }
  const starts_at = exactInstant(date, time, tz);
  if (starts_at === undefined) return `That local time is skipped or repeated in ${tz}. Please pick a different time.`;
  if (starts_at <= now) return `Please choose a future start time in ${tz}.`;
  return { starts_at, ends_at: starts_at + length * 60_000 };
}
