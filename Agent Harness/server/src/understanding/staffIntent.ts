import { dateInTimezone } from "../util/dates";
import type { PersonRequest } from "../channels/requests";
import { stems } from "../tools/common";
import { datesIn } from "./grounding";

/** A specific workplace request can be routed without letting the model choose a recipient. */
const COVER = /^(?:(?:hey|hi|ok|along|please|pls|yo|so|sorry|also|hello)[ ,!]+)*(?:can|could|would|will)\s+(?:anyone|someone|somebody|anybody)\s+(?:please\s+)?(?:take|cover|pick up|fill in for)\s+(?:my\b.{0,45}\bshift\b|me\b)/i;
const PRIVATE = /\b(?:private|don't (?:ask|tell|send)|do not (?:ask|tell|send)|never ?mind|nvm|scratch that)\b/i;
export function needsCover(text: string) {
  return COVER.test(text.trim()) && !PRIVATE.test(text.replace(/’/g, "'"));
}

/** The manager can ask a coworker about coverage without forwarding a medical or family reason. */
export function coverageQuestion(request: PersonRequest, timezone: string): string | undefined {
  const requestText = request.text;
  if (!/\b(?:take|cover|pick up|fill in for)\b.{0,50}\b(?:shift|me)\b/i.test(requestText)) return;
  const day = dateInTimezone(new Date(request.createdAt), timezone);
  const subject = requestText.split(/[,;.!?\n]|\b(?:because|since|as i|i have|i need|due to)\b/i)[0];
  const dates = datesIn(subject, day);
  const date = dates.length === 1 ? dates[0] : undefined;
  if (!date) return;
  const when = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" })
    .format(new Date(date + "T12:00Z"));
  return `${request.fromName} asked for coverage. Can you cover their shift on ${when}?`;
}

/** Never let a shift swap fall through to an unrelated "assign task" action. */
export function isShiftSwap(text: string): boolean {
  return /^(?:(?:hey|hi|please|pls|can you|could you|can u|would you)[ ,]+)*(?:swap|switch|trade)\b/i.test(text.trim()) &&
    /\b(?:shifts?|days?|hours|roster|schedule|tomorrow|today|tonight|tmrw|(?:mon|tues?|wed(?:s|nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?|\d{4}-\d{2}-\d{2})\b/i.test(text) &&
    !/\b(?:task|ticket|to-?do)\b|#\d+/i.test(text);
}

/** "I finished it, let him know" means one action. The task itself identifies the person to notify. */
export const FINISHED_AND_NOTIFY = /^(?:(?:ok(?:ay)?|hey|just|btw|yep)[\s,.!]+)*(?:(?:i(?:['’]?ve)?\s+)?(?:just\s+)?(?:finished|completed|did|done with)\s+(?:it|that|this|the task|#\d+)|(?:all\s+)?done)[\s,.!]+(?:(?:and|please|pls|can you|could you)\s+)*(?:let (?:him|her|them) know|tell (?:him|her|them)(?: it['’]?s done)?|notify (?:him|her|them))[\s.!]*$/i;

/** A request to mark something done is different from a question about whether it is done. */
export function safeCompletion(text: string, title: string) {
  if (/\b(?:not|haven['’]?t|hasn['’]?t|isn['’]?t|aren['’]?t|never|didn['’]?t|don['’]?t|can['’]?t|once|when i|if|almost|nearly|will|going to|i['’]?ll|said|told|heard|think|maybe|should|might)\b/i.test(text)) return false;
  // “I fixed the door but still need to check the chairs” doesn't finish the chairs task.
  if (retractedTask(text) || /\b(?:pending|unfinished|incomplete|still (?:need(?:s)?|waiting|to do|open|outstanding|working on)|(?:but|and) (?:i |we )?(?:need to|have to|must))\b/i.test(text)) return false;
  const command = /^(?:(?:can|could|would) you |please )*(?:(?:close|complete|check off|resolve)\b|mark\b.*\b(?:done|complete[ds]?|finished|closed|resolved|fixed)\b|cross\b.*\boff\b)/i.test(text.trim());
  if (!command && (/\?/.test(text) || /^(?:is|was|has|have|does|did|are|were|who|what|when|how)\b/i.test(text.trim()))) return false;
  if (FINISHED_AND_NOTIFY.test(text) || /^(?:(?:i|i['’]?ve|i am|i['’]?m|it['’]?s|it is|all|just|already|the|that|this|task|was|now|is)\s+)*(?:done|finished|completed|fixed|resolved|handled|took care of|did)(?: (?:with )?(?:it|that|this|the task))?[\s.!]*$/i.test(text.trim())) return true;
  const proof = /\b(?:done|finished|completed|closed|resolved|fixed|handled|sorted|working again|taken care of|checked off|took care of|i did|cleaned|emailed|sent|repaired|ordered|restocked|printed|stocked|called|opened|delivered|submitted|locked|graded|counted|paid|filed|booked|washed|checked|put away)\b/i;
  if (!command && !proof.test(text)) return false;
  if (/#\s*\d+|\b(?:task|ticket|number)\s+\d+\b/i.test(text)) return true;
  const said = stems(text), object = stems(text.replace(proof, " "));
  const task = [...stems(title)];
  // “I finished my coffee” and “I checked my phone” aren't evidence for “check the projector”.
  return task.some((s) => object.has(s)) ||
    (task.some((s) => said.has(s)) && /\b(?:it|them|him|her|this|that)\b/i.test(text));
}

/** Inspect the whole message before a classifier or command parser can drop the retraction. */
export function retractedInstruction(text: string): boolean {
  const s = text.replace(/[‘’]/g, "'").replace(/\s+/g, " ");
  return /\b(?:never ?mind|nvm|scratch (?:it|that|this)|take (?:that|it) back|hold off|on second thought|changed my mind|just kidding)\b/i.test(s) ||
    /\b(?:disregard|ignore|undo|forget(?: about)?|cancel) (?:it|that|this|my (?:last|previous) (?:message|request))(?=$|[.,;!?]| (?:please|for now|instead|and|task|reminder)\b)/i.test(s) ||
    /(?:[.,;!?–—-]|\b(?:actually|wait|but|sorry|oops))\s*(?:please\s+)?(?:(?:don'?t|do not)(?! forget\b)|stop|not (?:now|yet)|no thanks|no need|(?:wait|hold on|disregard|scratch)(?=$|[.,;!?]))\b/i.test(s);
}

/** Assignment and completion can notify someone. A request for silence needs clarification first. */
export function retractedTask(text: string): boolean {
  const s = text.replace(/[‘’]/g, "'").replace(/\s+/g, " ");
  return retractedInstruction(s) ||
    /\b(?:no|without|avoid) (?:\w+ ){0,2}(?:notifications?|alerts?|messages?|texts?|pings?|dms?|notifying|telling|alerting|texting|messaging|contacting|informing|pinging|letting \w+ know)\b/i.test(s) ||
    /\b(?:don'?t|do not|never|no need to) (?:\w+ ){0,2}(?:notify|tell|text|message|alert|contact|inform|ping|send|dm|let \w+ know)\b/i.test(s) ||
    /\b(?:silently|quietly|keep (?:this|that|it) (?:private|quiet|between us))\b/i.test(s);
}

/** An existing task number is an update target, not permission to create a second task.
 * Leave unrelated references in the body ("call about order #42") alone. */
export function referencesExistingTask(text: string): boolean {
  return /\b(?:task|ticket|to-?do)\s*(?:(?:number|no\.?)\s*)?#?\s*\d+\b|\b(?:assign|give|move|transfer|mark|update|close|reopen|complete|finish)\s+(?:to\s+)?(?:[\p{L}'’-]+\s+)?#\s*\d+\b/iu.test(text);
}

export function negatedTask(text: string) {
  return retractedTask(text) || /^(?:(?:hey|hi|please|pls|along|can you|could you)[\s,!:]+)*[>"“'‘\x60]/i.test(text.trim()) ||
    /\b(?:don['’]?t|do not|never|shouldn['’]?t|no need to|didn['’]?t|avoid|instead of|if you)\s+(?:\w+\s+){0,2}(?:add|create|make|give|have|assign|reassign|change|move|update|start|reopen|mark|rename|call|ask|tell|put|send|file)\b/i.test(text);
}

/** Messages about unrelated actions must not decide a person's pending request. */
export function unrelatedDecision(text: string) {
  return /^(?:what|who|is|was|are|did|do|does|anything|when|how|where|which|any(?:thing)? new)\b/i.test(text.trim()) ||
    /\b(?:show|list|read|check|make|create|draft|book|generate|print|summarize|download|open|find|search)\b.{0,36}\b(?:tasks?|tickets?|schedule|bookings?|calendar|messages?|files?|documents?|receipts?|inbox|payroll|spreadsheet|reminders?)\b/i.test(text);
}
