import type { ToolRegistry } from "./toolRegistry";

export interface SelectionInput {
  text: string;
  recentTools: string[];
  companyHints?: string;
  /** Read tools whose data probe found the request's terms in this company's own data. */
  probeHits?: ReadonlySet<string>;
  /** The user's earlier messages, oldest first (follow-up writes). */
  priorUserTexts?: string[];
}

/** The current message asks for this write, directly or as a follow-up to the user's last two messages. */
export function writeRequested(
  tool: { intent?: (text: string) => boolean; followUpIntent?: (text: string, prior: string[]) => boolean },
  text: string, priorUserTexts: string[],
): boolean {
  if (requestedWrite(text, tool.intent)) return true;
  const followUp = tool.followUpIntent;
  const prior = priorUserTexts.slice(-2);
  return !!followUp && prior.length > 0 && requestedWrite(text, (clause) => followUp(clause, prior));
}

/** Small synonym groups let requests match the capability without naming a tool. */
const domains: Record<string, RegExp> = {
  schedule: /\b(schedul\w*|roster|shifts?|staffing|coverage|availability|unavailable|who(?:'s| is) working)\b/i,
  tickets: /\b(tasks?|to[- ]?dos?|tickets?|remind\w*|assign\w*|due|completed?|ask \w+ to|have \w+|should|needs? to)\b/i,
  profile: /\b(company|business|polic(?:y|ies)|rules?|procedures?|hours?|open(?:ing)?|clos(?:e|ing)|refund\w*|cancell?ation|address|location|services?|prices?|billing|tuition|about us)\b/i,
  memory: /\b(remember|recall|earlier|previous|last time|mentioned|did .* say|preference|we discussed)\b/i,
  documents: /\b(report|memo|document|docs?|handbook|guide|summary|brief|proposal|invoices?|sop|pdf|docx|word document|markdown|write.up|one.pager|handouts?|flyers?|checklists?|brochures?|agenda|minutes)\b/i,
  files: /\b(files?|attachments?|uploaded|handbook|manual|docx|pdf|pptx|slides?|screenshots?|photos?|png|jpe?g|documents?|agreements?|contracts?|lease|on file)\b/i,
  // Money, payment and record words: owners rarely say "spreadsheet" when they ask about their numbers.
  spreadsheets: /\b(spreadsheets?|workbooks?|sheets?|tables?|xlsx|csv|revenue|earn\w*|income|sales|takings|brought in|bring in|made|ledger|register|trackers?|records?|logs?|rows?|cells?|payments?|paid|unpaid|owe[sd]?|owing|outstanding|balances?|bill(?:ed|ing)?|tally|totals?|averages?|charts?|graphs?|student list|how much|how many)\b/i,
  email: /\b(e-?mails?|inbox|mailbox|mail|messages?|correspondence|outreach|draft (?:a )?reply|reply|write back|respond|a (?:quick )?(?:note|line))\b/i,
  browser: /\b(browser|web ?form|page elements?|navigate|click|fill (?:the |this |a )?form)\b/i,
};

/** The user naming a source outright ("the files I uploaded", "my inbox") overrides missing probe evidence. */
const EXPLICIT_SOURCE: Record<string, RegExp> = {
  files: /\b(?:files?|uploaded|uploads?|attachments?|handbook|manual|pdf|docx|pptx|screenshots?|photos?|png|jpe?g|on file)\b/i,
  email: /\b(?:e-?mails?|inbox|mailbox)\b/i,
  spreadsheets: /\b(?:spreadsheets?|sheets?|workbooks?|csv|xlsx|trackers?|ledgers?)\b/i,
};

const FOLLOW_UP = /\b(another|that|those|same|it|there|their|more|again|instead|second|latest|also|what about|go ahead)\b/i;
const ACKNOWLEDGEMENT = /^(?:h(?:i|ey|iya)|hello|yo|sup|good (?:morning|evening)|thanks?(?: you)?(?: so much)?|thx|ty|ok(?:ay)?|great|cool|got it|goodbye)[\s.!🙂👍]*$/iu;

export function isSimpleAcknowledgement(text: string): boolean {
  return ACKNOWLEDGEMENT.test(text.trim());
}

function terms(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function mentions(word: string, request: Set<string>): boolean {
  return request.has(word) || (word.length >= 4 && (request.has(`${word}s`) || request.has(`${word}es`)));
}

/** Only affirmative, user-authored action clauses can authorize a model-proposed write. */
export function requestedWrite(text: string, intent?: (text: string) => boolean): boolean {
  if (!intent) return false;
  // A text wrapped entirely in one pair of quotes is the user's own request (live 2026-12-13), not quoted
  // material inside a request. Quotes inside a larger text still never authorize a write.
  const whole = /^\s*(?:"([^"\n]+)"|“([^”]+)”)\s*$/.exec(text);
  if (whole) text = whole[1] ?? whole[2];
  const instructions = text.replace(/```[\s\S]*?```|“[^”]*”|"[^"\n]*"|^>.*$/gm, " ")
    // "Mr. Ahmed" is one clause: abbreviation dots are not sentence ends.
    .replace(/\b(Mr|Mrs|Ms|Mx|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e)\./gi, "$1");
  // A sentence ends at punctuation followed by space or the end, never inside an address or URL (raj.patel@example.test).
  return instructions.split(/[;!?\n]|\.(?=\s|$)|\b(?:but|instead)\b/i).some((part) => {
    const clause = part.split(/\b(?:don['’]t|do not|never|avoid|without|unless)\b/i)[0];
    if (/^\s*(?:(?:please|just)\s+)?(?:explain|describe|suppose|imagine|how (?:would|do|can|should)|what (?:would|if|should)|should (?:I|we)|if (?:I|we|you)|(?:I|we)(?:['’]ll| will| am going to|['’]m going to| are going to|['’]re going to))\b/i.test(clause)) return false;
    return intent(clause);
  });
}

export function rankTools(registry: ToolRegistry, eligible: string[], turn: SelectionInput, dynamic: boolean, focused: boolean) {
  const request = terms(turn.text);
  const previous = new Set(turn.recentTools);
  const followUp = FOLLOW_UP.test(turn.text) || request.size <= 4;
  const activeCategories = new Set(turn.recentTools.map((name) => registry.get(name)?.metadata.category));
  const fixed: string[] = [];
  const ranked: Array<{ name: string; score: number }> = [];
  for (const name of eligible) {
    const tool = registry.get(name)!;
    if (!tool.metadata.business && (focused || !dynamic || !tool.metadata.selectable || tool.offer)) {
      fixed.push(name);
      continue;
    }
    if (isSimpleAcknowledgement(turn.text)) continue;
    const { category, keywords, business, effect } = tool.metadata;
    const intent = business && effect !== "none" ? writeRequested(tool, turn.text, turn.priorUserTexts ?? []) : tool.intent?.(turn.text) ?? false;
    // A follow-up cannot grant new write authority. Its explicit request still needs to match the tool.
    if (business && effect !== "none" && !intent) continue;
    if (business && !dynamic) {
      fixed.push(name);
      continue;
    }
    const categoryMatch = domains[category]?.test(turn.text) ?? false;
    const lexical = (keywords ?? []).filter((word) => mentions(word, request)).length;
    const probed = turn.probeHits?.has(name) ?? false;
    const context = categoryMatch || lexical || probed || (followUp && activeCategories.has(category));
    const company = turn.companyHints ?? "";
    const domainBoost = category === "spreadsheets" && /\b(tutor\w*|retail|cafe|restaurant|shop)\b/i.test(company) && /\b(student|sales|tuition|stock|payments?|revenue)\b/i.test(turn.text);
    const score = Number(intent) * 12 + lexical * 3 + Number(categoryMatch) * 2 + Number(domainBoost) * 2 +
      Number(followUp && previous.has(name)) * 4 + Number(followUp && activeCategories.has(category)) + Number(probed) * 5;
    if ((context || intent) && score > 0) ranked.push({ name, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  // Evidence beats vocabulary: when probes found the request in one source (the mailbox) and found
  // nothing in another probed source (files), the source without evidence waits in the fallback.
  const hits = turn.probeHits ?? new Set<string>();
  const evidenced = new Set([...hits].map((name) => registry.get(name)?.metadata.category));
  // Categories whose data was probed this turn (some eligible read tool in them has a probe).
  const probed = new Set(eligible.flatMap((name) => { const t = registry.get(name); return t?.probe && !t.mutating ? [t.metadata.category] : []; }));
  const withoutEvidence = (name: string) => {
    const tool = registry.get(name)!;
    const category = tool.metadata.category;
    return hits.size > 0 && !tool.mutating && probed.has(category) && !evidenced.has(category) && !EXPLICIT_SOURCE[category]?.test(turn.text);
  };
  const preferred = ranked.filter((r) => !withoutEvidence(r.name));
  const deferred = ranked.filter((r) => withoutEvidence(r.name));
  ranked.splice(0, ranked.length, ...preferred, ...deferred);
  const deferredCount = deferred.length;
  // Strong multi-step requests retain a small set of worker tools. The rest can be exposed once on recovery.
  const primary = ranked.slice(0, Math.min(fixed.length ? 6 : 7, ranked.length - deferredCount)).map(({ name }) => name);
  return { offered: [...fixed, ...primary], fallback: ranked.slice(primary.length, primary.length + 3).map(({ name }) => name) };
}
