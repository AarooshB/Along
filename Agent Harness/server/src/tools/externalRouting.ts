/**
 * Deterministic selection and routing for the optional tools (web, calculator, dates).
 *
 * A 4B model gets worse with every extra tool schema in the prompt, and it is unreliable at
 * deciding *whether* outside information is needed. So code decides:
 *   - `offer*` predicates: a tool is only offered when the message calls for it (or the previous
 *     turn used it, for follow-ups). Internal requests ("what's our refund policy", "make next
 *     week's schedule") never see web tools, so they cannot wander off to the internet.
 *   - `routeExternal`: when the request unambiguously needs one tool (a pasted URL to read, a
 *     fully numeric calculation, an explicit outside-research request) the harness runs it before
 *     the first model call; the model only writes the answer. One model round instead of two.
 */
import type { RoutedCall } from "../harness/agent";
import { extractExpression } from "../utility/calculator";

export const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>()"']+/i;

/** Unmistakably outside the company: competitors, the local area, public rules, third-party products. */
const STRONG_EXTERNAL =
  /\b(?:competitors?|competitions?|competing (?:businesses|companies|centers)|rivals?|other (?:tutoring |local )?(?:businesses|companies|centers|tutors)|(?:tutoring|similar) (?:businesses|companies|centers)|near (?:us|me|by)|nearby|in (?:our|the) area|around here|local (?:events?|businesses|news|regulations?|laws?|fairs?|schools?|market)|(?:community|upcoming) events?|events? (?:near|in|around|where|to advertise)|fairs?|festivals?|regulations?|ordinances?|(?:new |business |labor |state |city )laws?|legal requirements?|minimum wage|licen[cs]ing|software|market rates?|going rates?|industry (?:average|standard|trends?))\b/i;

/** Weaker signals: only count when the message is not about the company's own records. */
const WEAK_EXTERNAL =
  /\b(?:online|on the (?:web|internet)|internet|websites?|webpages?|google|search(?: the web| online)?|look (?:it |this |that )?up|news|apps?|platforms?|reviews?|permits?|licen[cs]es?)\b/i;

/** The company's own records: these questions belong to the profile, tickets, schedules or memory. */
const INTERNAL =
  /\b(?:tasks?|tickets?|to-?dos?|reminders?|shifts?|schedules?|drafts?|roster|availability|polic(?:y|ies)|(?:our|my) (?:hours|prices|pricing|rates|staff|team|tutors|employees|students|customers|address|phone)|phone numbers?|emails?|we (?:offer|teach|have(?! to)|charge|sell|serve|tutor|open|close|provide|accept))\b/i;

/** Public facts no company record holds: exam dates, holidays, books and resources (live 2026-12-13). */
const PUBLIC_INFO =
  /\b(?:(?:sat|psat|act|ap|gre|gmat|lsat|mcat|toefl|ielts|state|standardi[sz]ed) (?:tests?|exams?|test dates?|exam dates?|dates?|scores?|registration|deadlines?)|(?:test|exam|registration) (?:dates?|deadlines?)|(?:the )?(?:next|upcoming) (?:sat|act|psat|ap exam)|federal holidays?|public holidays?|school holidays?|weather|forecast|(?:prep|text|work|practice) ?books?|study (?:guides?|resources)|(?:books?|apps?|resources|websites?|curriculums?|courses?) (?:for|to help|on)|recommend(?:ed|ations?)? (?:books?|apps?|resources|tools?|websites?)|(?:best|good|top|popular) (?:\w+ ){0,3}(?:books?|apps?|resources|tools?|websites?|software|curriculums?))\b/i;

/** Business data the user keeps here (files, sheets, mail): never the web. */
const OWN_DATA = /\b(?:our|my|the company'?s?|company|internal|private|staff|local|shared|team) (?:files?|folders?|manuals?|sheets?|spreadsheets?|docs?|documents?|inbox|emails?|drafts?|records?|ledger|handbook|drive|archive|notes?|database|policies)\b|\b(?:inbox|mailbox|uploaded|attachments?|employee handbook|payroll|client list|customer list|balance due|unpaid|overdue invoices?|payment history)\b|\.(?:csv|xlsx?|docx?|pdf|md|txt)\b/i;
const SHEET_SOURCE = /\b(?:spreadsheets?|workbooks?)\b/i;
// Output instructions may contain private recipients, internal project names and draft text.
// Never use them as search keywords, even when a later sanitizer would catch an email address.
const OUTPUT = /(?:[.!?;]\s+|,?\s+(?:and |then |and then )|,\s+)(?:please\s+)?(?:(?:draft|compose|prepare|create|make|build|write|save|export|generate|put together|put (?:it|them|this|that) in(?:to)?)\b[^.!?;\n]{0,55}\b(?:e-?mails?|repl(?:y|ies)|messages?|sheets?|spreadsheets?|workbooks?|documents?|docs?|pdf|reports?|memos?|guides?|summar(?:y|ies)|handouts?|flyers?)\b|(?:e-?mail|send|forward|text)\b)/i;

/** Keep internal source requests off the internet, also after a previous web turn. A newly
 * requested output is different: only the public question goes to research. */
function externalQuestion(text: string): string | undefined {
  if (OWN_DATA.test(text)) return;
  const output = OUTPUT.exec(text);
  const question = (output ? text.slice(0, output.index) : text).trim();
  if (!question || SHEET_SOURCE.test(question) || /\S+@\S+|\b(?:private|confidential|internal only)\b/i.test(question)) return;
  return question;
}

const external = (text: string) => {
  const q = externalQuestion(text);
  return !!q && (STRONG_EXTERNAL.test(q) || PUBLIC_INFO.test(q) || (WEAK_EXTERNAL.test(q) && !INTERNAL.test(q)));
};

/** An explicit request to go and get outside information. */
const RESEARCH_VERB =
  /\b(?:find|search|look (?:it |this |that )?up|research|compare|what are (?:some|the)|are there (?:any)?|any (?:relevant |recent |new )?(?:changes|news|updates)|tell me about|information about|info on)\b/i;

/** "this software" / "that app" with nothing named: the model must ask which one first. */
const UNNAMED_SUBJECT = /\b(?:this|that) (?:software|app|tool|website|platform|product|company|business)\b/i;

/** A link the user wants read (not just a link that appears inside a forwarded thread). */
const READ_VERB = /\b(?:read|summari[sz]e|summary|open|check(?: out)?|look at|what(?:'s| is| does)|tell me|review|go to|visit)\b/i;

/** An explicit request needs evidence from a public source. Keep ordinary internal
 * lookups, pasted threads, browser operations and ambiguous subjects on their own routes. */
export function requiredWebLookup(text: string): "search" | "link" | undefined {
  if (/\b(?:browser|form|interactive elements)\b/i.test(text) || /^(?:>|["“]|if |how (?:would|do|can) i |don['’]?t |do not )/i.test(text.trim())) return;
  if (URL_IN_TEXT.test(text)) {
    if (text.replace(URL_IN_TEXT, "").trim().length < 15 || (READ_VERB.test(text) && !OWN_DATA.test(text))) return "link";
    return;
  }
  const question = externalQuestion(text);
  if (!question || INTERNAL.test(question) || UNNAMED_SUBJECT.test(question)) return;
  if (PUBLIC_INFO.test(question) && (RESEARCH_VERB.test(question) || /\b(?:when|where|which|what|upcoming|next|recommend)\b/i.test(question))) return "search";
  if (/\b(?:search (?:the web|online|the internet)|(?:research|look up|find|check)\b.{1,80}\b(?:online|on the web|on the internet))\b/i.test(question) ||
      (STRONG_EXTERNAL.test(question) && RESEARCH_VERB.test(question))) return "search";
}

// Real arithmetic: % / "percent", or an operator between numbers. "-" and "/" only with spaces
// around them, so time ranges ("3-7"), dates ("11/28") and phone numbers never count.
const MATH =
  /\d[\d,.]*\s*(?:%|percent)|\d\s*(?:[+*×÷^]|\sx\s)\s*\$?\d|\d\s[-/]\s\$?\d|\b(?:calculate|compute|percent(?:age)?|convert|interest|loan payment|markup|margin|average of|sum of|total of|how much is)\b/i;

const DATES =
  /\b(?:how many (?:days|weeks|months|hours|business days)|(?:days?|weeks?) (?:until|till|left|since|from now|after|before|between)|(?:until|till) (?:our|the|my) next|how long (?:until|till|since|ago)|what(?:'s| is)? (?:the )?(?:date|day) (?:is it|today)|what day (?:is|was|will)|today'?s date|current (?:date|time)|what time is it|are we open (?:now|right now)|open right now|in \d+ (?:days|weeks|months)|next (?:scheduled|event|deadline)|thanksgiving|christmas|xmas|memorial day|labor day|independence day|(?:4th|fourth) of july|juneteenth|halloween|veterans'? day|presidents'? day|mlk day|martin luther king day|new year'?s(?: day| eve)?|valentine'?s day)\b/i;

const DATE_UNTIL = /^(?:so\s+)?(?:how many (?:days|weeks|months)|how long|(?:days|weeks) left)\s+(?:is it\s+|are there\s+|do we have\s+)?(?:until|till|til|to|before)\s+(?!(?:our|the|my) next\b)([a-z0-9 '’,/.-]{2,40}?)\s*\??$/i;
const DATE_OF = /^(?:so\s+)?(?:what (?:day|date) is|when is|what's the date (?:of|for)?|what date is)\s+((?:this year'?s |next year'?s |next )?(?:thanksgiving|christmas(?: eve)?|xmas|memorial day|labor day|independence day|(?:the )?(?:4th|fourth) of july|juneteenth|halloween|veterans'? day|presidents'? day|mlk day|martin luther king(?: jr\.?)? day|new year'?s(?: day| eve)?|valentine'?s day)(?: this year| next year| \d{4})?)\s*\??$/i;

const WEB_TOOLS = ["research", "web_search", "web_fetch"];
const usedWeb = (recent: string[]) => recent.some((t) => WEB_TOOLS.includes(t));

/** "this software" with no name anywhere (a capitalized word that does not start a sentence). */
const unnamed = (text: string) => UNNAMED_SUBJECT.test(text) && !/(?<![.!?]\s*|^\s*)\b[A-Z][\w-]*[a-z]/.test(text);

export const offerResearch = ({ text, recentTools }: { text: string; recentTools: string[] }) =>
  // With history, "this software" may refer to the previous turn; without it the model must ask which one.
  (external(text) && !(unnamed(text) && !usedWeb(recentTools))) ||
  (usedWeb(recentTools) && !!externalQuestion(text) && !URL_IN_TEXT.test(text) && !INTERNAL.test(text));
/** web_search is for follow-up lookups after research (research is the first-turn tool for a 4B model). */
export const offerWebSearchFollowUp = ({ recentTools, text }: { text: string; recentTools: string[] }) =>
  usedWeb(recentTools) && !!externalQuestion(text) && !INTERNAL.test(text);
export const offerWebSearch = offerResearch;
export const offerWebFetch = ({ text, recentTools }: { text: string; recentTools: string[] }) =>
  URL_IN_TEXT.test(text) || (usedWeb(recentTools) && !!externalQuestion(text) && !INTERNAL.test(text));
export function missingBusinessOperand(text: string): string | undefined {
  return /\b\d[\d.,]*\s*(?:%|percent)\s+of\s+(?:our|my|the company'?s)\s+((?:(?:monthly|weekly|annual|quarterly|yearly|net|gross)\s+)*(?:revenue|sales|profit|expenses))\s*[?.!]*$/i.exec(text)?.[1];
}
export const offerCalculator = ({ text, recentTools }: { text: string; recentTools: string[] }) =>
  MATH.test(text) || recentTools.includes("calculate");
export const offerDateTime = ({ text, recentTools }: { text: string; recentTools: string[] }) =>
  DATES.test(text) || recentTools.includes("date_time");

/** Map of tool name -> offer predicate, applied at registration in bootstrap. */
export const OFFER: Record<string, (turn: { text: string; recentTools: string[] }) => boolean> = {
  research: offerResearch,
  web_search: offerWebSearch,
  web_fetch: offerWebFetch,
  calculate: offerCalculator,
  date_time: offerDateTime,
};

/** Pre-route at most one call for an unambiguous request. */
export function routeExternal({ text, offeredTools }: { text: string; offeredTools: string[] }): RoutedCall[] | undefined {
  const offered = (t: string) => offeredTools.includes(t);
  if (offered("browser_open") && /\b(?:browser|form|interactive elements)\b/i.test(text)) return undefined;
  const url = URL_IN_TEXT.exec(text)?.[0].replace(/[.,;:!?)\]]+$/, "");
  const onlyLink = !!url && text.replace(URL_IN_TEXT, "").trim().length < 15;
  if (url && offered("web_fetch") && (onlyLink || READ_VERB.test(text))) return [{ name: "web_fetch", arguments: { url } }];
  if (url) return undefined;
  if (offered("research") && external(text) && (RESEARCH_VERB.test(text) || PUBLIC_INFO.test(text)) && !UNNAMED_SUBJECT.test(text)) {
    return [{ name: "research", arguments: { question: externalQuestion(text)!.slice(0, 300) } }];
  }
  // "how many weeks until june 1", "days till christmas", "what day is thanksgiving": exact, run before the model.
  const until = offered("date_time") ? DATE_UNTIL.exec(text.trim()) : null;
  if (until) return [{ name: "date_time", arguments: { op: "until", date: until[1].trim() } }];
  const day = offered("date_time") ? DATE_OF.exec(text.trim()) : null;
  if (day) return [{ name: "date_time", arguments: { op: "resolve", text: day[1].trim() } }];
  if (offered("calculate")) {
    const expression = extractExpression(text);
    if (expression) return [{ name: "calculate", arguments: { expression } }];
  }
  return undefined;
}
