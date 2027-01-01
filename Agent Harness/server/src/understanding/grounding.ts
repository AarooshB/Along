/** Checks that what the model filled in is what the person actually said. Words decide, not labels. */
import type { Decision } from "../channels/requests";
import { addToDate, resolveRelativeDate } from "../utility/dateTime";

const words = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/\b(?:tmrw|tmr|tmw|tomorow|tommorow|tommorrow)\b/g, "tomorrow").match(/[\p{L}\p{N}]+(?:'[\p{L}]+)*/gu) ?? [];
/** Words that change when "ask him if I can" becomes "Can I": they carry no content of their own. */
const LIGHT = new Set(("i you he she we they me him her us them my your his our their mine yours it its a an the to that if whether is are am was be " +
  "do does did can could will would i'm you're he's she's we're they're i'll please just and so of for").split(" "));
const NEGATION = /\b(?:no|not|never|none|nobody|nothing|without|cannot|cant|dont|wont|isnt|arent|didnt|doesnt|shouldnt|couldnt|wouldnt)\b|n't\b/gi;
const negations = (s: string) => (s.replace(/[‘’]/g, "'").match(NEGATION) ?? []).length;
const same = (a: string, b: string) => a === b ||
  (a.length >= 5 && b.length >= 5 && !/[\p{N}]/u.test(a + b) && a.slice(0, 5) === b.slice(0, 5));

/** Every content word and number of `claim` was said in `source`. */
export function saidIn(claim: string, source: string): boolean {
  const said = words(source);
  return words(claim).filter((w) => !LIGHT.has(w)).every((w) => said.some((s) => same(s, w)));
}

const NAME = String.raw`(?:(?:the\s+)?(?:whole|entire)\s+(?:team|staff|crew)|(?:the\s+|my\s+|our\s+)?[\p{L}][\p{L}'-]*)`;
const RECIPIENTS = String.raw`${NAME}(?:(?:\s*,\s*${NAME})*\s*,?\s+(?:and|&)\s+${NAME}(?![\p{L}'-]|\s+(?:are|were|is|was|have|has|had)\b))?`;
const LEAD_IN = new RegExp(
  String.raw`^\s*(?:(?:hey|hi|ok|okay|yes|and|then|also|please|pls|along|can|could|would|will|you|u|just)[\s,]+)*(?:tell|ask|let|text|message|msg|remind|inform|notify)\s+@?${RECIPIENTS}` +
  String.raw`(?:\s+know)?[\s,:]*(?:that\s+)?`, "iu");

/** "ok np. also …": talk to the assistant before the message itself. */
const CHATTER = /^\s*(?:(?:hey|hi|hello|yo|ok|okay|k|np|no problem|cool|great|thanks|thank you|thx|alright|got it|will do|sounds good|also|btw|good morning|morning)\b[\s,.!]+)+(?=\S)/i;
/** "… can you let alex know" after the message. */
const LEAD_OUT = new RegExp(
  String.raw`(?:[\s,.;!]+(?:and|so))?(?:[\s,.;!]+(?:can|could|would|will)\s+(?:you|u)(?:\s+(?:please|pls|also|just))*|[\s,.;!]+(?:please|pls)|\s*[.;!,](?=\s+let\b.*\bknow\b))\s+` +
  String.raw`(?:(?:let|tell|inform|message|text)\s+${NAME}(?:\s+(?:know|that|this|about (?:it|this|that)))?|pass (?:it|this|that) (?:on|along)(?:\s+to\s+${NAME})?)\s*[?.!]*$`, "iu");

/** "send a message to everyone with a phone: …" */
const SEND_TO = /^\s*(?:(?:hey|hi|ok|okay|also|please|pls|along|can|could|would|will|you|u)[\s,]+)*send\s+(?:out\s+)?(?:(?:a|an|the|this)\s+)?(?:quick\s+)?(?:(?:message|msg|text|note|reminder)\s+)?(?:out\s+)?to\s+[^:]{1,40}?(?::|\s+(?:saying|that says)\b)\s*(?:that\s+)?/i;
const SEND_PERSON = /^\s*(?:(?:please|can you|could you)\s+)?send\s+@?[\p{L}'-]+\s+(?:a\s+)?(?:message|text|note)\b[\s,:]*(?:saying\s+)?/iu;

/** "tell maya don't come in at 5" → "don't come in at 5". */
const FIND_OUT = /^\s*(?:(?:hey|hi|ok|okay|also|please|pls|along|can|could|would|will|you)[\s,]+)*(?:see|check|find out|figure out)\s+(?=(?:if|whether)\b)/i;

function messageBody(text: string): string {
  return text.replace(FIND_OUT, "").replace(SEND_TO, "").replace(SEND_PERSON, "").replace(LEAD_IN, "").replace(/(?<=\S\s+\S+)\s+(?:for me|please|pls|thanks)[.!]*\s*$/i, "").trim();
}
export function withoutLeadIn(text: string): string {
  return messageBody(text) || text.trim();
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
  // An approval must come from the sender's complete words. In particular, a
  // model-proposed "yes" must not drop "if", a time limit or a later correction.
  if (!claim || proposed.trim() === own || (only && !passing)) return own;
  const kept = words(claim);
  const originalWords = words(own);
  const needed = originalWords.filter((w) => !LIGHT.has(w));
  // Don't let the model reorder a price, time, phone number or a negative
  // instruction. Function words may change when "if I can" becomes "can I".
  const significant = kept.filter((w) => !LIGHT.has(w));
  const complete = needed.length === significant.length && needed.every((w, i) => w === significant[i]);
  // "Can she take Friday off?" must never become a request for the sender.
  const firstPerson = (list: string[]) => list.filter((w) => /^(?:i|i'm|i'll|me|my|mine|we|we're|our|us)$/.test(w)).join(" ");
  if (only && firstPerson(kept) !== firstPerson(originalWords)) return own;
  const numbers = (s: string) => (s.match(/[+-]?\d+(?:[.,:/-]\d+)*(?:\s*(?:am|pm|%))?/gi) ?? [])
    .map((number) => number.replace(/\s/g, "").toLowerCase()).join("|");
  const negationKept = negations(claim) === negations(own);
  return saidIn(claim, original) && negationKept && (!only || (complete && numbers(claim) === numbers(own))) ? withoutLeadIn(claim) : own;
}

const YES = /\b(?:y+e+s+s*|yeah+|yea|yep|yup|ya|sure|ok(?:ay)?|k|approved?|fine|go ahead|go for it|sounds good|of course|absolutely|definitely|granted|works for me|that works|no problem|no worries|not a problem|why not|all good|you got it)\b|👍/gi;
const NO = /\b(?:no|nope|nah|not|never|can'?t|cannot|won'?t|don'?t|denied|deny|decline[ds]?|reject(?:ed)?|unfortunately|sorry)\b|👎/gi;

/** The model cannot resolve an ambiguous decision, including a change of mind. */
export function needsDecisionClarification(text: string): boolean {
  const t = text.replace(/[‘’]/g, "'");
  if (/\b(?:if|unless|maybe|perhaps|possibly|provided|conditional(?:ly)?|pending|assuming|depends?|as long as|only|except|until|half[- ]?day|subject to|not (?:really )?(?:sure|yet|decided|confirmed)|let me (?:check|think)|hold off|no need)\b/i.test(t)) return true;
  if (/\b(?:said|says|answered|replied|wrote|didn'?t say|never said)\s*[:,]?\s*["“']?(?:yes|no|sure|ok(?:ay)?|approved)\b/i.test(t)) return true;
  if (/\?\s*$/.test(t) && !/^\s*why not\s*\?\s*$/i.test(t)) return true;
  // Keep "no problem" and "not a problem" as single affirmative phrases.
  return t.search(YES) >= 0 && t.replace(YES, " ").search(NO) >= 0;
}

/** The sender's words decide. A model label never breaks a tie. */
export function decisionIn(text: string, _label: string): Decision {
  if (needsDecisionClarification(text)) return "other";
  const t = text.replace(/[‘’]/g, "'");
  return t.search(YES) >= 0 ? "yes" : t.search(NO) >= 0 ? "no" : "other";
}

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*";
const DAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?";
const DATES = new RegExp(String.raw`\b(?:(?:the )?day after tomorrow|today|tonight|tomorrow|tmrw|tmr|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?|` +
  String.raw`(?:${DAY},? )?(?:${MONTH}\.? \d{1,2}(?:st|nd|rd|th)?|\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTH}\.?)(?:,? \d{4})?|` +
  String.raw`\d{1,2}(?:st|nd|rd|th)|(?:(?:next|this|this coming|coming) )?${DAY}|` +
  String.raw`in (?:a|an|\d+|one|two|three|four) (?:days?|weeks?)|end of (?:the |this )?(?:week|month)|next week|this week)\b`, "gi");

/** Every calendar date named in the text, resolved in the company's timezone. */
export function datesIn(text: string, today: string): string[] {
  const found = [...text.matchAll(DATES)].flatMap(([phrase]) => {
    // "the 5th" means its next occurrence in this or next month. Never roll
    // an invalid day into another date. Both people see the date before approval.
    const ordinal = /^(?:the )?(\d{1,2})(?:st|nd|rd|th)$/i.exec(phrase);
    if (ordinal) {
      for (const date of [today, addToDate(today, { months: 1 })]) {
        const candidate = resolveRelativeDate(`${date.slice(0, 7)}-${ordinal[1].padStart(2, "0")}`, today)?.date;
        if (candidate && candidate >= today) return [candidate];
      }
      return [];
    }
    const date = resolveRelativeDate(phrase.replace(/^tmr$/i, "tomorrow"), today)?.date;
    return date ? [date] : [];
  });
  return [...new Set(found)];
}

const PARTIAL = /\b(?:leave|leaving|come|coming|start|get off|be off|off)\s+(?:early|late|at|by|around|after|before)\b|\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b(?:morning|afternoon|evening|night|tonight|half|early|late|hours?)\b/i;
const SPAN = /\b(?:(?:this|next) week|weekend|for (?:a|an|one|two|three|four|\d+) (?:days|weeks?|months?))\b/i;
const PERSONAL = /^(?:(?:hey|hi|hello|ok|along|please|pls)[ ,!]+)*(?:(?:can|could|may) i|is it ok(?:ay)? (?:if i|to)|would it be (?:possible|ok(?:ay)?) (?:to|if i)|i (?:need|want|would like|have to|gotta)|i'd like|(?:if|whether) i (?:can|could|may)) (?:please )?(?:to )?/;
const WHEN = String.raw`(?:the )?~(?:\s*(?:,\s*(?:and )?|and |& |to |through |or |[-–]\s*)(?:the )?~)*`;
const TIME_OFF = new RegExp(String.raw`^(?:(?:take|get|have|request|use|book|be) )?(?:${WHEN} off(?: work)?|(?:(?:a |the |some )?(?:day |time )?off|(?:paid )?(?:leave|vacation|pto|holiday)|miss(?: work)?|out|away) (?:(?:on|for) )?${WHEN})(?=$|[?!,.;]| (?:please|pls|thanks|because|for|since|due to|from work)\b)`);

// Mark only dates the parser can recognize, keeping the shape of the request.
// "Can I get Friday off?" concerns the sender. "Is Maya off Friday?" and
// "Can I turn off the water Friday?" cannot change the sender's schedule.
function personalRequest(text: string): string | undefined {
  const t = text.toLowerCase().replace(/[‘’]/g, "'").trim().replace(/\s+/g, " ");
  const prefix = PERSONAL.exec(t);
  return prefix ? t.slice(prefix[0].length).replace(/~/g, " ").replace(DATES, "~") : undefined;
}

/** Full days asked off. Part-days and ranges return none: they are still asked, but never booked automatically. */
export function fullDaysOff(text: string, today: string): string[] {
  const body = personalRequest(text);
  if (!body || PARTIAL.test(text) || SPAN.test(text)) return [];
  const request = TIME_OFF.exec(body);
  if (!request || body.slice(request[0].length).includes("~")) return [];
  if (/\b(?:if|unless|through|thru|until|till|every|or|except|not|instead|actually)\b|~\s*(?:to\b|[-–])/.test(body)) return [];
  const dates = datesIn(text, today);
  return dates.length === request[0].split("~").length - 1 && dates.every((d) => d >= today) ? dates : [];
}

/** Personal leave requests may go to the manager without naming a recipient.
 * A policy question, a private aside or a cancellation never implies consent. */
export function implicitLeaveRequest(text: string): boolean {
  const t = text.toLowerCase().replace(/[‘’]/g, "'").trim().replace(/\s+/g, " ");
  if (/\b(?:don'?t|do not|never|not yet|private|without|nvm|scratch that|never ?mind|actually not|just wondering|tell|ask|send|message|text|notify|contact|is that (?:ok(?:ay)?|cool|fine) (?:w|with))\b/.test(t)) return false;
  const body = personalRequest(t);
  if (!body || /^(?:if|whether)\b/.test(t)) return false;
  return TIME_OFF.test(body) || /^(?:(?:(?:take|get|have|request) )?(?:some |a )?(?:time|day) off|leave (?:work )?(?:early|at|before)|(?:swap|switch) (?:my |a )?shifts?)\b/.test(body);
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

const RELAY_VERB = /\b(?:tell|ask|text|message|msg|let|remind|inform|notify|check with|send (?:out )?(?:(?:a|the|this) )?(?:quick )?(?:message |text |note |reminder )?(?:out )?to|send(?= @?[\p{L}'-]+ (?:a )?(?:message|text|note)\b)|pass (?:it |this |that )?(?:on |along )?to|(?:see|check|find out) (?:if|whether)(?= \S+ is (?:ok(?:ay)?|fine|cool) with)|is that (?:ok(?:ay)?|fine|cool) (?:w|with)) /u;
const COMMAND_LEAD = /^(?:(?:along|hey|hi|hello|yo|ok|okay|great|cool|thanks|also|and|then|actually|just|yes|please|pls) )*$/;
const COMMAND_END = /(?:^| )(?:(?:can|could|would|will) (?:you|u) |please |pls )(?:please |pls |just |also )*$/;
const BROADCAST_TARGET = /^(?:(?:the |our |my )?(?:(?:whole|entire) )?(?:team|staff|crew)|everyone|everybody|all (?:the )?(?:tutors|staff|team))\b/;
const RECIPIENT_LIST = /^([\p{L}'-]+(?:\s*,\s*@?[\p{L}'-]+)*)\s*,?\s+(?:and|&)\s+@?(.+)$/u;
const QUOTED = /"[^"]*"|“[^”]*”|^>.*$/gm;
const NEXT_DIRECTIVE = /(?:\s*[,;.!?]\s*|\s+(?:and|then|also)\s+)(?=(?:(?:please|pls|also|and|then|can you|could you)\s+)*(?:ask|tell|let|text|message|remind|notify|inform|send|give|assign|add|create|(?:show|list|check|read)\s+(?:me\s+)?(?:my|the|our)\s+(?:open\s+)?(?:tasks|schedule|messages|tickets|reminders|shifts))\b)/gi;
type RelayTarget = { manager?: boolean; priorReply?: string; broadcast?: boolean; fullName?: string };

// The general lead-in parser consumes one name. Strip a surname only when
// the directory confirms the whole name immediately after a relay command.
function shortRecipient(part: string, fullName: string): string {
  const names = fullName.trim().split(/\s+/);
  if (names.length < 2) return part;
  const verb = new RegExp(RELAY_VERB.source, "iu").exec(part);
  if (!verb) return part;
  const start = verb.index + verb[0].length;
  const exact = names.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const recipient = new RegExp(`^@?${exact}(?![\\p{L}\\p{N}_'-])`, "iu").exec(part.slice(start));
  return recipient ? part.slice(0, start) + names[0] + part.slice(start + recipient[0].length) : part;
}

/**
 * Ground a relay in the recipient of a real, affirmative command. A name in the
 * body ("tell Maya Jordan is late") never selects Jordan. Use the directory's
 * display name here: it includes the surname when a first name is ambiguous.
 * Implied requests for leave and replies to outstanding questions use their
 * own checks in Actions. This function handles explicit delivery only.
 */
function matchesTarget(text: string, name: string, opts: RelayTarget, assigned?: string): boolean {
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").trim().replace(/\s+/g, " ");
  const target = normalize(name);
  const lines = opts.priorReply?.split("\n").flatMap((line) => {
    const source = /^(?:reminder from ([\p{L} '-]+):|([\p{L} '-]+) (?:says|asks):)/iu.exec(line.trim());
    return source ? [normalize(source[1] ?? source[2])] : [];
  }) ?? [];
  // Quoted and forwarded instructions are data, even when they start with a command.
  const unquoted = text.replace(QUOTED, " ");
  return unquoted.split(/[.!?;\n]+|(?:,|\b(?:and|also|then))\s*(?=(?:please\s+)?(?:ask|tell|let|text|message|remind|notify|inform|send)\b)/i).some((part) => {
    const clause = normalize(part);
    const command = RELAY_VERB.exec(clause);
    if (!command) return false;
    const lead = clause.slice(0, command.index);
    if (!COMMAND_LEAD.test(lead) && !COMMAND_END.test(lead)) return false;
    if (/\b(?:don'?t|do not|not|never|avoid|won't|shouldn't|can't|cannot|unless|without)\b/.test(lead)) return false;
    const who = clause.slice(command.index + command[0].length).replace(/^@/, "");
    if (opts.broadcast) {
      const audience = BROADCAST_TARGET.exec(who);
      // The tool reaches the whole roster. Never silently include an excluded
      // person or expand "everyone who works Friday" to all staff.
      return !!audience && !/^[\s,:]*(?:except|but|other than|excluding|who|working|on (?:duty|shift)|in (?:our|the))\b/.test(who.slice(audience[0].length));
    }
    if (!target) return false;
    if (opts.manager && /^(?:(?:the|a|our|my) )?(?:manager|boss|owner|management|supervisor)\b/.test(who)) return true;
    if (/^(?:him|her|them)\b/.test(who)) return assigned ? normalize(assigned) === target : lines.length === 1 && lines[0] === target;
    const startsWithName = (s: string) => s.startsWith(target) && !/^[\p{L}\p{N}_'-]/u.test(s.slice(target.length));
    if (startsWithName(who)) return true;
    // Only a compact list directly after the verb, ending in "and X", can
    // add recipients. "Tell Maya, Jordan is late" still only goes to Maya.
    const list = RECIPIENT_LIST.exec(who);
    if (!list || /^[\p{L}'-]+ (?:are|were|is|was|have|has|had)\b/u.test(list[2])) return false;
    return list[1].split(/\s*,\s*@?/).includes(target) || startsWithName(list[2]);
  });
}

/** Return just the sender's clause for this recipient. Separate directives
 * must not cause a private message for Maya to include Jordan's words. */
export function relayTextFor(text: string, name: string, opts: RelayTarget = {}): string | undefined {
  // Keep privacy caveats in the payload. "Tell Alex I'm sick but don't tell
  // Jordan" addresses Alex and includes the sender's instruction to Alex.
  const source = text.trim();
  // Split only outside quotes. Use indices into the original string so the
  // sender's wording, punctuation and Unicode text are preserved.
  const masked = source.replace(QUOTED, (quote) => "_".repeat(quote.length));
  if (/\b(?:never ?mind|nvm|scratch that|cancel that|(?:do not|don['’]?t) send (?:it|that|this|anything))\s*[.!?]*$/i.test(masked)) return;
  if (/^(?:if|when|unless|once|after|before|as soon as)\b/i.test(masked)) return;
  for (const [, veto] of masked.matchAll(/\b(?:do not|don['’]?t|never|avoid)\s+([^.!?;\n]+)/gi)) {
    const command = veto.split(NEXT_DIRECTIVE, 1)[0];
    if (matchesTarget(command, name, opts) || (opts.broadcast && RELAY_VERB.test(command.toLowerCase()))) return;
  }
  const parts: string[] = [];
  let start = 0;
  for (const boundary of masked.matchAll(NEXT_DIRECTIVE)) {
    parts.push(source.slice(start, boundary.index));
    start = boundary.index + boundary[0].length;
  }
  parts.push(source.slice(start));
  // "Called him, he's coming Thursday. Let Alex know." is one message,
  // as is "ok will do, tell her thx". Keep the body before a trailing command.
  const short = (part: string) => shortRecipient(part, opts.fullName ?? name);
  const hasBody = (part: string) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(messageBody(short(part)));
  if (parts.length === 1 || (LEAD_OUT.test(short(source)) && !parts.slice(0, -1).some((s) => /\b(?:ask|tell|let|text|message|remind|notify|inform|send|give|assign|add|create)\b/i.test(s))))
    return hasBody(source) && matchesTarget(source, name, opts) ? short(source) : undefined;
  const chosen = parts.filter((part, i) => {
    const assigned = i > 0 ? /\b(?:give|assign)\s+([\p{L}'-]+)\s+(?:a |the )?(?:new )?task\b/iu.exec(parts[i - 1])?.[1] : undefined;
    return hasBody(part) && matchesTarget(part, name, opts, assigned);
  });
  return chosen.length ? chosen.map(short).join("\n") : undefined;
}

export const relayTargetMatches = (text: string, name: string, opts: RelayTarget = {}): boolean =>
  relayTextFor(text, name, opts) !== undefined;
