/** Shared HTTP plumbing for search providers: status mapping, JSON parsing, lenient Zod result parsing. */
import { z } from "zod";
import { WebError, type FetchImpl, type SearchProvider, type SearchResult } from "../types";
import { cleanSnippet, statusError, toIsoDate, toWebError } from "../util";
import { siteOf } from "../urlSafety";

/** Providers built here expose where they call (for logs) — never including keys. */
export interface HttpSearchProvider extends SearchProvider {
  readonly method: "GET" | "POST";
  /** Host + path of the endpoint. */
  readonly endpoint: string;
}

export async function requestJson(
  fetchImpl: FetchImpl,
  url: string,
  init: RequestInit,
  label: string,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw toWebError(err, init.signal ?? undefined);
  }
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw statusError(res.status, label);
  }
  try {
    return await res.json();
  } catch (err) {
    if ((init.signal as AbortSignal | undefined)?.aborted) throw toWebError(err, init.signal ?? undefined);
    throw new WebError("bad_response", `${label} returned invalid JSON.`);
  }
}

/** Parse `items` leniently: skip entries that fail `schema`, map the rest, drop non-http URLs. */
export function mapResults<T>(
  items: unknown[],
  schema: z.ZodType<T>,
  map: (item: T) => { title: string; url: string; snippet?: string | null; date?: unknown },
): SearchResult[] {
  const out: SearchResult[] = [];
  for (const raw of items) {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) continue;
    const m = map(parsed.data);
    if (!/^https?:\/\//i.test(m.url)) continue;
    const site = siteOf(m.url);
    if (!site) continue;
    const publishedDate = toIsoDate(m.date);
    out.push({
      title: cleanSnippet(m.title, 200) || site,
      url: m.url,
      snippet: cleanSnippet(m.snippet ?? ""),
      site,
      ...(publishedDate ? { publishedDate } : {}),
    });
  }
  return out;
}

export function requireShape<T>(payload: unknown, schema: z.ZodType<T>, label: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new WebError("bad_response", `${label} returned an unexpected response shape.`);
  return parsed.data;
}

/** A provider stand-in when the key/URL is missing: every search fails with missing_api_key. */
export function missingKeyProvider(name: string, what: string, method: "GET" | "POST", endpoint: string): HttpSearchProvider {
  return {
    name,
    method,
    endpoint,
    async search() {
      throw new WebError("missing_api_key", `${what} is not configured.`);
    },
  };
}
