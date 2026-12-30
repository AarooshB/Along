import type { Actor, ScheduleDraft, Ticket } from "../contracts";
import type { ToolRegistry } from "../harness/toolRegistry";
import { addDays, dateInTimezone, nextMonday } from "../util/dates";
import { shortDate } from "./classifyStaffText";
import type { PeopleMessenger } from "./messenger";
import type { StaffBookings } from "../bookings";

type Period = "day" | "week";
export function recapPeriod(text: string): Period | undefined {
  const request = text.toLowerCase().replace(/[’]/g, "'").trim().replace(/[.!?]+$/, "")
    .replace(/^(?:(?:please|can you|could you|give me|show me|a|quick|work)\s+)*/, "");
  const match = /^(?:(?:recap|summary|summari[sz]e)(?: (?:of|for))?(?: (?:work|what happened))?|what happened|catch me up(?: on)?) (today|this week)$/.exec(request);
  if (match) return match[1] === "today" ? "day" : "week";
  if (/^(?:my )?(?:weekly|daily|today's|this week's) (?:work )?(?:summary|recap)$/.test(request)) {
    return request.includes("week") ? "week" : "day";
  }
}

/** A staff DM snapshot of verified records. Don't summarize private transcripts, invent
 * a history of status changes or treat a saved shift draft as a published schedule. */
export async function staffRecap(opts: {
  actor: Actor; sessionId: string; now: Date; timezone: string; period: Period;
  registry: ToolRegistry; messenger: PeopleMessenger; bookings?: StaffBookings;
}): Promise<string> {
  const { actor, sessionId, now, timezone, period, registry, messenger, bookings } = opts;
  const today = dateInTimezone(now, timezone);
  const since = period === "day" ? today : addDays(nextMonday(today), -7);
  const recent = (iso: string) => {
    const date = new Date(iso);
    return date <= now && dateInTimezone(date, timezone) >= since;
  };
  const parts = [`Work recap · ${shortDate(since)}${today === since ? "" : " through " + shortDate(today)}`];
  const ctx = { actor, sessionId, now, source: "direct" as const };
  const allowed = (name: string) => registry.allowsWithoutApproval(name, actor, sessionId);
  if (allowed("list_tickets")) {
    const result = await registry.execute("list_tickets", { limit: 100 }, ctx);
    if (!result.ok) parts.push("I couldn’t check tasks.");
    else {
      const { tickets } = result.output as { tickets: Ticket[] };
      const changed = tickets.filter((t) => recent(t.updatedAt))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
      const done = changed.filter((t) => t.status === "done").length;
      parts.push(`Recent tasks · ${changed.length} added or updated, ${done} now done.`);
      for (const t of changed.slice(0, 4)) {
        const title = t.title.replace(/\s+/g, " ").slice(0, 90);
        const due = t.status !== "done" && t.dueDate ? ", due " + shortDate(t.dueDate) : "";
        parts.push(`• #${t.id} ${title} (${t.status.replace("_", " ")}${due})`);
      }
      if (tickets.length === 100 || actor.role !== "manager") parts.push("Based on visible records among the 100 newest tasks.");
    }
  }
  if (allowed("get_schedule")) {
    const result = await registry.execute("get_schedule", {}, ctx);
    if (!result.ok) {
      if (result.errorType !== "not_found") parts.push("I couldn’t check the latest schedule.");
    } else {
      const draft = result.output as ScheduleDraft;
      if (recent(draft.createdAt)) {
        const from = draft.result.weekStart;
        const to = draft.result.periodEnd;
        const span = from && to ? ` for ${shortDate(from)} to ${shortDate(to)}` : "";
        const state = draft.result.draftStatus === "complete" ? "ready for review" : "needs review for gaps";
        parts.push(`Latest shift draft #${draft.id}${span} is ${state}.`);
      }
    }
  }
  if (actor.employeeId && allowed("message_person")) {
    // Include only the participant's own threads, without disclosing the question or reason.
    const questions = messenger.requests.forPerson(actor.companyId, actor.employeeId);
    const waiting = questions.filter((r) => r.toEmployeeId === actor.employeeId && r.seenAt && !r.answeredAt).length;
    const sent = questions.filter((r) => r.fromEmployeeId === actor.employeeId && !r.answeredAt).length;
    if (waiting || sent) parts.push(`Open questions now · ${waiting} for you to answer, ${sent} waiting on others.`);
  }
  if (bookings && actor.role === "manager") {
    const pending = bookings.pendingCount(actor);
    if (pending) parts.push(`${pending} booking ${pending === 1 ? "request needs" : "requests need"} review. Text “pending bookings” for details.`);
  }
  if (parts.length === 1) parts.push("I found no updates I could verify for you.");
  return parts.join("\n");
}
