/**
 * Deterministic fact extraction for the consolidation job. Rules, not the model, decide what is
 * remembered, and every fact is grounded: it is either the speaker's own words or a rule-parsed
 * scheduling constraint from them (the same parser the schedule intake uses).
 */
import { createHash } from "node:crypto";
import type { Employee } from "../contracts";
import { describeConstraint } from "../scheduling/intake/service";
import type { ExtractedConstraint } from "../scheduling/intake/types";
import { addDays, weekdayOf, WEEKDAYS } from "../util/dates";
import { asksThroughAssistant } from "../understanding/grounding";
import type { FactKind, MemoryType } from "./types";

export interface FactCandidate {
  recordId: string;
  recordType: MemoryType;
  title: string;
  aliases: string[];
  subjectEmployeeId?: string;
  kind: FactKind;
  text: string;
  keys: string[];
  validUntil?: string;
}

export interface Extraction {
  facts: FactCandidate[];
  /** "actually…", "never mind…": the speaker is correcting something they said before. */
  correction: boolean;
  /** Keys of the correction (weekday, dates, topic words) used to find what it corrects. */
  correctionKeys: string[];
}

export const PHOTON_MANAGER_CHANNEL = "photon-manager";
export const MANAGER_PREFERENCE_RECORD_PREFIX = "photon-manager-preferences:";

export function managerPreferenceRecordId(userId: string): string {
  return MANAGER_PREFERENCE_RECORD_PREFIX + createHash("sha256").update(userId).digest("hex");
}

const REMEMBER_PREFERENCE = /^(?:(?:can|could|would) you )?(?:please )?(?:remember|keep in mind|make a note|note)[ ,:]+(?:that )?/i;
const CORRECT_PREFERENCE = /^actually[ ,:]+/i;
const PREFERENCE_STATEMENT = /^(?:to |(?:i|we)(?:['’]d rather| want to| would rather)? )?(prioritize|prefer|avoid) ([^.!?;\r\n]{1,160})$/i;
const ADDITIONAL_ACTION = /\b(?:and(?: then)?|then) (?:please )?(?:assign|cancel|close|create|delete|draft|generate|reschedule|send|update)\b/i;

/** An explicit preference request. The saved value omits the command to remember or correct it. */
export function extractManagerPreference(message: string): { kind: "remember" | "correct"; text: string; keys: string[] } | null {
  const sentence = message.trim().replace(/[ \t]+/g, " ");
  const correction = CORRECT_PREFERENCE.exec(sentence);
  const cue = correction ?? REMEMBER_PREFERENCE.exec(sentence);
  if (!cue) return null;
  if (sentence.endsWith("?") && !/^(?:can|could|would) you /i.test(sentence)) return null;
  let statement = sentence.slice(cue[0].length).replace(/[.!?]$/, "").trim();
  if (correction) statement = statement.replace(/ instead$/i, "");
  const match = PREFERENCE_STATEMENT.exec(statement);
  if (!match) return null;
  const subject = match[2].trim();
  if (ADDITIONAL_ACTION.test(subject)) return null;
  const keys = keywords(subject);
  if (!keys.length) return null;
  const verb = match[1].toLowerCase();
  return {
    kind: correction ? "correct" : "remember",
    text: `${verb[0].toUpperCase()}${verb.slice(1)} ${subject}`,
    keys,
  };
}

const PREFERENCE =
  /\b(i (?:really |much |kind of |kinda )?(?:prefer|like|love|hate|dislike|enjoy)|i(?:'d| would) (?:rather|prefer|like)|my fav(?:ou?rite)?|i(?:'m| am) allergic|i don'?t (?:like|eat|drink|mind))\b/i;
const PERSONAL =
  /\b(i(?:'m| am| will be|'ll be) (?:going to be |gonna be )?(?:out|away|sick|ill|traveling|travelling|on vacation|on holiday|visiting|moving|starting|back)|i have (?:an? |my )?(?:exams?|finals|class(?:es)?|appointment|doctor|dentist|surgery|wedding|game|practice)|my (?:exams?|finals|classes|kid|son|daughter|car|mom|dad|partner|wife|husband)|i(?:'m| am) (?:pregnant|a student|in school))\b/i;
const DECISION =
  /\b(from now on|going forward|starting (?:next|this|tomorrow|on|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|new (?:rule|policy|procedure)|we(?:'re| are| will be|'ll be) (?:closing|closed|opening|open)|please (?:always|never|make sure)|(?:don'?t forget|remember) to|everyone (?:needs|has|should|must))\b/i;
const OPERATIONS =
  /\b(?:is|are|was|were|went|keeps?) (?:broken|broke|leaking|down|out|jammed|not working|stuck|empty|dead)\b|\b(?:ran|run|running) out of\b|\bwe(?:'re| are) out of\b|\b(?:broken|leaking|leaky)\b|\b(?:is|are) (?:fixed|working again|back up|restocked|repaired)\b|\b(?:fixed|repaired|restocked|replaced) the\b/i;
const CORRECTION =
  /\b(actually|never ?mind|nvm|scratch that|ignore (?:that|my last|what i said)|disregard|correction|i was wrong|changed my mind|after all|turns out|i can (?:work|do|make|come in) (?:it|that|on)?)\b/i;

const STOP = new Set(
  ("the a an and or but so to of in on at for with from by is are was were be been am i im i'm you your we our they them " +
    "it its this that these those there here what when where who how can cant can't could would should will wont won't do " +
    "does did dont don't not no yes just really very also too please thanks thank hey hi ok okay along have has had get got " +
    "going gonna about some any all like actually never mind work shift today tomorrow week next")
    .split(" "),
);

const DAY_ALIASES: Record<string, string> = {
  mon: "monday", tue: "tuesday", tues: "tuesday", wed: "wednesday", thu: "thursday", thur: "thursday", thurs: "thursday",
  fri: "friday", sat: "saturday", sun: "sunday",
};

/** Lowercase content words, weekday names normalized ("sat", "saturdays" → "saturday"). */
export function keywords(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g) ?? []) {
    let w = raw.replace(/'s$/, "");
    if (DAY_ALIASES[w]) w = DAY_ALIASES[w];
    if (/^(mon|tues|wednes|thurs|fri|satur|sun)days$/.test(w)) w = w.slice(0, -1);
    if (STOP.has(w) || w.length < 3) continue;
    out.add(w);
  }
  for (const d of text.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []) out.add(d);
  return [...out];
}

export function personRecord(e: Employee) {
  const parts = e.name.split(/\s+/);
  return {
    recordId: `person-${e.id}`,
    recordType: "person" as const,
    title: `${e.name}${e.role ? ` (${e.role})` : ""}`,
    aliases: unique([e.name, ...parts, e.role ?? "", e.id].map((s) => s.toLowerCase()).filter(Boolean)),
    subjectEmployeeId: e.id,
  };
}

const DECISIONS = {
  recordId: "decisions",
  recordType: "decision" as const,
  title: "Team decisions and announcements",
  aliases: ["decision", "decisions", "policy", "rule", "rules", "announcement", "announcements", "procedure"],
};
const OPS = {
  recordId: "operations",
  recordType: "fact" as const,
  title: "Equipment and supplies",
  aliases: ["equipment", "supplies", "broken", "stock", "inventory", "repair", "maintenance"],
};

/**
 * Facts in one text. `constraints` are the scheduling rules' reading of it (classifyStaffText),
 * so remembered availability matches what the schedule intake will see.
 */
export function extractFacts(input: {
  text: string;
  speaker: Employee | undefined;
  speakerIsManager: boolean;
  constraints: ExtractedConstraint[];
  roster: Employee[];
  today: string;
}): Extraction {
  const { text, speaker, roster, today } = input;
  const quote = clip(text, 220);
  const facts: FactCandidate[] = [];
  // Questions ("Along, what did Sam say was broken?") ask about facts; they don't state any.
  const question = isQuestion(text);

  // "Ask the manager if I can take Friday off" says nothing yet about Friday: the answer does (channels/requests.ts).
  for (const c of asksThroughAssistant(text) ? [] : input.constraints) {
    if (c.status === "rejected" || !c.employeeId) continue;
    const subject = roster.find((e) => e.id === c.employeeId);
    if (!subject) continue;
    const weekday = c.weekday ?? (c.date ? weekdayOf(c.date) : undefined);
    // "Saturday" means the coming one (remembered until it passes); "Saturdays"/"every Saturday" is standing.
    const recurring = /\b(every|each|all)\s+\w+day|\b\w+days\b|\bweekends\b/i.test(c.evidence);
    const until = c.date ?? c.reason?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? (weekday && !recurring ? nextOn(weekday, today) : undefined);
    facts.push({
      ...personRecord(subject),
      kind: "availability",
      text: `${describeConstraint(c)}${c.status === "needs_confirmation" ? " (not confirmed by a manager)" : ""}`,
      keys: unique([...(c.date ? [c.date] : []), ...(weekday ? [weekday] : [])]),
      ...(until ? { validUntil: until } : {}),
    });
  }

  if (speaker && !question && PREFERENCE.test(text)) {
    facts.push({ ...personRecord(speaker), kind: "preference", text: quote, keys: keywords(text) });
  }
  if (speaker && !question && PERSONAL.test(text)) {
    facts.push({ ...personRecord(speaker), kind: "personal", text: quote, keys: keywords(text), ...validity(text, today) });
  }
  if (input.speakerIsManager && !question && DECISION.test(text)) {
    facts.push({ ...DECISIONS, kind: "decision", text: `${speaker?.name ?? "A manager"}: ${quote}`, keys: keywords(text) });
  }
  if (!question && OPERATIONS.test(text)) {
    facts.push({ ...OPS, kind: "operations", text: `${speaker?.name ?? "Someone"}: ${quote}`, keys: keywords(text) });
  }

  const correction = !question && isCorrection(text);
  return { facts, correction, correctionKeys: correction ? keywords(text) : [] };
}

/** "actually I can do Saturday", "never mind", "scratch that". */
export function isCorrection(text: string): boolean {
  return CORRECTION.test(text);
}

export function isQuestion(text: string): boolean {
  return /\?\s*$/.test(text.trim()) ||
    /^\s*(?:(?:hey|hi|ok)\s+)?(?:@?along\b[\s,:;!.-]*)?(?:who|what|when|where|why|how|is|are|do|does|did|can|could|will|would)\b/i.test(text) && !/\bi can\b/i.test(text);
}

/** The next date (today included) that falls on `weekday`. */
function nextOn(weekday: string, today: string): string {
  const delta = (WEEKDAYS.indexOf(weekday as (typeof WEEKDAYS)[number]) - WEEKDAYS.indexOf(weekdayOf(today)) + 7) % 7;
  return addDays(today, delta);
}

/** "this weekend", "today", "tomorrow", "this week": the fact expires after that. */
function validity(text: string, today: string): { validUntil?: string } {
  const t = text.toLowerCase();
  const dayIndex = WEEKDAYS.indexOf(weekdayOf(today));
  const sunday = addDays(today, 6 - dayIndex);
  if (/\btoday|tonight\b/.test(t)) return { validUntil: today };
  if (/\btomorrow\b/.test(t)) return { validUntil: addDays(today, 1) };
  if (/\bthis (?:weekend|week)\b/.test(t)) return { validUntil: sunday };
  if (/\bnext week\b/.test(t)) return { validUntil: addDays(sunday, 7) };
  return {};
}

function unique(xs: string[]): string[] {
  return [...new Set(xs)];
}

export function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= n ? one : `${one.slice(0, n - 1)}…`;
}
