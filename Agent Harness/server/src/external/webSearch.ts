/**
 * WebSearchService: provider-neutral search with timeout, TTL/LRU cache, result dedupe, snippet
 * injection neutralization and one ExternalCallLog per provider call or cache hit.
 * Empty results are a normal outcome (returns []), not an error.
 */
import { TtlCache } from "./cache";
import { neutralizeInstructions } from "./injection";
import { WebError, type ExternalCallLog, type SearchProvider, type SearchResult, type WebSearchConfig } from "./types";
import { normalizeUrlForDedupe, siteOf } from "./urlSafety";
import { raceAbort, timeoutSignal, toWebError } from "./util";

export interface WebSearchOptions {
  maxResults?: number;
  signal?: AbortSignal;
  log?: (e: ExternalCallLog) => void;
}

export interface WebSearchResponse {
  results: SearchResult[];
  provider: string;
  cached: boolean;
}

export class WebSearchService {
  readonly config: WebSearchConfig;
  private readonly provider?: SearchProvider;
  private readonly clock: () => number;
  private readonly cache: TtlCache<SearchResult[]>;

  constructor(opts: { config: WebSearchConfig; provider?: SearchProvider; clock?: () => number }) {
    this.config = opts.config;
    this.provider = opts.provider;
    this.clock = opts.clock ?? Date.now;
    this.cache = new TtlCache(opts.config.cacheTtlMs, opts.config.cacheMaxEntries, this.clock);
  }

  get available(): boolean {
    return this.config.enabled && !!this.provider;
  }

  get providerName(): string {
    return this.provider?.name ?? "none";
  }

  async search(query: string, opts: WebSearchOptions = {}): Promise<WebSearchResponse> {
    const provider = this.provider;
    if (!this.config.enabled || !provider) throw new WebError("disabled", "Web search is turned off.");
    const q = query.replace(/\s+/g, " ").trim();
    if (!q) return { results: [], provider: provider.name, cached: false };
    const cap = Math.max(1, this.config.maxResults);
    const maxResults = Math.min(cap, Math.max(1, Math.floor(opts.maxResults ?? cap)));
    const meta = provider as Partial<{ method: "GET" | "POST"; endpoint: string }>;
    const method = meta.method ?? "GET";
    const path = meta.endpoint ?? `${provider.name}/search`;
    const key = `${provider.name}|${maxResults}|${q.toLowerCase()}`;

    const hit = this.cache.get(key);
    if (hit) {
      opts.log?.({ method, path, durationMs: 0, cached: true });
      return { results: hit, provider: provider.name, cached: true };
    }

    const signal = timeoutSignal(this.config.timeoutMs, opts.signal);
    const started = this.clock();
    let raw: SearchResult[];
    try {
      raw = await raceAbort(provider.search({ query: q, maxResults, signal }), signal);
    } catch (err) {
      const e = toWebError(err, signal);
      opts.log?.({ method, path, durationMs: this.clock() - started, error: e.code });
      throw e;
    }
    opts.log?.({ method, path, status: 200, durationMs: this.clock() - started });
    const results = dedupe(raw).slice(0, maxResults);
    this.cache.set(key, results);
    return { results, provider: provider.name, cached: false };
  }
}

function dedupe(results: SearchResult[]): SearchResult[] {
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    const site = r.site || siteOf(r.url);
    const urlKey = normalizeUrlForDedupe(r.url);
    const titleKey = `${site}|${r.title.trim().toLowerCase()}`;
    if (seenUrls.has(urlKey) || (r.title.trim() && seenTitles.has(titleKey))) continue;
    seenUrls.add(urlKey);
    seenTitles.add(titleKey);
    out.push({ ...r, site, title: neutralizeInstructions(r.title).text, snippet: neutralizeInstructions(r.snippet).text });
  }
  return out;
}
