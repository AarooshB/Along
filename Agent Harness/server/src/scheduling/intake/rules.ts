/**
 * Deterministic rule extractor: IntakeMessage[] → RawCandidate[] (origin "rule").
 *
 * Each message is split into clauses (sentences, then "…, and Sam …" joins that start a new
 * subject). Every clause gets a subject (first person → "self", a named person, or a role), a kind,
 * zero or more days, and an optional time window. Rules never decide trust; validate does.
 */
import type { Weekday } from "../../contracts";
import { matchEmployee } from "../../local/localDirectory";
import { WEEKDAYS, addDays, fromMinutes, isValidDate, weekdayOf } from "../../util/dates";
import { MAX_INTAKE_CONSTRAINTS } from "./limits";
import { isMonthPattern, isMonthPrefix, localDateOf, MONTH_RE, MONTHS, monthScope, unclearPeriod, weekQualifier } from "./standing";
import type { ConstraintKind, IntakeContext, IntakeMessage, RawCandidate } from "./types";

// ───────────────────────────── Lexicon ─────────────────────────────

export const HEDGE_RE =
  /\b(?:might|maybe|probably|prob|possibly|perhaps|not\s+(?:\S+\s+)?(?:sure|certain)|unsure|uncertain|tbd|tba|idk|i think|i guess|i believe|if needed|if possible|if (?:that['’]?s|thats) ok(?:ay)?|hopefully|tentative(?:ly)?|potentially|pending|could be|may (?:be|not|need|have))\b/i;

/** Asking permission ("can I have Saturday off?", "is it ok if I'm off Saturday"). */
const ASK_RE =
  /^(?:(?:is|would|will)\s+(?:it|that|this)\s+(?:be\s+)?(?:ok(?:ay)?|alright|all right|fine|cool)\s+if|(?:can|could|may)\s+i\s+(?:please\s+)?(?:have|get|take|be|request)|any chance|mind if|would it be possible)\b/i;
/** ", can someone cover?" starts its own clause so the absence before it is read on its own. */
const COVER_REQUEST_RE =
  /^(?:(?:can|could|would|will)\s+(?:someone|anyone|somebody|anybody|you|u|ya)\b|(?:someone|anyone|somebody|anybody)\b)/i;
/** "Sat 7-12 works", "I can do 9-2", "available 10-4". */
const POSITIVE_WINDOW_RE = /\b(?:works?(?:\s+for\s+me)?|can do|could do|available|free|is good|is fine|fine by me)\b/i;
const NEGATION_RE = /n['’]t\b|\bnot\b|\bnever\b|\bcannot\b|\bunavailable\b/i;
/** "…, can't stay later" / "nothing after" / "that's it" turn a positive window into the only one. */
const LIMIT_TAIL_RE =
  /\b(?:can['’]?t|cannot|won['’]?t be able to)\s+(?:stay|work|go|do)\s+(?:any\s+)?(?:later|longer|past|after|earlier|before)\b|\bnothing\s+(?:after|later|before|earlier)\b|\bno\s+later\b|\bthat['’]?s\s+it\b|\bmax\b/i;
/** Hedges after "so / which means / we'll need" belong to that consequence, not the absence before it. */
const CONSEQUENCE_RE = /(?:,\s*|\s+)(?:so|which means|meaning|and we['’]ll|we['’]ll|we will|then we)\b/i;

/** Is the part of the sentence that holds `offset` hedged? */
export function sentenceHedged(sentence: string, offset: number): boolean {
  const m = CONSEQUENCE_RE.exec(sentence);
  if (!m) return HEDGE_RE.test(sentence);
  return HEDGE_RE.test(offset < m.index ? sentence.slice(0, m.index) : sentence.slice(m.index));
}

function isQuestionClause(clause: string): boolean {
  return /\?\s*$/.test(clause) || QUESTION_RE.test(clause) || ASK_RE.test(clause.replace(FILLER_RE, ""));
}

/** Yes/no questions without a "?" ("Sam are you off Saturday") are not statements. */
const QUESTION_RE = /(?:^|[,\s])(?:are|is|can|could|will|would|do|does|did|were|was)\s+(?:you|u|he|she|they|ya)\b/i;
/** Past tense or chit-chat uses of absence words ("I was off Saturday", "out of milk", "sick of closing"). */
const PAST_RE = /\b(?:was|were|had been|have been|['’]ve been)\b/i;
const FUTURE_RE = /\b(?:will|['’]ll|going to|gonna|next|this coming)\b/i;
const FED_UP_RE = /\b(?:sick|tired)\s+of\b/i;
const NON_PERSON_START_RE = /^(?:we|we['’]re|we are|it|it['’]s|this|that|they|they['’]re|the|our|there|there['’]s)\b/i;
/** "busy"/"sick" only count with a person attached ("I'm busy", "Sam is sick", "called in sick"). */
const WEAK_ABSENCE_RE = /\b(?:busy|sick|ill)\b/i;
const STRONG_WEAK_RE =
  /(?:\bi['’]m|\bi am|\bam|\bis|['’]s|\bare|\bbe|\bwill be|['’]ll be)\s+(?:\w+\s+)?(?:busy|sick|ill)\b|\bcalled in sick\b|\bout sick\b/i;
const BUSY_CHATTER_RE = /\b(?:busy|sick)\s+(?:day|week|night|shift|lol|haha)\b|\bso busy\b/i;
/** "nobody off fri unless approved", "anyone out Saturday" are policy/questions, not someone's absence. */
const NOBODY_RE =
  /\b(?:nobody|no one|noone|no-one|anyone|anybody|everyone|everybody|someone|somebody)\s+(?:is\s+|can\s+(?:be|take|have)\s+|gets?\s+|takes?\s+|should\s+be\s+)?(?:off|out|time off)\b/i;
/** "any shift except sunday", "anything but Sat", "free all week but not Sunday". */
const EXCEPT_RE = /\b(?:except(?:\s+for)?|anything but|any day but|any shift but|everything but|but not|other than|besides)\b/i;
const ANY_RE = /\b(?:any|anything|every|everything|all|whenever|free|available|can\s+(?:work|do))\b/i;
/** "same as Priya", "me too", "same here": a reply that copies someone else's constraint. */
export const SAME_AS_RE =
  /^\s*(?:(?:same|ditto)(?:\s+here|\s+for me)?(?:\s+as\s+([\p{L}][\p{L}'’\-]*))?|me too|me as well)\s*[!.]*\s*$/iu;
/** "actually I can't work Sunday instead" replaces the speaker's previous absence. */
const CORRECTION_RE = /\binstead\b|\bcorrection\b|\bi meant\b|\bmeant to say\b/i;

const NEG_SWAP_RE = /(?:\bcan['’]?t|\bcannot|\bwon['’]?t|\bnot able to|\bunable to|\bcouldn['’]?t)\s+(?:\w+\s+)?(?:cover|swap|trade|pick up|take)\b/i;
const SWAP_RE =
  /\b(?:cover(?:s|ed|ing)?|swap(?:s|ping)?|trade|trading|switch(?:ing)?\s+(?:shifts?|with))\b|\b(?:pick(?:ing)?\s+up|tak(?:e|ing))\s+(?:[\p{L}]+['’]s\s+|his\s+|her\s+|their\s+|your\s+|the\s+|a\s+|an\s+)?(?:[\p{L}]+\s+)?shifts?\b/iu;
/** A swap word alone ("Shift swap thread") is a topic, not an offer or request. */
const SWAP_INTENT_RE =
  /\b(?:can|could|will|would|['’]ll|happy to|able to|want to|wants to|need|needs|anyone|someone|anybody|somebody|offer(?:ing)?|willing|i['’]m|i am|let['’]?s|pick(?:ing)? up|tak(?:e|ing))\b/i;
const NEG_ABSENCE_RE = /(?:\bnot|n['’]t|\bno longer)\s+(?:be\s+|going to be\s+|gonna be\s+)?(?:out|off|away|busy|unavailable|sick)\b/i;
const AVOID_RE =
  /\b(?:rather not|prefer not|prefer to not|please no|no more|would(?:n['’]t| not) like|don['’]t want(?: to)?|do not want(?: to)?|hates?|not a fan of|dislikes?|avoid)\b/i;
const PREFER_SOFT_RE = /\b(?:prefer(?:s|red)?|rather|would like|['’]d like|would love|['’]d love|love|like)\b/i;
const PREFER_RE = /\b(?:prefer(?:s|red)?|rather|would like|['’]d like|would love|['’]d love|love|like|wants?|hoping for|hope (?:to|for))\b/i;
const ONLY_RE = /\bonly\b/i;
const CANT_RE =
  /(?:\bcan['’]?t|\bcannot|\bcan not|\bcouldn['’]?t|(?:\bnot|n['’]t|\bwont)\s+be able to|\bunable to|\bnot able to|\bwon['’]?t|\bwill not|\bdon['’]?t|\bdo not|\bdoesn['’]?t|\bdoes not)\s+(?:\w+\s+){0,2}?(?:work|do|make|come|be in|be there|be here|be around|go in|get there|get here|get in|arrive)\b/i;
const ABSENT_RE =
  /(?<!\b(?:drop|kick|log|sign|show|pay|turn|cut|take|took|start|kicks)\s)\boff\b|\b(?:unavailable|busy|sick|ill|away|vacation|pto|time off|out of town)\b|(?<!\b(?:figure|work|check|find|sort|look|hang|reach|print|try|freak|chill|help|ask|point|fill|watch|carry|lay|hand|sell|sold|work it|figured|worked|checked|sorted|going|go|goes|went|sent|send|sending|put|get|gets|come|comes|coming|roll|rolls|rolling|posted|post|print|printed)\s)\bout\b(?!\s+of\b(?!\s+town))/i;
const APPT_RE = /\b(?:dentist|doctor['’]?s?|doc|medical|appointment|appt)\b/i;
const LEAVE_RE = /\b(?:leav(?:e|ing)|be out|be gone|head(?:ing)? out|get off)\s+(?:at|by|around|early)\b/i;
const NEG_AVAIL_RE = /(?:\bnot|n['’]t|\bnever)\s+(?:be\s+)?(?:available|free|around)\b/i;
const OFF_RE = /\boff\b/i;
const POSITIVE_RE =
  /\b(?:can|could)\s+(?:actually\s+|still\s+|now\s+|totally\s+|def(?:initely)?\s+)?(?:work|do|make|come in|be there)\b|\b(?:free|available)\b/i;

const SCHEDULING_VOCAB_RE =
  /\b(?:shifts?|work(?:ing)?|off|out|cover|swap|trade|schedul\w*|availab\w*|unavailable|prefer\w*|free|busy|hours?|mornings?|afternoons?|evenings?|nights?|tonight|today|tomorrow|weekends?|sick|vacation|pto|leav(?:e|ing)|close|closing|open|opening|\d{1,2}\s*(?:am|pm|a\.m\.|p\.m\.)|\d{1,2}:\d{2}|noon)\b/i;

const FILLER_RE =
  /^(?:(?:hey|hi|hello|yo|thanks|thank you|thx|ty|ok|okay|so|also|and|but|plus|fyi|btw|heads up|just|sorry|guys|team|oh|um|uh|hmm|update|quick note|never ?mind|nvm|actually|yeah|yes|yep|no|nope|ugh|well|reminder|then|ps)\b[\s,!:.\-–—]*)+/i;

/** Capitalized words that are never a person's name in a clause. */
const STOPWORDS = new Set(
  (
    "i i'm i'd i'll i've me my mine myself we us our you your he she they them it its this that these those the a an " +
    "can can't cant cannot could couldn't would wouldn't will won't should shall may might must do does did don't doesn't " +
    "didn't is isn't are aren't am was were be been have has had having need needs needed want wants please also and but " +
    "so ok okay hey hi hello thanks thank thx sorry just yes no yeah yep nope not never only maybe probably possibly " +
    "perhaps hopefully tentatively actually nevermind nvm oh um uh hmm good great cool perfect noted got sure fine lol haha " +
    "what who when where why how which if then there here next last every each all any anyone someone everyone everybody " +
    "nobody somebody anybody team guys shift shifts week weekend weekends weekday weekdays today tomorrow tonight morning " +
    "mornings afternoon afternoons evening evenings night nights closing opening out off unavailable busy available free " +
    "sick prefer prefers rather would love like hate dentist doctor appointment vacation pto working going gonna leaving " +
    "heading running stuck feeling off fyi btw ps update reminder note mark put give keep schedule set make let let's " +
    "count after before until till from between by at on in for with of to swap trade cover covering pick take " +
    "monday tuesday wednesday thursday friday saturday sunday mondays tuesdays wednesdays thursdays fridays saturdays sundays " +
    "mon tue tues wed thu thur thurs fri sat sun january february march april may june july august september october " +
    "november december jan feb mar apr jun jul aug sep sept oct nov dec noon midnight new happy merry thanksgiving christmas " +
    "it's that's there's what's here's"
  ).split(" "),
);

/** Words that, right after an unknown capitalized word, show it is the subject ("Maya can't …"). */
const VERBISH = new Set(
  (
    "is isn't can can't cant cannot could couldn't won't will will't wont needs need has had have only prefers prefer " +
    "would wouldn't wants want said says asked might may should and & is's doesn't does did didn't was wasn't " +
    "has to called texted told hates loves likes requested requests out off isnt"
  ).split(" "),
);

const SUBJECT_VERBS_BEFORE = /\b(?:mark|put|have|give|keep|schedule|set|make|let|for)\s+$/i;

const WEEKDAY_WORDS: Record<Weekday, string> = {
  monday: "mondays|monday|mon",
  tuesday: "tuesdays|tuesday|tues|tue",
  wednesday: "wednesdays|wednesday|weds|wed",
  thursday: "thursdays|thursday|thurs|thur|thu",
  friday: "fridays|friday|fri",
  saturday: "saturdays|saturday|sat",
  sunday: "sundays|sunday|sun",
};
const ANY_WEEKDAY = Object.values(WEEKDAY_WORDS).join("|");
const SHIFT_WORD = new RegExp(String.raw`^(?:(?:on|any|every|each|all|the|my|it|in)\s+)*(?:${ANY_WEEKDAY}|weekends?|weekdays?|shifts?|mornings?|afternoons?|evenings?|nights?|before|after|from|until|between|\d{1,2})\b`, "i");
const PERSON_WORD = String.raw`(?!and\b)[\p{L}][\p{L}'’\-]*`;
const PERSON_REFERENCE = String.raw`${PERSON_WORD}(?:\s+${PERSON_WORD})?`;
const PEOPLE_REFERENCE = String.raw`${PERSON_REFERENCE}(?:\s+(?:and|&)\s+${PERSON_REFERENCE})*`;
const NO_SHIFTS = String.raw`give(?=\s+${PEOPLE_REFERENCE}\s+(?:(?:any|a)\s+)?shifts?\b)`;
const COMMAND_ABSENCE = String.raw`\b(?:(?:exclud(?:e|ing)|omit(?:ting)?|(?:don['’]t|do not|never)\s+(?:put|schedule|assign|${NO_SHIFTS}))\s+|(?:need|leave|keep|mark)\s+(?=${PEOPLE_REFERENCE}\s+off\b)|no\s+(?=${PEOPLE_REFERENCE}\s+(?:(?:on|this|next)\s+)*(?:${ANY_WEEKDAY}|today|tomorrow)\b))`;
export const managerAbsenceDirective = new RegExp(COMMAND_ABSENCE, "iu");
const LEAVE_OF_ABSENCE = String.raw`\bon\s+(?:(?:annual|medical|parental|personal|paid|unpaid|sick|bereavement)\s+)?leave\b`;
const NEGATED_STATUS = String.raw`(?:\bnot|n['’]t|\bno longer)\s+(?:be\s+)?`;
const managerLeaveRelease = new RegExp(`${NEGATED_STATUS}${LEAVE_OF_ABSENCE}`, "i");
export const managerAbsenceStatement = new RegExp(String.raw`(?<!${NEGATED_STATUS})${LEAVE_OF_ABSENCE}|(?:\bnot|n['’]t)\s+(?:working|coming in)\b`, "i");

function weekdayFromWord(word: string): Weekday | null {
  const w = word.toLowerCase();
  for (const day of WEEKDAYS) if (WEEKDAY_WORDS[day].split("|").includes(w)) return day;
  return null;
}

const qualifiedDay = new RegExp(String.raw`\b(this|next)\s+(weekend|week|${ANY_WEEKDAY})\b`, "gi");

/** Read only weeks the clause names explicitly. A specific weekday takes priority over a clause-wide qualifier. */
export function statedWeeks(text: string, day?: Weekday): Array<"this" | "next"> {
  const matches = [...text.matchAll(qualifiedDay)];
  const specific = day ? matches.filter(([, , word]) => weekdayFromWord(word) === day ||
    /^weekend$/i.test(word) && (day === "saturday" || day === "sunday")) : [];
  const scoped = specific.length ? specific : matches.filter(([, , word]) => /^week$/i.test(word));
  return [...new Set(scoped.map(([, week]) => week.toLowerCase() as "this" | "next"))];
}

// ───────────────────────────── Days ─────────────────────────────

export interface DaySpec {
  date?: string;
  weekday?: Weekday;
  relativeDay?: "today" | "tomorrow";
}

interface Hit {
  start: number;
  end: number;
  days: DaySpec[];
  isDate: boolean;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function inferYear(month: number, period: IntakeContext["period"]): number {
  const year = Number(period.weekStart.slice(0, 4));
  const startMonth = Number(period.weekStart.slice(5, 7));
  if (month < startMonth - 6) return year + 1;
  if (month > startMonth + 6) return year - 1;
  return year;
}

function ymd(year: number, month: number, day: number): string | null {
  const iso = `${year}-${pad(month)}-${pad(day)}`;
  return isValidDate(iso) ? iso : null;
}

/** "the 28th": the date in the period with that day of month, else the next one after weekStart. */
function dayOfMonth(day: number, period: IntakeContext["period"]): string | null {
  if (day < 1 || day > 31) return null;
  for (let d = period.weekStart, i = 0; i < 62; d = addDays(d, 1), i++) {
    if (Number(d.slice(8, 10)) === day) return d;
  }
  return null;
}

function expandWeekdays(from: Weekday, to: Weekday): Weekday[] {
  const out: Weekday[] = [];
  let i = WEEKDAYS.indexOf(from);
  for (let n = 0; n < 7; n++) {
    out.push(WEEKDAYS[i]);
    if (WEEKDAYS[i] === to) break;
    i = (i + 1) % 7;
  }
  return out;
}

type HitBuilder = (m: RegExpExecArray, period: IntakeContext["period"]) => DaySpec[];

function dateRange(from: string | null, to: string | null): DaySpec[] {
  if (!from || !to || to < from) return [];
  const out: DaySpec[] = [];
  for (let d = from; d <= to && out.length < 31; d = addDays(d, 1)) out.push({ date: d });
  return out;
}

function monthNumber(word: string): number {
  return MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1;
}

/** Fixed holidays (US): Thanksgiving = 4th Thursday of November, Black Friday the day after. */
function holiday(name: string, period: IntakeContext["period"]): string | null {
  const n = name.toLowerCase().replace(/['’]/g, "");
  if (n === "thanksgiving" || n === "black friday") {
    const year = inferYear(11, period);
    const first = `${year}-11-01`;
    const offset = (WEEKDAYS.indexOf("thursday") - WEEKDAYS.indexOf(weekdayOf(first)) + 7) % 7;
    const thanksgiving = addDays(first, offset + 21);
    return n === "thanksgiving" ? thanksgiving : addDays(thanksgiving, 1);
  }
  if (n === "christmas eve") return ymd(inferYear(12, period), 12, 24);
  if (/^(?:christmas|xmas)/.test(n)) return ymd(inferYear(12, period), 12, 25);
  if (n === "new years eve" || n === "nye") return ymd(inferYear(12, period), 12, 31);
  if (n.startsWith("new years")) return ymd(inferYear(1, period), 1, 1);
  return null;
}

const DAY_PATTERNS: { re: RegExp; isDate: boolean; build: HitBuilder }[] = [
  {
    re: /\b(\d{4}-\d{2}-\d{2})\s*(?:-|–|—|through|thru|to|until|till)\s*(\d{4}-\d{2}-\d{2})\b/gi,
    isDate: true,
    build: (m) => dateRange(isValidDate(m[1]) ? m[1] : null, isValidDate(m[2]) ? m[2] : null),
  },
  {
    re: /\b(thanksgiving|black friday|christmas eve|christmas(?: day)?|xmas|new year['’]?s eve|new year['’]?s(?: day)?|nye)\b/gi,
    isDate: true,
    build: (m, period) => {
      const d = holiday(m[1], period);
      return d ? [{ date: d }] : [];
    },
  },
  {
    re: new RegExp(
      String.raw`\b(${MONTH_RE})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?:-|–|—|through|thru|to|until|till)\s*(?:(${MONTH_RE})\.?\s+)?(\d{1,2})(?:st|nd|rd|th)?\b`,
      "gi",
    ),
    isDate: true,
    build: (m, period) => {
      const m1 = monthNumber(m[1]);
      const m2 = m[3] ? monthNumber(m[3]) : m1;
      return dateRange(ymd(inferYear(m1, period), m1, Number(m[2])), ymd(inferYear(m2, period), m2, Number(m[4])));
    },
  },
  {
    re: /(?<![\d/])\b(\d{1,2})\/(\d{1,2})\s*(?:-|–|—|through|thru|to|until|till)\s*(\d{1,2})\/(\d{1,2})\b(?![\d/])/g,
    isDate: true,
    build: (m, period) =>
      dateRange(
        ymd(inferYear(Number(m[1]), period), Number(m[1]), Number(m[2])),
        ymd(inferYear(Number(m[3]), period), Number(m[3]), Number(m[4])),
      ),
  },
  {
    re: /\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\s*(?:-|–|—|through|thru|to|until|till)\s*(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/gi,
    isDate: true,
    build: (m, period) => dateRange(dayOfMonth(Number(m[1]), period), dayOfMonth(Number(m[2]), period)),
  },
  {
    re: /\b(\d{4})-(\d{2})-(\d{2})\b/g,
    isDate: true,
    build: (m) => {
      const d = ymd(Number(m[1]), Number(m[2]), Number(m[3]));
      return d ? [{ date: d }] : [];
    },
  },
  {
    re: new RegExp(String.raw`\b(${MONTH_RE})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b`, "gi"),
    isDate: true,
    build: (m, period) => {
      const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
      const d = ymd(m[3] ? Number(m[3]) : inferYear(month, period), month, Number(m[2]));
      return d ? [{ date: d }] : [];
    },
  },
  {
    re: /(?<![\d/])\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b(?![\d/])/g,
    isDate: true,
    build: (m, period) => {
      const month = Number(m[1]);
      const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : inferYear(month, period);
      const d = ymd(year, month, Number(m[2]));
      return d ? [{ date: d }] : [];
    },
  },
  {
    re: /\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/gi,
    isDate: true,
    build: (m, period) => {
      const d = dayOfMonth(Number(m[1]), period);
      return d ? [{ date: d }] : [];
    },
  },
  {
    re: new RegExp(String.raw`(?<!['’])\b(${ANY_WEEKDAY})\.?\s*(?:-|–|—|through|thru|to|until|till)\s*(${ANY_WEEKDAY})\b`, "gi"),
    isDate: false,
    build: (m) => {
      const a = weekdayFromWord(m[1]);
      const b = weekdayFromWord(m[2]);
      return a && b ? expandWeekdays(a, b).map((weekday) => ({ weekday })) : [];
    },
  },
  {
    re: new RegExp(String.raw`(?<!['’])\b(${ANY_WEEKDAY})\b`, "gi"),
    isDate: false,
    build: (m) => {
      const w = weekdayFromWord(m[1]);
      return w ? [{ weekday: w }] : [];
    },
  },
  {
    re: /\bweekends?\b/gi,
    isDate: false,
    build: () => [{ weekday: "saturday" }, { weekday: "sunday" }],
  },
  {
    re: /\bweekdays?\b/gi,
    isDate: false,
    build: () => WEEKDAYS.slice(0, 5).map((weekday) => ({ weekday })),
  },
  {
    re: /\b(today|tonight|tomorrow|tomorow|tmrw|tmr)\b/gi,
    isDate: false,
    build: (m) => [{ relativeDay: /^to(day|night)$/i.test(m[1]) ? "today" : "tomorrow" }],
  },
];

/** All day mentions in a clause, in order, plus the spans of explicit dates (masked before reading times). */
export function extractDays(clause: string, period: IntakeContext["period"], monthAnchor = period.weekStart): { days: DaySpec[]; dateSpans: [number, number][] } {
  const hits: Hit[] = [];
  const overlaps = (s: number, e: number) => hits.some((h) => s < h.end && e > h.start);
  for (const p of DAY_PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of clause.matchAll(p.re)) {
      const s = m.index ?? 0;
      const e = s + m[0].length;
      if (overlaps(s, e)) continue;
      const days = p.build(m as RegExpExecArray, period);
      if (days.length) hits.push({ start: s, end: e, days, isDate: p.isDate });
    }
  }
  hits.sort((a, b) => a.start - b.start);
  const scope = monthScope(clause);
  if (scope) {
    const weekdays = new Set(hits.flatMap((hit) => hit.days.map((day) => day.weekday)));
    if (scope === "unclear" || !weekdays.size || weekdays.has(undefined)) return { days: [], dateSpans: [] };
    // The first named month on or after sending, never the draft's month or the next anniversary.
    const year = scope.year ?? Number(monthAnchor.slice(0, 4)) + Number(scope.month < Number(monthAnchor.slice(5, 7)));
    const prefix = `${year}-${pad(scope.month)}-`;
    const days: DaySpec[] = [];
    for (let date = prefix + "01"; date.startsWith(prefix); date = addDays(date, 1)) {
      if (date >= monthAnchor && weekdays.has(weekdayOf(date))) days.push({ date });
    }
    return { days, dateSpans: [[scope.start, scope.end]] };
  }
  // "Saturday the 28th" / "Sat, Nov 28": the explicit date wins, the weekday is kept for a mismatch check.
  const merged: Hit[] = [];
  for (const h of hits) {
    const prev = merged[merged.length - 1];
    const gap = prev ? clause.slice(prev.end, h.start) : "";
    if (prev && h.isDate && !prev.isDate && prev.days.length === 1 && prev.days[0].weekday && /^[\s,.]*$/.test(gap)) {
      merged[merged.length - 1] = { ...h, start: prev.start, days: h.days.map((d) => ({ ...d, weekday: prev.days[0].weekday })) };
    } else merged.push(h);
  }
  return {
    days: merged.flatMap((h) => h.days),
    dateSpans: hits.filter((h) => h.isDate).map((h) => [h.start, h.end]),
  };
}

// ───────────────────────────── Times ─────────────────────────────

const T = String.raw`(noon|midnight|\d{1,2}(?::\d{2})?(?:\s*(?:a\.?m\.?|p\.?m\.?))?)`;
const B = String.raw`(?<![\d:/.])`;
const A = String.raw`(?![\d:/])(?!\s*(?:days?|hours?|hrs?|times|weeks?|people|ppl|of)\b)`;
const RANGE_RE = new RegExp(String.raw`${B}${T}\s*(?:-|–|—|to|until|till|til)\s*${T}${A}`, "i");
const BETWEEN_RE = new RegExp(String.raw`\bbetween\s+${B}${T}\s+and\s+${T}${A}`, "i");
const LEAVE_AT_RE = new RegExp(
  String.raw`\b(?:leav(?:e|ing)|be out|be gone|head(?:ing)? out|get off)\s+(?:at|by|around)\s+${B}${T}${A}`,
  "i",
);
const START_RE = new RegExp(String.raw`\b(?:after|from|starting(?:\s+at)?|start(?:ing)?\s+at|past|later than)\s+${B}${T}${A}`, "i");
const END_RE = new RegExp(String.raw`(?:\b(?:until|till|til|before|by|up to|no later than)|['’]til)\s+${B}${T}${A}`, "i");

interface RawTime {
  minutes: number; // as written on a 12h clock (no suffix applied) unless 24h
  suffix?: "am" | "pm";
  word?: "noon" | "midnight";
}

function readTime(tok: string): RawTime | null {
  const t = tok.trim().toLowerCase();
  if (t === "noon") return { minutes: 12 * 60, word: "noon" };
  if (t === "midnight") return { minutes: 0, word: "midnight" };
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(a|p)?/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (h > 24 || min > 59) return null;
  return { minutes: h * 60 + min, suffix: m[3] === "a" ? "am" : m[3] === "p" ? "pm" : undefined };
}

function withSuffix(t: RawTime, suffix: "am" | "pm"): number {
  const h = Math.floor(t.minutes / 60) % 12;
  return (suffix === "pm" ? h + 12 : h) * 60 + (t.minutes % 60);
}

/** Bare hours: 1–6 → pm, 7–11 → am, 12 → noon, 0 / 13+ → 24h clock. */
function infer(t: RawTime, role: "start" | "end"): number {
  if (t.word === "midnight") return role === "end" ? 24 * 60 : 0;
  if (t.word === "noon") return 12 * 60;
  if (t.suffix) return withSuffix(t, t.suffix);
  const h = Math.floor(t.minutes / 60);
  if (h >= 1 && h <= 6) return t.minutes + 12 * 60;
  return t.minutes;
}

function rangeTimes(a: RawTime, b: RawTime): [number, number] {
  let start: number;
  if (!a.suffix && !a.word && b.suffix) {
    const sameSide = withSuffix(a, b.suffix);
    start = sameSide < infer(b, "end") ? sameSide : infer(a, "start");
  } else start = infer(a, "start");
  let end = infer(b, "end");
  if (!b.suffix && !b.word && end <= start && end < 12 * 60) end += 12 * 60;
  return [start, end];
}

const fmt = (min: number) => (min >= 24 * 60 ? "24:00" : fromMinutes(min));

export interface TimeWindow {
  start?: string;
  end?: string;
}

/** Leave an unqualified 12-hour window for the manager to clarify before drafting. */
export function hasAmbiguousWindow(text: string, period: IntakeContext["period"]): boolean {
  const timeText = maskSpans(text, extractDays(text, period).dateSpans);
  const unqualified = (token: string) => {
    const time = readTime(token);
    return time && !time.suffix && !time.word && time.minutes >= 60 && time.minutes < 13 * 60 &&
      !/^\d{2}:\d{2}$/.test(token.trim());
  };
  const range = BETWEEN_RE.exec(timeText) ?? RANGE_RE.exec(timeText);
  if (range) return Boolean(unqualified(range[1]) && unqualified(range[2]));
  const boundary = LEAVE_AT_RE.exec(timeText) ?? START_RE.exec(timeText) ?? END_RE.exec(timeText);
  return Boolean(boundary && unqualified(boundary[1]));
}

/** Read a time window from a clause whose explicit dates are already masked. */
export function extractWindow(text: string): TimeWindow {
  const win: TimeWindow = {};
  const range = BETWEEN_RE.exec(text) ?? RANGE_RE.exec(text);
  if (range) {
    const a = readTime(range[1]);
    const b = readTime(range[2]);
    if (a && b) {
      const [s, e] = rangeTimes(a, b);
      return { start: fmt(s), end: fmt(e) };
    }
  }
  const leave = LEAVE_AT_RE.exec(text);
  const start = leave ?? START_RE.exec(text);
  const startT = start ? readTime(start[1]) : null;
  if (startT) win.start = fmt(infer(startT, "start"));
  // "have to leave by 7pm": that "by" is the start of the absence, not an end.
  const end = END_RE.exec(leave ? text.slice(0, leave.index) + " ".repeat(leave[0].length) + text.slice(leave.index + leave[0].length) : text);
  const endT = end ? readTime(end[1]) : null;
  if (endT) win.end = fmt(infer(endT, "end"));

  // Fixed period words fill a side the text did not state explicitly.
  const morning = /\bmornings?\b/i.test(text);
  const afternoon = /\bafternoons?\b/i.test(text);
  // "noon-close" / "open-2": close/open are unknown boundaries; only the stated side is kept.
  const toClose = new RegExp(String.raw`${B}${T}\s*(?:-|–|—|to|until|till|til)\s*(?:close|closing)\b`, "i").exec(text);
  const fromOpen = new RegExp(String.raw`\b(?:open|opening)\s*(?:-|–|—|to|until|till|til)\s*${T}${A}`, "i").exec(text);
  if (toClose || fromOpen) {
    const s = toClose ? readTime(toClose[1]) : null;
    const e = fromOpen ? readTime(fromOpen[1]) : null;
    return { ...(s ? { start: fmt(infer(s, "start")) } : {}), ...(e ? { end: fmt(infer(e, "end")) } : {}) };
  }
  const evening = /\b(?:evenings?|nights?|tonight|closing|closes?|closers?)\b/i.test(
    text.replace(/(?:-|–|—|\bto|\buntil|\btill|\btil)\s*(?:close|closing)\b/gi, " "),
  );
  if (Number(morning) + Number(afternoon) + Number(evening) === 1) {
    if (morning && !win.end) win.end = "12:00";
    if (afternoon && !win.start) win.start = "12:00";
    if (evening && !win.start) win.start = "17:00";
  }
  return win;
}

// ───────────────────────────── Clauses & subjects ─────────────────────────────

interface Span {
  start: number;
  end: number;
}

/** Sentence spans (split on newlines, ";" and sentence-final punctuation, but not inside "a.m."). */
function sentenceSpans(text: string): Span[] {
  const spans: Span[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    let cut = -1;
    if (ch === "\n" || ch === ";") cut = i;
    else if (/[.!?]/.test(ch)) {
      const next = text[i + 1];
      const amPm = /[ap]\.m$/i.test(text.slice(Math.max(0, i - 3), i)) || /\b[ap]$/i.test(text.slice(Math.max(0, i - 2), i));
      const month = /\b(?:jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)$/i.test(text.slice(Math.max(0, i - 5), i)) &&
        /^\s+\d/.test(text.slice(i + 1));
      if ((next === undefined || /\s/.test(next)) && !(ch === "." && (amPm || month))) cut = i + 1;
    }
    if (cut >= 0) {
      spans.push({ start: from, end: cut });
      from = ch === "\n" || ch === ";" ? i + 1 : cut;
    }
  }
  spans.push({ start: from, end: text.length });
  return spans;
}

function trimSpan(text: string, s: Span): Span | null {
  let { start, end } = s;
  while (start < end && /[\s,\-–—]/.test(text[start])) start++;
  while (end > start && /[\s,\-–—]/.test(text[end - 1])) end--;
  return end > start ? { start, end } : null;
}

const CONJUNCTION_RE = /\s*,\s*(?:(?:and|but|plus|also|while|though|so)\s+)?|\s+(?:and|but|plus|also|while|though|so|&)\s+|\s+[-–—]\s+/gi;

class SubjectReader {
  private readonly rosterTokens: Set<string>;

  constructor(private readonly ctx: IntakeContext) {
    this.rosterTokens = new Set(
      ctx.roster.flatMap((e) => [e.name.toLowerCase(), ...e.name.toLowerCase().split(/\s+/)]),
    );
  }

  private isRosterWord(w: string): boolean {
    return this.rosterTokens.has(w.toLowerCase());
  }

  endsWithSubject(clause: string): boolean {
    const last = /[\p{L}][\p{L}'’\-]*\s*$/u.exec(clause)?.[0].trim();
    return !!last && this.nameWord(last, "is", true);
  }

  private static bare(word: string): string {
    return word.replace(/['’]s$/i, "");
  }

  private static capitalized(word: string): boolean {
    return /^[A-Z][\p{Ll}'’\-]*(?:[A-Z][\p{Ll}]+)?$/u.test(word);
  }

  private nameWord(word: string, next: string | undefined, atStart: boolean): boolean {
    const bare = SubjectReader.bare(word);
    if (!bare || STOPWORDS.has(bare.toLowerCase())) return false;
    if (this.isRosterWord(bare)) return true;
    if (!SubjectReader.capitalized(bare)) return false;
    if (!atStart) return true;
    // An unknown capitalized word at the start is only a name when a verb follows ("Maya can't …").
    if (word !== bare) return true;
    return next !== undefined && VERBISH.has(next.toLowerCase().replace(/[,.!?]$/, ""));
  }

  /** Subject at the very start of a clause: ["self"], names, a role word, or null. Returns consumed length too. */
  /**
   * Length of an address at the start ("hey dana", "@Rosa", "fyi rosa i'm …"): a name after a greeting, or a
   * name followed straight by a first-person clause, is who is being spoken to, not the subject.
   */
  addressLength(clause: string): number {
    const filler = FILLER_RE.exec(clause)?.[0] ?? "";
    let rest = clause.slice(filler.length);
    const at = rest.startsWith("@");
    if (at) rest = rest.slice(1);
    const m = /^([\p{L}][\p{L}'’\-]*)(?:\s+([\p{L}][\p{L}'’\-]*))?/u.exec(rest);
    if (!m || /['’]s$/i.test(m[1]) || STOPWORDS.has(m[1].toLowerCase())) return 0;
    if (!this.isRosterWord(m[1]) && !SubjectReader.capitalized(m[1]) && !at) return 0;
    let nameLen = m[1].length;
    if (m[2] && this.isRosterWord(m[2]) && !STOPWORDS.has(m[2].toLowerCase())) nameLen = m[0].length;
    const after = rest.slice(nameLen);
    const firstPerson = /^\s*[,:!]?\s*(?:i|i['’](?:m|ll|d|ve)|im|me|my)\b/i.test(after);
    const greeting = at || /\b(?:hey|hi|hello|yo|thanks|thank you|thx|ty)\b[\s,!:.\-–—]*$/i.test(filler);
    const nextWord = /^\s*([\p{L}'’&]+)/u.exec(after)?.[1].toLowerCase();
    const subjectVerb = nextWord !== undefined && VERBISH.has(nextWord);
    if (!firstPerson && !(greeting && !subjectVerb)) return 0;
    const gap = /^\s*[,:!]?\s*/.exec(after)?.[0].length ?? 0;
    return filler.length + (at ? 1 : 0) + nameLen + gap;
  }

  leading(clause: string): { refs: string[]; consumed: number } | null {
    const address = this.addressLength(clause);
    if (address > 0) {
      const inner = this.leading(clause.slice(address));
      return inner ? { refs: inner.refs, consumed: address + inner.consumed } : null;
    }
    const filler = FILLER_RE.exec(clause)?.[0].length ?? 0;
    const rest = clause.slice(filler);
    const self = /^(?:i(?:['’](?:m|ll|d|ve))?|me|my|myself)\b/i.exec(rest);
    if (self) {
      // "me and Lena can't …"
      const plus = /^\s+(?:and|&)\s+([\p{L}][\p{L}'’\-]*)/u.exec(rest.slice(self[0].length));
      if (plus && this.nameWord(plus[1], undefined, false)) {
        return { refs: ["self", SubjectReader.bare(plus[1])], consumed: filler + self[0].length + plus[0].length };
      }
      return { refs: ["self"], consumed: filler + self[0].length };
    }

    const role = /^(?:the|all|our|all the)\s+([a-z]+)(?:\s+([a-z]+))?/i.exec(rest);
    if (role) {
      for (const cand of [role[2] ? `${role[1]} ${role[2]}` : null, role[1]]) {
        if (cand && matchEmployee(this.ctx.roster, cand).status === "role") {
          return { refs: [cand], consumed: filler + role[0].length };
        }
      }
    }

    const words = [...rest.matchAll(/[\p{L}][\p{L}'’\-]*|&|,/gu)];
    const refs: string[] = [];
    let i = 0;
    let consumed = 0;
    while (i < words.length) {
      const w = words[i][0];
      if (!this.nameWord(w, words[i + 1]?.[0], refs.length === 0 && i === 0)) break;
      let name = SubjectReader.bare(w);
      let last = words[i];
      // Optional surname: "Sam Lee", "Maya C".
      const n = words[i + 1];
      if (n && w === name && this.nameWord(n[0], words[i + 2]?.[0], false) && /^\s+$/.test(rest.slice(last.index! + w.length, n.index))) {
        if (SubjectReader.capitalized(n[0]) || this.isRosterWord(SubjectReader.bare(n[0]))) {
          name = `${name} ${SubjectReader.bare(n[0])}`;
          last = n;
          i++;
        }
      }
      refs.push(name);
      consumed = last.index! + last[0].length;
      i++;
      // "Theo and Sam …" / "Lena and I …"
      if (words[i] && /^(?:and|&)$/i.test(words[i][0]) && words[i + 1]) {
        if (/^(?:i|me|myself)$/i.test(words[i + 1][0])) {
          refs.push("self");
          consumed = words[i + 1].index! + words[i + 1][0].length;
          i += 2;
          break;
        }
        if (this.nameWord(words[i + 1][0], words[i + 2]?.[0], false)) {
          i++;
          continue;
        }
      }
      break;
    }
    if (refs.length === 0) return null;
    // Vocative: "Jordan, can I have Saturday off?" → the subject is whatever follows.
    if (rest[consumed] === "," && refs.length === 1) {
      const after = this.leading(rest.slice(consumed + 1));
      if (after) return { refs: after.refs, consumed: filler + consumed + 1 + after.consumed };
    }
    return { refs, consumed: filler + consumed };
  }

  /** Subject anywhere in the clause: the earliest of a first-person pronoun or a name. */
  anywhere(full: string): string[] | null {
    const directive = this.ctx.mode === "manager_request" ? managerAbsenceDirective.exec(full) : null;
    if (directive) {
      const rest = full.slice(directive.index + directive[0].length);
      const declared = this.leading(rest);
      if (declared) return declared.refs;
      // Preserve an unknown reference so roster validation can ask about it.
      const candidate = /^[\p{L}][\p{L}'’\-]*/u.exec(rest)?.[0];
      if (candidate && !STOPWORDS.has(candidate.toLowerCase())) return [candidate];
    }
    const lead = this.leading(full);
    if (lead) return lead.refs;
    const clause = full.slice(this.addressLength(full));
    const pronoun = /\bI\b|\b(?:me|my|myself)\b/i.exec(clause.replace(/\bi\b(?![’'])/g, "I"));
    const pronounAt = pronoun ? pronoun.index : Infinity;
    for (const m of clause.matchAll(/[\p{L}][\p{L}'’\-]*/gu)) {
      if ((m.index ?? 0) >= pronounAt) break;
      const bare = SubjectReader.bare(m[0]);
      if (STOPWORDS.has(bare.toLowerCase())) continue;
      const before = clause.slice(0, m.index);
      if (this.isRosterWord(bare) || (SubjectReader.capitalized(bare) && (m.index ?? 0) > 0 && SUBJECT_VERBS_BEFORE.test(before))) {
        return this.leading(clause.slice(m.index))?.refs ?? [bare];
      }
    }
    return pronoun ? ["self"] : null;
  }
}

/** Sentences of a message (exported so validate can check hedges around a quoted piece). */
export function sentencesOf(text: string): string[] {
  return sentenceSpans(text)
    .map((sp) => trimSpan(text, sp))
    .filter((sp): sp is Span => sp !== null)
    .map((sp) => text.slice(sp.start, sp.end));
}

interface ClauseSpan extends Span {
  sentence: Span;
}

function clauseSpans(text: string, subjects: SubjectReader): ClauseSpan[] {
  const out: ClauseSpan[] = [];
  for (const sentence of sentenceSpans(text)) {
    const s = trimSpan(text, sentence);
    if (!s) continue;
    const push = (sp: Span) => {
      const t = trimSpan(text, sp);
      if (t) out.push({ ...t, sentence: s });
    };
    const body = text.slice(s.start, s.end);
    let from = 0;
    CONJUNCTION_RE.lastIndex = 0;
    for (const m of body.matchAll(CONJUNCTION_RE)) {
      const at = m.index ?? 0;
      const right = body.slice(at + m[0].length);
      const left = body.slice(from, at);
      const leftSubject = subjects.leading(left);
      const leftHasContent = /\w/.test(left.slice(leftSubject?.consumed ?? 0));
      const coverRequest = COVER_REQUEST_RE.test(right) && SWAP_RE.test(right);
      const nextSubject = subjects.leading(right);
      const sharedPredicate = nextSubject && /\band\b|&/i.test(m[0]) && !classify(left) && subjects.endsWithSubject(left);
      if (leftHasContent && !sharedPredicate && !isMonthPrefix(left) && (nextSubject || coverRequest)) {
        push({ start: s.start + from, end: s.start + at });
        from = at + m[0].length;
      }
    }
    push({ start: s.start + from, end: s.end });
  }
  return out;
}

/** Widen a single inbound reading only to named dates. Use the extractor's clause
 * boundaries so a second statement doesn't erase a month or its dated exception. */
export function noticeDays(text: string, ctx: IntakeContext): DaySpec[] {
  return clauseSpans(text, new SubjectReader(ctx)).flatMap(({ start, end }) =>
    extractDays(text.slice(start, end), ctx.period).days);
}

/** A short clause that only hedges ("I think", "not sure yet", "maybe"). */
function isHedgeTail(t: string): boolean {
  return HEDGE_RE.test(t) && classify(t) === null && t.trim().split(/\s+/).length <= 5;
}

/**
 * Hedge scope is the clause itself (cut at "so / we'll …") plus a neighbouring hedge-only clause in the same
 * sentence ("Sam can't work Saturday, I think"). "Ben wants Sunday off if possible, and Mia can't work
 * Monday" hedges Ben only.
 */
function hedgeFlags(text: string, spans: ClauseSpan[]): boolean[] {
  const tail = (j: number, i: number) =>
    spans[j] !== undefined && spans[j].sentence.start === spans[i].sentence.start && isHedgeTail(text.slice(spans[j].start, spans[j].end));
  return spans.map((sp, i) => sentenceHedged(text.slice(sp.start, sp.end), 0) || tail(i + 1, i) || tail(i - 1, i));
}

/** Spans of a message that are hedged under the rule above (validate uses this for model candidates). */
export function hedgedSpans(text: string, ctx: IntakeContext): Span[] {
  const spans = clauseSpans(text, new SubjectReader(ctx));
  const flags = hedgeFlags(text, spans);
  return spans.filter((_, i) => flags[i]).map(({ start, end }) => ({ start, end }));
}

export interface ClauseWindow {
  text: string;
  window: TimeWindow;
  positive: boolean;
}

/** Each comma/sentence piece of a message with the time window it states and whether it is a positive "works". */
export function clauseWindows(text: string, period: IntakeContext["period"]): ClauseWindow[] {
  return sentencesOf(text)
    .flatMap((sentence) => sentence.split(/\s*[,;]\s*/))
    .filter((piece) => piece.trim())
    .map((piece) => {
      const { dateSpans } = extractDays(piece, period);
      return {
        text: piece,
        window: extractWindow(maskSpans(piece, dateSpans)),
        positive: POSITIVE_WINDOW_RE.test(piece) && !NEGATION_RE.test(piece),
      };
    });
}

const RELEASE_DAY = new RegExp(String.raw`\b(?:${ANY_WEEKDAY}|weekends?|weekdays?|today|tonight|tomorrow|tomorow|tmrw|tmr)\b`, "gi");
const RELEASE_QUALIFIER = /\b(?:after all|from now on|going forward|any ?time|all hours|on|the|this|next|that|every|each|all|and|or|of|for|now|again|instead|too|also|days?|weeks?|weekly|daily|my|regular|usual|normal|full|shifts?|thanks|thank you)\b/gi;

/** Partial availability and tentative changes must never remove an entire absence automatically. */
export function firmRelease(evidence: string, period: IntakeContext["period"]): boolean {
  if (HEDGE_RE.test(evidence) || isQuestionClause(evidence) || unclearPeriod(evidence) ||
      /\b(?:could|would|if|unless|except|only|maybe|possibly|part of|some|opening|open|closing|close|later|early)\b/i.test(evidence)) return false;
  const raw = maskSpans(evidence, extractDays(evidence, period).dateSpans);
  const window = extractWindow(raw);
  if (window.start || window.end || /\d/.test(raw)) return false;
  // "I can do Friday" may lift an absence. "I can do Friday pickup" offers one task.
  // Preserve the earlier restriction when the object of the offer is unclear.
  const action = POSITIVE_RE.exec(raw) ?? NEG_ABSENCE_RE.exec(raw);
  if (!action) return false;
  const tail = raw.slice(action.index + action[0].length).replace(RELEASE_DAY, " ").replace(RELEASE_QUALIFIER, " ");
  return !/[\p{L}\p{N}]/u.test(tail);
}

/** Spans of a message that are questions, clause by clause (used by validate for model candidates too). */
export function questionSpans(text: string, ctx: IntakeContext): Span[] {
  return clauseSpans(text, new SubjectReader(ctx))
    .filter((sp) => isQuestionClause(text.slice(sp.start, sp.end)))
    .map(({ start, end }) => ({ start, end }));
}

// ───────────────────────────── Classification ─────────────────────────────

type ClauseKind = ConstraintKind | "positive" | "ignore" | "except";

const stripWeak = (c: string) => c.replace(/\b(?:busy|sick|ill)\b/gi, " ");

function isAbsence(c: string): boolean {
  return CANT_RE.test(c) || NEG_AVAIL_RE.test(c) || APPT_RE.test(c) || LEAVE_RE.test(c) || ABSENT_RE.test(stripWeak(c)) || WEAK_ABSENCE_RE.test(c);
}

/** "busy"/"sick" are the only absence signal and no person is attached to them. */
function weakAbsence(c: string): boolean {
  const strong = CANT_RE.test(c) || NEG_AVAIL_RE.test(c) || APPT_RE.test(c) || LEAVE_RE.test(c) || ABSENT_RE.test(stripWeak(c));
  return !strong && WEAK_ABSENCE_RE.test(c) && !STRONG_WEAK_RE.test(c);
}

function classify(c: string, managerRequest = false): ClauseKind | null {
  if (NEG_SWAP_RE.test(c)) return "ignore";
  if (SWAP_RE.test(c) && SWAP_INTENT_RE.test(c)) return "swap_or_cover";
  if (NOBODY_RE.test(c)) return "ignore";
  if (managerRequest && managerAbsenceDirective.test(c)) return "unavailable";
  if (EXCEPT_RE.test(c) && ANY_RE.test(c) && !CANT_RE.test(c)) return "except";
  if (NEG_ABSENCE_RE.test(c) || managerRequest && managerLeaveRelease.test(c)) return "positive";
  if (FED_UP_RE.test(c)) return "avoids";
  if (AVOID_RE.test(c)) return "avoids";
  if (PREFER_SOFT_RE.test(c) && OFF_RE.test(c)) return "avoids";
  if (managerRequest && managerAbsenceStatement.test(c)) return "unavailable";
  if (ONLY_RE.test(c) && !CANT_RE.test(c)) return "available_only";
  // "Sat 7-12 works, can't stay later" → only 7–12 on Saturday.
  if (POSITIVE_WINDOW_RE.test(c) && LIMIT_TAIL_RE.test(c) && RANGE_RE.test(c)) return "available_only";
  // "I can work Friday if the appointment is cancelled" is a conditional offer.
  if (POSITIVE_RE.test(c) && /\b(?:if|unless)\b/i.test(c) && !CANT_RE.test(c) && !NEG_AVAIL_RE.test(c)) return "positive";
  if (isAbsence(c)) {
    if (PAST_RE.test(c) && !FUTURE_RE.test(c)) return "ignore";
    if (BUSY_CHATTER_RE.test(c) && weakAbsence(c)) return "ignore";
    return "unavailable";
  }
  if (PREFER_RE.test(c)) return "prefers";
  if (POSITIVE_RE.test(c)) return "positive";
  return null;
}

function maskSpans(text: string, spans: [number, number][]): string {
  let out = text;
  for (const [s, e] of spans) out = out.slice(0, s) + " ".repeat(e - s) + out.slice(e);
  return out;
}

// ───────────────────────────── Extraction ─────────────────────────────

interface Tracked {
  cand: RawCandidate;
  speaker: string;
  personKey: string;
  dayKey: string;
}

function personKey(ref: string, speaker: string | null, ctx: IntakeContext): string {
  const who = ref === "self" ? speaker ?? "" : ref;
  const m = matchEmployee(ctx.roster, who);
  return m.status === "matched" ? `id:${m.employee.id}` : `raw:${who.toLowerCase()}`;
}

function dayKey(d: DaySpec, period: IntakeContext["period"]): string {
  if (d.date) return d.date;
  if (d.weekday) {
    for (let day = period.weekStart; day <= period.periodEnd; day = addDays(day, 1)) {
      if (weekdayOf(day) === d.weekday) return day;
    }
    return d.weekday;
  }
  return `rel:${d.relativeDay ?? ""}`;
}

interface ClauseResult {
  candidates: Omit<RawCandidate, "messageIndex">[];
  /** Understood but intentionally produced nothing (cancellations, windowless preferences). */
  handled: boolean;
  /** Rules produced something but the model should still look ("any shift except sunday"). */
  askModel?: boolean;
  positiveDays: DaySpec[];
  refs: string[];
}

/** "I can do any shift except sunday" → unavailable on the days named after the exception word. */
function analyzeExcept(evidence: string, sentenceHedge: boolean, refs: string[], ctx: IntakeContext): ClauseResult {
  const m = EXCEPT_RE.exec(evidence)!;
  const tail = evidence.slice(m.index + m[0].length);
  const { days, dateSpans } = extractDays(tail, ctx.period);
  if (days.length === 0) return { candidates: [], handled: false, positiveDays: [], refs };
  const win = extractWindow(maskSpans(tail, dateSpans));
  const hedged = sentenceHedged(evidence, 0) || sentenceHedge;
  const candidates = refs.flatMap((ref) =>
    days.map((d) => ({
      kind: "unavailable" as const,
      employeeRef: ref,
      evidence,
      ...d,
      ...(win.start ? { start: win.start } : {}),
      ...(win.end ? { end: win.end } : {}),
      ...(hedged ? { hedged: true } : {}),
      origin: "rule" as const,
    })),
  );
  return { candidates, handled: true, askModel: true, positiveDays: [], refs };
}

function analyzeClause(evidence: string, sentenceHedge: boolean, refs: string[], ctx: IntakeContext, monthAnchor?: string): ClauseResult {
  const kind = classify(evidence, ctx.mode === "manager_request");
  const none: ClauseResult = { candidates: [], handled: false, positiveDays: [], refs };
  if (!kind) return none;
  if (kind === "ignore") return { ...none, handled: true };

  const monthly = monthScope(evidence);
  if (monthly === "unclear") return none;
  if (kind === "except") return analyzeExcept(evidence, sentenceHedge, refs, ctx);
  const { days, dateSpans } = extractDays(evidence, ctx.period, monthAnchor);
  if (monthly && !days.length) return none;
  if (!days.length && ctx.mode === "manager_request" && ctx.period.weekStart === ctx.period.periodEnd &&
      /\b(?:that|the same) day\b/i.test(evidence)) {
    days.push({ date: ctx.period.weekStart });
  }
  if (kind === "positive") return { ...none, handled: true, positiveDays: days };

  const timeText = maskSpans(evidence, dateSpans);
  const win = extractWindow(timeText);
  const hasWindow = Boolean(win.start || win.end);
  if (monthly && kind === "unavailable") {
    // “I can't work on staff reports” or “I can't work at 6pm” cannot block an entire
    // month's shifts. Require clear shift wording, and a range when a time is given.
    const action = CANT_RE.exec(timeText);
    const tail = action && timeText.slice(action.index + action[0].length).trim();
    if (action && /\b(?:work|do|make)$/i.test(action[0]) && tail && /^\w/.test(tail) && !SHIFT_WORD.test(tail)) return none;
    if (!hasWindow && /\b(?:at\s+\d{1,2}|\d{1,2}(?::\d{2}|\s*[ap]\.?m)|noon|midnight)\b/i.test(timeText)) return none;
  }
  // A hedge anywhere in the sentence ("Sam can't work Saturday, I think") applies to every clause in it.
  const weak = (kind === "unavailable" && weakAbsence(evidence)) || FED_UP_RE.test(evidence);
  const conditional = /\b(?:if|unless)\b/i.test(evidence) && !isQuestionClause(evidence);
  const hedged = sentenceHedged(evidence, 0) || sentenceHedge || weak || unclearPeriod(evidence) || conditional ||
    Boolean(monthly && hasAmbiguousWindow(evidence, ctx.period));
  let finalKind: ConstraintKind = kind;
  let finalWin = win;

  switch (kind) {
    case "unavailable":
      if (days.length === 0) {
        // "can't work after 3" with no day is a standing limit: available only before 3.
        if (hasWindow && Boolean(win.start) !== Boolean(win.end)) {
          finalKind = "available_only";
          finalWin = win.start ? { end: win.start } : { start: win.end };
        } else return none;
      }
      break;
    case "available_only":
      if (!hasWindow) return none;
      break;
    case "prefers":
    case "avoids":
      if (!hasWindow && days.length === 0) return { ...none, handled: true };
      break;
    case "swap_or_cover":
      break;
  }

  const daySlots: (DaySpec | null)[] = finalKind === "unavailable" || days.length ? days : [null];
  const candidates: Omit<RawCandidate, "messageIndex">[] = [];
  for (const ref of refs) {
    for (const d of daySlots) {
      candidates.push({
        kind: finalKind,
        employeeRef: ref,
        evidence,
        ...(d?.date ? { date: d.date } : {}),
        ...(d?.weekday ? { weekday: d.weekday } : {}),
        ...(d?.relativeDay ? { relativeDay: d.relativeDay } : {}),
        ...(finalWin.start ? { start: finalWin.start } : {}),
        ...(finalWin.end ? { end: finalWin.end } : {}),
        ...(hedged ? { hedged: true } : {}),
        origin: "rule",
      });
    }
  }
  return { candidates, handled: true, positiveDays: [], refs };
}

/** Constraints a "same as Priya" / "me too" reply refers to: that person's (or the previous speaker's) own ones. */
function copyFrom(tracked: Tracked[], msg: IntakeMessage, name: string | undefined): RawCandidate[] {
  const me = (msg.speaker ?? "").toLowerCase();
  const own = tracked.filter((t) => t.cand.origin === "rule" && t.cand.employeeRef === "self" && t.cand.messageIndex < msg.index && t.speaker !== me);
  const source = name
    ? own.filter((t) => t.speaker.split(/\s+/).includes(name.toLowerCase()))
    : own;
  const last = Math.max(-1, ...source.map((t) => t.cand.messageIndex));
  return source.filter((t) => t.cand.messageIndex === last).map((t) => t.cand);
}

export interface Release {
  messageIndex: number;
  evidence: string;
  days: DaySpec[];
  refs: string[];
  firm: boolean;
}

/** Check expansion before validating every date. A few lines can contain hundreds of days. */
export function exceedsIntakeLimit(rules: ReturnType<typeof extractWithRules>) {
  return rules.candidates.length + rules.releases.reduce((sum, r) => sum + r.days.length, 0) > MAX_INTAKE_CONSTRAINTS;
}

export function extractWithRules(
  messages: IntakeMessage[],
  ctx: IntakeContext,
  modelCandidates: RawCandidate[] = [],
): { candidates: RawCandidate[]; uncovered: IntakeMessage[]; cancelledMessageIndexes: number[]; releases: Release[] } {
  const subjects = new SubjectReader(ctx);
  let tracked: Tracked[] = [];
  const releases: Release[] = [];
  const uncovered: IntakeMessage[] = [];
  const cancelled = new Set<number>();
  const modelByMessage = new Map<number, RawCandidate[]>();
  for (const candidate of modelCandidates) {
    const list = modelByMessage.get(candidate.messageIndex) ?? [];
    list.push(candidate);
    modelByMessage.set(candidate.messageIndex, list);
  }

  for (const msg of messages) {
    const speaker = (msg.speaker ?? "").toLowerCase();
    let inherited: string[] | null = null;
    let missed = false;
    let prevDays: { sentence: number; days: DaySpec[] } = { sentence: -1, days: [] };
    const spans = clauseSpans(msg.text, subjects);
    const hedges = hedgeFlags(msg.text, spans);
    for (const [spanIndex, span] of spans.entries()) {
      const evidence = msg.text.slice(span.start, span.end);
      const same = SAME_AS_RE.exec(evidence.replace(FILLER_RE, ""));
      if (same) {
        const copies = copyFrom(tracked, msg, same[1]);
        for (const c of copies) {
          const cand: RawCandidate = { ...c, employeeRef: "self", evidence, messageIndex: msg.index, origin: "rule" };
          delete cand.hedged;
          tracked.push({ cand, speaker, personKey: personKey("self", msg.speaker, ctx), dayKey: dayKey(cand, ctx.period) });
        }
        continue;
      }
      const kind = classify(evidence, ctx.mode === "manager_request");
      const explicit = kind === "swap_or_cover" ? subjects.leading(evidence)?.refs : subjects.anywhere(evidence);
      // Questions become candidates too (validate marks them "asked as a question"), except "are you off …?"
      // with no named person, where it is unclear who is meant.
      const asked = isQuestionClause(evidence);
      if (asked && QUESTION_RE.test(evidence) && !explicit?.some((r) => r !== "self")) {
        if (SCHEDULING_VOCAB_RE.test(evidence) || extractDays(evidence, ctx.period).days.length > 0) missed = true;
        continue;
      }
      if (asked && kind === "positive") {
        missed = true;
        continue;
      }
      // "we're out of milk", "the cafe took off": the subject is not a person, so nothing to record.
      if (!explicit && NON_PERSON_START_RE.test(evidence.replace(FILLER_RE, ""))) {
        inherited = null;
        continue;
      }
      const refs: string[] = explicit ?? inherited ?? ["self"];
      const sentenceHedge = hedges[spanIndex];
      const monthAnchor = monthScope(evidence) ? localDateOf(msg.sentAt, ctx) : undefined;
      const result = analyzeClause(evidence, sentenceHedge, refs, ctx, monthAnchor);
      // "I have exams next week so I can't work Tuesday" splits at "so". Retain the
      // immediately preceding week qualifier as a verbatim prefix to this day, unless
      // the speaker names a more specific week in the new clause.
      const prefix = msg.text.slice(span.sentence.start, span.start)
        .match(/\b(?:this|next) week\s*[,;:]?\s*(?:(?:so|therefore|which means)\s+)?$/i)?.[0];
      const dayEvidence = prefix && !weekQualifier(evidence) ? prefix + evidence : evidence;
      inherited = refs;
      // "Theo is off Tuesday, can someone cover?": the cover request is about the days just mentioned.
      if (kind === "swap_or_cover" && prevDays.sentence === span.sentence.start && prevDays.days.length) {
        const dayless = result.candidates.filter((c) => !c.date && !c.weekday && !c.relativeDay);
        if (dayless.length) {
          result.candidates = [
            ...result.candidates.filter((c) => !dayless.includes(c)),
            ...dayless.flatMap((c) => prevDays.days.map((d) => ({ ...c, ...d }))),
          ];
        }
      }
      prevDays = { sentence: span.sentence.start, days: extractDays(evidence, ctx.period, monthAnchor).days };

      if (!asked && !sentenceHedge && !isMonthPattern(evidence) && CORRECTION_RE.test(evidence) &&
          result.candidates.some((c) => c.kind === "unavailable" && !c.hedged)) {
        // "actually I can't work Sunday instead": drop this person's absences from their previous message.
        const keys = new Set(refs.map((r) => personKey(r, msg.speaker, ctx)));
        const earlier = tracked.filter((t) => t.cand.kind === "unavailable" && t.speaker === speaker && keys.has(t.personKey) && t.cand.messageIndex < msg.index);
        // A model proposal must not change which earlier rule-based absence gets replaced.
        const ruleLast = earlier.reduce((last, t) => t.cand.origin === "rule" ? Math.max(last, t.cand.messageIndex) : last, -1);
        const last = ruleLast >= 0 ? ruleLast : earlier.reduce((index, t) => Math.max(index, t.cand.messageIndex), -1);
        tracked = tracked.filter((t) => {
          const drop = earlier.includes(t) && t.cand.messageIndex === last && !isMonthPattern(t.cand.evidence);
          if (drop) cancelled.add(t.cand.messageIndex);
          return !drop;
        });
      }

      if (result.positiveDays.length) {
        const firm = !asked && !sentenceHedge && firmRelease(evidence, ctx.period);
        releases.push({ messageIndex: msg.index, evidence: dayEvidence, days: result.positiveDays, refs, firm });
        if (!firm) continue;
        // A later "I can work Saturday after all" cancels the same person's earlier Saturday absence.
        const keys = new Set(refs.map((r) => personKey(r, msg.speaker, ctx)));
        const dayKeys = new Set(result.positiveDays.map((d) => dayKey(d, ctx.period)));
        tracked = tracked.filter((t) => {
          const cancel = t.cand.kind === "unavailable" && t.speaker === speaker && keys.has(t.personKey) && dayKeys.has(t.dayKey) &&
            (!isMonthPattern(evidence) || isMonthPattern(t.cand.evidence));
          if (cancel) cancelled.add(t.cand.messageIndex);
          return !cancel;
        });
      }
      for (const c of result.candidates) {
        const cand: RawCandidate = { ...c, evidence: dayEvidence, messageIndex: msg.index };
        tracked.push({ cand, speaker, personKey: personKey(c.employeeRef, msg.speaker, ctx), dayKey: dayKey(c, ctx.period) });
      }
      if (result.askModel) missed = true;
      if (!result.handled && (SCHEDULING_VOCAB_RE.test(evidence) || extractDays(evidence, ctx.period).days.length > 0)) {
        missed = true;
      }
    }
    for (const cand of modelByMessage.get(msg.index) ?? []) {
      tracked.push({ cand, speaker, personKey: personKey(cand.employeeRef, msg.speaker, ctx), dayKey: dayKey(cand, ctx.period) });
    }
    if (missed) uncovered.push(msg);
  }
  // Messages whose candidates were later withdrawn ("never mind, I'm free Saturday") are not "ignored".
  return { candidates: tracked.map((t) => t.cand), uncovered, cancelledMessageIndexes: [...cancelled], releases };
}
