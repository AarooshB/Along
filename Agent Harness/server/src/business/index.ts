import type { AppConfig } from "../config";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { RoutedCall } from "../harness/agent";
import type { DB } from "../local/db";
import { LocalDocumentProvider, registerDocumentTools } from "./documents";
import { LocalFileProvider, mentionedFiles, mentionsFile, registerFileTools } from "./files";
import { LocalSpreadsheetProvider, registerSpreadsheetTools, type SpreadsheetProvider } from "./spreadsheets";
import { MockEmailProvider, recentEmailRoute, registerEmailTools, type EmailProvider } from "./email";
import { createBrowserIntegration } from "./browserTools";
import type { BrowserProvider } from "./browser";
import { ArtifactWorkspace } from "./workspace";
import { contentTerms } from "../harness/probeTerms";
import { requestsOutstandingTotal, totalWorkbook, unpaidListWorkbook } from "./billing";
import { namedSheetAggregateRoute } from "./sheetAnswers";
import { ReviewedSheetAppend } from "./reviewedSheetAppend";

export interface BusinessOverrides {
  documents?: import("./documents").DocumentProvider;
  files?: import("./files").FileProvider;
  browser?: BrowserProvider;
  spreadsheet?: SpreadsheetProvider;
  email?: EmailProvider;
}

export function createBusinessIntegrations(
  config: AppConfig["business"], db: DB, registry: ToolRegistry, clock: () => Date, overrides?: BusinessOverrides,
) {
  const workspace = new ArtifactWorkspace(db, clock);
  const documents = overrides?.documents ?? new LocalDocumentProvider(workspace);
  const files = overrides?.files ?? new LocalFileProvider(workspace, db);
  const spreadsheet = overrides?.spreadsheet ?? new LocalSpreadsheetProvider(workspace);
  registerDocumentTools(registry, documents);
  registerFileTools(registry, files);
  registerSpreadsheetTools(registry, spreadsheet);
  const email = overrides?.email ?? (config.email === "mock" ? new MockEmailProvider(db, workspace) : undefined);
  if (email) registerEmailTools(registry, email);
  const reviewedSheetAppend = new ReviewedSheetAppend(registry, workspace,
    spreadsheet instanceof LocalSpreadsheetProvider ? spreadsheet : undefined, email);
  const browser = createBrowserIntegration(config, registry, overrides?.browser);
  registerSelectionProbes(registry, { workspace, files, email }, clock);
  const routeFile = namedFileRoute(workspace);
  const routeSender = namedSenderRoute(email, clock);
  const routeSheetAggregate = namedSheetAggregateRoute(spreadsheet, clock);
  /** Pre-read only unambiguous, authorized sources before asking the model to draft from them. */
  const routeNamedSource = async (input: Parameters<typeof routeFile>[0]): Promise<RoutedCall[] | undefined> => {
    try {
      const { text, actor, offeredTools } = input;
      const recent = recentEmailRoute(email, input);
      if (recent) return recent;
      const aggregate = await routeSheetAggregate(input);
      if (aggregate) return aggregate;
      const file = routeFile(input);
      if (file) {
        // A policy document and the original email are separate inputs to a reply.
        // Fetch them together only when the operator explicitly asked for their inbox.
        const mail = /\b(?:inbox|mailbox|e-?mail from)\b/i.test(text) ? await routeSender(input) : undefined;
        return mail ? [...mail, ...file] : file;
      }
      if (requestsOutstandingTotal(text) && offeredTools.includes("sheet_query")) {
        const book = totalWorkbook(text, spreadsheet.list({ actor }));
        return book ? [{ name: "sheet_query", arguments: { workbook: book.id, metrics: [{ op: "sum", column: "Amount" }] } }] : undefined;
      }
      if (offeredTools.includes("sheet_query") && spreadsheet instanceof LocalSpreadsheetProvider) {
        const book = unpaidListWorkbook(text, () => spreadsheet.list({ actor }));
        if (book) return [{ name: "sheet_query", arguments: { workbook: book.id } }];
      }
      const mail = await routeSender(input);
      if (mail && offeredTools.includes("get_company_profile") && /\b(?:my|our|company)\s+(?:rates?|pricing|prices?)\b/i.test(text)) {
        return [...mail, { name: "get_company_profile", arguments: { topic: "pricing" } }];
      }
      return mail;
    } catch { return undefined; }
  };
  return { workspace, documents, files, spreadsheet, email, browser, reviewedSheetAppend, routeNamedSource };
}

export type BusinessIntegrations = ReturnType<typeof createBusinessIntegrations>;

/**
 * Data-aware selection: a read tool is offered when this company's own data mentions the request's
 * content words ("tuition" is a payments column, "Garcia" is a sender). This generalizes to phrasings
 * no keyword list anticipated. Probes only read, stay tenant-scoped and are time-bounded by the registry.
 */
function registerSelectionProbes(
  registry: ToolRegistry,
  providers: { workspace: ArtifactWorkspace; files: import("./files").FileProvider; email?: EmailProvider },
  clock: () => Date,
): void {
  const { workspace, files, email } = providers;
  const tabular = (name: string) => /\.(?:csv|xlsx)$/i.test(name);
  const fileHits = async (text: string, actor: Parameters<typeof workspace.list>[0]) => {
    if (!registry.isAvailable("file_search") || !registry.allowsWithoutApproval("file_search", actor)) return [];
    const terms = contentTerms(text);
    return terms.length ? (await files.search(actor, terms.join(" "), 3)).matches : [];
  };
  const nameHit = (names: string[], terms: string[]) =>
    names.some((name) => { const words = contentTerms(name, 12); return terms.some((term) => words.includes(term)); });
  if (registry.has("file_search")) {
    registry.addProbe("file_search", async ({ text, actor }) => (await fileHits(text, actor)).some((m) => !tabular(m.name)) ||
      nameHit(workspace.list(actor, "upload").filter((ref) => !tabular(ref.name)).map((ref) => ref.name), contentTerms(text)));
  }
  if (registry.has("sheet_query")) {
    registry.addProbe("sheet_query", async ({ text, actor }) => {
      const terms = contentTerms(text);
      if (!terms.length) return false;
      const sheets = workspace.list(actor).filter((ref) => ref.kind === "spreadsheet" || (ref.kind === "upload" && tabular(ref.name)));
      if (unpaidListWorkbook(text, () => sheets)) return true;
      if (requestsOutstandingTotal(text) && sheets.some((ref) => /\b(?:payments?|invoices?|balances?|receivables?|billing)\b/i.test(ref.name))) return true;
      return nameHit(sheets.map((ref) => ref.name), terms) || (await fileHits(text, actor)).some((m) => tabular(m.name));
    });
  }
  if (email && registry.has("email_search")) {
    registry.addProbe("email_search", async ({ text, actor }) => {
      if (recentEmailRoute(email, { text, actor, offeredTools: ["email_search"] })) return true;
      const ctx = { actor, now: clock() };
      for (const term of contentTerms(text, 6)) if ((await email.search(term, 1, ctx)).length) return true;
      return false;
    });
  }
}

export interface ProviderHealth { ok: boolean; mode?: string; capabilities?: readonly string[]; detail?: string }

/** Capability discovery and health for every business provider. One failing provider never fails the report. */
export async function businessHealth(business: BusinessIntegrations): Promise<Record<string, ProviderHealth | { ok: false; detail: "not configured" }>> {
  const check = async (run: () => ProviderHealth | Promise<ProviderHealth>): Promise<ProviderHealth> => {
    try {
      return await Promise.race([run(), new Promise<ProviderHealth>((resolve) => setTimeout(() => resolve({ ok: false, detail: "health check timed out" }), 1_000))]);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message.slice(0, 160) : "health check failed" };
    }
  };
  const missing = { ok: false as const, detail: "not configured" as const };
  return {
    documents: await check(() => ({ ...business.documents.health(), mode: business.documents.name, capabilities: business.documents.capabilities })),
    files: await check(() => ({ ...business.files.health(), mode: business.files.name, capabilities: business.files.capabilities })),
    spreadsheets: await check(async () => ({ ...(await business.spreadsheet.health()), capabilities: business.spreadsheet.capabilities() })),
    email: business.email ? await check(async () => ({ ...(await business.email!.health()), capabilities: business.email!.capabilities() })) : missing,
    browser: business.browser ? await check(() => { const h = business.browser!.health(); return { ok: h.ok, mode: h.mode, capabilities: h.actions }; }) : missing,
  };
}

/**
 * Deterministic pre-routing: when the request names exactly one uploaded document ("what does our
 * employee handbook say about sick days?" → Employee Handbook.txt), read it before the first model
 * call. The 4B model otherwise often answers from the company profile instead. Read-only, offered
 * tools only, and it runs through the normal registry checks. Spreadsheets stay with sheet tools.
 */
export function namedFileRoute(workspace: ArtifactWorkspace) {
  return ({ actor, text, offeredTools }: { actor: Parameters<ArtifactWorkspace["list"]>[0]; text: string; offeredTools: string[] }) => {
    if ((!offeredTools.includes("file_read") && !offeredTools.includes("file_search")) || /https?:\/\//i.test(text)) return undefined;
    const terms = contentTerms(text, 16);
    const docs = workspace.list(actor, "upload").filter(ref => !/\.(?:csv|xlsx)$/i.test(ref.name));
    const exact = mentionedFiles(docs, text);
    if (!exact.length && mentionsFile.test(text)) return undefined;
    const page = /\b(page|slide)\s*#?\s*([1-9]\d{0,5})\b/i.exec(text);
    const candidates = (exact.length ? exact : docs).flatMap((ref) => {
      const words = contentTerms(ref.name.replace(/\.[a-z0-9]{1,5}$/i, ""), 8);
      const hits = words.filter((word) => terms.includes(word));
      return exact.length || (words.length && hits.length >= Math.min(2, words.length)) ? [{ ref, words }] : [];
    });
    if (page && offeredTools.includes("file_read")) {
      const slides = page[1].toLowerCase() === "slide";
      const matches = (candidates.length ? candidates.map(c => c.ref) : docs)
        .filter(ref => (slides ? /\.pptx$/i : /\.pdf$/i).test(ref.name));
      if (matches.length === 1 && (candidates.length || /\b(?:uploaded|pdf|deck|pptx|presentation)\b/i.test(text))) {
        return [{ name: "file_read", arguments: { fileId: matches[0].id, page: Number(page[2]) } }];
      }
    }
    if (!candidates.length) return undefined;
    // "Search the manual" needs a passage from the index even if the document is too long to read.
    if (candidates.length === 1 && offeredTools.includes("file_search") && /\bsearch\b/i.test(text)) {
      const query = terms.filter((term) => !candidates[0].words.includes(term)).join(" ").slice(0, 200);
      if (query.length >= 2) return [{ name: "file_search", arguments: { query, fileId: candidates[0].ref.id, limit: 6 } }];
    }
    if (candidates.length === 1 && offeredTools.includes("file_read")) {
      const [{ ref, words }] = candidates;
      const query = [...terms.filter((term) => !words.includes(term) && !["pdf", "pptx", "docx", "txt", "jpg", "png"].includes(term)),
        ...(/\bhow much\b/i.test(text) ? ["amount"] : [])].join(" ").slice(0, 200);
      return [{ name: "file_read", arguments: { fileId: ref.name, ...(query.length >= 2 ? { query } : {}) } }];
    }
    // Several files match ("our rate memos"): search across them rather than guess one (live R13).
    if (candidates.length > 4 || !offeredTools.includes("file_search")) return undefined;
    return [{ name: "file_search", arguments: { query: terms.join(" ").slice(0, 200), limit: 6 } }];
  };
}

/**
 * Deterministic pre-routing: the request names someone who wrote to this mailbox ("what did the
 * landlord say…", "the Garcias' question") → search the mailbox for them before the first model
 * call (live R09). Matches senders only, never message bodies. Read-only and tenant-scoped.
 */
export function namedSenderRoute(email: EmailProvider | undefined, clock: () => Date) {
  return async ({ actor, text, offeredTools }: { actor: Parameters<ArtifactWorkspace["list"]>[0]; text: string; offeredTools: string[] }) => {
    if (!email || !offeredTools.includes("email_search") || /https?:\/\//i.test(text)) return undefined;
    const ctx = { actor, now: clock() };
    for (const term of contentTerms(text, 8)) {
      if (term.length < 4) continue;
      const found = await email.search(term, 3, ctx);
      if (found.some((mail) => contentTerms(mail.from.replace(/@.*/, " "), 6).includes(term))) {
        return [{ name: "email_search", arguments: { query: term } }];
      }
    }
    return undefined;
  };
}
