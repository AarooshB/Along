/** Offline search provider over an in-memory corpus; ranks by keyword overlap. Used by tests and evals. */
import type { SearchProvider, SearchRequest, SearchResult } from "../types";
import { siteOf } from "../urlSafety";

export interface FixtureEntry {
  url: string;
  title: string;
  snippet: string;
  publishedDate?: string;
  keywords?: string[];
}

const STOP = new Set(["the", "a", "an", "and", "or", "of", "in", "on", "for", "to", "near", "with", "is", "are", "what", "how", "do", "our", "us", "we"]);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9$]+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t));
}

export class FixtureSearchProvider implements SearchProvider {
  readonly name = "fixture";
  readonly method = "GET" as const;
  readonly endpoint = "fixture.search/search";
  /** Queries received (tests assert privacy filtering on these). */
  readonly queries: string[] = [];
  calls = 0;

  constructor(private readonly corpus: FixtureEntry[]) {}

  async search(req: SearchRequest): Promise<SearchResult[]> {
    this.calls++;
    this.queries.push(req.query);
    const q = new Set(tokens(req.query));
    return this.corpus
      .map((e, i) => {
        const words = new Set(tokens([e.title, e.snippet, ...(e.keywords ?? [])].join(" ")));
        let score = 0;
        for (const t of q) if (words.has(t)) score++;
        return { e, i, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .slice(0, req.maxResults)
      .map(({ e }) => ({
        title: e.title,
        url: e.url,
        snippet: e.snippet,
        site: siteOf(e.url),
        ...(e.publishedDate ? { publishedDate: e.publishedDate } : {}),
      }));
  }
}
