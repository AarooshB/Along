import * as chrono from 'chrono-node';
import { z } from 'zod';
import type { UserRole } from './domain';
import { localDate, offsetMinutes } from './time';

export const INTENTS = [
  'call_out',
  'time_off',
  'late',
  'availability',
  'ticket',
  'question',
  'unknown',
] as const;
export type Intent = (typeof INTENTS)[number];

/** Router output is a trust boundary (an LLM will produce it in Milestone 2): always validated. */
export const routerResultSchema = z.object({
  intent: z.enum(INTENTS),
  entities: z.object({
    /** Tenant-local date, YYYY-MM-DD. */
    localDate: z.iso.date().optional(),
    dateText: z.string().optional(),
    minutesLate: z
      .number()
      .int()
      .min(0)
      .max(24 * 60)
      .optional(),
  }),
  confidence: z.number().min(0).max(1),
});
export type RouterResult = z.infer<typeof routerResultSchema>;

export interface RouterInput {
  text: string;
  senderRole: UserRole;
  timezone: string;
  now: Date;
}

export interface IntentRouter {
  route(input: RouterInput): Promise<RouterResult>;
}

const PATTERNS: { intent: Exclude<Intent, 'unknown' | 'question'>; re: RegExp }[] = [
  {
    intent: 'late',
    re: /\b(running|gonna be|going to be|will be|i'?ll be|i'?m)\s+(a (bit|little)\s+)?(late|behind)\b|\b(\d+)\s*(min(ute)?s?)?\s+late\b|\bstuck in traffic\b|\brunning behind\b/,
  },
  {
    intent: 'time_off',
    re: /\b(day off|days off|time off|take .{0,30}\boff\b|have .{0,30}\boff\b|(need|want) .{0,30}\boff\b|request .{0,20}\boff\b|vacation|pto|out of town)\b/,
  },
  {
    intent: 'call_out',
    re: /\b(can'?t|cannot|won'?t be able to|not able to|unable to)\s+(make it|come( in)?|work|do|cover)\b|\bcalling (out|in)( sick)?\b|\b(i'?m|feeling) sick\b|\bneed (someone to )?cover\b|\bcan someone cover\b/,
  },
  {
    intent: 'availability',
    re: /\b(availability|available|free on|free every|can work|can do)\b/,
  },
  {
    // Milestone T: a task or problem. After the shift patterns, so "can someone cover Friday"
    // stays a call-out and "I need Friday off" stays time off.
    intent: 'ticket',
    re: /\b(out of|low on|almost out|running (low|out)|short on|broken|broke|not working|(isn'?t|aren'?t|stopped) working|(doesn'?t|don'?t) work|leak(ing|s)?|need(s)?|can (someone|somebody|anyone)|could (someone|somebody|anyone)|remind me to|please (fix|order|print|call|check|clean|get|buy|restock)|unsupervised|injur(ed|y)|hurt|fell|bleeding|fire|smoke|left alone|is alone|locked|emergency)\b/,
  },
];

/** Shift talk is never a ticket ("can someone take my shift"); the agent handles it later. */
const SHIFT_TALK = /\b(shifts?|cover(ing)?|swap|day off|time off)\b/;

const QUESTION = /\?\s*$|^(what|when|who|where|how|why|is|are|do|does|can|could|should|am)\b/;

/**
 * Milestone 1 rule-based router. Keyword patterns + chrono-node for dates.
 * Deliberately conservative: anything it can't place is `unknown` with low confidence,
 * which escalates to the owner.
 */
export class RuleBasedRouter implements IntentRouter {
  route(input: RouterInput): Promise<RouterResult> {
    const text = input.text.toLowerCase().replace(/[’‘]/g, "'");
    const entities: RouterResult['entities'] = {};

    const parsed = chrono.parse(
      input.text,
      { instant: input.now, timezone: offsetMinutes(input.now, input.timezone) },
      { forwardDate: true },
    )[0];
    if (parsed) {
      entities.localDate = localDate(parsed.start.date(), input.timezone);
      entities.dateText = parsed.text;
    }

    const late =
      /\b(\d{1,3})\s*(m|min|mins|minute|minutes)\b/.exec(text) ?? /\b(\d{1,3})\s+late\b/.exec(text);
    if (late?.[1]) entities.minutesLate = Number(late[1]);

    const match = PATTERNS.find(
      (p) => p.re.test(text) && !(p.intent === 'ticket' && SHIFT_TALK.test(text)),
    );
    if (match) {
      return Promise.resolve({ intent: match.intent, entities, confidence: 0.8 });
    }
    if (QUESTION.test(text.trim())) {
      return Promise.resolve({ intent: 'question', entities, confidence: 0.5 });
    }
    return Promise.resolve({ intent: 'unknown', entities, confidence: 0 });
  }
}
