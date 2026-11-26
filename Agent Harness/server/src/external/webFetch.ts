/**
 * WebFetchService: fetch one public web page and reduce it to readable, size-limited, untrusted text.
 *
 * Every hop (initial URL and each redirect Location) passes assertSafeUrl; redirects are followed
 * manually up to maxRedirects. Only text/html, application/xhtml+xml and text/plain are accepted.
 * The body is stream-read with a byte cap (truncate, not fail). Text is extracted, then
 * instruction-like content is neutralized, then truncated. Pages are cached by normalized URL.
 *
 * Known limitation (DNS rebinding): assertSafeUrl checks the resolved addresses, but fetch resolves
 * the name again when connecting, so a hostile DNS server could swap in a private IP in between.
 */
import { TtlCache } from "./cache";
import { extractReadable, truncateText } from "./extract";
import { neutralizeInstructions } from "./injection";
import { WebError, type DnsLookup, type ExternalCallLog, type FetchedPage, type FetchImpl, type WebFetchConfig } from "./types";
import { assertSafeUrl, defaultDnsLookup, normalizeUrlForDedupe } from "./urlSafety";
import { logPath, raceAbort, statusError, timeoutSignal, toWebError } from "./util";

export const USER_AGENT = "AlongAgentHarness/0.1 (+research tool)";
const ACCEPTED = new Set(["text/html", "application/xhtml+xml", "text/plain"]);

export interface WebFetchOptions {
  maxChars?: number;
  signal?: AbortSignal;
  log?: (e: ExternalCallLog) => void;
}

export class WebFetchService {
  readonly config: WebFetchConfig;
  private readonly fetchImpl: FetchImpl;
  private readonly lookup: DnsLookup;
  private readonly clock: () => number;
  private readonly cache: TtlCache<FetchedPage>;

  constructor(opts: { config: WebFetchConfig; fetchImpl?: FetchImpl; lookup?: DnsLookup; clock?: () => number }) {
    this.config = opts.config;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.lookup = opts.lookup ?? defaultDnsLookup;
    this.clock = opts.clock ?? Date.now;
    this.cache = new TtlCache(opts.config.cacheTtlMs, opts.config.cacheMaxEntries, this.clock);
  }

  get available(): boolean {
    return this.config.enabled;
  }

  async fetch(url: string, opts: WebFetchOptions = {}): Promise<FetchedPage> {
    if (!this.config.enabled) throw new WebError("disabled", "Reading web pages is turned off.");
    const maxChars = Math.max(1, Math.min(opts.maxChars ?? this.config.maxChars, this.config.maxChars));
    const cached = this.cache.get(normalizeUrlForDedupe(url));
    if (cached) {
      opts.log?.({ method: "GET", path: logPath(cached.finalUrl), durationMs: 0, cached: true });
      return limit({ ...cached, url }, maxChars);
    }
    const signal = timeoutSignal(this.config.timeoutMs, opts.signal);
    const page = await raceAbort(this.fetchFresh(url, signal, opts.log), signal);
    this.cache.set(normalizeUrlForDedupe(url), page);
    this.cache.set(normalizeUrlForDedupe(page.finalUrl), page);
    return limit(page, maxChars);
  }

  private async fetchFresh(url: string, signal: AbortSignal, log?: (e: ExternalCallLog) => void): Promise<FetchedPage> {
    let current = url;
    for (let hop = 0; ; hop++) {
      const safe = await assertSafeUrl(current, this.lookup);
      const started = this.clock();
      let res: Response;
      try {
        res = await this.fetchImpl(safe.href, {
          method: "GET",
          redirect: "manual",
          signal,
          headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,text/plain;q=0.9" },
        });
      } catch (err) {
        const e = toWebError(err, signal);
        log?.({ method: "GET", path: logPath(safe), durationMs: this.clock() - started, error: e.code });
        throw e;
      }
      log?.({ method: "GET", path: logPath(safe), status: res.status, durationMs: this.clock() - started });

      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        res.body?.cancel().catch(() => {});
        const location = res.headers.get("location");
        if (!location) throw new WebError("http_error", `Redirect (HTTP ${res.status}) without a Location header.`);
        if (hop >= this.config.maxRedirects) throw new WebError("blocked_url", "Too many redirects.");
        try {
          current = new URL(location, safe).href;
        } catch {
          throw new WebError("blocked_url", "Redirect to an invalid URL.");
        }
        continue;
      }
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        throw statusError(res.status, "The site");
      }
      const contentTypeHeader = res.headers.get("content-type") ?? "text/html";
      const contentType = contentTypeHeader.split(";")[0].trim().toLowerCase() || "text/html";
      if (!ACCEPTED.has(contentType)) {
        res.body?.cancel().catch(() => {});
        throw new WebError("unsupported_content", `Unsupported content type (${contentType}); only web pages and plain text can be read.`);
      }
      const { bytes, truncatedBytes } = await this.readCapped(res, signal);
      if (!bytes.length) throw new WebError("unsupported_content", "The page was empty.");
      const body = decode(bytes, contentTypeHeader);
      const room = this.config.maxChars * 2;
      const extracted =
        contentType === "text/plain"
          ? { title: "", ...truncateText(body.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim(), room) }
          : extractReadable(body, { maxChars: room });
      const clean = neutralizeInstructions(extracted.text);
      const t = truncateText(clean.text, this.config.maxChars);
      return {
        url,
        finalUrl: safe.href,
        title: neutralizeInstructions(extracted.title).text,
        text: t.text,
        truncated: truncatedBytes || extracted.truncated || t.truncated,
        ...("publishedDate" in extracted && extracted.publishedDate ? { publishedDate: extracted.publishedDate } : {}),
        contentType,
        injectionWarnings: clean.warnings,
        fetchedAt: new Date(this.clock()).toISOString(),
      };
    }
  }

  /** Read the body up to maxBytes; over the cap the stream is cancelled and the prefix kept. */
  private async readCapped(res: Response, signal: AbortSignal): Promise<{ bytes: Uint8Array; truncatedBytes: boolean }> {
    const max = Math.max(1, this.config.maxBytes);
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      return { bytes: buf.slice(0, max), truncatedBytes: buf.length > max };
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncatedBytes = false;
    try {
      while (true) {
        if (signal.aborted) throw new WebError("timeout", "The request timed out.", true);
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.length) continue;
        if (total + value.length > max) {
          chunks.push(value.subarray(0, max - total));
          total = max;
          truncatedBytes = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.length;
      }
    } catch (err) {
      throw toWebError(err, signal);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.length;
    }
    return { bytes, truncatedBytes };
  }
}

function decode(bytes: Uint8Array, contentType: string): string {
  const charset = contentType.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function limit(page: FetchedPage, maxChars: number): FetchedPage {
  if (page.text.length <= maxChars) return page;
  const t = truncateText(page.text, maxChars);
  return { ...page, text: t.text, truncated: true };
}
