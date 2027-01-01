/**
 * Trust boundary for schedule intake. Every candidate — rule or model — goes through the same checks
 * (see the trust rules in ./types.ts). Nothing here trusts extractor output.
 */
import type { Employee, EmployeeMatch, Weekday } from "../../contracts";
import { matchEmployee } from "../../local/localDirectory";
import { timesMentioned } from "../../tools/common";
import { DATE_RE, TIME_RE, WEEKDAYS, addDays, isValidDate, toMinutes, weekdayOf } from "../../util/dates";
import { SAME_AS_RE, clauseWindows, extractDays, hedgedSpans, questionSpans, sentenceHedged, statedWeeks } from "./rules";
import { localDateOf, monthScope, weekdayFromSend } from "./standing";
import type {
  ConstraintKind,
  ConstraintStatus,
  ExtractedConstraint,
  IntakeContext,
  IntakeMessage,
  IntakeQuestion,
  RawCandidate,
} from "./types";

const PREFERENCE_WORDS =
  /\b(prefer|preferably|rather|would like|i'?d like|like to|love to|want|wish|hope|hate|dislike|avoid|no more|please no|not a fan|easier for me|better for me)\b/i;

const KINDS: ConstraintKind[] = ["unavailable", "available_only", "prefers", "avoids", "swap_or_cover"];
const SELF_REFS = new Set(["self", "i", "me", "myself"]);

/** Resolve a display name / handle: exact roster match, else "Maya C." → Maya Chen when unique. */
export function resolvePerson(roster: Employee[], raw: string): EmployeeMatch {
  const cleaned = raw
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^\p{L}\p{N}\s'’.\-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const direct = matchEmployee(roster, cleaned);
  if (direct.status !== "not_found") return direct;
  const parts = cleaned.toLowerCase().replace(/\./g, "").split(" ").filter(Boolean);
  if (parts.length < 2) return direct;
  const hits = roster.filter((e) => {
    const name = e.name.toLowerCase().split(/\s+/);
    return name[0] === parts[0] && parts.slice(1).every((p, i) => name[i + 1]?.startsWith(p));
  });
  if (hits.length === 1) return { status: "matched", employee: hits[0] };
  if (hits.length > 1) return { status: "ambiguous", candidates: hits };
  return direct;
}

/** Times a message states, plus fixed words: morning → 12:00, afternoon → 12:00, evening/night/closing → 17:00. */
export function statedTimes(text: string): Set<string> {
  // timesMentioned skips "9-2"; read dashed ranges as "9 to 2" once ISO dates are masked.
  const ranges = text.replace(/\d{4}-\d{2}-\d{2}/g, " ").replace(/(\d)\s*[-–—]\s*(\d)/g, "$1 to $2");
  const out = timesMentioned(ranges);
  if (/\bmornings?\b/i.test(text)) out.add("12:00");
  if (/\bafternoons?\b/i.test(text)) out.add("12:00");
  if (/\b(?:evenings?|nights?|tonight|closing|closes?|closers?)\b/i.test(text)) out.add("17:00");
  return out;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const listNames = (es: Employee[]) =>
  es.length <= 2 ? es.map((e) => e.name).join(" or ") : `${es.slice(0, -1).map((e) => e.name).join(", ")} or ${es[es.length - 1].name}`;

class Verdict {
  status: ConstraintStatus = "apply";
  readonly reasons: string[] = [];
  readonly notes: string[] = [];

  confirm(reason: string): void {
    if (this.status === "apply") this.status = "needs_confirmation";
    this.reasons.push(reason);
  }

  reject(reason: string): void {
    this.status = "rejected";
    this.reasons.push(reason);
  }

  /** Problems explain a non-applied item; resolution notes are only shown on applied ones. */
  reason(): string | undefined {
    const all = this.status === "apply" ? this.notes : this.reasons;
    return all.length ? all.join("; ") : undefined;
  }
}

interface Resolved {
  employee?: Employee;
}

function describeMatch(match: EmployeeMatch, ref: string, v: Verdict): Employee | undefined {
  switch (match.status) {
    case "matched":
      return match.employee;
    case "ambiguous":
      v.confirm(`"${ref}" could be ${listNames(match.candidates)}`);
      return undefined;
    case "role":
      v.confirm(`"${ref}" refers to a role (${match.role}), not one person`);
      return undefined;
    case "not_found":
      v.reject(`"${ref}" is not on this company's roster`);
      return undefined;
  }
}

/**
 * In manager_request mode the manager speaks, except for lines forwarded with a "Name:" label
 * ("Priya: Sam can't work Saturday"), which keep the normal thread authority rules.
 */
function speaksAsManager(msg: IntakeMessage, ctx: IntakeContext): boolean {
  return ctx.mode === "manager_request" && (msg.speaker === null || msg.speaker === ctx.actorName);
}

/** Hedges are checked on every clause that overlaps the evidence, so quoting less cannot drop one. */
function hedgedAround(evidence: string, text: string, ctx: IntakeContext): boolean {
  if (sentenceHedged(evidence, 0)) return true;
  const at = text.indexOf(evidence);
  if (at < 0) return false;
  return hedgedSpans(text, ctx).some((h) => h.start < at + evidence.length && h.end > at);
}

/** A model's day must be named in the message (weekday, date, day number, holiday, today/tomorrow). */
function dayStated(c: RawCandidate, text: string, ctx: IntakeContext): boolean {
  const days = extractDays(text, ctx.period).days;
  if (c.relativeDay) return days.some((d) => d.relativeDay === c.relativeDay);
  const dates = new Set(days.flatMap((d) => (d.date ? [d.date] : [])));
  const weekdays = new Set(days.flatMap((d) => [d.weekday, d.date ? weekdayOf(d.date) : undefined]).filter(Boolean));
  if (c.date && !dates.has(c.date) && !weekdays.has(weekdayOf(c.date))) return false;
  if (c.weekday && !weekdays.has(c.weekday)) return false;
  return true;
}

/**
 * A model "unavailable" window must not invert what the text says: "7-12 works" is not unavailable 7–12, and
 * "can't get there until 5" (end 17:00) is not unavailable from 17:00.
 */
function contradictsWindow(c: RawCandidate, text: string, ctx: IntakeContext): boolean {
  if (c.kind !== "unavailable" || (!c.start && !c.end)) return false;
  return clauseWindows(text, ctx.period).some(({ window: w, positive }) => {
    if (positive && w.start === c.start && w.end === c.end) return true;
    if (w.end && !w.start && c.start === w.end && !c.end) return true;
    if (w.start && !w.end && c.end === w.start && !c.start) return true;
    return false;
  });
}

/** Was the quoted piece said as a question ("can I have Saturday off?", "I'm off Saturday, does that work?")? */
function askedAround(evidence: string, text: string, ctx: IntakeContext): boolean {
  const at = text.indexOf(evidence);
  if (at < 0) return false;
  return questionSpans(text, ctx).some((q) => q.start < at + evidence.length && q.end > at);
}

function resolveEmployee(c: RawCandidate, msg: IntakeMessage, ctx: IntakeContext, v: Verdict): Resolved {
  const manager = speaksAsManager(msg, ctx);
  const speakerName = manager ? ctx.actorName : msg.speaker;
  const speakerMatch = speakerName ? resolvePerson(ctx.roster, speakerName) : null;
  const speaker = speakerMatch?.status === "matched" ? speakerMatch.employee : undefined;

  if (SELF_REFS.has(c.employeeRef.trim().toLowerCase())) {
    if (!speakerName) {
      v.reject("the speaker is unknown");
      return {};
    }
    if (speakerMatch?.status === "not_found") {
      v.reject(`speaker "${speakerName}" is not on this company's roster`);
      return {};
    }
    return { employee: describeMatch(speakerMatch!, speakerName, v) };
  }

  const target = describeMatch(resolvePerson(ctx.roster, c.employeeRef), c.employeeRef, v);
  if (!target || manager) return { employee: target };
  if (speaker && (speaker.id === target.id || ctx.managerEmployeeIds.includes(speaker.id))) return { employee: target };
  if (!speaker) {
    v.confirm(`stated by ${speakerName ? `"${speakerName}", who is not on the roster` : "an unknown speaker"}`);
  } else {
    v.confirm(`only ${target.name} or a manager can set this (said by ${speaker.name})`);
  }
  return { employee: target };
}

interface Day {
  date?: string;
  weekday?: Weekday;
}

function resolveDay(c: RawCandidate, msg: IntakeMessage, ctx: IntakeContext, v: Verdict): Day {
  const { weekStart, periodEnd } = ctx.period;
  let date = c.date;
  if (!date && c.relativeDay) {
    const base = localDateOf(msg.sentAt, ctx);
    date = c.relativeDay === "tomorrow" ? addDays(base, 1) : base;
    v.notes.push(`${c.relativeDay} resolved to ${date}`);
  }
  if (ctx.anchorExplicitWeeks) {
    const weekday = c.weekday ?? (date ? weekdayOf(date) : undefined);
    const weeks = statedWeeks(c.evidence, weekday);
    if (weeks.length > 1) {
      v.confirm("the statement names both this week and next week");
    } else if (weekday && weeks[0]) {
      const qualified = weekdayFromSend(weekday, localDateOf(msg.sentAt, ctx), `${weeks[0]} week`);
      if (date && date !== qualified) v.confirm(`the weekday and week you named indicate ${qualified}, but the date you gave is ${date}`);
      else date = qualified;
    }
  }
  if (date) {
    if (date < weekStart || date > periodEnd) {
      v.reject(`date ${date} is outside the requested period ${weekStart} to ${periodEnd}`);
    } else if (c.weekday && weekdayOf(date) !== c.weekday) {
      v.confirm(`${date} is a ${cap(weekdayOf(date))}, not a ${cap(c.weekday)}`);
    }
    return { date, weekday: c.weekday };
  }
  if (c.weekday) {
    const matches: string[] = [];
    for (let d = weekStart; d <= periodEnd; d = addDays(d, 1)) if (weekdayOf(d) === c.weekday) matches.push(d);
    if (matches.length === 0) v.reject(`there is no ${cap(c.weekday)} in the period ${weekStart} to ${periodEnd}`);
    else if (matches.length === 1) {
      v.notes.push(`${cap(c.weekday)} resolved to ${matches[0]}`);
      return { date: matches[0], weekday: c.weekday };
    } else v.notes.push(`applies every ${cap(c.weekday)} in the period`);
  }
  return { weekday: c.weekday };
}

function checkShape(c: RawCandidate, v: Verdict): boolean {
  const problems: string[] = [];
  if (!KINDS.includes(c.kind)) problems.push(`unknown kind "${String(c.kind)}"`);
  if (typeof c.employeeRef !== "string" || !c.employeeRef.trim()) problems.push("no employee");
  if (c.weekday !== undefined && !WEEKDAYS.includes(c.weekday)) problems.push(`invalid weekday "${String(c.weekday)}"`);
  if (c.date !== undefined && !(DATE_RE.test(c.date) && isValidDate(c.date))) problems.push(`invalid date "${c.date}"`);
  if (c.relativeDay !== undefined && c.relativeDay !== "today" && c.relativeDay !== "tomorrow") problems.push("invalid relative day");
  for (const t of [c.start, c.end]) {
    if (t !== undefined && !(TIME_RE.test(t) || t === "24:00")) problems.push(`invalid time "${t}"`);
  }
  if (typeof c.evidence !== "string" || !c.evidence.trim()) problems.push("no evidence");
  for (const p of problems) v.reject(p);
  return problems.length === 0;
}

/** A "same as Priya" reply may only carry times stated earlier in the thread. */
function checkTimes(c: RawCandidate, msg: IntakeMessage, earlier: IntakeMessage[], v: Verdict): void {
  const copied = SAME_AS_RE.test(c.evidence.replace(/^\W+/, ""));
  const stated = statedTimes(copied ? [msg.text, ...earlier.map((m) => m.text)].join("\n") : msg.text);
  for (const t of [c.start, c.end]) {
    if (t && !stated.has(t)) v.reject(`time ${t} was not stated in the message`);
  }
  if (c.start && c.end && toMinutes(c.start) >= toMinutes(c.end)) v.reject(`start ${c.start} is not before end ${c.end}`);
}

function validateOne(
  c: RawCandidate,
  msg: IntakeMessage | undefined,
  ctx: IntakeContext,
  earlier: IntakeMessage[] = [],
): Omit<ExtractedConstraint, "id"> {
  const v = new Verdict();
  const base = {
    kind: c.kind,
    employeeRef: String(c.employeeRef ?? ""),
    messageIndex: c.messageIndex,
    speaker: msg?.speaker ?? null,
    evidence: String(c.evidence ?? ""),
    origin: c.origin === "model" ? ("model" as const) : ("rule" as const),
  };
  if (!msg) {
    v.reject(`message ${c.messageIndex} does not exist`);
    return { ...base, status: v.status, reason: v.reason() };
  }
  const speaker = speaksAsManager(msg, ctx) ? msg.speaker ?? ctx.actorName : msg.speaker;
  if (!checkShape(c, v)) return { ...base, speaker, status: v.status, reason: v.reason() };
  if (!msg.text.includes(c.evidence)) v.reject("the quoted evidence is not in the message");

  const { employee } = resolveEmployee(c, msg, ctx, v);
  const day = resolveDay(c, msg, ctx, v);
  checkTimes(c, msg, earlier, v);
  if (SAME_AS_RE.test(c.evidence)) v.confirm(`"${c.evidence.trim()}" copies another message; confirm it applies`);

  const hasDay = Boolean(day.date || day.weekday);
  const hasWindow = Boolean(c.start || c.end);
  if (c.kind === "unavailable" && !hasDay) v.reject("no day was given");
  if ((c.kind === "prefers" || c.kind === "avoids") && !hasDay && !hasWindow) v.reject("no day or time window was given");
  if (c.kind === "available_only" && !hasWindow) v.reject("no time window was given");
  if (c.kind === "swap_or_cover") v.confirm("swap/cover offers need a manager's approval");
  if (c.kind !== "swap_or_cover" && askedAround(c.evidence, msg.text, ctx)) v.confirm("asked as a question");
  if (c.origin === "model") {
    // A model retry on an uncovered clause cannot turn “Saturdays in January” into an
    // arbitrary Saturday, an undated time limit, or a weekly pattern in the draft.
    const scope = monthScope(msg.text);
    if (scope) {
      if (scope === "unclear" || !c.date || !extractDays(msg.text, ctx.period, localDateOf(msg.sentAt, ctx)).days.some((d) => d.date === c.date)) {
        v.reject("date not stated within a clear month");
      } else v.confirm("confirm the hours for this monthly pattern");
    } else if ((c.date || c.weekday || c.relativeDay) && !dayStated(c, msg.text, ctx)) v.reject("date not stated in the message");
    if (contradictsWindow(c, msg.text, ctx)) v.reject("contradicts the message");
    // A soft preference needs preference language; "Sunday is fine for me" or a manager's
    // policy line ("nobody off fri unless approved") is not one (live qwen read both as prefers).
    if ((c.kind === "prefers" || c.kind === "avoids") && !PREFERENCE_WORDS.test(msg.text)) {
      v.reject("no preference was stated in the message");
    }
  }
  if (c.hedged || hedgedAround(c.evidence, msg.text, ctx)) v.confirm("the wording is tentative");

  return {
    ...base,
    speaker,
    status: v.status,
    reason: v.reason(),
    ...(employee ? { employeeId: employee.id, employeeName: employee.name } : {}),
    ...(day.date ? { date: day.date } : {}),
    ...(day.weekday ? { weekday: day.weekday } : {}),
    ...(c.start ? { start: c.start } : {}),
    ...(c.end ? { end: c.end } : {}),
  };
}

const RANK: Record<ConstraintStatus, number> = { apply: 0, needs_confirmation: 1, rejected: 2 };

export function validateCandidates(
  candidates: RawCandidate[],
  messages: IntakeMessage[],
  ctx: IntakeContext,
): ExtractedConstraint[] {
  const byIndex = new Map(messages.map((m) => [m.index, m]));
  const kept: (Omit<ExtractedConstraint, "id"> | null)[] = [];
  const slotByKey = new Map<string, number>();
  for (const c of candidates) {
    const prior = SAME_AS_RE.test(c.evidence.replace(/^\W+/, "")) ? messages.filter((m) => m.index < c.messageIndex) : [];
    const result = validateOne(c, byIndex.get(c.messageIndex), ctx, prior);
    const who = result.employeeId ?? `ref:${result.employeeRef.toLowerCase()}`;
    const key = [result.kind, who, result.date ?? result.weekday ?? "", result.start ?? "", result.end ?? ""].join("|");
    const slot = slotByKey.get(key);
    if (slot !== undefined) {
      // Same constraint twice: keep the more trusted one (e.g. Sam's own "I can't" over a coworker's report).
      if (RANK[result.status] >= RANK[kept[slot]!.status]) continue;
      kept[slot] = null;
    }
    slotByKey.set(key, kept.length);
    kept.push(result);
  }
  const counters = new Map<number, number>();
  const out: ExtractedConstraint[] = [];
  for (const result of kept) {
    if (!result) continue;
    const n = counters.get(result.messageIndex) ?? 0;
    counters.set(result.messageIndex, n + 1);
    out.push({ id: `${result.messageIndex}-${n}`, ...result });
  }
  return out;
}

export function buildQuestions(constraints: ExtractedConstraint[]): IntakeQuestion[] {
  return constraints
    .filter((c) => c.status === "needs_confirmation")
    .map((c) => {
      const who = c.speaker ?? "Someone";
      const reason = c.reason ?? "please confirm";
      const ask = / could be /.test(reason) ? "Which one?" : "Should this apply?";
      const quote = c.evidence.length > 500 ? `${c.evidence.slice(0, 500)}…` : c.evidence;
      return { messageIndex: c.messageIndex, text: `${who} said "${quote}" — ${reason}. ${ask}` };
    });
}
