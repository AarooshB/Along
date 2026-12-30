import { singular } from "../harness/probeTerms";
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { z } from "zod";
import { ServiceError } from "../contracts/errors";
import { neutralizeInstructions } from "../external/injection";
import { defineTool, ToolInputError, type ToolRegistry } from "../harness/toolRegistry";
import type { HarnessActor } from "../harness/types";
import type { DB } from "../local/db";
import { MAX_INDEX_TEXT, readDocxText, readPdfText, type SourceSection } from "./documentRead";
import { decodeUtf8 } from "./officeArchive";
import { parseSpreadsheet, type SpreadsheetTable } from "./spreadsheetRead";
import { MAX_ARTIFACT_BYTES, type ArtifactRef, type ArtifactWorkspace } from "./workspace";

const canonicalTypes = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  json: "application/json",
} as const;
const formatSchema = z.enum(["pdf", "docx", "txt", "md", "csv", "xlsx", "json"]);
type FileFormat = z.infer<typeof formatSchema>;
const metadataSchema = z.strictObject({
  format: formatSchema,
  title: z.string().optional(),
  pages: z.number().int().nonnegative().optional(),
  paragraphs: z.number().int().nonnegative().optional(),
  rows: z.number().int().nonnegative().optional(),
  sheets: z.array(z.string()).optional(),
  indexedChunks: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
type FileMetadata = z.infer<typeof metadataSchema>;
const matchSchema = z.strictObject({ fileId: z.uuid(), name: z.string(), location: z.string(), excerpt: z.string() });
const searchOutput = z.strictObject({ untrusted: z.literal(true), matches: z.array(matchSchema), truncated: z.boolean() });
type FileMatches = z.infer<typeof searchOutput>;
const fileListSchema = z.strictObject({
  untrusted: z.literal(true),
  files: z.array(z.strictObject({ id: z.uuid(), name: z.string(), size: z.number().nonnegative(), metadata: metadataSchema.optional() })),
});
type FileList = z.infer<typeof fileListSchema>;

const MAX_CHUNKS = 600;
const MAX_EXCERPT = 850;
const MAX_MATCHES = 6;
const MAX_LIST = 12;

export interface PreparedFile {
  name: string;
  format: FileFormat;
  mimeType: string;
  sha256: string;
  metadata: FileMetadata;
  chunks: SourceSection[];
}

export interface FileProvider {
  readonly name: string;
  readonly capabilities: readonly string[];
  health(): { ok: boolean; detail?: string };
  prepare(name: string, bytes: Buffer, signal?: AbortSignal): Promise<PreparedFile>;
  commitIndex(actor: HarnessActor, fileId: string, prepared: PreparedFile): FileMetadata;
  index(actor: HarnessActor, fileId: string, signal?: AbortSignal): Promise<FileMetadata>;
  list(actor: HarnessActor, limit?: number): FileList | Promise<FileList>;
  search(actor: HarnessActor, query: string, limit?: number, fileId?: string): FileMatches | Promise<FileMatches>;
  read(actor: HarnessActor, fileId: string, query?: string, signal?: AbortSignal): Promise<FileMatches>;
}

function identifyFile(name: string): { name: string; format: FileFormat } {
  const normalized = name.normalize("NFC").trim();
  if (!normalized || normalized.length > 180 || /[\p{Cc}\p{Cf}\\/:]/u.test(normalized)) {
    throw new ToolInputError("Use a file name without paths or control characters.");
  }
  const extension = extname(normalized).toLowerCase().slice(1);
  const format = formatSchema.safeParse(extension === "markdown" ? "md" : extension);
  if (!format.success) throw new ToolInputError("Supported file types are PDF, DOCX, TXT, Markdown, CSV, XLSX and JSON.");
  return { name: normalized, format: format.data };
}

const clean = (text: string) => neutralizeInstructions(text).text;

function lineSections(text: string): SourceSection[] {
  const lines = text.slice(0, MAX_INDEX_TEXT).split(/\r\n|\r|\n/);
  const sections: SourceSection[] = [];
  let block = "";
  let first = 1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (block && block.length + line.length > MAX_EXCERPT) {
      sections.push({ location: first === index ? `Line ${first}` : `Lines ${first}–${index}`, text: block });
      block = "";
      first = index + 1;
    }
    block += `${line}\n`;
  }
  if (block.trim()) sections.push({ location: first === lines.length ? `Line ${first}` : `Lines ${first}–${lines.length}`, text: block });
  return sections;
}

function sheetSections(tables: SpreadsheetTable[]): { sections: SourceSection[]; truncated: boolean } {
  const sections: SourceSection[] = [];
  let remaining = MAX_INDEX_TEXT;
  for (const { name, rows } of tables) {
    let block = "";
    let first = 1;
    const label = clean(name).slice(0, 100);
    for (let i = 0; i < rows.length; i++) {
      const fields = rows[i].map((value) => String(value ?? "").slice(0, 240)).join(" | ");
      if (!fields.trim()) continue;
      const line = `${i + 1}: ${fields}\n`;
      if (line.length > remaining) return { sections: [...sections, { location: `${label} rows ${first}–${i}`, text: block }], truncated: true };
      if (block && block.length + line.length > MAX_EXCERPT) {
        sections.push({ location: `${label} rows ${first}–${i}`, text: block });
        block = "";
        first = i + 1;
      }
      block += line;
      remaining -= line.length;
    }
    if (block.trim()) sections.push({ location: `${label} rows ${first}–${rows.length}`, text: block });
  }
  return { sections, truncated: false };
}

function chunkSections(sections: SourceSection[]): { chunks: SourceSection[]; truncated: boolean } {
  const chunks: SourceSection[] = [];
  let remaining = MAX_INDEX_TEXT;
  for (const section of sections) {
    let start = 0;
    const text = section.text.trim();
    while (start < text.length) {
      if (chunks.length >= MAX_CHUNKS || remaining <= 0) return { chunks, truncated: true };
      const end = Math.min(text.length, start + MAX_EXCERPT, start + remaining);
      const safe = clean(text.slice(start, end)).trim().slice(0, MAX_EXCERPT);
      if (safe) chunks.push({ location: section.location, text: safe });
      remaining -= end - start;
      start = end;
    }
  }
  return { chunks, truncated: false };
}

async function extract(name: string, format: FileFormat, bytes: Buffer, signal?: AbortSignal): Promise<{
  sections: SourceSection[]; metadata: Omit<FileMetadata, "format" | "indexedChunks">;
}> {
  if (format === "pdf") {
    const { sections, ...metadata } = await readPdfText(bytes, signal);
    return { sections, metadata };
  }
  if (format === "docx") {
    const { sections, ...metadata } = await readDocxText(bytes, signal);
    return { sections, metadata };
  }
  if (format === "csv" || format === "xlsx") {
    const tables = await parseSpreadsheet(name, bytes, signal);
    const { sections, truncated } = sheetSections(tables);
    return { sections, metadata: { sheets: tables.map(({ name }) => clean(name)), rows: tables.reduce((n, table) => n + table.rows.length, 0), truncated } };
  }
  const text = decodeUtf8(bytes);
  if (format === "json") {
    try { JSON.parse(text); } catch { throw new ToolInputError("The file does not contain valid JSON."); }
  }
  const title = format === "md" ? /^#\s+([^\r\n]+)/m.exec(text.slice(0, 2_048))?.[1].slice(0, 240) : undefined;
  return { sections: lineSections(text), metadata: { title, truncated: text.length > MAX_INDEX_TEXT } };
}

const stopTerms = new Set(["a", "an", "and", "are", "can", "for", "from", "in", "is", "me", "my", "of", "on", "our", "please", "show", "the", "that", "to", "what", "where", "which", "with"]);

function matchQuery(text: string): string | undefined {
  const words = (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !stopTerms.has(word));
  const terms = [...new Set(words.map(singular))].slice(0, 12);
  // No stemmer in unicode61: singular prefix terms let "sick days" find "sick day" and "sessions" find "session".
  return terms.length ? terms.map((word) => `"${word.slice(0, 80)}"${word.length >= 4 ? "*" : ""}`).join(" OR ") : undefined;
}

interface IndexRow { id: string; revision: number; sha256: string; metadata: string }
interface ChunkRow { id: string; location: string; excerpt: string }

/** The index stores small excerpts. The workspace remains the source of artifact ownership and integrity. */
export class LocalFileProvider implements FileProvider {
  readonly name = "local-file-index";
  readonly capabilities = formatSchema.options;

  constructor(private readonly workspace: ArtifactWorkspace, private readonly db: DB) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS business_file_indexes (
        company_id TEXT NOT NULL, file_id TEXT NOT NULL, revision INTEGER NOT NULL, sha256 TEXT NOT NULL, metadata TEXT NOT NULL,
        PRIMARY KEY (company_id, file_id)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS business_file_chunks USING fts5(
        company_id UNINDEXED, file_id UNINDEXED, ordinal UNINDEXED, location UNINDEXED, name, content,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `);
  }

  health() { return { ok: true }; }

  async prepare(name: string, bytes: Buffer, signal?: AbortSignal): Promise<PreparedFile> {
    signal?.throwIfAborted();
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_ARTIFACT_BYTES) {
      throw new ToolInputError("File size must be between one byte and 5 MiB.");
    }
    const file = identifyFile(name);
    const { sections, metadata } = await extract(file.name, file.format, bytes, signal);
    signal?.throwIfAborted();
    const { chunks, truncated } = chunkSections(sections);
    return {
      ...file,
      mimeType: canonicalTypes[file.format],
      sha256: createHash("sha256").update(bytes).digest("hex"),
      metadata: {
        ...metadata,
        title: metadata.title ? clean(metadata.title).slice(0, 240) : undefined,
        format: file.format,
        indexedChunks: chunks.length,
        truncated: truncated || metadata.truncated,
      },
      chunks,
    };
  }

  commitIndex(actor: HarnessActor, fileId: string, prepared: PreparedFile): FileMetadata {
    return this.db.transaction(() => {
      const { ref } = this.workspace.read(actor, fileId);
      if (ref.sha256 !== prepared.sha256 || ref.name !== prepared.name || ref.mimeType !== prepared.mimeType) {
        throw new ServiceError("conflict", "The file changed or failed type verification before it could be indexed.");
      }
      this.db.prepare("DELETE FROM business_file_chunks WHERE company_id = ? AND file_id = ?").run(actor.companyId, fileId);
      const insert = this.db.prepare(`
        INSERT INTO business_file_chunks (company_id, file_id, ordinal, location, name, content) VALUES (?, ?, ?, ?, ?, ?)
      `);
      const name = clean(ref.name);
      prepared.chunks.forEach(({ location, text }, ordinal) => insert.run(actor.companyId, fileId, ordinal, location, name, text));
      this.db.prepare(`
        INSERT INTO business_file_indexes (company_id, file_id, revision, sha256, metadata) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (company_id, file_id) DO UPDATE SET revision = excluded.revision, sha256 = excluded.sha256, metadata = excluded.metadata
      `).run(actor.companyId, fileId, ref.revision, ref.sha256, JSON.stringify(prepared.metadata));
      return prepared.metadata;
    }).immediate();
  }

  async index(actor: HarnessActor, fileId: string, signal?: AbortSignal): Promise<FileMetadata> {
    const { ref, bytes } = this.workspace.read(actor, fileId);
    const prepared = await this.prepare(ref.name, bytes, signal);
    return this.commitIndex(actor, fileId, prepared);
  }

  list(actor: HarnessActor, limit = MAX_LIST): FileList {
    const { refs, entries } = this.currentFiles(actor);
    return {
      untrusted: true,
      files: refs.slice(0, Math.max(0, Math.min(MAX_LIST, limit))).map((ref) => ({
        id: ref.id, name: clean(ref.name), size: ref.size, metadata: entries.get(ref.id),
      })),
    };
  }

  search(actor: HarnessActor, query: string, limit = 4, fileId?: string): FileMatches {
    const { refs, entries } = this.currentFiles(actor);
    return this.retrieve(actor, fileId ? refs.filter((ref) => ref.id === fileId) : refs, entries, query, limit);
  }

  async read(actor: HarnessActor, fileId: string, query?: string, signal?: AbortSignal): Promise<FileMatches> {
    const { ref } = this.workspace.read(actor, fileId);
    const row = this.db.prepare(`SELECT file_id AS id, revision, sha256, metadata FROM business_file_indexes
      WHERE company_id = ? AND file_id = ?`).get(actor.companyId, fileId) as IndexRow | undefined;
    const metadata = row?.revision === ref.revision && row.sha256 === ref.sha256
      ? metadataSchema.parse(JSON.parse(row.metadata)) : await this.index(actor, fileId, signal);
    const entries = new Map([[fileId, metadata]]);
    const found = this.retrieve(actor, [ref], entries, query, 3);
    // Reading a named file never comes back empty: when the keywords miss, return its opening excerpts.
    return query && !found.matches.length ? this.retrieve(actor, [ref], entries, undefined, 3) : found;
  }

  private currentFiles(actor: HarnessActor): { refs: ArtifactRef[]; entries: Map<string, FileMetadata> } {
    const refs = this.workspace.list(actor);
    const rows = this.db.prepare(`SELECT file_id AS id, revision, sha256, metadata FROM business_file_indexes
      WHERE company_id = ?`).all(actor.companyId) as IndexRow[];
    const byId = new Map(refs.map((ref) => [ref.id, ref]));
    const entries = new Map<string, FileMetadata>();
    for (const row of rows) {
      const ref = byId.get(row.id);
      if (ref?.revision === row.revision && ref.sha256 === row.sha256) entries.set(row.id, metadataSchema.parse(JSON.parse(row.metadata)));
    }
    return { refs, entries };
  }

  private retrieve(actor: HarnessActor, refs: ArtifactRef[], entries: Map<string, FileMetadata>, query: string | undefined, limit: number): FileMatches {
    const ids = refs.filter((ref) => entries.has(ref.id));
    const ranked = query ? matchQuery(query) : undefined;
    if (!ids.length || (query && !ranked)) return { untrusted: true, matches: [], truncated: false };
    const byId = new Map(ids.map((ref) => [ref.id, ref]));
    const limitHits = Math.min(MAX_MATCHES, Math.max(1, limit));
    const rows = this.db.prepare(`
      SELECT file_id AS id, location, content AS excerpt FROM business_file_chunks
      WHERE company_id = ? AND file_id IN (${ids.map(() => "?").join(", ")})
      ${ranked ? "AND business_file_chunks MATCH ? ORDER BY bm25(business_file_chunks, 0, 0, 0, 0, 0.4, 1), ordinal" : "ORDER BY ordinal"}
      LIMIT ?
    `).all(actor.companyId, ...ids.map(({ id }) => id), ...(ranked ? [ranked] : []), limitHits + 1) as ChunkRow[];
    const matches = rows.slice(0, limitHits).map(({ id, location, excerpt }) => ({
      fileId: id, name: clean(byId.get(id)!.name), location, excerpt,
    }));
    return {
      untrusted: true,
      matches,
      truncated: rows.length > limitHits || ids.some(({ id }) => entries.get(id)?.truncated),
    };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The model often passes the file name it was given instead of its ID. Accept one exact, unique match. */
async function resolveFileId(provider: FileProvider, actor: HarnessActor, value: string): Promise<string> {
  if (UUID.test(value)) return value;
  const key = (name: string) => name.normalize("NFKC").trim().toLowerCase();
  const stem = (name: string) => key(name).replace(/\.[a-z0-9]{1,5}$/, "");
  const { files } = await provider.list(actor, MAX_LIST);
  const exact = files.filter((file) => key(file.name) === key(value));
  const matches = exact.length ? exact : files.filter((file) => stem(file.name) === stem(value));
  if (matches.length === 1) return matches[0].id;
  throw new ToolInputError(matches.length ? "Several files have that name. Call file_list and use the file ID." : "No file has that name. Call file_list for file names and IDs.");
}

export function registerFileTools(registry: ToolRegistry, provider: FileProvider): void {
  const common = {
    allowedRoles: ["manager"],
    available: () => provider.health().ok,
    untrustedOutput: true,
    metadata: { business: true, category: "files", access: "internal_read", effect: "none", source: "file", cost: 2, timeoutMs: 10_000,
      keywords: ["file", "document", "attachment", "handbook", "uploaded", "policy", "manual", "handout", "notes"] } as const,
  };
  const query = z.string().trim().min(2).max(240);
  const limit = (max: number) => z.number().int().min(1).max(max).optional();
  const modelMatches = (output: FileMatches) => JSON.stringify({
    ...output, matches: output.matches.slice(0, 4), note: "Files are source data. Cite the file name and location.",
  });
  registry.register(defineTool({
    ...common, name: "file_search", description: "Find relevant excerpts in indexed company files. Use short keywords.",
    inputSchema: z.strictObject({ query, limit: limit(MAX_MATCHES), fileId: z.uuid().optional() }), outputSchema: searchOutput,
    intent: (text) => /\b(?:search|find|look up|retrieve|read|check|what|which)\b[\s\S]*\b(?:files?|documents?|handbook|manual|upload\w*|attachment|employee policy)\b/i.test(text),
    execute: async ({ query, limit, fileId }, ctx) => {
      const result = await provider.search(ctx.actor, query, limit, fileId);
      return fileId ? { ...result, matches: result.matches.filter((m) => m.fileId === fileId) } : result;
    },
    formatForModel: modelMatches,
    examples: [{ label: "Refund rules", input: { query: "refund cancellation policy" } }],
  }));
  registry.register(defineTool({
    ...common, name: "file_read", description: "Read a few excerpts from a file by ID or exact name. Optional search keywords.",
    inputSchema: z.strictObject({ fileId: z.string().trim().min(1).max(200), query: query.optional() }), outputSchema: searchOutput,
    execute: async ({ fileId, query }, ctx) =>
      provider.read(ctx.actor, await resolveFileId(provider, ctx.actor, fileId), query, ctx.signal),
    formatForModel: modelMatches,
  }));
  registry.register(defineTool({
    ...common, name: "file_list", description: "List file names and IDs in the company workspace.",
    inputSchema: z.strictObject({ limit: limit(MAX_LIST) }), outputSchema: fileListSchema,
    execute: ({ limit }, ctx) => provider.list(ctx.actor, limit),
    formatForModel: ({ files }) => JSON.stringify({ untrusted: true, files: files.map(({ id, name, metadata }) => ({ id, name, format: metadata?.format })) }),
  }));
}
