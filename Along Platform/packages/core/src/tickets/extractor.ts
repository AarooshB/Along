import * as chrono from 'chrono-node';
import { z } from 'zod';
import type { UserRole } from '../domain';
import { localDate, localTimeOn, offsetMinutes } from '../time';
import { TICKET_CATEGORIES, TICKET_PRIORITIES, type TicketCategory } from './enums';

/** Extractor output is a trust boundary (an LLM produces it in Milestone 2): always validated. */
export const ticketExtractionSchema = z.object({
  title: z.string().trim().min(1).max(120),
  details: z.string(),
  location: z.string().min(1).nullable(),
  category: z.enum(TICKET_CATEGORIES),
  priority: z.enum(TICKET_PRIORITIES),
  dueAt: z.date().nullable(),
  /** The due time is a calendar day only ("friday"), not a time of day. */
  dueIsDateOnly: z.boolean(),
  /** "remind me to …": the sender is the assignee. */
  selfAssign: z.boolean(),
  confidence: z.number().min(0).max(1),
});
export type TicketExtraction = z.infer<typeof ticketExtractionSchema>;

export interface TicketExtractorInput {
  text: string;
  senderRole: UserRole;
  timezone: string;
  now: Date;
  /** Tenant locations ("Room 3", "Front desk") to match against. */
  knownLocations: string[];
}

export interface TicketExtractor {
  extract(input: TicketExtractorInput): Promise<TicketExtraction>;
}

/** Below this, the stub's priority guess is not trusted and the ticket is `normal`. */
export const EXTRACTION_CONFIDENCE_FLOOR = 0.5;

const words = (list: string[]) => new RegExp(`\\b(?:${list.join('|')})\\b`, 'i');

const CATEGORY_WORDS: Record<Exclude<TicketCategory, 'other'>, RegExp> = {
  student_family: words([
    'parents?',
    'mom',
    'dad',
    'mother',
    'father',
    'guardians?',
    'famil(?:y|ies)',
    'students?',
    'kids?',
    'pick ?up',
    'picked up',
    'drop ?off',
    "[a-z]+'s (?:mom|dad|parents?)",
  ]),
  facilities: words([
    'leak(?:s|ing)?',
    'toilets?',
    'bathrooms?',
    'restrooms?',
    'sinks?',
    'a/?c',
    'air conditioning',
    'heat(?:er|ing)?',
    'hvac',
    'thermostat',
    'lights?',
    'bulbs?',
    'doors?',
    'locks?',
    'locked',
    'windows?',
    'trash',
    'garbage',
    'spill(?:ed)?',
    'mess',
    'clean(?:ing)?',
    'smells?',
    'mold',
    'parking',
    'ceiling',
    'floor',
    'carpet',
    'chairs?',
    'desks?',
    'tables?',
    'ants',
    'mice',
    'mouse',
  ]),
  equipment: words([
    'printers?',
    'projectors?',
    'laptops?',
    'computers?',
    'chromebooks?',
    'ipads?',
    'tablets?',
    'wi-?fi',
    'internet',
    'router',
    'smart ?boards?',
    'tvs?',
    'monitors?',
    'screens?',
    'speakers?',
    'headphones',
    'copier',
    'scanner',
  ]),
  supplies: words([
    'worksheets?',
    'handouts?',
    'copies',
    'printed',
    'paper',
    'pencils?',
    'pens',
    'markers?',
    'erasers?',
    'dry[ -]erase',
    'ink',
    'toner',
    'cups',
    'napkins',
    'snacks',
    'tissues',
    'folders?',
    'notebooks?',
    'books?',
    'flash ?cards',
    'calculators?',
    'glue',
    'tape',
    'staples',
    'supplies',
    'answer keys?',
    'quiz(?:zes)?',
    'tests',
  ]),
  admin: words([
    'order',
    'invoices?',
    'bills?',
    'payments?',
    'pay',
    'receipts?',
    'emails?',
    'forms?',
    'enroll(?:ment)?',
    'sign[- ]?ups?',
    'insurance',
    'taxes',
    'register',
    'subscription',
  ]),
};

/** Tie-break order: the more specific category wins. */
const CATEGORY_ORDER: Exclude<TicketCategory, 'other'>[] = [
  'student_family',
  'facilities',
  'equipment',
  'supplies',
  'admin',
];

const OUT_OF =
  /^(?:(?:hey|hi|fyi|so|ugh|uh oh)[,!]?\s+)?(?:(?:we|i)(?:'re| are|'m| am)?\s+|(?:the\s+)?(?:room \w+|front desk)\s+is\s+)?(?:almost |nearly |completely |totally |all )?(?:out of|running (?:low on|out of)|low on|short on)\s+(.+)$/i;
const NEED = /^(?:(?:we|i)\s+)?(?:really\s+)?need(?:s)?\s+(?:to\s+)?(.+)$/i;
const ASK =
  /\b(?:can|could|would)\s+(?:someone|somebody|anyone|you)\s+(?:please\s+)?(.+?)\??$|^please\s+(.+)$/i;
const BROKEN =
  /^(?:the\s+)?(.+?)\s+(?:is|are|'s)?\s*(?:broken|broke|not working|isn'?t working|aren'?t working|doesn'?t work|don'?t work|stopped working|is leaking|leaking|is down|went out)\b(.*)$/i;
const REMIND_ME = /^(?:please\s+)?remind me to\s+(.+)$/i;

const URGENT =
  /\b(?:injur(?:y|ed|ies)|hurt|bleeding|blood|fire|smoke|gas leak|flood(?:ing|ed)?|unsafe|emergency|911|ambulance|fell|fainted|seizure|allergic|choking|unsupervised|(?:left|is|are|was) (?:alone|by (?:him|her|them)sel(?:f|ves))|no one (?:picked|is watching|came)|nobody (?:picked|is watching|came)|(?:hasn'?t|has not|haven'?t|not) been picked up|locked out)\b/i;
const BLOCKER =
  /\b(?:broken|not working|isn'?t working|doesn'?t work|out of|locked|can'?t (?:start|get in|open|print|log ?in)|no (?:tutor|teacher|key))\b/i;
const HIGH = /\b(?:out of|almost out|running out)\b/i;
const LOW =
  /\b(?:no rush|whenever|not urgent|low priority|when(?:ever)? you get a chance|at some point|eventually|no hurry)\b/i;
const SOON =
  /\b(?:session|class|group|lesson|tutoring|students?)\b.{0,30}?\bin\s+(\d{1,3})\s*(?:m|min|mins|minutes)\b|\bin\s+(\d{1,3})\s*(?:m|min|mins|minutes)\b/i;

const FILLER_TAIL =
  /[\s,.!?]+(?:asap|please|pls|thanks|thank you|thx|again|today please|sorry)?[\s,.!?]*$/i;

function tidy(s: string): string {
  let t = s.trim();
  for (let i = 0; i < 3; i++) t = t.replace(FILLER_TAIL, '').trim();
  return t.replace(/^(?:the|our|some)\s+(?=\w)/i, (m) => m.toLowerCase());
}

function truncate(s: string, max = 80): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 40)).trim()}…`;
}

function findLocation(text: string, known: string[]): string | null {
  const sorted = [...known].sort((a, b) => b.length - a.length);
  for (const loc of sorted) {
    const re = new RegExp(
      `\\b${loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*')}\\b`,
      'i',
    );
    if (re.test(text)) return loc;
  }
  const room = /\broom\s*(\d{1,3}|[a-z])\b/i.exec(text);
  return room?.[1] ? `Room ${room[1].toUpperCase()}` : null;
}

function categorize(
  text: string,
  outOf: boolean,
  broken: boolean,
): {
  category: TicketCategory;
  score: number;
} {
  const scores = new Map<TicketCategory, number>();
  for (const c of CATEGORY_ORDER) {
    const re = new RegExp(CATEGORY_WORDS[c].source, 'gi');
    scores.set(c, (text.match(re) ?? []).length);
  }
  if (outOf) scores.set('supplies', (scores.get('supplies') ?? 0) + 2);
  if (broken && (scores.get('facilities') ?? 0) === 0) {
    scores.set('equipment', (scores.get('equipment') ?? 0) + 1);
  }
  let best: TicketCategory = 'other';
  let bestScore = 0;
  for (const c of CATEGORY_ORDER) {
    const s = scores.get(c) ?? 0;
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  return { category: best, score: bestScore };
}

/**
 * Milestone T rule-based extractor. Lead-in patterns give the title ("we're out of printed
 * X" → "print X"), keyword lists give the category, and the priority follows the stub rules:
 * safety or a blocker for a session within 30 minutes → urgent; out of / almost out /
 * session in N minutes → high; "no rush" → low; otherwise normal.
 */
export class RuleBasedTicketExtractor implements TicketExtractor {
  extract(input: TicketExtractorInput): Promise<TicketExtraction> {
    const original = input.text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
    const tz = input.timezone;

    // "SAT prep" is not Saturday: all-caps three-letter words are acronyms here.
    const parsedDate = chrono
      .parse(
        original,
        { instant: input.now, timezone: offsetMinutes(input.now, tz) },
        { forwardDate: true },
      )
      .find((r) => !/^[A-Z]{3}$/.test(r.text));
    const dateText = parsedDate?.text ?? null;
    const stripDate = (s: string) =>
      dateText
        ? s
            .replace(dateText, ' ')
            .replace(/\s+(?:on|by|for|at)\s*$/i, '')
            .replace(/\s+/g, ' ')
        : s;

    let title: string | null = null;
    let selfAssign = false;
    let matched = false;
    let outOf = false;
    let broken = false;

    const remind = REMIND_ME.exec(original);
    const out = OUT_OF.exec(original);
    const brokenMatch = BROKEN.exec(original);
    const ask = ASK.exec(original);
    const need = NEED.exec(original);
    if (remind?.[1]) {
      selfAssign = true;
      matched = true;
      title = stripDate(remind[1]);
    } else if (out?.[1]) {
      outOf = true;
      matched = true;
      const item = out[1].replace(/^(?:the|our|all the)\s+/i, '');
      title = /^printed\s+/i.test(item)
        ? `print ${item.replace(/^printed\s+/i, '')}`
        : `restock ${item}`;
    } else if (brokenMatch?.[1]) {
      broken = true;
      matched = true;
      title = `fix ${brokenMatch[1].replace(/^(?:the|our)\s+/i, 'the ')}${brokenMatch[2] ?? ''}`;
      if (!/^fix the /i.test(title)) title = title.replace(/^fix /, 'fix the ');
    } else if (ask) {
      matched = true;
      title = ask[1] ?? ask[2] ?? null;
    } else if (need?.[1]) {
      matched = true;
      const rest = need[1];
      title = /^(?:more|new|a|an|some|another)\b/i.test(rest) ? `get ${rest}` : rest;
    }
    if (!title) {
      const firstSentence = original.split(/(?<=[.!?])\s/)[0] ?? original;
      title = firstSentence;
    }
    title = truncate(tidy(title)) || truncate(original);

    const { category, score } = categorize(original, outOf, broken);
    const location = findLocation(original, input.knownLocations);

    // Due date: a time of day ("for the 4pm group") or a calendar day ("friday").
    let dueAt: Date | null = null;
    let dueIsDateOnly = false;
    if (parsedDate) {
      if (parsedDate.start.isCertain('hour')) {
        dueAt = parsedDate.start.date();
      } else {
        dueIsDateOnly = true;
        dueAt = localTimeOn(localDate(parsedDate.start.date(), tz), '23:59', tz);
      }
    }

    const soonMatch = SOON.exec(original);
    const minutesUntil = soonMatch
      ? Number(soonMatch[1] ?? soonMatch[2])
      : dueAt && !dueIsDateOnly
        ? (dueAt.getTime() - input.now.getTime()) / 60_000
        : null;
    const soon = minutesUntil !== null && minutesUntil >= 0 && minutesUntil <= 30;

    let priority: TicketExtraction['priority'] = 'normal';
    if (URGENT.test(original) || (soon && BLOCKER.test(original))) priority = 'urgent';
    else if (HIGH.test(original) || soonMatch) priority = 'high';
    else if (LOW.test(original)) priority = 'low';

    const confidence = matched ? (score > 0 ? 0.85 : 0.65) : score > 0 ? 0.55 : 0.3;
    if (confidence < EXTRACTION_CONFIDENCE_FLOOR && priority !== 'urgent') priority = 'normal';

    return Promise.resolve({
      title,
      details: input.text.trim(),
      location,
      category,
      priority,
      dueAt,
      dueIsDateOnly,
      selfAssign,
      confidence,
    });
  }
}
