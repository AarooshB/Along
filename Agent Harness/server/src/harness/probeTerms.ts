/**
 * Content terms for data-aware tool selection probes. A probe asks "does this company's own data
 * mention what the user is talking about?" so generic request words must not count as evidence.
 */
const STOP = new Set(`
a about after again all also am an and any anyone anything are as ask at be been before behind being but by can could
did do does doing done each else even ever every few find for from get give go going good got had has have having he
her here him his how i if in into is it its just know last let like look make made many me more most much my need new
next no not now of off on once one only or other our out over own please pull put quick really right same say see send
she short should show so some still such sum tell than thanks that the their them then there these they thing things
this those through to today told too up us use very want was we week were what when where which while who whom why will
with would yes yet you your month year day days so far
`.split(/\s+/).filter(Boolean));

/** Lowercase content words (≥ 3 letters, not generic), singularized and de-possessived. Bounded. */
export function contentTerms(text: string, max = 8): string[] {
  const words = text.normalize("NFKC").toLowerCase().replace(/['’]s\b|['’]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  for (const word of words) {
    if (word.length < 3 || STOP.has(word) || /^\d+$/.test(word)) continue;
    out.add(singular(word));
    if (out.size >= max) break;
  }
  return [...out];
}

export function singular(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ses|xes|ches|shes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}
