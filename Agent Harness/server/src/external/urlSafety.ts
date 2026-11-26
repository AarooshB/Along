/**
 * URL safety for outbound fetches (SSRF guard) and URL normalization for dedupe.
 *
 * `assertSafeUrl` allows only http/https on default ports, no credentials, no local-looking
 * hostnames, and no private/reserved addresses — neither as IP literals (the WHATWG URL parser
 * already normalizes integer/octal/hex IPv4 forms like http://2130706433 to 127.0.0.1) nor among
 * ANY of the addresses the hostname resolves to.
 *
 * Known limitation (DNS rebinding): we check the resolved addresses before connecting, but
 * fetch (undici) resolves the hostname again when it connects. A hostile DNS server could answer
 * differently the second time. Pinning the IP would need a custom dispatcher (a dependency).
 */
import { lookup } from "node:dns/promises";
import { WebError, type DnsLookup } from "./types";

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function isPrivateIPv4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 168) ||
    (a === 192 && b === 88 && c === 99) || // 6to4 relay anycast
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Parse an IPv6 literal into 8 hextets (handles "::" and a dotted IPv4 tail). */
function parseIPv6(ip: string): number[] | null {
  let s = ip.replace(/^\[|\]$/g, "").toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(":")) return null;
  const tail = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    const v4 = parseIPv4(tail[1]);
    if (!v4) return null;
    s = s.slice(0, -tail[1].length) + ((v4[0] << 8) | v4[1]).toString(16) + ":" + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toNums = (h: string) => (h ? h.split(":").map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)) : []);
  const head = toNums(halves[0]);
  const rest = halves.length === 2 ? toNums(halves[1]) : [];
  if ([...head, ...rest].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - rest.length;
  return fill < 1 ? null : [...head, ...Array(fill).fill(0), ...rest];
}

/** True for loopback, private, link-local, CGNAT, multicast, reserved and unparseable addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return isPrivateIPv4(v4);
  const h = parseIPv6(ip);
  if (!h) return true; // unknown format: fail closed
  if (h.every((x) => x === 0)) return true; // ::
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) → check as IPv4
  if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0)) {
    return isPrivateIPv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
  }
  if (h[0] === 0x64 && h[1] === 0xff9b) return isPrivateIPv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]); // NAT64
  // IPv4-translated ::ffff:0:a.b.c.d
  if (h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0) {
    return isPrivateIPv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
  }
  if (h[0] === 0x2002) return true; // 6to4 (embeds an IPv4 that may be private); rarely needed for public pages
  if (h[0] === 0x2001 && h[1] === 0) return true; // Teredo 2001::/32
  if (h[0] === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return true; // discard-only 100::/64
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  return false;
}

export const defaultDnsLookup: DnsLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

const BLOCKED_HOST = /(^localhost$)|(\.localhost$)|(\.local$)|(\.internal$)|(\.home\.arpa$)/i;

/** Parse and vet a URL; throws WebError("blocked_url") if fetching it could reach a private network. */
export async function assertSafeUrl(raw: string, lookupFn: DnsLookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebError("blocked_url", "Not a valid absolute URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebError("blocked_url", "Only http and https URLs are allowed.");
  if (url.username || url.password) throw new WebError("blocked_url", "URLs with credentials are not allowed.");
  if (url.port && url.port !== "80" && url.port !== "443") throw new WebError("blocked_url", "Only default web ports are allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host || BLOCKED_HOST.test(host) || !host.includes(".") && !host.includes(":")) {
    throw new WebError("blocked_url", "Local or internal hostnames are not allowed.");
  }
  const literal = parseIPv4(host) || host.includes(":");
  if (literal) {
    if (isPrivateAddress(host)) throw new WebError("blocked_url", "Private or reserved IP addresses are not allowed.");
    return url;
  }
  let addresses: string[];
  try {
    addresses = await lookupFn(host);
  } catch {
    throw new WebError("network", "Could not resolve the host name.", true);
  }
  if (!addresses.length) throw new WebError("network", "Could not resolve the host name.", true);
  if (addresses.some(isPrivateAddress)) throw new WebError("blocked_url", "The host resolves to a private address.");
  return url;
}

const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|dclid|msclkid|mc_eid|mc_cid|_ga)$/i;

/** Canonical form for dedupe/cache keys: lowercase host without www., no fragment/tracking params/trailing slash. */
export function normalizeUrlForDedupe(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw.trim().toLowerCase();
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  for (const key of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  const qs = url.searchParams.toString();
  const path = url.pathname.replace(/\/+$/, "");
  const port = url.port ? `:${url.port}` : "";
  return `${url.protocol}//${host}${port}${path}${qs ? `?${qs}` : ""}`;
}

/** Hostname without "www." for display. */
export function siteOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}
