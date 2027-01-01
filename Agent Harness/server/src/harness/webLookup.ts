import { REMOVED_MARKER } from "../external/injection";
import type { ResearchOutcome, ResearchResult } from "../external/types";
import { sourcesFromOutput } from "./citationGuard";
import type { ToolResultSummary } from "./types";

export type WebLookup = "search" | "link";

export function isPublicSearchTool(tool: string): boolean {
  return tool === "research" || tool === "web_search";
}

export function searchSetupMissing(result: ToolResultSummary): boolean {
  return !result.ok && isPublicSearchTool(result.tool) && result.errorType === "provider_unconfigured";
}

function researchOutcome(result: ToolResultSummary): ResearchOutcome | undefined {
  return result.ok && result.tool === "research" ? (result.output as ResearchResult | undefined)?.outcome : undefined;
}

export function hasPublicEvidence(lookup: WebLookup, result: ToolResultSummary): boolean {
  if (!result.ok || !sourcesFromOutput(result.output).length) return false;
  if (result.tool === "web_fetch") {
    return Boolean((result.output as { text?: string }).text?.replaceAll(REMOVED_MARKER, "").trim());
  }
  return lookup === "search" && (result.tool === "web_search" || researchOutcome(result) === "evidence");
}

export function unavailableWebReply(lookup: WebLookup, canOpenLink: boolean): string {
  if (lookup === "link") return "I can’t open that link here. Paste the section you want me to work from.";
  return "I can’t search the web in this chat. " + (canOpenLink
    ? "Share a direct public link or paste the source text."
    : "Paste the relevant text from a public source and I can work from that.");
}

/** Fixed recovery language based on the validated tool receipt, never third-party content. */
export function missingWebEvidenceReply(lookup: WebLookup, results: ToolResultSummary[]): string {
  if (lookup === "link") {
    return "I could not read that page. Try another public link or paste the section you want me to check.";
  }
  if (results.some(searchSetupMissing)) {
    return "Public web search is not configured in this chat. Share a direct public link or paste the source text.";
  }
  const outcomes = results.map(researchOutcome);
  if (outcomes.includes("no_evidence")) {
    return "The search found pages, but I couldn’t verify an answer from their content. Share a more direct public source or a detail to narrow the search.";
  }
  if (outcomes.includes("empty") || results.some((result) => result.ok && result.tool === "web_search")) {
    return "The search returned no relevant results. I couldn’t verify an answer. Try a more specific name, location, or date.";
  }
  if (outcomes.includes("no_query") || results.some((result) => result.tool === "web_search" && result.errorType === "validation_error")) {
    return "I didn’t have enough public search terms. Try a public name, location, or topic without private details.";
  }
  if (outcomes.includes("unavailable") || results.some((result) => !result.ok &&
      (result.tool === "research" || result.tool === "web_search") && result.errorType !== "call_limit")) {
    return "The web search didn’t finish. Try again in a moment or paste the public source text.";
  }
  return "I couldn’t verify that from a public source. Share a public link or try a more specific search.";
}
