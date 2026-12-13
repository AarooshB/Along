/**
 * How the assistant sounds over iMessage.
 *
 * Principles (docs/manager-conversation.md#voice):
 *   - Confirm implicitly: restate the key detail and move on ("Got it, “Pay students”
 *     is on your list for Wed"). No status codes, no ISO dates, no "Status: open".
 *   - Short, plain, friendly. Like a coworker texting, not a form letter.
 *   - Never a dead end: when something is missing, ask one short question or
 *     suggest the next thing to text.
 *
 * Everything here is deterministic. Variety comes from a seed (the task id),
 * so tests are stable and replies still don't repeat word for word.
 */
import type { Ticket } from "../contracts";
import { addDays, weekdayOf } from "../util/dates";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Wed 11/25" */
export function shortDate(date: string): string {
  const day = weekdayOf(date);
  return `${day.charAt(0).toUpperCase()}${day.slice(1, 3)} ${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

/** "today", "tomorrow", "Wed" (within a week) or "Wed Dec 3". */
export function relativeDay(date: string, today: string): string {
  if (date === today) return "today";
  if (date === addDays(today, 1)) return "tomorrow";
  const day = weekdayOf(date);
  const name = `${day.charAt(0).toUpperCase()}${day.slice(1, 3)}`;
  if (date > today && date <= addDays(today, 6)) return name;
  return `${name} ${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
}

/** "8am", "3:30pm", "noon", "midnight" */
export function clock(time: string): string {
  const [h, m] = time.split(":").map(Number);
  if (h === 12 && m === 0) return "noon";
  if ((h === 0 || h === 24) && m === 0) return "midnight";
  const suffix = h >= 12 && h < 24 ? "pm" : "am";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}${m ? `:${String(m).padStart(2, "0")}` : ""}${suffix}`;
}

/** "3–9pm", "9am–5pm" */
export function hours(start: string, end: string): string {
  const a = clock(start);
  const b = clock(end);
  const sameHalf = a.slice(-2) === b.slice(-2) && /[ap]m$/.test(a) && /[ap]m$/.test(b);
  return `${sameHalf ? a.slice(0, -2) : a}–${b}`;
}

/** "for tomorrow at 8am", "for Wed", "" */
export function due(ticket: Pick<Ticket, "dueDate" | "dueTime">, today: string): string {
  if (!ticket.dueDate) return ticket.dueTime ? ` for ${clock(ticket.dueTime)}` : "";
  return ` for ${relativeDay(ticket.dueDate, today)}${ticket.dueTime ? ` at ${clock(ticket.dueTime)}` : ""}`;
}

export function join(items: string[]): string {
  return items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

export function pick(seed: number, options: string[]): string {
  return options[Math.abs(seed) % options.length];
}

export interface TaskVoice { today: string; selfId?: string }

/** Implicit confirmation of a saved task change. */
export function taskSaved(
  tool: string,
  output: { ticket: Ticket; deduplicated?: boolean; previous?: Partial<Ticket> },
  { today, selfId }: TaskVoice,
): string {
  const { ticket, deduplicated, previous } = output;
  const title = `“${ticket.title}”`;
  const mine = !!selfId && ticket.assigneeEmployeeId === selfId;
  const owner = mine ? "your list" : `${firstName(ticket.assignee)}’s list`;
  if (deduplicated) return `${title} is already on ${owner} (#${ticket.id}).`;
  if (tool === "create_ticket") {
    const when = due(ticket, today);
    return mine
      ? pick(ticket.id, [
          `Got it, ${title} is on your list${when} (#${ticket.id}).`,
          `Added ${title} to your list${when} (#${ticket.id}).`,
          `Done. ${title} is on your list${when} (#${ticket.id}).`,
        ])
      : `Added ${title} for ${firstName(ticket.assignee)}${when} (#${ticket.id}).`;
  }
  if (previous?.status !== "done" && ticket.status === "done") {
    return pick(ticket.id, [`Nice, checked off ${title}.`, `Done, ${title} is off ${owner}.`, `Checked off ${title}. 👍`]);
  }
  if (previous?.status === "done" && ticket.status !== "done") return `Reopened ${title}${due(ticket, today)}.`;
  if (previous && (previous.dueDate !== ticket.dueDate || previous.dueTime !== ticket.dueTime)) {
    return ticket.dueDate || ticket.dueTime ? `Moved ${title} to${due(ticket, today).replace(/^ for/, "")}.` : `Cleared the due date on ${title}.`;
  }
  if (previous && previous.assignee !== ticket.assignee) {
    return mine ? `${title} is on your list now.` : `${title} is on ${firstName(ticket.assignee)}’s list now.`;
  }
  if (ticket.status === "in_progress") return `Marked ${title} as in progress.`;
  return `Updated ${title}.`;
}

/** One line of a task list. */
export function taskLine(ticket: Ticket, today: string, showOwner: string | undefined): string {
  const when = ticket.dueDate ? ` (${relativeDay(ticket.dueDate, today)}${ticket.dueTime ? ` ${clock(ticket.dueTime)}` : ""})` : "";
  const overdue = ticket.dueDate && ticket.dueDate < today && ticket.status !== "done" ? " ⚠️ overdue" : "";
  const status = ticket.status === "in_progress" ? " – in progress" : "";
  return `• ${ticket.title}${when}${showOwner ? ` – ${showOwner}` : ""}${status}${overdue} #${ticket.id}`;
}

export function firstName(name: string): string {
  return name.split(/\s+/)[0] ?? name;
}

// ── Final pass over every reply ──

const FILLER = [
  /\s*(?:Is there )?anything else (?:I can (?:help|assist) (?:you )?with|you(?:['’]d| would) like(?: me)? to (?:do|know))(?: today)?\??\s*$/i,
  // The whole closing sentence, so "If you'd like X, just let me know." doesn't leave "…just" behind.
  /(?:^|(?<=[.!?\n]))[^.!?\n]*\b(?:let me know|feel free to (?:ask|reach out|let me know))\b[^.!?\n]*[.!]?\s*$/i,
  /\s*How (?:else )?can I (?:help|assist)(?: you)?(?: today)?\?\s*$/i,
  /\s*I(?:['’]m| am) here to help[^.!?\n]*[.!]?\s*$/i,
  /(?:^|(?<=[.!?\n]))[^.!?\n]*\b(?:(?:I['’]m|I am) (?:happy|glad) to help|if you need (?:help with )?anything else)\b[^.!?\n]*[.!]?\s*$/i,
];
const SYSTEM_CHECK = /⚠️ System check: (\S+) did not complete \((?:\w+: )?(?:Invalid arguments for "[^"]+": )?([\s\S]*?)\)\. Nothing was saved by that action\./;
/** Any wording of “I can’t do that without your explicit request/confirmation”. */
export const REFUSAL = /\b(?:can(?:no|['’])?t|cannot|unable to|not able to|won['’]t|need (?:your|an?))\b[^.?!]{0,80}\b(?:without|until|before)\b[^.?!]{0,40}\b(?:request|confirmation|confirm|permission|approval|instruction|go-?ahead)s?\b|\b(?:explicit|direct) (?:request|confirmation|permission|approval|instruction)s?\b|\bneed (?:your |an? |explicit )?(?:permission|confirmation|approval|go-?ahead)\b/i;
/** Approval talk about emails, files or the company profile is not a task refusal (live 2026-12-13). */
const NOT_TASK_TOPIC = /\b(?:e-?mails?|drafts?|send(?:ing)?|documents?|pdf|files?|spreadsheets?|sheets?|profile|phone|address|website|polic(?:y|ies)|hours|pric(?:e|es|ing)|schedules?)\b/i;
/** What we say instead: a clear next step, never a loop. */
export const ASK_FOR_TASK = "What should the task say? Just text it, like “remind me to pay students Friday at 8am”.";

const OPENERS = /^(?:Certainly|Absolutely|Of course|Sure thing|Great question)[!,.]\s+/i;
// Receipts are written for logs: drop internal ids and revisions on the phone (live 2026-12-13).
const RECEIPTS: Array<[RegExp, string]> = [
  [/\s*\(file [0-9a-f-]{36}, revision \d+\)/gi, ""],
  [/\bSaved email draft [0-9a-f-]{36} to ([^\n]+?)\.?\n/gi, "Drafted this email to $1 (not sent yet):\n"],
  [/^Subject ([^\n]+)$/gm, "Subject: $1"],
  [/The mock mailbox accepted the send \(receipt [^)]+\)\. No email was delivered\./gi, "Sent ✅ (this is the practice mailbox, so nothing actually went out)."],
  [/\b(Created [^\n]+?) and verified it opens\./gi, "$1 ✅"],
  [/^Send this email draft to ([^\n]+?)\.$/gm, "Ready to send to $1:"],
  [/Waiting for your approval\. Reply APPROVE ([A-F\d]{32}) or CANCEL \1 within 15 minutes\./g,
    "Reply APPROVE to send it or CANCEL to drop it (good for 15 minutes). Code if you have several waiting: $1"],
];

/** Business receipts without ids; the rest of the text (approval codes, previews) stays exact. */
export function tidyReceipts(text: string): string {
  return RECEIPTS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

const ROBOTIC: Array<[RegExp, string]> = [
  [/\bWould you like me to proceed with [^?]*\?/gi, "Want me to go ahead?"],
  [/\bI(?:['’]m| am) sorry, but\s+/gi, ""],
  [/\bAs an AI(?: language model| assistant)?,?\s*/gi, ""],
  [/\bstaffing draft\b/gi, "schedule"],
];

/** Remove filler and robotic phrasing; keep the content. Code-rendered replies pass through unchanged in substance. */
export function humanize(reply: string): string {
  // Only a task refusal becomes the task prompt; approval talk about emails or profile edits is not about tasks.
  if (REFUSAL.test(reply) && !NOT_TASK_TOPIC.test(reply)) return ASK_FOR_TASK;
  const failed = SYSTEM_CHECK.exec(reply) ?? /^(.*?) did not complete\. (?:Invalid arguments for "[^"]+": )?([\s\S]+)$/i.exec(reply);
  if (failed) {
    // A write failed: the model's text around it is unverified, keep only a question it asked.
    const before = reply.slice(0, failed.index).trim();
    const reason = failed[2].replace(/\s*Ask the user[^.]*\.?\s*$/i, "").trim();
    reply = [`Heads up, that didn’t save. ${reason}`, ...(/\?$/.test(before) ? [before] : [])].join("\n");
  }
  let text = reply.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s+/gm, "").replace(/^\s*[-*]\s+/gm, "• ").trim();
  text = tidyReceipts(text);
  for (const [pattern, replacement] of ROBOTIC) text = text.replace(pattern, replacement);
  text = text.replace(OPENERS, "");
  for (let i = 0; i < 2; i++) for (const pattern of FILLER) text = text.replace(pattern, "");
  text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : reply.trim();
}

/** ISO dates and 24h ranges in solver/tool text become "Fri 11/27" and "3–9pm". */
export function friendlyTimes(text: string): string {
  return text
    .replace(/\b(\d{4}-\d{2}-\d{2})\s+through\s+(\d{4}-\d{2}-\d{2})\b/g, (_m, a, b) => `${shortDate(a)} to ${shortDate(b)}`)
    .replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (_m, d) => shortDate(d))
    .replace(/\b([01]\d|2[0-4]):([0-5]\d)\s*[–-]\s*([01]\d|2[0-4]):([0-5]\d)\b/g, (_m, h1, m1, h2, m2) => hours(`${h1}:${m1}`, `${h2}:${m2}`));
}
