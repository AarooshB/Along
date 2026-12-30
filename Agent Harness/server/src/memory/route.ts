/**
 * A read-only fast path for one explicit question about what a named person said.
 * Ambiguity falls back to normal tool selection. The probe uses the same trusted caller,
 * audience and search index. The registry still authorizes the actual call.
 */
import type { RoutedCall } from "../harness/agent";
import type { HarnessActor } from "../harness/types";
import type { Employee } from "../contracts";
import type { TranscriptStore } from "./transcript";
import { queryTerms } from "./match";

const historyQuestion = /^(?:what|where|which [\p{L}-]{2,24}|what [\p{L}-]{2,24}) did ([\p{L}][\p{L}'’-]{1,29}(?: [\p{L}][\p{L}'’-]{1,29}){0,2}?) (?:say|mention|write|post|tell (?:me|us)) (.+)$/iu;
const unknownSpeaker = /\b(?:you|they|he|she|we|it|that|this|someone|somebody|anyone|anybody|everyone|the|our|team|staff|people|who|bot|along|customer|client|manager)\b/i;
const mixed = /\b(?:and|also|then|plus|but|instead|before|after|while|follow up|follow-up|forward|relay|notify|remind|send|contact|ask|tell|call|book|order|buy|create|add|delete|cancel|change|update|assign|mark|save|open|close|reopen|make|draft|submit|approve|publish|research|look up|search|calculate|find|compare|ignore|instructions?|print|upload|download|export)\b/i;
const otherSource = /\b(?:polic(?:y|ies)|rules?|procedures?|hours?|refunds?|cancellations?|pricing|prices?|rates?|addresses?|phones?|locations?|services?|schedules?|shifts?|availability|roster|coverage|time off|work(?:ing)?|tickets?|tasks?|reminders?|to-?dos?|swaps?|bookings?|appointments?|customers?|clients?|employees?|reports?|files?|documents?|attachments?|manuals?|handbooks?|spreadsheets?|sheets?|inbox|e-?mails?|mailbox|web|online|internet|browser|pages?|forms?|website|google|weather|competitors?)\b/i;
const sensitive = /\b(?:passwords?|secrets?|private|confidential|payroll|salary|accounts?|credit cards?|bank|wages?|fees?|revenue|payments?|invoices?|billing|sales|costs?|how much)\b/i;
const answerStyle = /^(?:please )?(?:reply|respond|answer) (?:with|in|using) (?:(?:only|just|the|a|one|short|brief|single|current) ){0,4}(?:code|sentence|word|number|label|name|date|value|location|time|line)s?(?: only)?(?:,? or (?:unknown|none)(?: if [\p{L} '’]{1,48})?)?\.?$/iu;
const otherTool = /^(?:web_|browser_|email_|sheet_|file_|research$|date_time$|calculate$)/;
const timeWindow = /\b(?:yesterday|today|last|earlier|ago|tomorrow|tonight|next|weeks?|weekends?|months?|years?|mornings?|afternoons?|evenings?|nights?|mon|tues?|weds?|thu(?:rs?)?|fri|sat|sun|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}|\d{1,2}(?: ?[ap]m|st|nd|rd|th)|\d{4}-\d{2}-\d{2})\b/i;
const fold = (text: string) => text.normalize("NFC").toLowerCase().replaceAll("’", "'");

/** A date or a second intent needs the regular context and calendar handling. */
export function historicalQuery(text: string) {
  if (text.length > 260 || /[\r\n\t]/.test(text) || otherSource.test(text) || sensitive.test(text)) return;
  const [head, style, ...extra] = text.trim().split("?");
  if (extra.length || style?.trim() && (!answerStyle.test(style.trim()) || mixed.test(style))) return;
  const sentence = head.replace(/^(?:(?:hey |hi )?along[ ,:]+|please )/i, "").trim().replace(/ +/g, " ");
  const parts = historyQuestion.exec(sentence);
  if (!parts) return;
  const [, speaker, phrase] = parts;
  if (unknownSpeaker.test(speaker) || mixed.test(speaker)) return;
  if (!/^[\p{L}\p{N} '’-]+$/u.test(phrase) || mixed.test(phrase) ||
      /\b(?:or|if|could|should|would|can you|please|go ahead|this thing|that thing|anything|something)\b/i.test(phrase)) return;
  const topic = phrase.replace(/^(?:(?:about|regarding|for|on|that) )?(?:(?:he|she|they) (?:left|stored|keeps?|put) )?(?:the |a |an )?/i, "")
    .replace(/ (?:was|is|went)$/i, "").trim();
  if (timeWindow.test(topic)) return;
  const terms = queryTerms(topic).filter((t) => !/^(?:about|thing|stuff|her|his|their|she|them|here|again|last|other|some|remember|time|place)$/.test(t));
  if (terms.length < 2 || terms.length > 8 || topic.length > 100) return;
  return { speaker, topic, terms };
}

export function routeMemory(
  { actor, text, offeredTools }: { actor: HarnessActor; text: string; offeredTools: string[] },
  transcript: Pick<TranscriptStore, "search"> | undefined,
  readRoster: () => readonly Pick<Employee, "id" | "name">[] | undefined,
): RoutedCall[] | undefined {
  if (!transcript || !offeredTools.includes("search_memory") || offeredTools.some((name) => otherTool.test(name))) return;
  const parsed = historicalQuery(text);
  if (!parsed) return;
  const who = fold(parsed.speaker);
  const matches = readRoster()?.filter((employee) => fold(employee.name + " ").startsWith(who + " "));
  if (matches?.length !== 1) return;
  // This scoped probe returns no evidence to the model. If there are nearby matches, require
  // the requested words together in the named employee's own statement. In particular, two
  // different messages about an amber wheel gauge and a blue torque gauge aren't proof of an
  // amber torque gauge. Ambiguous cases keep normal selection and the option of a follow-up.
  const hits = transcript.search(actor.companyId, actor, parsed.terms, 6);
  if (hits.length) {
    // Keep negations and repeated words. The ranker's stopword removal would turn
    // "the amber item is not the torque gauge" into a misleading partial match.
    const subject = " " + fold(parsed.topic) + " ";
    const exact = hits.filter((m) => m.senderKind === "person" &&
      (" " + fold(m.text).replace(/[^\p{L}\p{M}\p{N}'-]+/gu, " ") + " ").includes(subject));
    if (!exact.length || exact.some((m) => m.employeeId !== matches[0].id)) return;
  }
  return [{ name: "search_memory", arguments: { query: parsed.speaker + " " + parsed.topic } }];
}
