import type { Role, ServiceContext } from "../contracts";
import type { ToolContext } from "../harness/types";
import { ToolInputError } from "../harness/toolRegistry";

/** The ONLY way tools build a ServiceContext: companyId comes from the trusted actor. */
export function serviceCtx(ctx: ToolContext): ServiceContext {
  return {
    companyId: ctx.actor.companyId,
    actor: { userId: ctx.actor.userId, role: ctx.actor.role as Role, employeeId: ctx.actor.employeeId, ...(ctx.actor.level ? { level: ctx.actor.level } : {}) },
    requestId: ctx.turnId,
    idempotencyKey: ctx.idempotencyKey,
    signal: ctx.signal,
    traceHttp: ctx.traceHttp,
  };
}

// ── Grounding guards ──
// Small models sometimes invent content (a task title, a refund policy) that the
// user never said. For agent calls we require model-supplied free text to be
// traceable to what the user actually wrote. Direct calls (dashboard JSON) skip this.

const GENERIC_WORDS = new Set([
  "task", "tasks", "ticket", "tickets", "todo", "reminder", "remind", "item", "thing", "things",
  "something", "stuff", "create", "make", "new", "general", "please", "the", "and", "for", "with",
  "our", "are", "you", "your", "that", "this", "from", "have", "has", "all", "any", "can", "will",
  "must", "should", "may", "not", "per", "within", "into", "after", "before", "each", "every",
]);

/** Words compared by their first 5 letters so "napkin"/"napkins", "clean"/"cleaning" match. */
export function stems(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !GENERIC_WORDS.has(w))
      .map((w) => w.slice(0, 5)),
  );
}

export function userAuthoredText(ctx: ToolContext): string {
  const c = ctx.conversation;
  return c ? [...c.priorUserMessages, c.userMessage].join("\n") : "";
}

/**
 * Task titles: at least one meaningful word must appear in the user's current
 * message, or in the clarification question the agent just asked (so
 * "Who should fix the sink?" -> "Sam." still works).
 */
export function assertTitleGrounded(title: string, ctx: ToolContext): void {
  const convo = ctx.conversation;
  if (!convo) return;
  const sources = [convo.userMessage];
  if (convo.lastAssistantMessage?.trim().endsWith("?")) sources.push(convo.lastAssistantMessage);
  const said = stems(sources.join(" "));
  const titleStems = [...stems(title)];
  // Most of the title must be the user's own words: "add another task to explore" must not become
  // "Explore new tutoring options" (live 2026-12-13). One added word ("Call the Johnson *parents*") is fine.
  const grounded = titleStems.filter((s) => said.has(s)).length;
  if (titleStems.length > 0 && grounded > 0 && titleStems.length - grounded <= Math.max(1, Math.floor(titleStems.length / 3))) return;
  throw new ToolInputError(
    `The task title "${title}" is not based on anything the user said in this request. ` +
      `Do not guess. Ask the user what the task is and who should do it.`,
  );
}

/** Share of a value's meaningful words that the user actually wrote. */
export function groundedShare(value: string, userText: string): number {
  const v = [...stems(value)];
  if (v.length === 0) return 1;
  const said = stems(userText);
  return v.filter((s) => said.has(s)).length / v.length;
}

/** All "HH:MM" readings of times mentioned in free text ("9am", "5:30 pm", "17:00", "noon", "9 to 5"). */
export function timesMentioned(text: string): Set<string> {
  const out = new Set<string>();
  const add = (h: number, m: number) => {
    if (h >= 0 && h <= 24 && m >= 0 && m < 60) out.add(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
  };
  if (/\bnoon\b/i.test(text)) add(12, 0);
  if (/\bmidnight\b/i.test(text)) {
    add(0, 0);
    add(24, 0);
  }
  const re = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d/-])/gi;
  for (const m of text.matchAll(re)) {
    const h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    const suffix = m[3]?.toLowerCase().replace(/\./g, "");
    if (suffix === "am") add(h === 12 ? 0 : h, min);
    else if (suffix === "pm") add(h === 12 ? 12 : h + 12, min);
    else {
      add(h, min);
      if (h < 12) add(h + 12, min);
    }
  }
  return out;
}

const TZ_ALIASES: Record<string, RegExp> = {
  eastern: /\b(?:eastern|est|edt|et)\b/i,
  central: /\b(?:central|cst|cdt|ct)\b/i,
  mountain: /\b(?:mountain|mst|mdt|mt)\b/i,
  pacific: /\b(?:pacific|pst|pdt|pt)\b/i,
  alaska: /\b(?:alaska|akst|akdt)\b/i,
  "hawaii-aleutian": /\b(?:hawaii|hst|hast|hadt)\b/i,
};

export function timezoneMentioned(tz: string, text: string, now: Date): boolean {
  const lower = text.toLowerCase();
  const city = tz.split("/").pop()!.replace(/_/g, " ").toLowerCase();
  if (lower.includes(tz.toLowerCase()) || lower.includes(city)) return true;

  const zone = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longGeneric" })
    .formatToParts(now).find((part) => part.type === "timeZoneName")?.value;
  if (!zone) return false;
  if (lower.includes(zone.toLowerCase())) return true;
  if (zone === "GMT") return /\butc\b/i.test(text);

  const region = zone.match(/^(Eastern|Central|Mountain|Pacific|Alaska|Hawaii-Aleutian)(?: Standard| Daylight)? Time$/i)?.[1];
  return region !== undefined && TZ_ALIASES[region.toLowerCase()].test(text);
}

const DATE_WORDS =
  /\b(today|tonight|tomorrow|tmrw|yesterday|days?|weeks?|weekend|months?|eod|eow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|jan(uary)?|feb(ruary)?|march|apr(il)?|june?|july?|aug(ust)?|sep(t|tember)?|oct(ober)?|nov(ember)?|dec(ember)?|\d{1,2}(st|nd|rd|th)|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2})\b/i;

/**
 * Agent-only guard: a due date may only be set when the user mentioned some date
 * expression ("Friday", "tomorrow", "Nov 30", "the 28th"). Vague words like "soon"
 * or "ASAP" must not become an invented deadline.
 */
export function assertDueDateGrounded(dueDate: string | null | undefined, ctx: ToolContext): void {
  if (!dueDate || ctx.source !== "agent") return;
  if (!DATE_WORDS.test(userAuthoredText(ctx))) {
    throw new ToolInputError(
      `The user did not give a due date, so dueDate "${dueDate}" would be invented. ` +
        `Omit dueDate or ask the user when it is due.`,
    );
  }
}
