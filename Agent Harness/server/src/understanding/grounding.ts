/** Checks that what the model filled in is what the person actually said. Words decide, not labels. */
import type { Decision } from "../channels/requests";
import { resolveRelativeDate } from "../utility/dateTime";

const words = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/\b(?:tmrw|tmr|tmw|tomorow|tommorow|tommorrow)\b/g, "tomorrow").match(/[\p{L}\p{N}]+(?:'[\p{L}]+)*/gu) ?? [];
/** Words that change when "ask him if I can" becomes "Can I": they carry no content of their own. */
const LIGHT = new Set(("i you he she we they me him her us them my your his our their mine yours it its a an the to that if whether is are am was be " +
  "do does did can could will would i'm you're he's she's we're they're i'll please just and so of for").split(" "));
const NEGATION = /\b(?:no|not|never|none|nobody|nothing|without|cannot|cant|dont|wont|isnt|arent|didnt|doesnt|shouldnt|couldnt|wouldnt)\b|n't\b/gi;
const negations = (s: string) => (s.replace(/[‘’]/g, "'").match(NEGATION) ?? []).length;
const same = (a: string, b: string) => a === b || (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5));

/** Every content word and number of `claim` was said in `source`. */
export function saidIn(claim: string, source: string): boolean {
  const said = words(source);
  return words(claim).filter((w) => !LIGHT.has(w)).every((w) => said.some((s) => same(s, w)));
}

const NAME = String.raw`(?:(?:the\s+)?(?:whole|entire)\s+(?:team|staff|crew)|(?:the\s+|my\s+|our\s+)?[\p{L}][\p{L}'-]*)`;
const LEAD_IN = new RegExp(
  String.raw`^\s*(?:(?:hey|hi|ok|okay|yes|and|also|please|pls|along|can|could|would|will|you|u|just)[\s,]+)*(?:tell|ask|let|text|message|msg|remind|inform)\s+${NAME}` +
  String.raw`(?:\s+(?:know|and\s+\p{L}+))?[\s,:]*(?:that\s+)?`, "iu");

/** "ok np. also …": talk to the assistant before the message itself. */
const CHATTER = /^\s*(?:(?:hey|hi|hello|yo|ok|okay|k|np|no problem|cool|great|thanks|thank you|thx|alright|got it|will do|sounds good|also|btw|good morning|morning)\b[\s,.!]+)+(?=\S)/i;
/** "… can you let alex know" after the message. */
const LEAD_OUT = new RegExp(
  String.raw`(?:[\s,.;!]+(?:and|so))?(?:[\s,.;!]+(?:can|could|would|will)\s+(?:you|u)(?:\s+(?:please|pls|also|just))*|[\s,.;!]+(?:please|pls)|\s*[.;!,](?=\s+let\b.*\bknow\b))\s+` +
  String.raw`(?:(?:let|tell|inform|message|text)\s+${NAME}(?:\s+(?:know|that|this|about (?:it|this|that)))?|pass (?:it|this|that) (?:on|along)(?:\s+to\s+${NAME})?)\s*[?.!]*$`, "iu");

/** "send a message to everyone with a phone: …" */
const SEND_TO = /^\s*(?:(?:hey|hi|ok|okay|also|please|pls|along|can|could|would|will|you|u)[\s,]+)*send\s+(?:out\s+)?(?:(?:a|an|the|this)\s+)?(?:quick\s+)?(?:(?:message|msg|text|note|reminder)\s+)?(?:out\s+)?to\s+[^:]{1,40}?(?::|\s+(?:saying|that says)\b)\s*(?:that\s+)?/i;

/** "tell maya don't come in at 5" → "don't come in at 5". */
const FIND_OUT = /^\s*(?:(?:hey|hi|ok|okay|also|please|pls|along|can|could|would|will|you)[\s,]+)*(?:see|check|find out|figure out)\s+(?=(?:if|whether)\b)/i;

export function withoutLeadIn(text: string): string {
  const rest = text.replace(FIND_OUT, "").replace(SEND_TO, "").replace(LEAD_IN, "").replace(/(?<=\S\s+\S+)\s+(?:for me|please|pls|thanks)[.!]*\s*$/i, "").trim();
  return rest || text.trim();
}

/**
 * The words to pass on. The model's version is used only when it is a faithful cut of the original: nothing
 * added, no "not" gained or lost, and (when the text holds a single request) nothing of substance left out.
 */
export function wordsToPass(original: string, proposed: string, only: boolean, passing = true): string {
  const trim = (s: string) => { const t = s.replace(CHATTER, "").replace(LEAD_OUT, "").trim(); return t || s.trim(); };
  const own = withoutLeadIn(passing ? trim(original) : original);
  // A claim that starts where the text starts carries the same chatter. "tell alex ok thanks" does not.
  const start = proposed.trim().toLowerCase();
  const claim = passing && start && original.trim().toLowerCase().startsWith(start.slice(0, 12)) ? trim(proposed) : proposed.trim();
  if (!claim) return own;
  const kept = words(claim);
  const needed = words(own).filter((w) => !LIGHT.has(w));
  const coverage = needed.length ? needed.filter((w) => kept.some((k) => same(k, w))).length / needed.length : 1;
  const negationKept = only ? negations(claim) === negations(own) : negations(claim) <= negations(original);
  return saidIn(claim, original) && negationKept && (!only || coverage >= 0.8) ? withoutLeadIn(claim) : own;
}

const YES = /\b(?:y+e+s+s*|yeah+|yea|yep|yup|ya|sure|ok(?:ay)?|k|approved?|fine|go ahead|go for it|sounds good|of course|absolutely|definitely|granted|works for me|that works|no problem|no worries|not a problem|why not|all good|you got it)\b|👍/gi;
const NO = /\b(?:no|nope|nah|not|never|can'?t|cannot|won'?t|don'?t|denied|deny|decline[ds]?|reject(?:ed)?|unfortunately|sorry)\b|👎/gi;

/** The decision in someone's own words; "other" when the words themselves don't settle it. */
export function decisionIn(text: string, label: string): Decision {
  const t = text.replace(/[‘’]/g, "'");
  const yes = t.search(new RegExp(YES.source, "i"));
  const no = t.replace(new RegExp(YES.source, "gi"), (m) => " ".repeat(m.length)).search(new RegExp(NO.source, "i"));
  if (yes < 0 && no < 0) return "other";
  if (no < 0) return "yes";
  if (yes < 0) return "no";
  // Both appear ("yes but don't be late", "ok no"): trust it only when the first word and the reading agree.
  const first: Decision = yes < no ? "yes" : "no";
  return first === label ? first : "other";
}

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*";
const DAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?";
const DATES = new RegExp(String.raw`\b(?:(?:the )?day after tomorrow|today|tonight|tomorrow|tmrw|tmr|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?|` +
  String.raw`(?:${DAY},? )?${MONTH}\.? \d{1,2}(?:st|nd|rd|th)?|(?:the )?\d{1,2}(?:st|nd|rd|th)|(?:(?:next|this|this coming|coming) )?${DAY}|` +
  String.raw`in (?:a|an|\d+|one|two|three|four) (?:days?|weeks?)|end of (?:the |this )?(?:week|month)|next week|this week)\b`, "gi");

/** Every calendar date named in the text, resolved in the company's timezone. */
export function datesIn(text: string, today: string): string[] {
  const found = [...text.matchAll(DATES)].flatMap(([phrase]) => {
    const date = resolveRelativeDate(phrase.replace(/^tmr$/i, "tomorrow"), today)?.date;
    return date ? [date] : [];
  });
  return [...new Set(found)];
}

const OFF = /\b(?:off|vacation|pto|leave|holiday|miss|be out|be away)\b/i;
const PARTIAL = /\b(?:leave|leaving|come|coming|start|get off|be off|off)\s+(?:early|late|at|by|around|after|before)\b|\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b(?:morning|afternoon|evening|half|early|late|hour)\b/i;
const RANGE = /\bto\s+(?:the\s+)?(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d)|\b(?:through|thru|until|till|week|weekend|weeks|month|every|or)\b|–|(?<=\d)-(?=\d)/i;

/** Full days asked off. Part-days and ranges return none: they are still asked, but never booked automatically. */
export function fullDaysOff(text: string, today: string): string[] {
  if (!OFF.test(text) || PARTIAL.test(text)) return [];
  if (RANGE.test(text.replace(/\bif i can\b/gi, " "))) return [];
  return datesIn(text, today).filter((d) => d >= today);
}

/** "ask the manager if I can have Friday off", "can I get Monday off?": a request, not a statement of availability. */
export function isPermissionRequest(text: string): boolean {
  return asksThroughAssistant(text) ||
    /^\W*(?:(?:hey|hi|ok|along|please)\W+)*(?:can|could|may|is it ok(?:ay)?|would it be ok(?:ay)?)\b.{0,20}\bi\b.{0,40}\b(?:off|leave|swap|switch|take)\b/i.test(text);
}

/** "ask the manager if …": the question is for someone else, so nothing in it is the sender's own statement. */
export function asksThroughAssistant(text: string): boolean {
  return /\b(?:ask|check with|see if|find out if)\b.{0,60}\b(?:if|whether|can|could)\b/i.test(text);
}
