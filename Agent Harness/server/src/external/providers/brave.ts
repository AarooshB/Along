/** Brave Search API (GET https://api.search.brave.com/res/v1/web/search, X-Subscription-Token). */
import { z } from "zod";
import type { FetchImpl, SearchRequest, SearchResult } from "../types";
import { mapResults, requestJson, requireShape, type HttpSearchProvider } from "./http";

const ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const Item = z.object({
  title: z.string().nullish(),
  url: z.string(),
  description: z.string().nullish(),
  page_age: z.string().nullish(),
  age: z.string().nullish(),
});
// Brave omits `web` entirely when there are no web results.
const Payload = z.object({ web: z.object({ results: z.array(z.unknown()).optional() }).optional() });

export class BraveSearchProvider implements HttpSearchProvider {
  readonly name = "brave";
  readonly method = "GET" as const;
  readonly endpoint = "api.search.brave.com/res/v1/web/search";

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchImpl,
  ) {}

  async search(req: SearchRequest): Promise<SearchResult[]> {
    const url = `${ENDPOINT}?q=${encodeURIComponent(req.query)}&count=${req.maxResults}`;
    const payload = await requestJson(
      this.fetchImpl,
      url,
      { method: "GET", headers: { accept: "application/json", "x-subscription-token": this.apiKey }, signal: req.signal },
      "Brave Search",
    );
    const data = requireShape(payload, Payload, "Brave Search");
    return mapResults(data.web?.results ?? [], Item, (r) => ({
      title: r.title ?? "",
      url: r.url,
      snippet: r.description,
      date: r.page_age ?? r.age,
    }));
  }
}
