const latest = String.raw`(?:latest|most recent|last saved|current)`;
const schedule = String.raw`(?:(?:staff(?:ing)?|work|shift|team|employee)\s+)?(?:schedule|rota)`;
const draft = String.raw`(?:${schedule}\s+draft|draft\s+(?:of\s+(?:the\s+)?)?${schedule}|staffing draft)`;
const article = String.raw`(?:(?:the|our)\s+)?`;
const assignments = String.raw`(?:who(?:'s| is| was) (?:assigned|scheduled|on it|working)(?: (?:on it|to each shift))?|(?:its |the )?assignments)`;
const read = String.raw`(?:(?:(?:can|could|would) you\s+)?(?:show(?: me)?|read(?: me)?|pull up|open|let me see|view|list|get(?: me)?|give me)|(?:can|could|may) i (?:see|view|read)|what(?:'s| is)\s+(?:in|on))`;
const showLatest = new RegExp(String.raw`^${read}\s+${article}(?:${latest}\s+(?:saved\s+)?(?:${draft}|${schedule})|${draft}\s+(?:we saved|on file))(?:,?\s+and\s+(?:(?:tell|show) me\s+)?${assignments})?$`, "i");
const assignmentsInLatest = new RegExp(String.raw`^(?:${assignments}\s+(?:in|on|for)|who(?:'s| is) on)\s+${article}${latest}\s+(?:${draft}|${schedule})$`, "i");

/** Identifies a request to read one saved staffing draft. Leave date filters and mixed requests to their own routes. */
export function asksForLatestScheduleDraft(text: string): boolean {
  const request = text.trim().replace(/’/g, "'").replace(/(?:,?\s+please)?[.!?]*$/i, "").replace(/^please\s+/i, "").replace(/\s+/g, " ");
  return showLatest.test(request) || assignmentsInLatest.test(request);
}
