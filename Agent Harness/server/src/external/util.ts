/** Small shared helpers for server/src/external (no network, no LLM). */
import { WebError } from "./types";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Snippet cleanup for provider payloads: strip tags, decode entities, collapse whitespace, cap length. */
export function cleanSnippet(s: string, max = 300): string {
  const text = decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  return capAtWord(text, max);
}

export function capAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd();
}

/** Normalize a date-ish string to YYYY-MM-DD, or undefined. */
export function toIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const m = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/\bago\b/i.test(raw)) return undefined; // relative ages ("2 days ago") are not dates
  const t = Date.parse(raw);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString().slice(0, 10);
}

/** AbortSignal combining the caller's signal with a timeout. */
export function timeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(Math.max(1, timeoutMs));
  return signal ? AbortSignal.any([signal, t]) : t;
}

/**
 * Reject with WebError("timeout") as soon as `signal` aborts, even if the underlying work
 * ignores the signal (fake fetches, fixture providers).
 */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(new WebError("timeout", "The request timed out.", true));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new WebError("timeout", "The request timed out.", true));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (v) => (signal.removeEventListener("abort", onAbort), resolve(v)),
      (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
    );
  });
}

/** Map anything thrown by fetch() to a WebError. */
export function toWebError(err: unknown, signal?: AbortSignal): WebError {
  if (err instanceof WebError) return err;
  const name = (err as { name?: string })?.name;
  if (signal?.aborted || name === "AbortError" || name === "TimeoutError") {
    return new WebError("timeout", "The request timed out.", true);
  }
  return new WebError("network", "Network error while contacting the site.", true);
}

/** Map a non-2xx status to a WebError (never includes headers, keys or bodies). */
export function statusError(status: number, what: string): WebError {
  if (status === 401 || status === 403) return new WebError("http_error", `${what} refused the request (HTTP ${status}); check the API key or access.`);
  if (status === 429) return new WebError("rate_limited", `${what} is rate-limiting requests (HTTP 429).`, true);
  if (status >= 500) return new WebError("http_error", `${what} had a server error (HTTP ${status}).`, true);
  return new WebError("http_error", `${what} returned HTTP ${status}.`);
}

/** Host + pathname only (for logs: never query strings, which may carry keys). */
export function logPath(url: string | URL): string {
  try {
    const u = typeof url === "string" ? new URL(url) : url;
    return u.host + u.pathname;
  } catch {
    return "(invalid url)";
  }
}
