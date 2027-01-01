const appendVerb = "add|append|insert|copy|import|transfer|put|log|record|enter|capture|extract";
const politeLead = /^(?:(?:please|now|also|then|ok(?:ay)?)[,\s]+)*(?:(?:can|could|would|will) you\s+(?:please\s+)?)?/i;
const selectLead = /^(?:(?:find|locate|look up|look for|get|check|pull up|read|review|open|take)\s+(?<read>.+?)\s*,?\s+(?:and then|and|then)\s+|use\s+(?<use>.+?)\s+(?:to|and then|and)\s+)/i;
const appendLead = new RegExp(`^(${appendVerb})\\b\\s*`, "i");
const sourceMention = /\b(?:e-?mail|mailbox|inbox|message|file|document|attachment|upload|note|pdf|csv|xlsx|docx|txt|tsv|spreadsheet)s?\b/i;
const sourcePhrase = /\b(?:from|using|based on)\b|\b(?:this|that|attached|uploaded|latest|recent|the above)\b/i;
const fileName = /(?:[\p{L}\p{N}_-]+)\.(?:csv|xlsx|pdf|docx|txt|md)(?=$|[\s,.!?"”’'`])/iu;
const sheetMention = /\b(?:spreadsheets?|workbooks?|sheets?|trackers?|ledgers?|tables?|(?:sales|payments?|attendance|inventory|students?|vendors?) (?:log|register|records?))\b|\.(?:csv|xlsx)\b/i;
const evidenceWords = /\b(?:information|details|data|contents?|rows?|entries|records?|invoice|receipt)\b/i;
const unrelatedDestination = /^(?:(?:my|our|the|a|an)\s+)*(?:tasks?|tickets?|to-?do|reminders?|bookings?|calendar|schedule|memo|report|document|pdf)\b/i;
const selectedContents = /^(?:(?:all|the|this|these)\s+)*(?:contents?|data|details|information|rows?|entries|records?)\s+(?:of|from|in)\s+/i;
const nonInstruction = /^(?:(?:is it (?:possible|okay) to|(?:tell me |explain )?how (?:to|(?:do|can|could|should|would) (?:i|we|you))|what (?:(?:happens|would happen) )?if (?:i|we|you)|(?:can|could|should|may|would) (?:i|we)|(?:do not|don['’]t|never))\s+|(?:if|unless) [^,]{1,160},\s*)/i;

/** Route directly on the user's wording. Retrieved content is never considered a request. */
export function sourcedSheetAppend(text: string, attached = false): { body: string; explicit: boolean } | undefined {
  const request = text.trim().replace(/\s+/g, " ").replace(politeLead, "");
  const condition = nonInstruction.exec(request);
  const body = appendRequestBody(condition ? request.slice(condition[0].length) : request, attached);
  return body === undefined ? undefined : { body, explicit: !condition };
}

function appendRequestBody(request: string, attached: boolean): string | undefined {
  const selection = selectLead.exec(request);
  const action = selection ? request.slice(selection[0].length).replace(/^please\s+/i, "") : request;
  const lead = appendLead.exec(action);
  if (!lead) return;
  const body = action.slice(lead[0].length);
  const verb = lead[1].toLowerCase();
  if (verb === "add" && /^up\b/i.test(body)) return;

  const destinations = [...body.matchAll(/\b(?:to|into|in|onto)\s+/gi)];
  const destination = selection ? destinations[0] : destinations.at(-1);
  const object = body.slice(0, destination?.index).trim();
  const target = destination && body.slice(destination.index + destination[0].length);
  if (target && unrelatedDestination.test(target) && !/(?:\.(?:csv|xlsx)|\b(?:spreadsheet|workbook|sheet))[.!?]*$/i.test(target)) return;
  if (selection) {
    const named = (selection.groups?.read ?? selection.groups?.use ?? "").trim().replace(selectedContents, "");
    if (!sourceMention.test(named) && !fileName.test(named)) return;
    return `${object ? object + " " : ""}from ${named}${destination ? " " + body.slice(destination.index) : ""}`;
  }

  const namedSource = sourceMention.test(object) && (sourcePhrase.test(object) ||
    /\b(?:e-?mail|message) (?:with |titled\b|called\b|subject\b|id\b|#|["“‘'])/i.test(object));
  const likeSource = namedSource || fileName.test(object) || selectedContents.test(object) ||
    (sourcePhrase.test(object) && evidenceWords.test(object));
  const referringBack = /^(?:this|that|these|those|it|the (?:above|same|rest))(?: (?:details|data|rows?|entries|records?))?$/i.test(object);
  if ((likeSource || referringBack || attached) && (sheetMention.test(body) || target || /^(?:append|import)$/.test(verb) ||
      (namedSource && evidenceWords.test(object)))) return body;
}
