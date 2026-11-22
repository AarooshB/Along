/**
 * Thread text → IntakeMessage[].
 *
 * Supported line shapes (one message per line; other lines continue the previous message):
 *   Name: text
 *   [11/20/26, 9:14 PM] Name: text        [2026-11-20 21:14] Name: text
 *   20/11/2026, 21:14 - Name: text
 *   Name (9:14 PM): text                   9:14 PM Name: text
 *   - Name: text                           > Name: text
 *
 * sentAt is the thread's own wall-clock time written as "YYYY-MM-DDTHH:MM:00" WITHOUT an offset
 * (no timezone conversion). validate reads the date part of such a value as the local date.
 */
import { INLINE_CHAT_CHARS } from "./limits";
import type { IntakeMessage, IntakeMessageInput } from "./types";

const NAME_WORD = String.raw`[\p{L}][\p{L}'’.\-]*`;
const NAME = String.raw`${NAME_WORD}(?:[ \t]+${NAME_WORD}){0,3}`;
const CLOCK = String.raw`\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?`;

const BRACKET_RE = new RegExp(String.raw`^\[([^\]]{3,40})\]\s*(${NAME})\s*:\s*(.*)$`, "iu");
const DASH_STAMP_RE = new RegExp(
  String.raw`^(\d{1,4}[/.\-]\d{1,2}[/.\-]\d{1,4},?\s+${CLOCK})\s+[-–]\s+(${NAME})\s*:\s*(.*)$`,
  "iu",
);
const PAREN_RE = new RegExp(String.raw`^(${NAME})\s*\((${CLOCK})\)\s*:\s*(.*)$`, "iu");
const TIME_PREFIX_RE = new RegExp(String.raw`^(${CLOCK})\s+(${NAME})\s*:\s*(.*)$`, "iu");
// A bare "Name:" needs whitespace (or nothing) after the colon, so URLs ("https://…") never match.
const PLAIN_RE = new RegExp(String.raw`^(${NAME})\s*:(?:\s+(.*)|\s*)$`, "u");

/** Labels that look like "Word:" but are not people. */
const NOT_SPEAKERS = new Set([
  "note", "notes", "re", "fw", "fwd", "ps", "p.s", "p.s.", "fyi", "update", "updates", "reminder", "subject",
  "time", "times", "date", "dates", "todo", "to do", "edit", "edited", "important", "also", "btw", "warning",
  "from", "to", "cc", "bcc", "sent", "location", "address", "when", "where", "why", "what", "who", "how",
  "attachment", "link", "url", "phone", "email", "tel", "http", "https", "www", "q", "a", "answer", "question",
  "ok", "okay", "shift", "shifts", "schedule", "hours", "hour", "today", "tomorrow", "tonight", "morning",
  "mornings", "afternoon", "evening", "evenings", "night", "week", "weekend", "next week", "this week",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri", "sat", "sun",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "heads up", "quick update", "quick note", "urgent", "changes", "change", "request", "requests",
  "availability", "time off", "manager", "staff", "team", "everyone", "all", "open", "close", "closed", "opening", "closing", "off", "out", "unavailable", "available", "status", "rule",
  "rules", "example", "result", "results", "total", "summary", "tip", "tips", "p", "pm", "am",
]);

interface LineStart {
  speaker: string;
  text: string;
  sentAt?: string;
}

function validSpeaker(raw: string): string | null {
  const name = raw.trim();
  if (!name || name.length > 40) return null;
  if (NOT_SPEAKERS.has(name.toLowerCase())) return null;
  return name;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** "9:14 PM" → [21, 14]; null when not a clock time. */
function parseClock(raw: string): [number, number] | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?$/i.exec(raw.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = m[3]?.toLowerCase();
  if (ap === "a" && h === 12) h = 0;
  else if (ap === "p" && h < 12) h += 12;
  if (h > 23 || min > 59) return null;
  return [h, min];
}

/** Parse "11/20/26, 9:14 PM", "2026-11-20 21:14", "20/11/2026, 21:14" → local "YYYY-MM-DDTHH:MM:00". */
export function parseStamp(raw: string): string | undefined {
  const m = /^\s*(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4}),?\s+(.+?)\s*$/.exec(raw);
  if (!m) return undefined;
  const clock = parseClock(m[4]);
  if (!clock) return undefined;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  let year: number;
  let month: number;
  let day: number;
  if (m[1].length === 4) [year, month, day] = [a, b, c];
  else {
    year = m[3].length === 4 ? c : 2000 + c;
    // US month/day unless the first number cannot be a month.
    [month, day] = a > 12 ? [b, a] : [a, b];
  }
  const date = `${year}-${pad(month)}-${pad(day)}`;
  const check = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== date) return undefined;
  return `${date}T${pad(clock[0])}:${pad(clock[1])}:00`;
}

/** Does this line start a new message? Returns its speaker/text/timestamp. */
export function parseLineStart(line: string): LineStart | null {
  const stripped = line.trim().replace(/^(?:[-–>*•]\s*)+/, "");
  let m = BRACKET_RE.exec(stripped);
  if (m) {
    const speaker = validSpeaker(m[2]);
    return speaker ? { speaker, text: m[3].trim(), sentAt: parseStamp(m[1]) } : null;
  }
  m = DASH_STAMP_RE.exec(stripped);
  if (m) {
    const speaker = validSpeaker(m[2]);
    return speaker ? { speaker, text: m[3].trim(), sentAt: parseStamp(m[1]) } : null;
  }
  m = PAREN_RE.exec(stripped);
  if (m) {
    const speaker = validSpeaker(m[1]);
    return speaker ? { speaker, text: m[3].trim() } : null;
  }
  m = TIME_PREFIX_RE.exec(stripped);
  if (m) {
    const speaker = validSpeaker(m[2]);
    return speaker ? { speaker, text: m[3].trim() } : null;
  }
  m = PLAIN_RE.exec(stripped);
  if (m) {
    const speaker = validSpeaker(m[1]);
    return speaker ? { speaker, text: (m[2] ?? "").trim() } : null;
  }
  return null;
}

export interface ParseThreadOptions {
  /** Extra filter on detected speakers (e.g. stricter for a manager's own message). */
  acceptSpeaker?: (speaker: string) => boolean;
}

export function parseThread(text: string, options: ParseThreadOptions = {}): IntakeMessage[] {
  const drafts: { speaker: string | null; lines: string[]; sentAt?: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = parseLineStart(line);
    const start = parsed && (!options.acceptSpeaker || options.acceptSpeaker(parsed.speaker)) ? parsed : null;
    if (start) {
      drafts.push({ speaker: start.speaker, lines: start.text ? [start.text] : [], sentAt: start.sentAt });
    } else if (drafts.length > 0) {
      drafts[drafts.length - 1].lines.push(line.trim());
    } else {
      drafts.push({ speaker: null, lines: [line.trim()] });
    }
  }
  const out: IntakeMessage[] = [];
  for (const d of drafts) {
    const body = d.lines.join("\n").trim();
    if (!body) continue;
    out.push({ index: out.length, speaker: d.speaker, ...(d.sentAt ? { sentAt: d.sentAt } : {}), text: body });
  }
  return out;
}

export function normalizeMessages(input: IntakeMessageInput[]): IntakeMessage[] {
  const out: IntakeMessage[] = [];
  for (const m of input) {
    const text = (m.text ?? "").trim();
    if (!text) continue;
    const speaker = (m.speaker ?? "").trim() || null;
    out.push({ index: out.length, speaker, ...(m.sentAt ? { sentAt: m.sentAt } : {}), text });
  }
  return out;
}

export function looksLikeThread(text: string): boolean {
  let firstSpeaker: string | undefined;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    const start = parseLineStart(line);
    if (!start) continue;
    const speaker = start.speaker.toLowerCase();
    firstSpeaker ??= speaker;
    if (++count >= 3 || speaker !== firstSpeaker) return true;
  }
  return false;
}

export function threadPreamble(text: string): string {
  const lines = text.split(/\r?\n/);
  const firstMessage = lines.findIndex((line) => parseLineStart(line) !== null);
  return firstMessage < 0 ? "" : lines.slice(0, firstMessage).join("\n").trim();
}

/** The routing model needs the manager's request. The tool reads the entire original thread. */
export function projectScheduleThread(text: string): string {
  if (text.length <= INLINE_CHAT_CHARS || !looksLikeThread(text)) return text;
  const preamble = threadPreamble(text).slice(0, INLINE_CHAT_CHARS / 2);
  return [preamble, "[Staff message thread. The full transcript is available through schedule_from_messages.]"]
    .filter(Boolean).join("\n\n");
}
