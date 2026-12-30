/**
 * Stored availability is a timeline of identified senders, not a pasted thread. Resolve each
 * statement at its send date, then reconcile only the occurrences in the requested period. One
 * person's "me too" can never copy a different conversation. No history is sent to a model.
 */
import type { StaffText } from "../../channels/staffTexts";
import type { Employee } from "../../contracts";
import { ServiceError } from "../../contracts/errors";
import { addDays, dateInTimezone, nextMonday, weekdayOf } from "../../util/dates";
import { availabilityLines } from "./availabilityLines";
import { MAX_INTAKE_CHARS, MAX_INTAKE_CONSTRAINTS, MAX_INTAKE_MESSAGES } from "./limits";
import { toScheduleRequest } from "./request";
import { exceedsIntakeLimit, extractWithRules, hasAmbiguousWindow, type DaySpec } from "./rules";
import { dailyPattern, isAvailabilityCorrection, isMonthPattern, isRecurring, MAX_NOTICE_DAYS, mayStillApply, unclearPeriod, weekQualifier, weekdayFromSend } from "./standing";
import type { ExtractedConstraint, IntakeContext, IntakeMessage, IntakeResult, RawCandidate } from "./types";
import { buildQuestions, validateCandidates } from "./validate";

export { monthAvailabilityLines } from "./availabilityLines";

export interface StaffReviewOptions {
  companyId: string;
  timezone: string;
  now: Date;
  period: IntakeContext["period"];
}
export interface StaffReview {
  intake: IntakeResult;
  staffTexts: { count: number; since: string; omitted: number };
}

type Statement = { source: IntakeMessage; constraint?: ExtractedConstraint; review?: string; releaseDate?: string };
type Layer = "daily" | "standing" | "month" | "exception";
type Slot = Partial<Record<Layer | "pending", Statement>>;

const clipped = (s: string) => s.length > 280 ? s.slice(0, 279) + "…" : s;
const recurring = (s: string) => isRecurring(s) || dailyPattern(s);
const layerFor = (s: string): Layer => dailyPattern(s) ? "daily"
  : isMonthPattern(s) ? "month" : isRecurring(s) && !weekQualifier(s) ? "standing" : "exception";
const change = /\b(?:actually|correction|instead|change|changed|now|anymore|i meant|after all)\b/i;
const move = /\b(?:instead|i meant|meant to say|correction)\b/i;
const allDay = /\b(?:all day|any time|anytime|all hours)\b/i;
const limited = (c?: ExtractedConstraint) => c && (c.kind === "available_only" || c.start || c.end);
const tooLarge = () => new ServiceError("invalid_input",
  "There are too many staff updates to verify together. Choose a shorter scheduling period or paste a reviewed set of staff messages.");

/**
 * A bare weekday belongs to the first matching date of the requested draft through next Sunday
 * (the gateway promises to use it for the next schedule). It never repeats over multiple weeks.
 */
function datesFor(
  day: DaySpec, text: string, sent: string, through: string, dates: string[],
): string[] {
  if (day.date || day.relativeDay) {
    const target = day.date ?? addDays(sent, day.relativeDay === "tomorrow" ? 1 : 0);
    return dates.includes(target) && target >= sent ? [target] : [];
  }
  const matches = dates.filter((d) => d >= sent && (!day.weekday || weekdayOf(d) === day.weekday));
  const week = weekQualifier(text);
  if (week) {
    if (day.weekday) return matches.filter((d) => d === weekdayFromSend(day.weekday!, sent, text));
    const start = addDays(nextMonday(sent), week === "next" ? 0 : -7);
    return matches.filter((d) => d >= start && d <= addDays(start, 6));
  }
  if (recurring(text)) return matches;
  const once = matches.filter((d) => d <= through);
  return day.weekday ? once.slice(0, 1) : once;
}

/** Apply only a verified update to the same subject, day and kind of change. An exception
 * occupies just its date, so a later "I can work this Friday" never erases the weekly pattern. */
function update(slot: Slot, next: Statement, layer: Layer, projectedWeekly?: Statement) {
  const c = next.constraint;
  if (next.review || (c && c.status !== "apply")) {
    slot.pending = next;
    return;
  }
  const weekly = slot.standing ?? projectedWeekly;
  const underlying = layer === "exception" ? slot.month ?? weekly : layer === "month" ? weekly : undefined;
  const old = (slot[layer] ?? underlying)?.constraint;
  if (old && (old.kind === "unavailable" || old.kind === "available_only")) {
    const partial = limited(old);
    const fullAbsence = c?.kind === "unavailable" && !c.start && !c.end;
    const same = c && c.kind === old.kind && c.start === old.start && c.end === old.end;
    // "I can work Friday" might still mean only mornings. Preserve the verified limit.
    const ambiguousRelease = !c && partial && !allDay.test(next.source.text);
    if (ambiguousRelease || (!same && !fullAbsence && (partial || c) && !change.test(next.source.text))) {
      const reason = "This could change an earlier limit. Please confirm the exact hours.";
      slot.pending = c ? { ...next, constraint: { ...c, status: "needs_confirmation", reason } } : { ...next, review: reason };
      return;
    }
  }
  slot[layer] = next;
  slot.pending = undefined;
}

export function reviewStaffHistory(
  rows: Iterable<StaffText>, roster: Employee[], options: StaffReviewOptions,
): StaffReview {
  const { live, recent, count, localDay } = reconcile(rows, roster, options);
  return compact(live, recent, count, options.period, localDay);
}

/** A private lookup can show specifically dated updates beyond two weeks. It shares the
 * reconciliation rules, never expands a recurring limit for a year or returns raw evidence. */
export function reviewAvailabilityUpdates(
  rows: Iterable<StaffText>, employee: Employee, options: Omit<StaffReviewOptions, "period">,
): string[] {
  const today = dateInTimezone(options.now, options.timezone);
  const period = { weekStart: today, periodEnd: addDays(today, 13) };
  const { live } = reconcile(rows, [employee], { ...options, period }, addDays(today, MAX_NOTICE_DAYS));
  const constraints = live.flatMap(({ constraint: c }) => c?.employeeId === employee.id ? [c] : []);
  const tentative = live.flatMap((s) => s.review && s.releaseDate ? [s.releaseDate] : []);
  return availabilityLines(constraints, tentative, live.some((s) => s.review || s.constraint?.status === "needs_confirmation"));
}

function reconcile(rows: Iterable<StaffText>, roster: Employee[], options: StaffReviewOptions, lookupThrough?: string) {
  const { companyId, timezone, period, now } = options;
  if (period.periodEnd < period.weekStart || period.periodEnd > addDays(period.weekStart, 27)) {
    throw new ServiceError("invalid_input", "Choose a scheduling period of 1 to 28 days.");
  }
  const dates: string[] = [];
  for (let d = period.weekStart; d <= period.periodEnd; d = addDays(d, 1)) dates.push(d);
  const byId = new Map(roster.map((e) => [e.id, e]));
  const localDay = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const ctx: IntakeContext = {
    mode: "group_thread", roster, actorName: "", timezone, now, period,
    // The staff inbox has a verified author ID, but no evidence of delegated manager authority.
    managerEmployeeIds: [],
  };
  const validation = lookupThrough ? { ...ctx, period: { ...period, periodEnd: lookupThrough } } : ctx;
  const slots = new Map<string, Slot>();
  const previous = new Map<string, { row: StaffText; layer: Layer; slots: Slot[] }>();
  const unresolved: Statement[] = [];
  const recent: IntakeMessage[] = [];
  let reviewed = 0, chars = 0, count = 0;
  const cutoff = now.toISOString();
  const staleBefore = addDays(period.weekStart, -14); // Local send date differs from UTC by at most a day.

  for (const row of rows) {
    if (row.companyId !== companyId || row.sentAt > cutoff) continue;
    const author = byId.get(row.employeeId);
    if (!author) continue; // A former employee's old display name may have been reused.
    const prior = previous.get(author.id);
    previous.delete(author.id);
    if (row.sentAt < staleBefore && !mayStillApply(row.text)) continue;
    const sent = localDay.format(new Date(row.sentAt));
    if (sent > period.periodEnd) continue;
    const through = addDays(nextMonday(sent), 6);
    const old = through < period.weekStart;
    if (old && !mayStillApply(row.text)) continue;
    // Bound work independently from the smaller intake result. Never pass a truncated constraint.
    chars += row.text.length;
    if (++reviewed > 10_000 || chars > 2_000_000 || row.text.length > MAX_INTAKE_CHARS) throw tooLarge();
    const source = { index: row.id, speaker: author.name, text: row.text, sentAt: row.sentAt };
    const anchor = { weekStart: sent, periodEnd: addDays(sent, 27) };
    const rules = extractWithRules([source], { ...ctx, period: anchor });
    const occurrences = (day: DaySpec, evidence: string) =>
      lookupThrough && day.date && day.date > period.periodEnd && day.date <= lookupThrough
        ? [day.date] : datesFor(day, evidence, sent, through, dates);
    if (exceedsIntakeLimit(rules)) {
      const applies = (day: DaySpec, evidence: string) => occurrences(day, evidence).length > 0;
      if (rules.candidates.some((c) => applies(c, c.evidence)) ||
          rules.releases.some((r) => r.days.some((d) => applies(d, r.evidence)))) {
        unresolved.push({ source, review: "This update covers too many dates. Ask for a shorter list before applying it." });
        if (unresolved.length > MAX_INTAKE_CONSTRAINTS) throw tooLarge();
        count++;
      }
      continue;
    }
    const candidates: RawCandidate[] = rules.candidates.flatMap((c) => {
      if (old && unclearPeriod(c.evidence)) return [];
      const tentative = hasAmbiguousWindow(c.evidence, anchor) || unclearPeriod(c.evidence);
      return occurrences(c, c.evidence).map((date) => ({
        ...c, date, hedged: c.hedged || tentative,
      }));
    });
    if (candidates.length > MAX_INTAKE_CONSTRAINTS) throw tooLarge();
    const slot = (id: string, date: string, kind: string) => {
      const key = JSON.stringify([author.id, id, date, kind]);
      if (!slots.has(key)) slots.set(key, {});
      return slots.get(key)!;
    };
    // The lookup's first two weeks include every weekday. Only consult the underlying
    // weekly layer when checking a more distant, explicitly dated change. A near-term
    // holiday, one-off exception or monthly pattern must not travel with that weekday.
    const projectedWeekly = (id: string, date: string, kind: string) => {
      if (!lookupThrough || date <= period.periodEnd) return undefined;
      const sample = dates.find((d) => weekdayOf(d) === weekdayOf(date))!;
      return slot(id, sample, kind).standing;
    };
    let relevant = false;
    const checked = validateCandidates(candidates, [source], validation);
    // "I can't work Sunday instead" can move one recent absence in the same conversation.
    // Keep distinct days and older standing restrictions unless the employee names them.
    const single = rules.candidates.length === 1 && checked.length > 0 && !isMonthPattern(checked[0].evidence) && checked.every((c) =>
      c.status === "apply" && c.kind === "unavailable" && c.employeeId === author.id && c.date);
    if (single) {
      const layer = layerFor(checked[0].evidence);
      if (move.test(checked[0].evidence) && prior && prior.layer === layer &&
          prior.row.channel === row.channel && prior.row.conversationId === row.conversationId &&
          Date.parse(row.sentAt) - Date.parse(prior.row.sentAt) <= 86_400_000) {
        for (const before of prior.slots) if (before[layer]?.source.index === prior.row.id) before[layer] = undefined;
      }
      previous.set(author.id, { row, layer, slots: checked.map((c) => slot(author.id, c.date!, "hours")) });
    }
    for (const c of checked) {
      if (c.status === "rejected" || !c.date) continue;
      relevant = true;
      const kind = c.kind === "unavailable" || c.kind === "available_only" ? "hours"
        : c.kind === "swap_or_cover" ? "swap" : "preference";
      const target = c.employeeId ?? c.employeeRef;
      update(slot(target, c.date, kind), { source, constraint: c }, layerFor(c.evidence), projectedWeekly(target, c.date, kind));
    }
    for (const release of rules.releases) {
      if (!release.refs.includes("self") || !isAvailabilityCorrection(release.evidence)) continue;
      if (old && unclearPeriod(release.evidence)) continue;
      for (const day of release.days) for (const date of occurrences(day, release.evidence)) {
        relevant = true;
        const verified = release.firm && (!day.weekday || weekdayOf(date) === day.weekday);
        update(slot(author.id, date, "hours"), {
          source, releaseDate: date,
          ...(!verified ? { review: "This is a tentative or partial change. Confirm the dates and hours before lifting a restriction." } : {}),
        }, layerFor(release.evidence), projectedWeekly(author.id, date, "hours"));
      }
    }
    if (!relevant && (!old || (recurring(row.text) && !unclearPeriod(row.text))) && (rules.uncovered.length || candidates.length)) {
      unresolved.push({ source, review: "Could not verify this update. Please confirm the dates and hours." });
      relevant = true;
    }
    if (!relevant && (old || rules.candidates.length || rules.releases.length)) continue;
    if (unresolved.length > MAX_INTAKE_CONSTRAINTS || slots.size > 4 * MAX_INTAKE_CONSTRAINTS) throw tooLarge();
    count++;
    recent.push(source);
    if (recent.length > MAX_INTAKE_MESSAGES) recent.shift();
  }
  const live = [...slots.values()].flatMap((s) => {
    const specific = s.exception ?? s.month ?? s.standing;
    // Withdrawing an absence can reveal a separate hours limit underneath. "I can work
    // Saturdays" doesn't say that the employee can now work outside their usual hours.
    const earlierLimit = specific && !specific.constraint && !allDay.test(specific.source.text)
      ? [s.month, s.standing].find((item) => limited(item?.constraint)) : undefined;
    return [specific?.constraint ? specific : earlierLimit ?? s.daily ?? specific, s.pending];
  })
    .filter((s): s is Statement => s !== undefined);
  return { live: [...combineDaily(live, dates.length), ...unresolved], recent, count, localDay };
}

/** A daily window can be represented by one undated limit only if all dates still share it.
 * Keep dated entries once a manager or employee has supplied an exception to one occurrence. */
function combineDaily(live: Statement[], days: number): Statement[] {
  const daily = new Map<string, Statement[]>();
  const kept: Statement[] = [];
  for (const item of live) {
    const c = item.constraint;
    if (!c || c.kind === "unavailable" || c.kind === "swap_or_cover" || !dailyPattern(c.evidence)) {
      kept.push(item);
      continue;
    }
    const key = JSON.stringify([c.messageIndex, c.employeeId, c.evidence, c.status, c.kind, c.start, c.end]);
    const matching = daily.get(key) ?? [];
    matching.push(item);
    daily.set(key, matching);
  }
  for (const entries of daily.values()) {
    if (entries.length === days) {
      const first = entries[0];
      kept.push({ ...first, constraint: { ...first.constraint!, date: undefined } });
    } else kept.push(...entries);
  }
  return kept;
}

/** Keep all active evidence and questions. Only the extra raw transcript may be shortened. */
function compact(
  live: Statement[], recent: IntakeMessage[], count: number, period: IntakeContext["period"], localDay: Intl.DateTimeFormat,
): StaffReview {
  const selected = new Map<number, IntakeMessage>();
  let budget = MAX_INTAKE_CHARS;
  const add = (msg: IntakeMessage) => {
    if (selected.has(msg.index)) return true;
    if (selected.size >= MAX_INTAKE_MESSAGES || msg.text.length > budget) return false;
    budget -= msg.text.length;
    selected.set(msg.index, msg);
    return true;
  };
  for (const { source } of live) if (!add(source)) throw tooLarge();
  for (const source of recent.reverse()) if (!add(source)) break;
  const ordered = [...selected.values()].sort((a, b) => a.sentAt!.localeCompare(b.sentAt!) || a.index - b.index);
  const indexById = new Map(ordered.map((m, i) => [m.index, i]));
  const messages = ordered.map((m, index) => ({ ...m, index }));
  const constraints: ExtractedConstraint[] = [];
  const reviews = new Map<number, string>();
  const used = new Set<number>();
  for (const { constraint, source, review } of live) {
    const messageIndex = indexById.get(source.index)!;
    used.add(messageIndex);
    if (constraint) constraints.push({ ...constraint, id: `${messageIndex}-${constraints.length}`, messageIndex });
    if (review) reviews.set(messageIndex, `${source.speaker} said "${clipped(source.text)}". ${review}`);
  }
  const questions = [...buildQuestions(constraints), ...[...reviews].map(([messageIndex, text]) => ({ messageIndex, text }))];
  if (constraints.length > MAX_INTAKE_CONSTRAINTS || questions.length > MAX_INTAKE_CONSTRAINTS) throw tooLarge();
  const intake: IntakeResult = {
    mode: "group_thread", messages, period, constraints, questions,
    ignoredMessageIndexes: messages.filter((m) => !used.has(m.index)).map((m) => m.index),
    request: toScheduleRequest(constraints, period), model: { used: false, messagesSent: 0 },
  };
  const since = messages.length ? localDay.format(new Date(messages[0].sentAt!)) : period.weekStart;
  return { intake, staffTexts: { count: messages.length, omitted: count - messages.length, since } };
}
