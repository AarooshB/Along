/** Tavily search (POST https://api.tavily.com/search, Bearer auth). */
import { z } from "zod";
import type { FetchImpl, SearchRequest, SearchResult } from "../types";
import { mapResults, requestJson, requireShape, type HttpSearchProvider } from "./http";

const ENDPOINT = "https://api.tavily.com/search";
const Item = z.object({
  title: z.string().nullish(),
  url: z.string(),
  content: z.string().nullish(),
  published_date: z.string().nullish(),
});
const Payload = z.object({ results: z.array(z.unknown()) });

export class TavilySearchProvider implements HttpSearchProvider {
  readonly name = "tavily";
  readonly method = "POST" as const;
  readonly endpoint = "api.tavily.com/search";

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchImpl,
  ) {}

  async search(req: SearchRequest): Promise<SearchResult[]> {
    const payload = await requestJson(
      this.fetchImpl,
      ENDPOINT,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ query: req.query, max_results: req.maxResults, search_depth: "basic", include_answer: false }),
        signal: req.signal,
      },
      "Tavily",
    );
    const { results } = requireShape(payload, Payload, "Tavily");
    return mapResults(results, Item, (r) => ({ title: r.title ?? "", url: r.url, snippet: r.content, date: r.published_date }));
  }
}
