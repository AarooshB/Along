import { z } from "zod";
import { defineTool, repairLooseArgs, ToolPermissionError, type ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext, ToolVerification } from "../harness/types";
import { createFixtureBrowserProvider, createPlaywrightBrowserProvider, parseBrowserHosts, type BrowserProvider, type BrowserSnapshot } from "./browser";

const meta = { category: "browser", access: "public_read", effect: "none", source: "browser", business: true, timeoutMs: 14_000, cost: 2 } as const;
const browserId = z.string().regex(/^[a-f\d]{12}$/).optional();
const pageId = z.number().int().min(1).max(7);
const indexId = z.number().int().min(1).max(8);
const snapshot = z.strictObject({
  browserId: browserId.unwrap(), pageId, source: z.url(), title: z.string(), text: z.string(), untrusted: z.literal(true),
  links: z.array(z.strictObject({ id: indexId, label: z.string() })).max(8),
  fields: z.array(z.strictObject({ id: indexId, label: z.string(), type: z.string(), required: z.boolean() })).max(8),
  table: z.array(z.array(z.string()).max(4)).max(5), remainingActions: z.number().int().min(0).max(6),
});
const fields = z.array(z.strictObject({ fieldId: indexId, value: z.string().max(300) })).min(1).max(8)
  .refine((items) => new Set(items.map(({ fieldId }) => fieldId)).size === items.length, "Enter each field once.");

const useBrowser = /\b(?:browser|web ?form|page elements|registration form)\b/i;
const wantsOpen = (text: string) => useBrowser.test(text) && /\bhttps:\/\/\S+/i.test(text);
const wantsFollow = (text: string) => /\b(?:click|follow|navigate|go to)\b|\bopen\b[^.!?]*\b(?:link|page)\b/i.test(text);
const wantsFill = (text: string) => /\b(?:fill|complete|prefill|enter|type|stage|put)\b[^.!?]*\b(?:form|fields?)\b/i.test(text);

function assertNavigationRequest(ctx: ToolContext, intent: (text: string) => boolean): void {
  if (ctx.source === "agent" && !intent(ctx.conversation?.userMessage ?? "")) {
    throw new ToolPermissionError("Ask to open a browser page or follow a link in the current message.");
  }
}

export function registerBrowserTools(registry: ToolRegistry, provider: BrowserProvider): void {
  const shared = { allowedRoles: ["manager"], available: () => provider.available(), maxCallsPerTurn: 1 };
  const verifyPage = (output: BrowserSnapshot, ctx: ToolContext): ToolVerification => ({
    status: provider.verifyPage(output, ctx) ? "verified" : "failed",
    evidence: { pageId: output.pageId, source: output.source },
  });
  registry.register(defineTool({
    ...shared, name: "browser_open", description: "Open an allowed HTTPS page in an isolated browser. Use the user's URL.",
    inputSchema: z.strictObject({ url: z.url().max(2_000) }), outputSchema: snapshot, intent: wantsOpen,
    metadata: { ...meta, keywords: ["browser", "open", "website", "form"] }, untrustedOutput: true,
    verify: (_input, output, ctx) => verifyPage(output, ctx),
    execute: ({ url }, ctx) => { assertNavigationRequest(ctx, wantsOpen); return provider.open(url, ctx); },
  }));
  registry.register(defineTool({
    ...shared, name: "browser_inspect", description: "Inspect recent browser text, links or form fields. Optional short query.",
    inputSchema: z.strictObject({ browserId, query: z.string().max(120).optional() }), outputSchema: snapshot,
    intent: (text) => useBrowser.test(text) && /\b(?:inspect|read|show|extract|fields?|links?)\b/i.test(text),
    metadata: { ...meta, keywords: ["browser", "inspect", "elements", "read", "fields"] }, untrustedOutput: true,
    verify: (_input, output, ctx) => verifyPage(output, ctx),
    execute: (input, ctx) => provider.inspect(input, ctx),
  }));
  registry.register(defineTool({
    ...shared, name: "browser_follow", description: "Follow a link ID from the current browser page. Use its page ID.",
    inputSchema: z.strictObject({ browserId, pageId, linkId: indexId }), outputSchema: snapshot,
    repairArgs: repairLooseArgs(["pageId", "linkId"]), intent: wantsFollow,
    metadata: { ...meta, keywords: ["browser", "link", "navigate", "click", "follow"] }, untrustedOutput: true,
    verify: (_input, output, ctx) => verifyPage(output, ctx),
    execute: (input, ctx) => { assertNavigationRequest(ctx, wantsFollow); return provider.follow(input, ctx); },
  }));
  registry.register(defineTool({
    ...shared, name: "browser_fill", description: "Stage form values locally using field IDs. Creates a preview only.",
    inputSchema: z.strictObject({ browserId, pageId, fields }),
    outputSchema: z.strictObject({ browserId: browserId.unwrap(), pageId, fieldsStaged: indexId, submitted: z.literal(false) }),
    repairArgs: repairLooseArgs(["pageId"]), intent: wantsFill,
    metadata: { ...meta, source: undefined, access: "draft", effect: "local_draft", keywords: ["browser", "fill", "form", "field", "stage"] },
    execute: (input, ctx) => provider.fill(input, ctx),
    verify: (input, output, ctx) => {
      if (!provider.verifyDraft(input, output, ctx)) return { status: "failed", evidence: { summary: "The browser could not verify the staged form." } };
      return { status: "verified", evidence: { pageId: output.pageId, count: output.fieldsStaged,
        summary: `Staged ${output.fieldsStaged} form ${output.fieldsStaged === 1 ? "field" : "fields"} in a local preview.` } };
    },
  }));
}

export interface BrowserIntegrationConfig {
  browser: "off" | "fixture" | "playwright";
  browserHosts?: string;
  browserExecutable?: string;
}

export function createBrowserIntegration(config: BrowserIntegrationConfig, registry: ToolRegistry, override?: BrowserProvider): BrowserProvider | undefined {
  let provider = override;
  if (!provider && config.browser === "fixture") provider = createFixtureBrowserProvider();
  if (!provider && config.browser === "playwright") {
    let hostsByCompany: ReturnType<typeof parseBrowserHosts> = {};
    try { hostsByCompany = parseBrowserHosts(config.browserHosts); }
    catch { console.warn("Browser disabled. Check BUSINESS_BROWSER_HOSTS for company IDs and exact HTTPS domains."); }
    provider = createPlaywrightBrowserProvider({ hostsByCompany, executablePath: config.browserExecutable });
  }
  if (provider) registerBrowserTools(registry, provider);
  return provider;
}
