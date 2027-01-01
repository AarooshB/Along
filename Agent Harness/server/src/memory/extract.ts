/**
 * Deterministic fact extraction for the consolidation job. Rules, not the model, decide what is
 * remembered, and every fact is grounded: it is either the speaker's own words or a rule-parsed
 * scheduling constraint from them (the same parser the schedule intake uses).
 */
import { createHash } from "node:crypto";
import type { Employee } from "../contracts";
import type { Release } from "../scheduling/intake/rules";
import { describeConstraint } from "../scheduling/intake/service";
import { isAvailabilityCorrection, isRecurring, MAX_NOTICE_DAYS, unclearPeriod, weekdayFromSend } from "../scheduling/intake/standing";
import type { ExtractedConstraint } from "../scheduling/intake/types";
import { addDays, weekdayOf, WEEKDAYS } from "../util/dates";
import { isPermissionRequest } from "../understanding/grounding";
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
  /** An explicit, unconditional self-statement of availability may correct a prior absence. */
  release?: boolean;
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

/** The tokenizer indexes "Tue" as written, whereas the ranker compares normalized weekdays. */
export function searchSpellings(term: string): string[] {
  return [term, ...Object.keys(DAY_ALIASES).filter((alias) => DAY_ALIASES[alias] === term)];
}

/** Lowercase content words, weekday names normalized ("sat", "saturdays" → "saturday"). */
export function keywords(text: string, keepSingleDigits = false): string[] {
  const out = new Set<string>();
  const normalized = text.toLowerCase().normalize("NFD").replace(/([a-z])\p{M}+/gu, "$1").replace(/’/g, "'");
  for (const raw of normalized.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'-]*/gu) ?? []) {
    let w = raw.replace(/['-]+$/, "").replace(/'s$/, "");
    if (Object.hasOwn(DAY_ALIASES, w)) w = DAY_ALIASES[w];
    if (/^(mon|tues|wednes|thurs|fri|satur|sun)days$/.test(w)) w = w.slice(0, -1);
    if (STOP.has(w) || (w.length < 3 && !/^\d{2}$/.test(w) && !/[^\x00-\x7F]/.test(w)
      && !(keepSingleDigits && /^\d$/.test(w)))) continue;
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
  releases: Release[];
  roster: Employee[];
  today: string;
}): Extraction {
  const { speaker, roster, today } = input;
  const text = input.text.replace(/[‘’]/g, "'");
  const quote = clip(input.text, 220);
  const facts: FactCandidate[] = [];
  // Questions, messages to relay and permission requests are searchable history, not statements.
  // In "tell Sam I am out Friday", Sam is the recipient and has not declared any absence.
  if (isQuestion(text) || isPermissionRequest(text) ||
      /^\s*(?:(?:along|hey|hi|please|pls)[\s,:]+)*(?:tell|ask|message|text|remind|notify|let)\s+\S+/i.test(text)) {
    return { facts, correction: false, correctionKeys: [] };
  }
  for (const c of input.constraints) {
    if (c.status === "rejected" || !c.employeeId || c.kind === "swap_or_cover" || unclearPeriod(c.evidence)) continue;
    const subject = roster.find((e) => e.id === c.employeeId);
    if (!subject) continue;
    const weekday = c.weekday ?? (c.date ? weekdayOf(c.date) : undefined);
    // "Saturday" means the coming one (remembered until it passes); "Saturdays"/"every Saturday" is standing.
    const recurring = isRecurring(c.evidence);
    const until = c.date ?? (weekday && !recurring ? weekdayFromSend(weekday, today, c.evidence) : validity(c.evidence, today).validUntil);
    if (c.kind === "prefers" || c.kind === "avoids") {
      // A preference is a soft request. It can never replace a hard absence on the same day.
      if (speaker?.id === c.employeeId) {
        facts.push({ ...personRecord(subject), kind: "preference", text: clip(c.evidence, 220), keys: keywords(c.evidence),
          ...(until ? { validUntil: until } : {}) });
      }
      continue;
    }
    // Keep an absence and its reason on the same fact. Otherwise “I'm out Friday” can
    // remain current as personal context even after the availability was corrected.
    const context = speaker?.id === c.employeeId && PERSONAL.test(text) ? ` — ${clip(input.text, 160)}` : "";
    facts.push({
      ...personRecord(subject),
      kind: "availability",
      text: `${describeConstraint(c)}${c.status === "needs_confirmation" ? " (not confirmed by a manager)" : ""}${context}`,
      keys: unique([...(c.date ? [c.date] : []), ...(weekday ? [weekday] : ["daily"])]),
      ...(until ? { validUntil: until } : {}),
    });
  }

  if (speaker && PREFERENCE.test(text) && !facts.some((f) => f.kind === "preference")) {
    facts.push({ ...personRecord(speaker), kind: "preference", text: quote, keys: keywords(text) });
  }
  if (speaker && PERSONAL.test(text) && !input.constraints.some((c) =>
    c.employeeId === speaker.id && (c.kind === "unavailable" || c.kind === "available_only"))) {
    facts.push({ ...personRecord(speaker), kind: "personal", text: quote, keys: keywords(text), ...validity(text, today) });
  }
  if (input.speakerIsManager && DECISION.test(text)) {
    facts.push({ ...DECISIONS, kind: "decision", text: `${speaker?.name ?? "A manager"}: ${quote}`, keys: keywords(text) });
  }
  if (OPERATIONS.test(text)) {
    facts.push({ ...OPS, kind: "operations", text: `${speaker?.name ?? "Someone"}: ${quote}`, keys: keywords(text) });
  }

  if (speaker && isAvailabilityCorrection(text)) {
    // Keep a clear positive statement even if the provider delivered it before the absence it
    // corrects. An older late arrival can then never make that absence current. Parse by clause
    // so "I can work Friday, but I can't do Saturday" retains both independent statements.
    for (const { evidence, days } of input.releases) {
      for (const day of days) {
        const date = day.date ?? (day.relativeDay ? addDays(today, day.relativeDay === "tomorrow" ? 1 : 0)
          : day.weekday && !isRecurring(evidence) ? weekdayFromSend(day.weekday, today, evidence) : undefined);
        if (date && (date < today || date > addDays(today, MAX_NOTICE_DAYS) || (day.weekday && weekdayOf(date) !== day.weekday))) continue;
        const weekday = day.weekday ?? (date && weekdayOf(date));
        if (!weekday) continue;
        facts.push({
          ...personRecord(speaker), kind: "availability", release: true, text: clip(evidence, 200),
          keys: date ? [date, weekday] : [weekday], ...(date ? { validUntil: date } : {}),
        });
      }
    }
  }

  const correction = isCorrection(text);
  return { facts, correction, correctionKeys: correction ? keywords(text) : [] };
}

/** "actually I can do Saturday", "never mind", "scratch that". */
export function isCorrection(text: string): boolean {
  return CORRECTION.test(text) || isAvailabilityCorrection(text);
}

export function isQuestion(text: string): boolean {
  return /\?\s*$/.test(text.trim()) ||
    /^\s*(?:(?:hey|hi|ok)\s+)?(?:@?along\b[\s,:;!.-]*)?(?:who|what|when|where|why|how|is|are|do|does|did|can|could|will|would)\b/i.test(text) && !/\bi can\b/i.test(text);
}

/** "this weekend", "today", "tomorrow", "this week": the fact expires after that. */
function validity(text: string, today: string): { validUntil?: string } {
  const t = text.toLowerCase();
  const dayIndex = WEEKDAYS.indexOf(weekdayOf(today));
  const sunday = addDays(today, 6 - dayIndex);
  if (/\b(?:today|tonight)\b/.test(t)) return { validUntil: today };
  if (/\btomorrow\b/.test(t)) return { validUntil: addDays(today, 1) };
  if (/\bthis (?:weekend|week)\b/.test(t)) return { validUntil: sunday };
  if (/\bnext week\b/.test(t)) return { validUntil: addDays(sunday, 7) };
  if (!isRecurring(t)) {
    const terms = keywords(t);
    const days = WEEKDAYS.filter((d) => terms.includes(d));
    if (days.length) return { validUntil: days.map((d) => weekdayFromSend(d, today, t)).sort().at(-1) };
  }
  return {};
}

function unique(xs: string[]): string[] {
  return [...new Set(xs)];
}

export function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= n ? one : `${one.slice(0, n - 1)}…`;
}
