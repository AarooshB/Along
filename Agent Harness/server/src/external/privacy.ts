/**
 * Outbound query privacy: strip personal and business-sensitive details before a query leaves
 * the server for a third-party search provider. `redactions` lists categories, never values.
 */

const CATEGORY_RULES: [string, RegExp][] = [
  ["url_query", /\bhttps?:\/\/([^\s/?#]+)[^\s?#]*\?\S*/gi], // replaced by the bare host below
  ["email", /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g],
  ["ssn", /\b\d{3}-\d{2}-\d{4}\b/g],
  ["card_number", /\b\d(?:[ -]?\d){12,18}\b/g],
  ["phone", /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g],
  ["amount", /(?:[$€£]\s?\d[\d,]*(?:\.\d+)?(?:\s?[kKmM]\b)?|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|usd|bucks)\b)/gi],
  [
    "address",
    /(?<![\d.,$])\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|way|court|ct|place|pl|terrace|parkway|pkwy|highway|hwy)\b\.?(?:\s*(?:#|apt\.?|suite|ste\.?|unit)\s*[\w-]+)?/gi,
  ],
];

const PERSON_CONTEXT =
  /\b((?:(?:invoice|payment|bill|balance|message|email|text|call|complaint|refund)s?\s+(?:from|to|for|of))|(?:parent|mom|dad|mother|father|guardian|student|client|customer|tutor|employee|family)(?:\s+named)?|(?:mr|mrs|ms|miss|dr)\.?)\s+[A-Z][a-z]+(?:[\s-]+[A-Z][a-z]+)?(?:'s)?/g;

/** People named in a message with context ("invoice from Jane Parker") — added to sensitive terms. */
export function personNamesIn(text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(new RegExp(PERSON_CONTEXT.source, "g"))) {
    const name = m[0].slice(m[1].length).trim().replace(/'s$/, "");
    names.push(name, ...name.split(/[\s-]+/).filter((p) => p.length >= 3));
  }
  return names;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeQuery(query: string, opts: { sensitiveTerms?: string[] } = {}): { query: string; redactions: string[] } {
  const redactions = new Set<string>();
  let q = query;
  for (const [category, re] of CATEGORY_RULES) {
    q = q.replace(re, (_m, host?: string) => {
      redactions.add(category);
      return category === "url_query" && typeof host === "string" ? host : " ";
    });
  }
  // A person introduced by context ("invoice from Jane Parker", "parent Maria Lopez", "Mrs. Chen"),
  // even when they are not on the roster (customers, parents, students).
  q = q.replace(PERSON_CONTEXT, (_m, lead: string) => {
    redactions.add("name");
    return `${lead} `;
  });
  const terms = [...new Set((opts.sensitiveTerms ?? []).map((t) => t.trim()).filter((t) => t.length >= 2))].sort(
    (a, b) => b.length - a.length, // longer first: "Priya Shah" before "Priya"
  );
  for (const term of terms) {
    const re = new RegExp(`(?<![\\w])${escapeRe(term)}(?:'s)?(?![\\w])`, "gi");
    if (re.test(q)) {
      redactions.add("name");
      q = q.replace(re, " ");
    }
  }
  q = q.replace(/\s+/g, " ").replace(/\s+([,?.!])/g, "$1").replace(/([,;])(?:\s*[,;])+/g, "$1").replace(/^[\s,.;:-]+|[\s,;:-]+$/g, "").trim();
  if (q.length > 200) q = q.slice(0, 200).replace(/\s+\S*$/, "").trim();
  return { query: q, redactions: [...redactions] };
}
