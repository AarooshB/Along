import { request } from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import { ServiceError } from "../contracts/errors";
import { WebError } from "../external/types";
import { assertSafeUrl, defaultDnsLookup } from "../external/urlSafety";
import { ToolPermissionError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";

const MAX_HTML_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const SECRET_QUERY_KEY = /(?:token|pass(?:word)?|credential|api[_-]?key|auth|session|signature|secret|code)/i;

export function validBrowserHost(host: string): boolean {
  return host.length <= 253 && HOSTNAME.test(host);
}

/** The host allowlist accepts exact domain names. There is no wildcard or URL-derived policy. */
export function browserTarget(raw: string, hosts: readonly string[]): URL {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new ToolPermissionError("Use an absolute HTTPS address on an authorized browser site."); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !validBrowserHost(url.hostname) ||
      !hosts.includes(url.hostname) || [...url.searchParams.keys()].some((key) => SECRET_QUERY_KEY.test(key))) {
    throw new ToolPermissionError("The browser only opens authorized HTTPS sites without credentials.");
  }
  url.hash = "";
  return url;
}

export interface BrowserDocument {
  url: string;
  html: string;
}

interface HttpResult { status: number; headers: IncomingHttpHeaders; bytes: Buffer }

/** Connection targets the validated address directly, with TLS verified against the original hostname. */
function requestPinned(url: URL, address: string, signal: AbortSignal): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const client = request({
      hostname: address,
      servername: url.hostname,
      port: 443,
      path: url.pathname + url.search,
      method: "GET",
      agent: false,
      rejectUnauthorized: true,
      signal,
      headers: { host: url.host, accept: "text/html", "accept-encoding": "identity", "user-agent": "AlongBusinessBrowser/1.0" },
    }, (response) => {
      const status = response.statusCode ?? 500;
      const headers = response.headers;
      if (status !== 200) {
        resolve({ status, headers, bytes: Buffer.alloc(0) });
        response.destroy();
        return;
      }
      if (headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "text/html" ||
          (headers["content-encoding"] && headers["content-encoding"].toLowerCase() !== "identity")) {
        reject(new ServiceError("invalid_input", "The browser needs an uncompressed HTML page."));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > MAX_HTML_BYTES) {
          reject(new ServiceError("invalid_input", "The page exceeds the browser size limit."));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status, headers, bytes: Buffer.concat(chunks, length) }));
    });
    client.on("error", reject);
    client.end();
  });
}

export async function fetchBrowserDocument(raw: string, hosts: readonly string[], ctx: ToolContext): Promise<BrowserDocument> {
  const timeout = AbortSignal.timeout(7_000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  let url = browserTarget(raw, hosts);
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted();
    let addresses: string[] = [];
    try {
      await assertSafeUrl(url.href, async (host) => {
        addresses = await defaultDnsLookup(host);
        return addresses;
      });
    } catch (error) {
      if (error instanceof WebError && error.code === "blocked_url") throw new ToolPermissionError("This site does not resolve to an authorized public address.");
      throw new ServiceError("unavailable", "The browser could not resolve this site.");
    }
    signal.throwIfAborted();
    const address = addresses.find((entry) => !entry.includes(":")) ?? addresses[0];
    const started = performance.now();
    let response: HttpResult;
    try {
      response = await requestPinned(url, address, signal);
    } catch (error) {
      ctx.traceHttp?.({ method: "GET", path: url.hostname, request: undefined, error: "Browser request failed", durationMs: Math.round(performance.now() - started) });
      ctx.signal?.throwIfAborted();
      if (error instanceof ServiceError) throw error;
      throw new ServiceError("unavailable", "The browser could not load this site's HTML.");
    }
    ctx.traceHttp?.({ method: "GET", path: url.hostname, request: undefined, status: response.status, durationMs: Math.round(performance.now() - started) });
    if (REDIRECT.has(response.status)) {
      if (!response.headers.location || hop >= MAX_REDIRECTS) throw new ServiceError("invalid_input", "This page returned too many or invalid redirects.");
      let next: URL;
      try { next = new URL(response.headers.location, url); }
      catch { throw new ToolPermissionError("The browser refused an invalid redirect."); }
      // Stay on the authorized host throughout a session, including every redirect.
      url = browserTarget(next.href, [url.hostname]);
      continue;
    }
    if (response.status !== 200 || !response.bytes.length) {
      throw new ServiceError("unavailable", `The site returned no HTML (HTTP ${response.status}).`);
    }
    const charset = response.headers["content-type"]?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
    try { return { url: url.href, html: new TextDecoder(charset).decode(response.bytes) }; }
    catch { throw new ServiceError("invalid_input", "The browser could not decode the page's text encoding."); }
  }
}
