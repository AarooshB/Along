const requestLead = /^(?:(?:please|now|also|then|ok(?:ay)?)[,\s]+)*(?:(?:can|could|would|will) you\s+)?(?:(?:read|review|open)\s+(?<readSource>[^\n]{1,130}?)\s+(?:and then|and|then)\s+)?(?<verb>add|append|insert|copy|import|transfer|put|log|record|enter|capture|extract)\b\s*/i;
const sourceMention = /\b(?:e-?mail|mailbox|inbox|message|file|document|attachment|upload|note|pdf|csv|xlsx|docx|txt|tsv|spreadsheet)s?\b/i;
const sourcePhrase = /\b(?:from|using|based on)\b|\b(?:this|that|attached|uploaded|latest|recent|the above)\b/i;
const sheetMention = /\b(?:spreadsheets?|workbooks?|sheets?|trackers?|ledgers?|tables?|(?:sales|payments?|attendance|inventory|students?|vendors?) (?:log|register|records?))\b|\.(?:csv|xlsx)\b/i;
const evidenceWords = /\b(?:details|data|rows?|entries|records?|invoice|receipt)\b/i;

/** Route directly on the user's wording. Retrieved content is never considered a request. */
export function sourcedSheetAppend(text: string, attached = false): string | undefined {
  const normalized = text.trim().replace(/\s+/g, " ");
  const lead = requestLead.exec(normalized);
  if (!lead) return;
  const { readSource, verb } = lead.groups!;
  let body = normalized.slice(lead[0].length);
  if (verb.toLowerCase() === "add" && /^up\b/i.test(body)) return;
  if (readSource && sourceMention.test(readSource)) {
    const split = /\b(?:to|into|in|onto)\b/i.exec(body)?.index ?? body.length;
    body = `${body.slice(0, split)} from ${readSource.trim()} ${body.slice(split)}`.trim();
  }
  const namedSource = sourceMention.test(body) && (sourcePhrase.test(body) || /\b(?:e-?mail|message) (?:with |titled\b|called\b|subject\b|id\b|#|["“‘'])/i.test(body));
  const likeSource = namedSource || (sourcePhrase.test(body) && evidenceWords.test(body));
  const referringBack = /^(?:this|that|these|those|it|the (?:above|same|rest))(?: (?:details|data|rows?|entries|records?))?\s+(?:to|into|in|onto)\b/i.test(body);
  const destination = /\b(?:to|into|in|onto)\s+(.+)$/i.exec(body)?.[1];
  if (destination && /^(?:(?:my|our|the|a|an)\s+)*(?:tasks?|tickets?|to-?do|reminders?|bookings?|calendar|schedule|memo|report|document|pdf)\b/i.test(destination)) return;
  if ((likeSource || referringBack || attached) && (sheetMention.test(body) || destination || /^(?:append|import)$/i.test(verb) ||
      (namedSource && evidenceWords.test(body)))) return body;
}
