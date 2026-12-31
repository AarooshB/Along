/**
 * Keyword matching for recall. Still no vectors, but it covers what plain grep misses: rare words count for
 * more than common ones (inverse document frequency), a typo still matches, and words the background job
 * added for a fact match a little less than the fact's own.
 */
import { addDays, isValidDate, WEEKDAYS, weekdayOf } from "../util/dates";
import { clip, keywords } from "./extract";

/** Damerau–Levenshtein distance, giving up past `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
      best = Math.min(best, row[j]);
    }
    if (best > max) return max + 1;
    before = previous;
    previous = row;
  }
  return previous[b.length];
}

/** 1 for the same word, less for a shared stem or a likely typo, 0 for unrelated words. */
export function similarity(term: string, word: string): number {
  if (term === word) return 1;
  if (/\d/.test(term + word)) return 0;
  if (term.length >= 4 && word.length >= 4 && (word.startsWith(term) || term.startsWith(word))) return 0.85;
  if (term[0] !== word[0] || Math.min(term.length, word.length) < 5 || term.length > 40) return 0;
  const max = term.length >= 9 ? 2 : 1;
  return distance(term, word, max) <= max ? 0.6 : 0;
}

export interface Doc { words: string[]; extra?: string[]; names?: string[] }

/** Scores each doc against the terms; 0 means no match. */
export function rank(terms: string[], docs: Doc[]): { score: number; hits: number }[] {
  const strengths = terms.map((term) => {
    const cache = new Map<string, number>();
    return (word: string) => {
      const saved = cache.get(word);
      if (saved !== undefined) return saved;
      const score = similarity(term, word);
      cache.set(word, score);
      return score;
    };
  });
  // Count document frequency in the same pass. An exact word already
  // outranks all remaining words and aliases.
  const frequency = terms.map(() => 0);
  const table = docs.map((doc) => strengths.map((strength, i) => {
    let best = 0;
    for (const word of doc.words) {
      best = Math.max(best, strength(word));
      if (best === 1) break;
    }
    if (best < 0.7 && doc.extra) for (const w of doc.extra) best = Math.max(best, strength(w) * 0.7);
    if (best > 0) frequency[i]++;
    return best;
  }));
  const weight = frequency.map(seen => Math.log(1 + (docs.length - seen + 0.5) / (seen + 0.5)));
  // A numbered receipt or ticket must match exactly. Partial lexical overlap cannot identify it.
  const identifiers = terms.flatMap((term, i) => /\d/.test(term) ? [i] : []);
  return table.map((row, i) => {
    const names = docs[i].names;
    // "Lena parking garage" is a question about parking. Lena's unrelated lunch isn't evidence.
    const onlyName = names && terms.some((t) => !names.includes(t)) &&
      row.every((score, j) => !score || names.includes(terms[j]));
    if (onlyName || identifiers.some((j) => row[j] !== 1)) return { score: 0, hits: 0 };
    return { score: row.reduce((sum, s, j) => sum + s * weight[j], 0), hits: row.filter((s) => s > 0).length };
  });
}

const COUNT: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, "a couple of": 2, "a few": 3 };

/** When something was said, if the question gives a time: "yesterday", "last week", "last friday", "3 days ago". */
export function timeIn(query: string, today: string): { from: string; to: string; rest: string } | undefined {
  const q = query.toLowerCase();
  const monday = addDays(today, -WEEKDAYS.indexOf(weekdayOf(today)));
  const cut = (m: RegExpExecArray, from: string, to: string) => ({ from, to, rest: q.replace(m[0], " ") });
  let m: RegExpExecArray | null;
  if ((m = /\byesterday\b/.exec(q))) return cut(m, addDays(today, -1), addDays(today, -1));
  if ((m = /\b(?:earlier )?today\b/.exec(q))) return cut(m, today, today);
  if ((m = /\blast week\b/.exec(q))) return cut(m, addDays(monday, -7), addDays(monday, -1));
  if ((m = /\blast month\b/.exec(q))) {
    const end = addDays(today, -Number(today.slice(8)));
    return cut(m, end.slice(0, 8) + "01", end);
  }
  if ((m = /\blast year\b/.exec(q))) {
    const year = Number(today.slice(0, 4)) - 1;
    return cut(m, `${year}-01-01`, `${year}-12-31`);
  }
  if ((m = /\b(on|from) (\d{4}-\d{2}-\d{2})\b/.exec(q))) {
    // "Who is off on DATE?" targets that shift. "Messages from DATE" targets when we heard it.
    if (m[1] === "on" && /\b(?:off|out|absent|unavailable|available|working|work|shift|scheduled|away)\s*$/.test(q.slice(0, m.index))) return undefined;
    // The upper bound needs the following midnight, also with a four-digit UTC year.
    const year = Number(m[2].slice(0, 4));
    if (year >= 1000 && year < 9999 && isValidDate(m[2])) return cut(m, m[2], m[2]);
  }
  if ((m = /\b(\d+|a few|a couple of|a|one|two|three|four) (day|week)s? ago\b/.exec(q))) {
    const days = (COUNT[m[1]] ?? Number(m[1])) * (m[2] === "week" ? 7 : 1);
    if (days > 365_000) return undefined;
    const slack = m[2] === "week" || m[1].startsWith("a ") ? 3 : 0;
    return cut(m, addDays(today, -days - slack), addDays(today, -days + slack));
  }
  if ((m = /\blast (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.exec(q))) {
    const back = (WEEKDAYS.indexOf(weekdayOf(today)) - WEEKDAYS.indexOf(m[1] as (typeof WEEKDAYS)[number]) + 7) % 7 || 7;
    return cut(m, addDays(today, -back), addDays(today, -back));
  }
  return undefined;
}

// Keep even #1 for exact retrieval without changing how consolidation groups facts.
export const wordsOf = (text: string): string[] => keywords(text, true);

/** A pasted transcript must not turn into thousands of SQL clauses or edit-distance calculations. */
export function queryTerms(text: string): string[] {
  return wordsOf(text.slice(0, 4000)).filter((word) => word.length <= 100 &&
    !/^(?:said|say|mentioned|mention|remember|recall|messages?|earlier|texts?|tell|told|what's|where's)$/.test(word)).slice(0, 12);
}

/** Preserve the matching evidence in a long text instead of returning an unrelated opening line. */
export function excerpt(text: string, terms: string[], budget: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  if (one.length <= budget || !terms.length) return clip(one, budget);
  let at = 0, best = 0;
  for (const match of one.matchAll(/\S+/g)) {
    for (const word of wordsOf(match[0])) for (const term of terms) {
      const score = similarity(term, word) * term.length;
      if (score > best) { at = match.index; best = score; }
    }
  }
  if (at < budget / 2) return clip(one, budget);
  const start = Math.min(at - Math.floor(budget / 3), one.length - budget + 1);
  return "…" + clip(one.slice(start), budget - 1);
}
