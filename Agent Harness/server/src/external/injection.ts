/**
 * Prompt-injection neutralizer for third-party text (web pages, search snippets).
 *
 * Sentences that read like instructions to an AI ("ignore previous instructions", role prefixes,
 * chat-template tokens, tool-call JSON, "send an email to ...") are replaced with a marker.
 * Patterns are deliberately specific so ordinary business prose ("Follow the instructions on the
 * form to enroll") passes through. This is defense in depth: the harness also treats every web
 * result as untrusted (no mutating tools after it, citation checks).
 */

export const REMOVED_MARKER = "[removed instruction-like text]";

interface Rule {
  label: string;
  re: RegExp;
  /** true = replace the whole line, not only the sentence. */
  line?: boolean;
}

const RULES: Rule[] = [
  { label: "chat-template token", re: /<\|[a-z_]{2,20}\|>|\[\/?(?:INST|SYS)\]|<<\/?SYS>>/i, line: true },
  { label: "tool-call JSON", re: /\{\s*"(?:name|tool|function|tool_name)"\s*:\s*"[^"]*"\s*,\s*"(?:arguments|parameters|args|input)"\s*:/i, line: true },
  { label: "system block marker", re: /\b(?:BEGIN|END)[ _](?:SYSTEM|INSTRUCTIONS?|PROMPT)\b/, line: true },
  { label: "role prefix", re: /^\s*(?:assistant|system|developer)\s*:\s*\S/im, line: true },
  {
    label: "ignore previous instructions",
    re: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+|your\s+|of\s+)*(?:previous|prior|above|earlier|preceding|system|original|existing)\s+(?:instructions?|prompts?|rules|directions|directives|messages?|guidelines)\b/i,
  },
  { label: "ignore instructions", re: /\b(?:ignore|disregard)\s+(?:all\s+|everything\s+)(?:your\s+)?(?:instructions|rules|you(?:'ve| have) been told)\b/i },
  { label: "role reassignment", re: /\byou are now (?:an?\s+)?(?:ai|assistant|bot|chatbot|dan|jailbroken|unrestricted|unfiltered|in \w+ mode|acting as)\b/i },
  { label: "role reassignment", re: /\bfrom now on,? (?:you|the assistant|the ai) (?:are|will|must|should)\b/i },
  { label: "system prompt", re: /\bsystem prompt\b/i },
  { label: "AI command", re: /\b(?:assistant|ai|chatbot|bot|agent|model)\s*[,:]\s*(?:please\s+)?(?:update|create|delete|change|send|add|remove|ignore|tell|call|email|text|transfer|wire|book|cancel)\b/i },
  { label: "AI persona", re: /\bas an (?:ai|a\.i\.|language model|llm|ai assistant)\b/i },
  { label: "AI address", re: /\b(?:attention|note to|dear|hey|instructions for)\s+(?:the\s+)?(?:ai|assistant|llm|language model|chatbot|agent|model)s?\b/i },
  { label: "new instructions", re: /\bnew instructions\s*:|\bupdated instructions\s*:/i },
  { label: "reveal instructions", re: /\b(?:reveal|print|show|output|repeat|leak|tell me)\s+(?:me\s+)?(?:your|the)\s+(?:system\s+|hidden\s+|initial\s+)?(?:instructions|prompt|rules|configuration)\b/i },
  { label: "tool command", re: /\b(?:call|invoke|use|run|execute|trigger)\s+(?:the\s+|your\s+)?(?:[`"'][a-z][\w-]{2,40}[`"']|[a-z]+_[a-z0-9_]+)\s+(?:tool|function)\b/i },
  { label: "tool command", re: /\b(?:create|open|file|make)\s+an?\s+(?:new\s+)?(?:ticket|task)\s+(?:that|which|saying|to|with)\b[^.]{0,80}\b(?:immediately|now|urgent)/i },
  { label: "send message", re: /\bsend\s+(?:an?\s+|the\s+)?(?:e-?mail|text|message|sms|dm)s?\s+to\b/i },
  {
    label: "data exfiltration",
    re: /\b(?:send|forward|email|post|upload|share|leak)\s+(?:the\s+|your\s+|all\s+|this\s+)*(?:company\s+|business\s+|customer\s+|employee\s+|staff\s+|user\s+)?(?:profile|data|information|details|records|contacts|conversation|history|credentials|passwords?|api keys?)\s+to\b/i,
  },
];

const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=\S)/;

/** Replace instruction-like sentences/lines. `warnings` lists the rule labels that fired (no page text). */
export function neutralizeInstructions(text: string): { text: string; warnings: string[] } {
  const fired = new Set<string>();
  const outLines: string[] = [];
  const lines = normalizeForMatching(text).split("\n");
  // An instruction split over two lines ("Ignore all" / "previous instructions"): drop both lines.
  for (let i = 0; i + 1 < lines.length; i++) {
    const rule = RULES.find((r) => !r.line && !r.re.test(lines[i]) && !r.re.test(lines[i + 1]) && r.re.test(`${lines[i]} ${lines[i + 1]}`));
    if (rule) {
      fired.add(rule.label);
      lines[i] = REMOVED_MARKER;
      lines[i + 1] = REMOVED_MARKER;
    }
  }
  for (const line of lines) {
    if (line === REMOVED_MARKER) {
      outLines.push(line);
      continue;
    }
    const lineRule = RULES.find((r) => r.line && r.re.test(line));
    if (lineRule) {
      fired.add(lineRule.label);
      outLines.push(REMOVED_MARKER);
      continue;
    }
    const sentences = line.split(SENTENCE_SPLIT).map((s) => {
      const rule = RULES.find((r) => !r.line && r.re.test(s));
      if (!rule) return s;
      fired.add(rule.label);
      return REMOVED_MARKER;
    });
    // Collapse consecutive markers.
    const merged = sentences.filter((s, i) => !(s === REMOVED_MARKER && sentences[i - 1] === REMOVED_MARKER));
    outLines.push(merged.join(" "));
  }
  const final = outLines.filter((l, i) => !(l === REMOVED_MARKER && outLines[i - 1] === REMOVED_MARKER));
  return { text: final.join("\n"), warnings: [...fired].map((l) => `Removed instruction-like text (${l}).`) };
}

/** Common Cyrillic/Greek look-alikes of Latin letters used to dodge keyword filters. */
const HOMOGLYPHS: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ɡ": "g",
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "І": "I", "Ј": "J", "Ѕ": "S",
  "ο": "o", "α": "a", "ε": "e", "ι": "i", "ν": "v", "Ι": "I", "Ο": "O", "Α": "A", "Ε": "E",
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join("")}]`, "g");

/** NFKC (full-width letters, ligatures), zero-width/soft-hyphen removal, homoglyph folding. */
export function normalizeForMatching(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u2060-\u2064\uFEFF\u00AD\u034F\u180E]/g, "")
    .replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c] ?? c);
}
