/**
 * Contracts for optional external knowledge (web search, page reading, bounded research).
 *
 * Everything here is provider-neutral. Providers (Tavily, Brave, SearXNG, fixtures) implement
 * `SearchProvider`; the services in this folder add caching, dedupe, limits, URL safety and
 * prompt-injection handling. Nothing in this folder calls the LLM. See docs/external-tools.md.
 */

/** One normalized search hit. */
export interface SearchResult {
  title: string;
  url: string;
  /** Plain text, already trimmed to a short length. */
  snippet: string;
  /** "YYYY-MM-DD" when the provider reports a publication date. */
  publishedDate?: string;
  /** Hostname without "www." (for compact display and dedupe). */
  site: string;
}

export interface SearchRequest {
  query: string;
  maxResults: number;
  signal?: AbortSignal;
}

/** A search backend. Implementations throw `WebError` and never return unvalidated data. */
export interface SearchProvider {
  readonly name: string;
  search(request: SearchRequest): Promise<SearchResult[]>;
}

export type WebErrorCode =
  | "disabled" // the capability is turned off by configuration
  | "missing_api_key" // provider selected but its key/URL is not configured
  | "rate_limited" // provider returned 429 / quota exceeded
  | "timeout"
  | "network" // DNS failure, connection refused, reset
  | "blocked_url" // private address, bad scheme, unsafe redirect, credentials in URL
  | "http_error" // non-2xx response
  | "unsupported_content" // binary / non-text content type
  | "too_large"
  | "bad_response"; // provider payload failed validation

/** The single error type thrown by everything in server/src/external. */
export class WebError extends Error {
  constructor(
    readonly code: WebErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "WebError";
  }
}

/** Injectable network primitives so tests never touch the network. */
export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;
/** Resolve a hostname to IP addresses (default: node:dns/promises lookup with all: true). */
export type DnsLookup = (hostname: string) => Promise<string[]>;

/** A web page reduced to readable, size-limited, untrusted text. */
export interface FetchedPage {
  /** URL that was requested. */
  url: string;
  /** URL after (safe) redirects — cite this one. */
  finalUrl: string;
  title: string;
  /** Readable text: headings kept as "# ", "## " lines, list items as "- ". Never raw HTML. */
  text: string;
  truncated: boolean;
  publishedDate?: string;
  contentType: string;
  /** Human-readable notes about removed instruction-like text (prompt injection). */
  injectionWarnings: string[];
  fetchedAt: string;
}

/** Outbound HTTP activity, surfaced through ToolContext.traceHttp so every external call is logged. */
export interface ExternalCallLog {
  method: "GET" | "POST";
  /** Host + path only. Never includes API keys or query strings with secrets. */
  path: string;
  status?: number;
  durationMs: number;
  error?: string;
  cached?: boolean;
}

export interface WebSearchConfig {
  /** Master switch for web_search / web_fetch / research. */
  enabled: boolean;
  provider: "tavily" | "brave" | "searxng" | "none";
  tavilyApiKey?: string;
  braveApiKey?: string;
  searxngUrl?: string;
  maxResults: number;
  timeoutMs: number;
  cacheTtlMs: number;
  cacheMaxEntries: number;
}

export interface WebFetchConfig {
  enabled: boolean;
  /** Characters of extracted text returned to the model per page. */
  maxChars: number;
  /** Hard cap on downloaded bytes per response. */
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
  cacheTtlMs: number;
  cacheMaxEntries: number;
}

export interface ResearchConfig {
  maxSearches: number;
  maxPages: number;
  /** Total characters of findings returned to the model. */
  maxChars: number;
  timeoutMs: number;
  /** Sources older than this are flagged `stale`. */
  staleAfterDays: number;
}

export interface ResearchSource {
  /** 1-based; the model cites it as [1], [2]. */
  id: number;
  title: string;
  url: string;
  site: string;
  publishedDate?: string;
  /** True when publishedDate is older than staleAfterDays. */
  stale?: boolean;
  /** True when the page text was read (not just the search snippet). */
  read: boolean;
}

export interface ResearchFinding {
  sourceId: number;
  /** A sentence or short passage copied from the source (never generated). */
  text: string;
}

export const RESEARCH_OUTCOMES = ["evidence", "no_query", "unavailable", "empty", "no_evidence"] as const;
export type ResearchOutcome = (typeof RESEARCH_OUTCOMES)[number];

export interface ResearchResult {
  question: string;
  outcome: ResearchOutcome;
  /** Queries actually sent (after privacy filtering). */
  queries: string[];
  sources: ResearchSource[];
  findings: ResearchFinding[];
  /** Deterministic caveats: stale sources, failed fetches, removed injection text, nothing found... */
  notes: string[];
  stats: {
    searches: number;
    pagesFetched: number;
    cacheHits: number;
    chars: number;
    durationMs: number;
    externalCalls: number;
  };
}
