import { timesMentioned } from "../tools/common";
import { resolveRelativeDate } from "../utility/dateTime";
import { datesIn, saidIn } from "./grounding";

type Deadline = { date?: string; time?: string };
const CLOCK = /\b(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2}|noon|midnight)\b/i;
const BARE_CLOCK = /\bat\s+\d{1,2}(?![\d:/-])\b/i;
const AMBIGUOUS = /\b(?:or|maybe|perhaps|if|unless|depending|around|about|roughly)\b/i;
const CORRECTION = /\b(?:actually|i mean|make that|correction)\b[\s,:-]*/gi;

function parseDeadline(phrase: string, today: string, exact: boolean): Deadline {
  if (!phrase || AMBIGUOUS.test(phrase)) return {};
  const clock = CLOCK.exec(phrase);
  const timeWords = clock?.[0];
  const times = timeWords ? [...timesMentioned(timeWords)] : [];
  if ((clock && times.length !== 1) || (!clock && BARE_CLOCK.test(phrase))) return {};
  if (clock && CLOCK.test(phrase.slice(clock.index + clock[0].length))) return {};
  const day = (clock ? phrase.slice(0, clock.index) + phrase.slice(clock.index + clock[0].length) : phrase).trim()
    .replace(/(?:^|\s)at\s*(?=$|\b(?:on|by)\b)/i, " ").trim();
  const dates = datesIn(day, today);
  const direct = resolveRelativeDate(day, today);
  const ordinal = /^(?:(?:by|on|the)\s+)*\d{1,2}(?:st|nd|rd|th)[.!]?$/i.test(day);
  const date = direct?.date ?? ((!exact || ordinal) && dates.length === 1 ? dates[0] : undefined);
  if (day && !date && (exact || dates.length > 1)) return {};
  const time = times[0];
  return { ...(date ? { date } : {}), ...(time ? { time } : {}) };
}

export function deadlineReply(text: string, today: string): Deadline {
  const phrase = text.trim().replace(/^(?:actually|make (?:that|it)|i mean|it(?:['’]s| is) due|due)\s+/i, "")
    .replace(/[.!]+$/, "").replace(/,?\s+(?:instead|please|pls|thanks)$/i, "").trim();
  return parseDeadline(phrase, today, true);
}

/** Interpret the user's correction before considering the date proposed by the model. */
export function requestedDeadline(proposed: string, said: string, current: string, today: string): Deadline {
  const correction = [...current.matchAll(CORRECTION)].at(-1);
  if (correction?.index) {
    const before = current.slice(0, correction.index);
    if (datesIn(before, today).length || CLOCK.test(before)) {
      return deadlineReply(current.slice(correction.index + correction[0].length), today);
    }
  }
  const dates = datesIn(current, today);
  if (dates.length > 1 && AMBIGUOUS.test(current)) return {};
  if (BARE_CLOCK.test(current) && !CLOCK.test(current)) return {};
  if (!proposed || !saidIn(proposed, said)) return {};
  const due = parseDeadline(proposed, today, false);
  // A model may copy "Friday" out of "next Friday", which can mean a different date.
  if (due.date && dates.length === 1 && datesIn(proposed, today).length) due.date = dates[0];
  const written = current.toLowerCase().lastIndexOf(proposed.toLowerCase());
  if (due.date && !due.time && written >= 0) {
    const suffix = current.slice(written + proposed.length).trim();
    if (/^at\s+/.test(suffix)) {
      const complete = deadlineReply(proposed + " " + suffix, today);
      if (complete.time) due.time = complete.time;
    }
  }
  return due;
}
