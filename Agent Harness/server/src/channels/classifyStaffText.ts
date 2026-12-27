/**
 * Deterministic reading of ONE inbound staff text: does it carry scheduling content, and what
 * would the schedule-intake rules take from it? Uses the same rules + validation as
 * schedule_from_messages (no model call), so the acknowledgement a staff member gets matches
 * what the manager's schedule run will later apply.
 */
import type { Actor, Employee } from "../contracts";
import { runIntake, type ExtractedConstraint, type IntakeContext } from "../scheduling/intake";
import { addDays, dateInTimezone, weekdayOf } from "../util/dates";

/** Primary roles with authority over other people's availability (matches the intake service). */
export const MANAGER_ROLE = /manager|director|owner|administrator/i;

/** Questions that ask for a change (and so belong to the manager), not for information. */
const CHANGE_REQUEST =
  /\b(off|time off|day off|can'?t|cannot|unavailable|swap|switch|trade|cover|leave early|come in late|start later|request|pto|vacation|sick)\b/i;

export interface StaffTextReading {
  /** True when the text should be stored for the manager's next schedule run. */
  schedulingRelated: boolean;
  /** Constraints the rules read from it (apply / needs_confirmation / rejected). */
  constraints: ExtractedConstraint[];
  questions: string[];
  /** Asking for information ("when do I work Friday?") rather than stating availability. */
  infoQuestion: boolean;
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
  const today = dateInTimezone(input.now, input.timezone);
  const managerEmployeeIds = input.roster.filter((e) => MANAGER_ROLE.test(e.role ?? "")).map((e) => e.id);
  if (input.actor.role === "manager" && !managerEmployeeIds.includes(input.speaker.id)) managerEmployeeIds.push(input.speaker.id);
  const ctx: IntakeContext = {
    mode: "group_thread",
    roster: input.roster,
    managerEmployeeIds,
    actorName: input.speaker.name,
    timezone: input.timezone,
    now: input.now,
    // Wide enough for "next Friday" or "the 12th"; the manager's run re-checks against its own period.
    period: { weekStart: today, periodEnd: addDays(today, 27) },
  };
  // Rules only (no model extractor): fast, deterministic, and the same reading the manager's run starts from.
  const intake = await runIntake(
    { mode: "group_thread", messages: [{ speaker: input.speaker.name, text: input.text, sentAt: localWallClock(input.sentAt, input.timezone) }] },
    ctx,
  );
  const result = {
    constraints: intake.constraints,
    questions: intake.questions.map((q) => q.text),
    ignored: intake.ignoredMessageIndexes.includes(0),
  };
  const isQuestion = /\?\s*$/.test(input.text.trim()) ||
    /^\s*(what|when|who|which|where|how|am i|do i|does|is|are|did)\b/i.test(input.text);
  const mentioned = !result.ignored;
  const constraints = result.constraints;
  const usable = constraints.some((c) => c.status !== "rejected");
  const infoQuestion = isQuestion && !usable && !CHANGE_REQUEST.test(input.text);
  return {
    schedulingRelated: !infoQuestion && (usable || mentioned),
    constraints,
    questions: result.questions,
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
export function describeForSender(c: ExtractedConstraint, selfEmployeeId: string | undefined): string {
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
