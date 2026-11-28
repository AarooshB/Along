import type { AppConfig } from "../config";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { DB } from "../local/db";
import { LocalDocumentProvider, registerDocumentTools } from "./documents";
import { LocalFileProvider, registerFileTools } from "./files";
import { LocalSpreadsheetProvider, registerSpreadsheetTools, type SpreadsheetProvider } from "./spreadsheets";
import { MockEmailProvider, registerEmailTools, type EmailProvider } from "./email";
import { createBrowserIntegration } from "./browserTools";
import type { BrowserProvider } from "./browser";
import { ArtifactWorkspace } from "./workspace";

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
  const browser = createBrowserIntegration(config, registry, overrides?.browser);
  return { workspace, documents, files, spreadsheet, email, browser };
}

export type BusinessIntegrations = ReturnType<typeof createBusinessIntegrations>;
