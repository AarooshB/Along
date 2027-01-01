/** Private review and acknowledgement wording. Never paste a staff member's message,
 * reasons, names or quoted follow-up questions into these lines. */
import { shortDate, shortTime } from "../../channels/classifyStaffText";
import { weekdayOf } from "../../util/dates";
import { hasAmbiguousWindow } from "./rules";
import { isMonthPattern, isRecurring } from "./standing";
import type { ExtractedConstraint } from "./types";

const monthName = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
const label = {
  unavailable: "unavailable", available_only: "only available", prefers: "hoping to work",
  avoids: "hoping not to work", swap_or_cover: "asking about a swap or cover",
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const byDate = (a: ExtractedConstraint, b: ExtractedConstraint) => (a.date ?? "").localeCompare(b.date ?? "");

function hours(c: ExtractedConstraint): string {
  if (c.status === "needs_confirmation" && (c.start || c.end)) {
    // Retain an ambiguous hour as written instead of inventing AM or PM. Only this
    // fixed vocabulary and numeric time can come from the text.
    const bare = /\b(after|before|until|by)\s+((?:1[0-2]|[1-9])(?::[0-5]\d)?)\b(?![:\d]|\s*[ap]\.?m)/i.exec(c.evidence);
    if (bare) return ` ${bare[1].toLowerCase()} ${bare[2]}`;
    if (c.date && hasAmbiguousWindow(c.evidence, { weekStart: c.date, periodEnd: c.date })) return " (hours unclear)";
  }
  return c.start && c.end ? ` ${shortTime(c.start)}–${shortTime(c.end)}`
    : c.start ? ` from ${shortTime(c.start)}` : c.end ? ` until ${shortTime(c.end)}` : "";
}

/** Group a single employee's same-status monthly constraints. Spell out each surviving
 * occurrence so that a correction in the middle never reads as a full-month restriction. */
export function monthAvailabilityLines(constraints: ExtractedConstraint[]): string[] {
  return groupDates(constraints.flatMap((c) => c.date && isMonthPattern(c.evidence)
    ? [{ date: c.date, description: label[c.kind] + hours(c) }] : []));
}

function groupDates(items: { date: string; description: string }[]) {
  const groups = new Map<string, { description: string; dates: Set<string> }>();
  for (const { date, description } of items.sort((a, b) => a.date.localeCompare(b.date))) {
    const key = `${description}|${date.slice(0, 7)}|${weekdayOf(date)}`;
    if (!groups.has(key)) groups.set(key, { description, dates: new Set() });
    groups.get(key)!.dates.add(date);
  }
  return [...groups.values()].map(({ description, dates }) => {
    const [date] = dates;
    if (dates.size === 1) return `${description} on ${shortDate(date)}, ${date.slice(0, 4)}`;
    const month = monthName.format(new Date(date + "T00:00:00Z"));
    const list = [...dates].map((d, i) => i === 0 ? shortDate(d).slice(4) : Number(d.slice(8)));
    return `${description} on these ${cap(weekdayOf(date))}s in ${month} (${list.join(", ")})`;
  });
}

function lines(constraints: ExtractedConstraint[]) {
  const ordinary = constraints.filter((c) => !isMonthPattern(c.evidence)).sort(byDate).map((c) => {
    const when = !c.date ? "every day" : c.status === "needs_confirmation" && isRecurring(c.evidence)
      ? `on ${weekdayOf(c.date)}s` : `on ${shortDate(c.date)}`;
    return `${label[c.kind]}${hours(c)} ${when}`;
  });
  return [...new Set([...monthAvailabilityLines(constraints), ...ordinary])];
}

export function availabilityLines(constraints: ExtractedConstraint[], tentative: string[], needsReview: boolean): string[] {
  const active = lines(constraints.filter((c) => c.status === "apply"));
  const pending = lines(constraints.filter((c) => c.status === "needs_confirmation"));
  pending.push(...groupDates(tentative.map((date) => ({ date, description: "availability change" }))));
  const updates = active.slice(0, 4).map(cap);
  if (active.length > 4) updates.push(`${active.length - 4} more updates`);
  if (pending.length) updates.push(`Needs manager confirmation — ${pending.slice(0, 2).join(", ")}`);
  else if (needsReview) updates.push("Some updates still need manager confirmation.");
  return updates;
}
