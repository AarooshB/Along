import { serviceOutputs } from "./outputContracts";
/**
 * Registers the optional external-knowledge and utility tools:
 *
 *   tool        manager  employee  needs
 *   calculate     yes      yes     nothing (pure)
 *   date_time     yes      yes     company profile; reads schedule drafts / tickets for "until"
 *   web_search    yes      yes     a search provider (Tavily / Brave / SearXNG) and WEB != off
 *   research      yes      yes     a search provider (pages are read with web_fetch's service)
 *   web_fetch     yes      yes     WEB != off and WEB_FETCH_ENABLED
 *
 * All are read-only. Web tools are marked `untrustedOutput`, so the harness refuses state changes
 * after web content entered a turn and citation-checks the reply. Every tool gets an `offer`
 * predicate (externalRouting.ts) so it is only shown to the model when the message needs it.
 * The company context handed to research (city, business type) is public-facing; staff names are
 * passed as `sensitiveTerms` so they are stripped from outgoing queries.
 */
import type { AppConfig } from "../config";
import type { Services } from ".";
import type { ToolDefinition, ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { createSearchProvider } from "../external/providers";
import { personNamesIn } from "../external/privacy";
import { ResearchService } from "../external/research";
import type { DnsLookup, FetchImpl, SearchProvider } from "../external/types";
import { WebFetchService } from "../external/webFetch";
import { WebSearchService } from "../external/webSearch";
import { createCalculatorTool } from "./calculatorTool";
import { serviceCtx } from "./common";
import { createDateTimeTool } from "./dateTimeTool";
import { OFFER, offerWebSearchFollowUp } from "./externalRouting";
import { createWebTools } from "./webTools";

export interface ExternalOverrides {
  /** Replaces the configured provider (tests and the offline eval use a fixture corpus). */
  searchProvider?: SearchProvider;
  fetchImpl?: FetchImpl;
  lookup?: DnsLookup;
  /** Turn web tools on even when no provider is configured (with searchProvider). */
  forceWeb?: boolean;
}

export function registerExternalTools(
  registry: ToolRegistry,
  services: Services,
  config: AppConfig,
  overrides: ExternalOverrides = {},
  timezoneOf?: (companyId: string) => Promise<string>,
): { web: boolean; registered: string[] } {
  const ext = config.external;
  const tools: ToolDefinition[] = [createCalculatorTool()];
  tools.push(createDateTimeTool({
    companyProfile: services.companyProfile,
    scheduling: services.scheduling,
    tickets: services.tickets,
    defaultTimezone: config.defaultTimezone,
    timezoneOf,
    canRead: (name, ctx) => registry.allowsWithoutApproval(name, ctx.actor, ctx.sessionId),
  }));

  const provider = overrides.searchProvider ??
    (ext.search.enabled ? createSearchProvider(ext.search, overrides.fetchImpl ?? fetch) : undefined);
  const searchEnabled = !!provider && (ext.search.enabled || !!overrides.forceWeb);
  const fetchEnabled = ext.fetch.enabled || !!overrides.forceWeb;
  const search = searchEnabled ? new WebSearchService({ config: { ...ext.search, enabled: true }, provider }) : undefined;
  const fetcher = fetchEnabled
    ? new WebFetchService({ config: { ...ext.fetch, enabled: true }, fetchImpl: overrides.fetchImpl, lookup: overrides.lookup })
    : undefined;
  const research = search && fetcher ? new ResearchService({ search, fetcher, config: ext.research }) : undefined;
  tools.push(...createWebTools({ search, fetcher, research, companyContext: companyContext(services) }));

  const registered: string[] = [];
  for (const tool of tools) {
    if (ext.disabledTools.includes(tool.name)) continue;
    // With research available, web_search is a follow-up tool (eval: the 4B model picked web_search
    // over research on first turns and answered from snippets).
    const offer = tool.name === "web_search" && research && !ext.disabledTools.includes("research")
      ? offerWebSearchFollowUp
      : tool.offer ?? OFFER[tool.name];
    registry.register({ ...tool, outputSchema: tool.outputSchema ?? serviceOutputs[tool.name],
      metadata: { category: tool.untrustedOutput ? "web" : "utility", access: tool.name === "date_time" ? "internal_read" : "public_read",
        ...tool.metadata }, offer: ext.routing ? offer : undefined });
    registered.push(tool.name);
  }
  return { web: !!search || !!fetcher, registered };
}

/**
 * Public-facing company context for outside research: the city from the first location's address
 * and the business type. Staff names become sensitive terms that never leave in a query.
 */
function companyContext(services: Services) {
  return async (ctx: ToolContext) => {
    const sctx = serviceCtx(ctx);
    const [profile, roster] = await Promise.all([
      services.companyProfile.getCompanyProfile(sctx).catch(() => null),
      services.employees.listEmployees(sctx).catch(() => []),
    ]);
    const sensitiveTerms = new Set<string>();
    for (const e of roster) {
      for (const part of e.name.split(/\s+/)) if (part.length >= 3) sensitiveTerms.add(part);
      sensitiveTerms.add(e.name);
    }
    // Customers / parents named in the user's own messages ("invoice from Jane Parker").
    const said = [ctx.conversation?.userMessage ?? "", ...(ctx.conversation?.priorUserMessages ?? []).slice(-5)];
    for (const text of said) for (const name of personNamesIn(text)) sensitiveTerms.add(name);
    for (const loc of profile?.locations ?? []) {
      if (loc.phone) sensitiveTerms.add(loc.phone);
    }
    return {
      location: cityOf(profile?.locations?.[0]?.address ?? undefined),
      businessType: profile?.businessType ?? undefined,
      sensitiveTerms: [...sensitiveTerms],
    };
  };
}

/** "123 Example Street, Los Angeles, CA 90000" -> "Los Angeles, CA". */
export function cityOf(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const parts = address.replace(/\([^)]*\)/g, "").split(",").map((p) => p.trim()).filter(Boolean);
  const state = parts.findIndex((p, i) => i > 0 && /^[A-Z]{2}\b/.test(p));
  if (state > 0) return `${parts[state - 1]}, ${parts[state].slice(0, 2)}`;
  return parts.length >= 2 ? parts[parts.length - 1] : undefined;
}
