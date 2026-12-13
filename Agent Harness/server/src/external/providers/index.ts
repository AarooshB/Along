/** Provider factory. Returns undefined for provider "none"; a missing key yields a provider that throws missing_api_key. */
import type { FetchImpl, SearchProvider, WebSearchConfig } from "../types";
import { BraveSearchProvider } from "./brave";
import { missingKeyProvider } from "./http";
import { SearxngSearchProvider } from "./searxng";
import { TavilySearchProvider } from "./tavily";

export { BraveSearchProvider, SearxngSearchProvider, TavilySearchProvider };
export { FixtureSearchProvider, type FixtureEntry } from "./fixture";

export function createSearchProvider(cfg: WebSearchConfig, fetchImpl: FetchImpl = globalThis.fetch): SearchProvider | undefined {
  switch (cfg.provider) {
    case "tavily":
      return cfg.tavilyApiKey?.trim()
        ? new TavilySearchProvider(cfg.tavilyApiKey.trim(), fetchImpl)
        : missingKeyProvider("tavily", "Tavily search (TAVILY_API_KEY)", "POST", "api.tavily.com/search");
    case "brave":
      return cfg.braveApiKey?.trim()
        ? new BraveSearchProvider(cfg.braveApiKey.trim(), fetchImpl)
        : missingKeyProvider("brave", "Brave Search (BRAVE_API_KEY)", "GET", "api.search.brave.com/res/v1/web/search");
    case "searxng":
      return cfg.searxngUrl?.trim()
        ? new SearxngSearchProvider(cfg.searxngUrl.trim(), fetchImpl)
        : missingKeyProvider("searxng", "SearXNG (SEARXNG_URL)", "GET", "searxng/search");
    default:
      return undefined;
  }
}
