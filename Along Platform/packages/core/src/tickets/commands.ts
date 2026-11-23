import * as chrono from 'chrono-node';
import { z } from 'zod';
import { localDate, localTimeOn, offsetMinutes, type BusinessHours } from '../time';
import { TICKET_PRIORITIES } from './enums';

/**
 * A short manager/requester reply about a ticket. Stored inside prompt answers (and
 * disambiguation payloads), so it is a zod schema and is validated whenever read back.
 */
export const ticketCommandSchema = z.discriminatedUnion('verb', [
  z.object({ verb: z.literal('done'), note: z.string().optional() }),
  z.object({ verb: z.literal('ack') }),
  z.object({ verb: z.literal('start') }),
  z.object({ verb: z.literal('block'), note: z.string().optional() }),
  z.object({ verb: z.literal('snooze'), until: z.string() }),
  z.object({ verb: z.literal('reassign'), toName: z.string().min(1) }),
  z.object({ verb: z.literal('cancel') }),
  z.object({ verb: z.literal('priority'), priority: z.enum(TICKET_PRIORITIES) }),
  z.object({ verb: z.literal('merge'), intoNumber: z.number().int().positive() }),
]);
export type TicketCommand = z.infer<typeof ticketCommandSchema>;
export type TicketVerb = TicketCommand['verb'];

export interface ParsedTicketCommand {
  /** Ticket number the text names explicitly (#14), if any. */
  ref: number | null;
  command: TicketCommand;
}

const normalize = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^[\s.!,]+|[\s.!]+$/g, '')
    .trim();

/** Trailing pleasantries that are not a note. */
const FILLER = /^(thanks|thank you|thx|ty|ok|okay|!+|\.+)?$/;

const cleanNote = (rest: string | undefined): string | undefined => {
  const note = (rest ?? '').replace(/^[\s,.:;!-]+/, '').trim();
  return note && !FILLER.test(note) ? note : undefined;
};

const DONE =
  /^(?:done|all done|it'?s done|that'?s done|finished|got it|fixed|fixed it|handled|taken care of|sorted|complete|completed|resolved)\b(.*)$/;
const ACK =
  /^(?:on it|i'?m on it|im on it|(?:ok|okay|got it),? (?:i'?m )?on it|will do|ack|acknowledged|seen|on my way|omw)$/;
const START = /^(?:working on it|started|starting( it)?( now)?|in progress)$/;
const BLOCK = /^(?:blocked|stuck|waiting (?:on|for) .+)$/;
/** "snooze …" takes anything after it; the softer phrasings only take a time expression. */
const SNOOZE = /^snooze(?:\s+(?:it|this|that))?(?:\s+(?:for|until|till|til|to|on|in|at))?\s*(.*)$/;
const SOFT_SNOOZE =
  /^(?:later|ask me again(?: later)?|remind me(?: again)?(?: later)?)(?:\s+(tomorrow|tonight|next week|(?:on |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:in|at|after) .{1,20}))?$/;
const REASSIGN =
  /^(?:give|assign|pass|hand|send|reassign)(?:\s+(?:it|this|that))?(?:\s+over)?\s+to\s+([a-z][a-z' -]{0,30})$/;
const CANCEL =
  /^(?:not needed|no longer needed|don'?t need (?:it|this|that)(?: anymore)?|never ?mind|nvm|cancel(?: it| this| that| the ticket)|forget it|scratch that|found (?:it|some|them|more))\b/;
const PRIORITY =
  /^(?:make|mark|set|change|bump)(?:\s+(?:it|this|that))?(?:\s+(?:to|as|up to|down to))?\s+(urgent|high|normal|low)(?: priority)?$/;
const BARE_PRIORITY = /^(urgent|high|normal|low)(?: priority)?$/;
const MERGE =
  /^(?:merge\s+)?#(\d{1,5})\s+(?:into|is a dup(?:licate)? of|dup of|duplicate of|same as)\s+#(\d{1,5})$/;

function parseBody(body: string, hasRef: boolean): TicketCommand | null {
  let m: RegExpExecArray | null;
  if (ACK.test(body)) return { verb: 'ack' };
  if ((m = DONE.exec(body))) {
    const note = cleanNote(m[1]);
    return note ? { verb: 'done', note } : { verb: 'done' };
  }
  if (START.test(body)) return { verb: 'start' };
  if (BLOCK.test(body)) {
    const note = body.startsWith('waiting') ? body : undefined;
    return note ? { verb: 'block', note } : { verb: 'block' };
  }
  if ((m = PRIORITY.exec(body)) || (hasRef && (m = BARE_PRIORITY.exec(body)))) {
    return { verb: 'priority', priority: m[1] as (typeof TICKET_PRIORITIES)[number] };
  }
  if ((m = REASSIGN.exec(body))) return { verb: 'reassign', toName: m[1]!.trim() };
  if (CANCEL.test(body) || (hasRef && body === 'cancel')) return { verb: 'cancel' };
  if ((m = SNOOZE.exec(body)) || (m = SOFT_SNOOZE.exec(body))) {
    return {
      verb: 'snooze',
      until: (m[1] ?? '').replace(/^(?:on|next|in|at|after)\s+(?=\D)/, '').trim(),
    };
  }
  return null;
}

/**
 * Tier-0 parse of a ticket reply: "done", "on it", "snooze 2h", "give it to Sam",
 * "not needed", "make it urgent", optionally naming a ticket ("#14 done", "give #14 to Sam").
 * Returns null for anything else so it can go on to the router.
 *
 * A bare "cancel" is never a ticket command: it is a carrier opt-out keyword and the consent
 * step handles it first.
 */
export function parseTicketCommand(text: string): ParsedTicketCommand | null {
  const t = normalize(text);
  if (!t) return null;

  const merge = MERGE.exec(t);
  if (merge) {
    return { ref: Number(merge[1]), command: { verb: 'merge', intoNumber: Number(merge[2]) } };
  }

  const refs = [...t.matchAll(/(?:^|\s)#(\d{1,5})\b/g)];
  if (refs.length > 1) return null;
  const ref = refs[0] ? Number(refs[0][1]) : null;
  const body = refs[0]
    ? t
        .replace(refs[0][0], ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s,:;-]+|[\s,:;-]+$/g, '')
    : t;
  if (!body) return null;
  const command = parseBody(body, ref !== null);
  return command ? { ref, command } : null;
}

const DURATION =
  /^(?:(\d+(?:\.\d+)?)|an?|half an?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/;

/**
 * Turns snooze text into an instant: "2h", "30 min", "an hour", "until 3pm", "tomorrow",
 * "monday". A day without a time means opening time that day. Empty means two hours.
 * Returns null if the text can't be understood or isn't in the future.
 */
export function resolveSnoozeUntil(text: string, now: Date, bh: BusinessHours): Date | null {
  const t = text.trim().toLowerCase();
  if (!t) return new Date(now.getTime() + 2 * 3600_000);
  const d = DURATION.exec(t);
  if (d) {
    const n = d[1] ? Number(d[1]) : t.startsWith('half') ? 0.5 : 1;
    const unit = d[2]!;
    const ms = unit.startsWith('d') ? 86_400_000 : unit.startsWith('h') ? 3_600_000 : 60_000;
    return new Date(now.getTime() + n * ms);
  }
  const parsed = chrono.parse(
    t,
    { instant: now, timezone: offsetMinutes(now, bh.timezone) },
    { forwardDate: true },
  )[0];
  if (!parsed) return null;
  const at = parsed.start.isCertain('hour')
    ? parsed.start.date()
    : localTimeOn(localDate(parsed.start.date(), bh.timezone), bh.opensAt, bh.timezone);
  return at.getTime() > now.getTime() ? at : null;
}
