/** SearXNG instance (GET {base}/search?q=&format=json). The base URL is operator-configured (may be private). */
import { z } from "zod";
import type { FetchImpl, SearchRequest, SearchResult } from "../types";
import { logPath } from "../util";
import { mapResults, requestJson, requireShape, type HttpSearchProvider } from "./http";

const Item = z.object({
  title: z.string().nullish(),
  url: z.string(),
  content: z.string().nullish(),
  publishedDate: z.string().nullish(),
});
const Payload = z.object({ results: z.array(z.unknown()) });

export class SearxngSearchProvider implements HttpSearchProvider {
  readonly name = "searxng";
  readonly method = "GET" as const;
  readonly endpoint: string;
  private readonly base: string;

  constructor(
    baseUrl: string,
    private readonly fetchImpl: FetchImpl,
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.endpoint = logPath(`${this.base}/search`);
  }

  async search(req: SearchRequest): Promise<SearchResult[]> {
    const url = `${this.base}/search?q=${encodeURIComponent(req.query)}&format=json`;
    const payload = await requestJson(this.fetchImpl, url, { method: "GET", headers: { accept: "application/json" }, signal: req.signal }, "SearXNG");
    const { results } = requireShape(payload, Payload, "SearXNG");
    return mapResults(results.slice(0, req.maxResults * 2), Item, (r) => ({
      title: r.title ?? "",
      url: r.url,
      snippet: r.content,
      date: r.publishedDate,
    })).slice(0, req.maxResults);
  }
}
