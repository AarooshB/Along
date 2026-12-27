/**
 * Keyword matching for recall. Still no vectors, but it covers what plain grep misses: rare words count for
 * more than common ones (inverse document frequency), a typo still matches, and words the background job
 * added for a fact match a little less than the fact's own.
 */
import { addDays, WEEKDAYS, weekdayOf } from "../util/dates";
import { keywords } from "./extract";

/** Damerau–Levenshtein distance, giving up past `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

/** 1 for the same word, less for a shared stem or a likely typo, 0 for unrelated words. */
export function similarity(term: string, word: string): number {
  if (term === word) return 1;
  if (term.length >= 4 && word.length >= 4 && (word.startsWith(term) || term.startsWith(word))) return 0.85;
  if (/\d/.test(term + word) || term[0] !== word[0] || Math.min(term.length, word.length) < 5) return 0;
  const max = term.length >= 9 ? 2 : 1;
  return distance(term, word, max) <= max ? 0.6 : 0;
}

export interface Doc { words: string[]; extra?: string[] }

/** Scores each doc against the terms; 0 means no match. */
export function rank(terms: string[], docs: Doc[]): { score: number; hits: number }[] {
  const strength = (doc: Doc, term: string) => Math.max(0, ...doc.words.map((w) => similarity(term, w)), ...(doc.extra ?? []).map((w) => similarity(term, w) * 0.7));
  const table = docs.map((doc) => terms.map((t) => strength(doc, t)));
  const weight = terms.map((_, i) => {
    const seen = table.filter((row) => row[i] > 0).length;
    return Math.log(1 + (docs.length - seen + 0.5) / (seen + 0.5));
  });
  return table.map((row) => ({ score: row.reduce((sum, s, i) => sum + s * weight[i], 0), hits: row.filter((s) => s > 0).length }));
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
  if ((m = /\blast month\b/.exec(q))) return cut(m, addDays(today, -62), addDays(today, -Number(today.slice(8))));
  if ((m = /\b(\d+|a few|a couple of|a|one|two|three|four) (day|week)s? ago\b/.exec(q))) {
    const days = (COUNT[m[1]] ?? Number(m[1])) * (m[2] === "week" ? 7 : 1);
    const slack = m[2] === "week" || m[1].startsWith("a ") ? 3 : 0;
    return cut(m, addDays(today, -days - slack), addDays(today, -days + slack));
  }
  if ((m = /\blast (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.exec(q))) {
    const back = (WEEKDAYS.indexOf(weekdayOf(today)) - WEEKDAYS.indexOf(m[1] as (typeof WEEKDAYS)[number]) + 7) % 7 || 7;
    return cut(m, addDays(today, -back), addDays(today, -back));
  }
  return undefined;
}

export const wordsOf = (text: string): string[] => keywords(text);
