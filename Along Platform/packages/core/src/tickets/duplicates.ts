import type { TicketCategory } from './enums';
import type { Ticket } from './domain';

export interface DuplicateCandidate {
  title: string;
  details: string;
  category: TicketCategory;
}

export interface DuplicateMatch {
  ticketId: string;
  score: number;
}

/**
 * Finds an open ticket that a new report probably duplicates. The caller passes only open
 * tickets from the same tenant and the last 48 hours; implementations must also never match
 * across categories. Milestone T uses keyword overlap; embeddings can replace it behind this
 * interface.
 */
export interface DuplicateDetector {
  findMatch(candidate: DuplicateCandidate, open: Ticket[]): Promise<DuplicateMatch | null>;
}

const STOPWORDS = new Set(
  `a an the we we're were are is it its it's i i'm im you our my me us they them this that these
  those there here of for to in on at by with and or but so some any more most need needs needed
  please can could would someone somebody anyone almost nearly totally completely out low running
  short again still just really very get got have has had be been do does did not no yes ok hey
  hi fyi all also too from up down off over about into as print printed restock fix broken
  working work isn't doesn't won't can't`.split(/\s+/),
);

const stem = (w: string): string =>
  w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, '') : w.replace(/s$/, '');

/** Normalized keyword set: lowercase, punctuation stripped, stopwords dropped, light stemming. */
export function keywords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(/[^a-z0-9']+/)) {
    const w = raw.replace(/^'+|'+$/g, '');
    if (!w || STOPWORDS.has(w)) continue;
    out.add(stem(w));
  }
  return out;
}

/** Overlap coefficient |A∩B| / min(|A|,|B|), so a short second report can match a long first one. */
export function overlapScore(a: Set<string>, b: Set<string>): { score: number; shared: number } {
  if (a.size === 0 || b.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return { score: shared / Math.min(a.size, b.size), shared };
}

export class KeywordOverlapDetector implements DuplicateDetector {
  constructor(
    private readonly threshold = 0.6,
    private readonly minShared = 2,
  ) {}

  findMatch(candidate: DuplicateCandidate, open: Ticket[]): Promise<DuplicateMatch | null> {
    const mine = keywords(`${candidate.title} ${candidate.details}`);
    let best: DuplicateMatch | null = null;
    for (const t of open) {
      if (t.category !== candidate.category) continue;
      const { score, shared } = overlapScore(mine, keywords(`${t.title} ${t.details}`));
      if (shared < this.minShared || score < this.threshold) continue;
      if (!best || score > best.score) best = { ticketId: t.id, score };
    }
    return Promise.resolve(best);
  }
}
