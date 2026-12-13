import type { Answer, PendingPrompt } from './domain';

const normalize = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[\s]+/g, ' ')
    .replace(/^[\s.!,]+|[\s.!,]+$/g, '')
    .trim();

const YES = new Set([
  'y',
  'yes',
  'yep',
  'yeah',
  'yea',
  'ya',
  'yup',
  'sure',
  'ok',
  'okay',
  'k',
  'sounds good',
  'i can',
  'yes i can',
  'absolutely',
  'definitely',
  'of course',
  'approve',
  'approved',
  '👍',
]);

const NO = new Set([
  'n',
  'no',
  'nope',
  'nah',
  "can't",
  'cant',
  'cannot',
  "i can't",
  'i cant',
  'i cannot',
  'no thanks',
  'no sorry',
  'sorry no',
  'not able',
  'deny',
  'denied',
  'decline',
  'reject',
  '👎',
]);

/**
 * Tier-0 parse of a bare reply. Returns null when the message is anything more than a
 * confirmation, refusal or option number, so real requests ("can't work friday") go on
 * to the router.
 */
export function parseFastReply(text: string): Answer | null {
  const t = normalize(text);
  if (!t) return null;
  if (YES.has(t)) return { kind: 'yes' };
  if (NO.has(t)) return { kind: 'no' };
  const num = /^(?:#|option )?(\d{1,2})[.)]?$/.exec(t);
  if (num?.[1]) {
    const value = Number(num[1]);
    return value > 0 ? { kind: 'number', value } : null;
  }
  // iMessage tapbacks that arrive as text on SMS fallback: Liked “…”, Disliked “…”.
  if (/^(liked|loved) ["“]/.test(t)) return { kind: 'yes' };
  if (/^disliked ["“]/.test(t)) return { kind: 'no' };
  return null;
}

export type ConsentKeyword = 'stop' | 'start' | 'help';

const STOP = new Set([
  'stop',
  'stopall',
  'unsubscribe',
  'cancel',
  'end',
  'quit',
  'optout',
  'opt out',
  'revoke',
]);
const START = new Set(['start', 'unstop', 'subscribe', 'optin', 'opt in']);
const HELP = new Set(['help', 'info']);

/** Carrier-style keywords. Only exact, whole-message matches count. */
export function parseConsentKeyword(text: string): ConsentKeyword | null {
  const t = normalize(text);
  if (STOP.has(t)) return 'stop';
  if (START.has(t)) return 'start';
  if (HELP.has(t)) return 'help';
  return null;
}

/** Whether a prompt can take this answer. Ticket prompts and yes/no prompts never overlap. */
export function promptAccepts(prompt: PendingPrompt, answer: Answer): boolean {
  if (prompt.kind === 'ticket_followup') return answer.kind === 'ticket';
  if (prompt.kind === 'ticket_note') return answer.kind === 'text';
  if (answer.kind === 'ticket' || answer.kind === 'text') return false;
  if (prompt.options.length > 0) {
    return answer.kind === 'number' && answer.value <= prompt.options.length;
  }
  return answer.kind === 'yes' || answer.kind === 'no';
}
