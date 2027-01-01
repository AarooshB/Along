/**
 * Deterministic reading of ONE inbound staff text: does it carry scheduling content, and what
 * would the schedule-intake rules take from it? Uses the same rules + validation as
 * schedule_from_messages (no model call), so the acknowledgement a staff member gets matches
 * what the manager's schedule run will later apply.
 */
import type { Actor, Employee, Weekday } from "../contracts";
import { isServiceError } from "../contracts/errors";
import { readIntake, type ExtractedConstraint, type IntakeContext } from "../scheduling/intake";
import { noticeDays, type Release } from "../scheduling/intake/rules";
import { isAvailabilityCorrection, isRecurring, MAX_NOTICE_DAYS, mentionsDate, weekQualifier } from "../scheduling/intake/standing";
import { addDays, dateInTimezone, weekdayOf } from "../util/dates";

/** Job title hint used for routing tasks. A title grants no authority over another person's hours. */
export const MANAGER_ROLE = /manager|director|owner|administrator/i;

/** Questions that ask for a change (and so belong to the manager), not for information. */
const CHANGE_REQUEST =
  /\b(off|time off|day off|can'?t|cannot|unavailable|swap|switch|trade|cover|leave early|come in late|start later|request|pto|vacation|sick)\b/i;

/** An employee's positive declaration belongs in the acknowledgement. It cannot
 * restrict their other days, expand their roster hours or assign them a shift. */
type SenderConstraint = ExtractedConstraint | { kind: "available"; weekday: Weekday; status: "apply"; reason?: never };

export interface StaffTextReading {
  /** True when the text should be stored for the manager's next schedule run. */
  schedulingRelated: boolean;
  /** Constraints the rules read from it (apply / needs_confirmation / rejected). */
  constraints: SenderConstraint[];
  /** Only definite first-person statements, including single-date corrections. */
  releases?: Release[];
  questions: string[];
  /** Asking for information ("when do I work Friday?") rather than stating availability. */
  infoQuestion: boolean;
  /** A single text can exceed the parser's expansion budget. Keep it for review as a whole. */
  reviewOnly?: boolean;
}

/** A model may return “I can't work Saturdays” from a longer statement ending “in
 * January”. For mixed actions only store a complete, verbatim clause. A task's due
 * date must stay on its own side of the boundary. */
export function staffAvailabilityPart(source: string, proposed: string, taskInstruction: (text: string) => boolean): string | undefined {
  const split = /(?:[,;.!?\n]\s*(?:(?:and|also|then|plus)\s+)?|\s+(?:and|also|then|plus)\s+)/gi;
  const candidates = new Set<string>();
  for (const hit of source.matchAll(split)) {
    const left = source.slice(0, hit.index).trim();
    const right = source.slice(hit.index! + hit[0].length).trim();
    if (!left || !right) continue;
    const taskFirst = taskInstruction(left);
    if (taskFirst === taskInstruction(right)) continue;
    const statement = taskFirst ? right : left;
    if (/\b(?:task|ticket|to-?do)\b/i.test(statement)) continue;
    if (/^(?:(?:hey|also|actually|fyi)[,\s]+)*(?:i(?:['’]?m|['’]ll)?|unavailable|can['’]?t|cannot|unable)\b/i.test(statement)) {
      candidates.add(statement);
    }
  }
  if (candidates.size) return candidates.size === 1 ? [...candidates][0] : undefined;
  // For other combinations accept only an entire sentence, never a model paraphrase.
  if (!proposed || taskInstruction(source) || /\b(?:task|ticket|to-?do)\b/i.test(source)) return undefined;
  const cleaned = (s: string) => s.toLowerCase().trim().replace(/[’]/g, "'").replace(/[.!?]$/, "");
  const exact = source.split(/[;\n]+|(?<=[.!?])\s+/).filter((s) => cleaned(s) === cleaned(proposed));
  return exact.length === 1 && !taskInstruction(exact[0]) ? exact[0].trim() : undefined;
}

export async function classifyStaffText(input: {
  text: string;
  sentAt: string;
  actor: Actor;
  speaker: Employee;
  roster: Employee[];
  timezone: string;
  now: Date;
}): Promise<StaffTextReading> {
  const today = dateInTimezone(new Date(input.sentAt), input.timezone);
  const period = { weekStart: today, periodEnd: addDays(today, 27) };
  const ctx: IntakeContext = {
    mode: "group_thread",
    roster: input.roster,
    managerEmployeeIds: input.actor.role === "manager" ? [input.speaker.id] : [],
    actorName: input.speaker.name,
    timezone: input.timezone,
    now: input.now,
    period,
  };
  // A single text can report an exact date months ahead. Widen only this reading to cover
  // such dates. Never let a distant year cause an unbounded expansion of recurring weekdays.
  if (mentionsDate(input.text)) {
    const through = addDays(today, MAX_NOTICE_DAYS);
    for (const d of noticeDays(input.text, ctx)) {
      if (d.date && d.date > period.periodEnd && d.date <= through) period.periodEnd = d.date;
    }
  }
  // Rules only (no model extractor): fast, deterministic, and the same reading the manager's run starts from.
  let reading;
  try {
    reading = await readIntake(
      { mode: "group_thread", messages: [{ speaker: input.speaker.name, text: input.text, sentAt: localWallClock(input.sentAt, input.timezone) }] },
      ctx,
    );
  } catch (error) {
    if (!isServiceError(error) || error.code !== "invalid_input") throw error;
    return { reviewOnly: true, schedulingRelated: true, constraints: [], questions: [error.message], infoQuestion: false };
  }
  const { result } = reading;
  const releases = reading.releases.filter((r) => r.firm && r.refs.includes("self") && isAvailabilityCorrection(r.evidence));
  const constraints: SenderConstraint[] = [...result.constraints];
  const free = new Set<Weekday>();
  for (const { evidence, days } of releases) {
    if (!isRecurring(evidence) || weekQualifier(evidence) || mentionsDate(evidence)) continue;
    for (const day of days) if (day.weekday && !day.date && !day.relativeDay) free.add(day.weekday);
  }
  for (const weekday of free) {
    if (!constraints.some((c) => c.kind !== "available" && c.employeeId === input.speaker.id && c.weekday === weekday)) {
      constraints.push({ kind: "available", weekday, status: "apply" });
    }
  }
  const isQuestion = /\?\s*$/.test(input.text.trim()) ||
    /^\s*(what|when|who|which|where|how|am i|do i|does|is|are|did)\b/i.test(input.text);
  const mentioned = !result.ignoredMessageIndexes.includes(0);
  const usable = constraints.some((c) => c.status !== "rejected");
  const infoQuestion = isQuestion && !usable && !CHANGE_REQUEST.test(input.text);
  return {
    schedulingRelated: !infoQuestion && (usable || mentioned),
    constraints,
    releases,
    questions: result.questions.map((q) => q.text),
    infoQuestion,
  };
}

/** ISO instant → the company's wall clock "YYYY-MM-DDTHH:MM:00", which intake reads as local time. */
export function localWallClock(iso: string, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(iso)).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "2026-11-28" → "Sat Nov 28". */
export function shortDate(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return `${cap(weekdayOf(date)).slice(0, 3)} ${MONTHS[m - 1]} ${d}`;
}

/** "17:00" → "5pm", "09:30" → "9:30am". */
export function shortTime(time: string): string {
  const [h, m] = time.split(":").map(Number);
  if (h === 24 || h === 0) return m ? `12:${String(m).padStart(2, "0")}am` : "midnight";
  const suffix = h >= 12 ? "pm" : "am";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}${m ? `:${String(m).padStart(2, "0")}` : ""}${suffix}`;
}

/**
 * A constraint in text-message wording, from the sender's point of view when it is about them.
 * A weekday the sender named stays a weekday ("Saturday"): which week it lands in is decided
 * by the schedule period the manager picks, not by this acknowledgement.
 */
export function describeForSender(c: SenderConstraint, selfEmployeeId: string | undefined): string {
  if (c.kind === "available") return `you're available on ${cap(c.weekday)}s`;
  const self = c.employeeId !== undefined && c.employeeId === selfEmployeeId;
  const who = self ? "you're" : `${c.employeeName ?? c.employeeRef} is`;
  const namedWeekday = c.weekday && new RegExp(`\\b${c.weekday.slice(0, 3)}`, "i").test(c.evidence) &&
    !/\b\d{1,2}(st|nd|rd|th)\b|\b\d{1,2}\/\d{1,2}\b/i.test(c.evidence);
  const when = namedWeekday ? cap(c.weekday!) : c.date ? shortDate(c.date) : c.weekday ? cap(c.weekday) : "every day";
  const time = c.start && c.end ? ` ${shortTime(c.start)}–${shortTime(c.end)}`
    : c.start ? ` from ${shortTime(c.start)}` : c.end ? ` until ${shortTime(c.end)}` : "";
  switch (c.kind) {
    case "unavailable": return `${who} unavailable ${when}${time}`;
    case "available_only": return time && c.weekday ? `${who} only available${time} on ${when}` : `${who} only available ${when}${time}`;
    case "prefers": return `${who} hoping to work ${when}${time}`;
    case "avoids": return `${who} hoping not to work ${when}${time}`;
    case "swap_or_cover": return `${self ? "you" : c.employeeName ?? c.employeeRef} ${/\b(?:some(?:one|body)|any(?:one|body)|who)\b|\bmy\b.{0,20}\bshift\b/i.test(c.evidence) ? "asked for a swap or cover" : "offered to swap/cover"} ${when}`;
  }
}
