/**
 * Deterministic citation check for replies built from web content.
 *
 * Small models invent plausible URLs and cite sources that were never retrieved. This guard
 * runs after the reply guard when a turn used a tool with `untrustedOutput`:
 *   1. every URL in the reply must come from this turn's web tool outputs (or the user's own
 *      message); anything else is removed and replaced with "(unverified link removed)";
 *   2. "[n]" markers must name a source id the research tool returned; others are removed;
 *   3. if web results were used but the reply cites nothing, the top sources are appended
 *      so every web-based answer carries its sources.
 */
import type { ToolResultSummary } from "./types";

export interface CitedSource {
  id?: number;
  title: string;
  url: string;
}

export interface CitationGuardResult {
  reply: string;
  reason?: string;
  removedUrls: string[];
}

const URL_RE = /\bhttps?:\/\/[^\s<>()"'\]]+/gi;
const TLDS = "com|org|net|edu|gov|io|co|us|uk|ca|info|biz|app|dev|ai|me|ly|tv|site|online|store|shop|xyz|link|page|example|test|club|top";
/** A link without http(s):// — www.host, or host.tld followed by a path/query — not preceded by "://" or "@". */
const BARE_LINK_RE = new RegExp(
  `(^|[\\s(\\[<"'/\\\\])((?:www\\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${TLDS})\\.?(?:[/?#][^\\s<>()"'\\]]*)?)(?=[\\s).,;:!?\\]>"']|$)`,
  "gi",
);
const TRAILING = /[.,;:!?)\]]+$/;

/** Sources a web tool output exposes: research `sources`, web_search `results`, web_fetch `finalUrl`. */
export function sourcesFromOutput(output: unknown): CitedSource[] {
  if (!output || typeof output !== "object") return [];
  const o = output as Record<string, unknown>;
  const list: CitedSource[] = [];
  for (const key of ["sources", "results"]) {
    const arr = o[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
        const s = item as { id?: unknown; n?: unknown; title?: unknown; url: string };
        const id = typeof s.id === "number" ? s.id : typeof s.n === "number" ? s.n : undefined;
        list.push({ id, title: typeof s.title === "string" ? s.title : s.url, url: s.url });
      }
    }
  }
  for (const key of ["finalUrl", "url"]) {
    if (typeof o[key] === "string" && /^https?:\/\//i.test(o[key] as string)) {
      list.push({ title: typeof o.title === "string" ? o.title : (o[key] as string), url: o[key] as string });
      break;
    }
  }
  return list;
}

/** Drop tracking parameters and fragments for display. */
function cleanUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^(?:utm_|fbclid$|gclid$)/i.test(k)) u.searchParams.delete(k);
    u.hash = "";
    return u.href;
  } catch {
    return url;
  }
}

/** URLs (with scheme) in free text, trailing punctuation removed. */
export function urlsIn(text: string): string[] {
  return (text.match(URL_RE) ?? []).map((u) => u.replace(TRAILING, ""));
}

/** Same page: host without www, path without trailing slash, query without tracking params. */
export function sameUrl(a: string, b: string): boolean {
  return canon(a) === canon(b);
}

const canon = (url: string) => {
  try {
    const u = new URL(url.replace(TRAILING, ""));
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^(?:utm_|fbclid$|gclid$)/i.test(k)) u.searchParams.delete(k);
    return `${u.hostname.replace(/^www\./, "").toLowerCase()}${u.pathname.replace(/\/$/, "")}${u.search}`;
  } catch {
    return url.toLowerCase();
  }
};

export function checkCitations(
  reply: string,
  webResults: ToolResultSummary[],
  userText: string,
  opts: { appendSources?: number } = {},
): CitationGuardResult {
  const okResults = webResults.filter((r) => r.ok);
  const sources = okResults.flatMap((r) => sourcesFromOutput(r.output));
  const allowed = new Set([...sources.map((s) => canon(s.url)), ...(userText.match(URL_RE) ?? []).map(canon)]);
  // Also allow bare site roots of retrieved sources ("brightminds.example").
  const allowedHosts = new Set(sources.map((s) => canon(s.url).split("/")[0]));
  const removedUrls: string[] = [];
  // Links without a scheme ("www.x.com/a", "evil.example/leak?d=...", markdown "[here](x.com/y)"):
  // messaging apps make them tappable, so they must also come from a retrieved source or the user.
  const userHosts = new Set(urlsIn(userText).map((u) => canon(u).split("/")[0]));
  let out = reply.replace(URL_RE, (raw) => {
    const url = raw.replace(TRAILING, "");
    const tail = raw.slice(url.length);
    const c = canon(url);
    if (allowed.has(c) || (allowedHosts.has(c.split("/")[0]) && c.split("/").length === 1)) return raw;
    removedUrls.push(url);
    return `(unverified link removed)${tail}`;
  });
  out = out.replace(BARE_LINK_RE, (raw, lead: string, link: string) => {
    const host = link.replace(/^www\./i, "").split(/[/?#]/)[0].toLowerCase().replace(/\.$/, "");
    if (allowedHosts.has(host) || userHosts.has(host)) return raw;
    removedUrls.push(link);
    return `${lead}(unverified link removed)`;
  });

  // [n] markers must match a research source id.
  const ids = new Set(sources.map((s) => s.id).filter((n): n is number => typeof n === "number"));
  let removedMarkers = 0;
  if (ids.size) {
    // Qwen often echoes the tool's field name: "[id:1]" means "[1]".
    out = out.replace(/\[id:\s*(\d{1,2})\]/gi, "[$1]");
    out = out.replace(/\[(\d{1,2})\]/g, (m, n: string) => {
      if (ids.has(Number(n))) return m;
      removedMarkers++;
      return "";
    });
  }

  const reasons: string[] = [];
  if (removedUrls.length) reasons.push(`removed ${removedUrls.length} URL(s) not returned by a web tool`);
  if (removedMarkers) reasons.push(`removed ${removedMarkers} citation marker(s) with no matching source`);

  const citesSomething =
    (out.match(URL_RE) ?? []).some((u) => allowed.has(canon(u))) ||
    (ids.size > 0 && /\[\d{1,2}\]/.test(out));
  const max = opts.appendSources ?? 2;
  // "I couldn't find anything" needs no source list.
  // "...couldn't find any other changes" still reports findings, so it keeps its sources.
  const notFound = /\b(?:couldn'?t|could not|didn'?t|did not|unable to|can'?t)\b[^.]{0,40}\b(?:find|found|open|look)|\bno (?:relevant )?(?:results|information)\b/i.test(out) &&
    !/\b(?:any|anything|no)\s+(?:other|else|more|additional|further)\b/i.test(out);
  if (!citesSomething && sources.length && max > 0 && !notFound) {
    // Prefer sources the model referenced by [n]; else the first ones (rank order).
    const unique = new Map<string, CitedSource>();
    for (const s of sources) if (!unique.has(canon(s.url))) unique.set(canon(s.url), s);
    const picked = [...unique.values()].slice(0, max);
    out = `${out.trimEnd()}\n\nSources: ${picked.map((s) => cleanUrl(s.url)).join(" , ")}`;
    reasons.push("appended sources");
  } else if (ids.size && /\[\d{1,2}\]/.test(out) && !(out.match(URL_RE) ?? []).length) {
    // The reply cites [n] but a text message has no way to resolve it: list the cited ones.
    const cited = [...new Set([...out.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])))];
    const byId = new Map(sources.filter((s) => s.id !== undefined).map((s) => [s.id!, s]));
    const lines = cited.flatMap((n) => (byId.get(n) ? [`[${n}] ${cleanUrl(byId.get(n)!.url)}`] : []));
    if (lines.length) {
      out = `${out.trimEnd()}\n\nSources: ${lines.join(" , ")}`;
      reasons.push("listed cited sources");
    }
  }

  return { reply: out.replace(/[ \t]{2,}/g, " "), removedUrls, ...(reasons.length ? { reason: reasons.join("; ") } : {}) };
}
