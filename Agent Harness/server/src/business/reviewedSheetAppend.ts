import { extname } from "node:path";
import { z } from "zod";
import { isServiceError, ServiceError } from "../contracts/errors";
import { operationDigest, providerOperationKey } from "../harness/executionLedger";
import { ApprovalAlreadyPendingError, type ApprovalStore } from "../harness/permissions";
import { defineTool, ToolInputError, type ToolRegistry } from "../harness/toolRegistry";
import type { AgentTurnResult, SheetAppendPreview, ToolContext } from "../harness/types";
import { readDocxText, readPdfText, type SourceSection } from "./documentRead";
import type { EmailMessage, EmailProvider } from "./email";
import { decodeUtf8 } from "./officeArchive";
import { mapSourceTable, rowsFromText } from "./reviewedSheetRows";
import { sourcedSheetAppend } from "./sheetAppendIntent";
import { csvValue, parseSpreadsheet, type SpreadsheetCell } from "./spreadsheetRead";
import { LocalSpreadsheetProvider, reviewedAppendInput, reviewedStoredRows, sheetWriteResult } from "./spreadsheets";
import type { ArtifactRef, ArtifactWorkspace } from "./workspace";

const TOOL = "sheet_append_reviewed";
const MAX_PREVIEW = 2_500;
const MAX_SOURCE_MATCHES = 20;
const digest = z.string().regex(/^[a-f\d]{64}$/);
const sourceProof = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), id: z.uuid(), revision: z.int().positive(), sha256: digest }),
  z.strictObject({ kind: z.literal("email"), id: z.string().min(1).max(128), sha256: digest }),
]);
const reviewedInput = reviewedAppendInput.extend({ source: sourceProof });
type SourceProof = z.infer<typeof sourceProof>;
type ReviewedInput = z.infer<typeof reviewedInput>;
type Source = { proof: SourceProof; label: string; details: SheetAppendPreview["source"]; rows: SpreadsheetCell[][] };
type RequestOptions = { approvals: ApprovalStore; attached?: ArtifactRef; focused?: () => string | undefined; onRead?: () => void; fileReview?: AgentTurnResult["fileReview"] };

const normalize = (text: string) => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const stripQuotes = (text: string) => text.replace(/^["“‘'`]|["”’'`]$/g, "").trim();
const readName = (text: string) => stripQuotes(text.trim().replace(/[?!.,]+$/, "").trim());
const workbookStem = (name: string) => normalize(name).replace(/\.(?:csv|xlsx)$/, "");
const fileStem = (name: string) => normalize(name).replace(/\.(?:csv|xlsx|docx|pdf|txt|md)$/, "");
const operationIdentity = ({ source, workbook }: ReviewedInput) => operationDigest([source.kind, source.id, source.sha256, workbook]);
const importReceiptKey = (companyId: string, input: ReviewedInput) => providerOperationKey(companyId, TOOL, operationIdentity(input));
const emailDigest = (mail: EmailMessage) => operationDigest([mail.id, mail.from, mail.subject, mail.body, mail.receivedAt]);

function namedBook(text: string, options: ArtifactRef[]): ArtifactRef[] {
  const name = readName(text);
  function exact(value: string) {
    const key = normalize(value);
    return options.filter(ref => normalize(ref.name) === key || ref.id === key);
  }
  const literal = exact(name);
  if (literal.length || !name) return literal;
  // Qualifiers such as “the Payments spreadsheet” may surround the actual workbook name.
  const plain = stripQuotes(name.replace(/^(?:(?:my|our|the)\s+)+/i, "")
    .replace(/^(?:spreadsheet|workbook|sheet)(?:\s+(?:named|called))?\s+/i, "")
    .replace(/\s+(?:spreadsheet|workbook|sheet)$/i, ""));
  const qualified = exact(plain);
  if (qualified.length || /\.(?:csv|xlsx)$/i.test(plain) || !plain) return qualified;
  return options.filter(ref => workbookStem(ref.name) === workbookStem(plain));
}

function splitRequest(body: string, workbooks: ArtifactRef[]) {
  const matches = [...body.matchAll(/\b(?:into|onto|to|in)\s+/gi)].flatMap(match => {
    const tail = body.slice(match.index + match[0].length);
    return namedBook(tail, workbooks).map(book => ({ book, before: body.slice(0, match.index).trim() }));
  });
  if (matches.length !== 1) {
    throw new ToolInputError(matches.length ? "More than one spreadsheet matches. Name the exact workbook and extension or give its ID." :
      "Which existing editable spreadsheet should I append to? Include its exact workbook name or ID.");
  }
  const { book, before } = matches[0];
  const from = /\b(?:from|using|based on|(?:contents?|details|information|data|rows?|entries|records?)\s+(?:of|in))\s+(.+)$/i.exec(before);
  const directSource = /^(?:(?:this|that|the|my|our|latest|recent|attached|uploaded)\s+)*(?:e-?mail|file|document|attachment)\b/i.test(before);
  const selected = from && !directSource ? before.slice(0, from.index).trim() : "";
  if (/\b(?:only|first|last|latest|newest|second|third|where|unless|except|excluding|filtered|matching|(?:\d+|two|three|a few|a couple of)\s+rows?|rows?\s+#?\d+)\b/i.test(selected) ||
      /\b(?:do not|don['’]t|never|avoid)\s+(?:add|append|insert|copy|import|transfer)\b/i.test(selected) ||
      /\b(?:unless|only if|then (?:send|email|delete|update|create|change)|and (?:send|email|delete|update|create|change))\b/i.test(body)) {
    throw new ToolInputError("Provide an extract containing only the rows you want, then ask me to append it to the workbook.");
  }
  const reference = readName((from && !directSource ? from[1] : before).replace(/^(?:the )?(?:data|details|rows|records|entries) in\s+/i, ""));
  const singleRow = /^(?:her|him|(?:the|this|that|one|a)\s+(?:student|customer|entry|record|row))$/i.test(selected);
  return { book, reference, singleRow };
}

function pickFile(reference: string, options: ArtifactRef[], attached?: ArtifactRef, focused?: string): ArtifactRef {
  const place = readName(reference);
  if (!place || /^(?:(?:this|that|the|attached|uploaded)\s+)*(?:file|document|attachment|spreadsheet|data)$/i.test(place)) {
    const current = options.find(ref => ref.id === (attached?.id ?? focused));
    if (current) return current;
  }
  const name = readName(place.replace(/^(?:(?:my|our|the|uploaded|attached)\s+)+/i, "")
    .replace(/^(?:file|document|spreadsheet|attachment)(?:\s+(?:named|called))?\s+/i, ""));
  const named = options.filter(ref => normalize(ref.name) === normalize(name) || ref.id === normalize(name));
  const matches = named.length || extname(name) || !name ? named : options.filter(ref => fileStem(ref.name) === normalize(name));
  if (matches.length !== 1) {
    throw new ToolInputError(matches.length ? "More than one upload matches that name. Use its file ID or upload a uniquely named copy." :
      "Which source file should I copy? Include its exact uploaded name or attach it here.");
  }
  return matches[0];
}

function namesEmail(reference: string) {
  return /\b(?:e-?mail|mailbox|inbox)\b/i.test(reference) && !/\.(?:txt|md|docx|pdf|csv|xlsx)$/i.test(reference);
}

interface MailSelector { id?: string; sender?: string; subject?: string; latest: boolean }

function selectMail(reference: string): MailSelector {
  const latest = /\b(?:latest|most recent|newest)\b/i.test(reference);
  const id = /\b(?:email|message)(?:\s+id\s*[:#]?\s*|\s*#\s*)([\w.:-]{1,128})$/i.exec(reference)?.[1];
  const titled = /\b(?:(?:with (?:the )?)?subject(?: line)?(?:\s+is)?(?:\s*[:=]\s*|\s+)|(?:titled|called|named)\s+)(.+)$/i.exec(reference);
  const quoted = /\b(?:e-?mail|message)\s+(["“‘'].+?["”’'])(?:\s+from\s+.+)?$/i.exec(reference);
  const trailingSender = (titled?.[1] ?? quoted?.[0] ?? "").match(/\s+from\s+([^\s]+@[^\s]+)$/i);
  const candidate = titled?.[1] ?? quoted?.[1] ?? "";
  const subject = readName(trailingSender && titled ? candidate.slice(0, trailingSender.index) : candidate) || undefined;
  const prefix = titled ? reference.slice(0, titled.index).trim() : quoted ? "" : reference;
  const email = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?)+/i.exec(prefix)?.[0];
  const person = /\b(?:e-?mail|message)\s+from\s+(.+)$/i.exec(prefix)?.[1] ?? /^(.+?)['’]s\s+e-?mail\b/i.exec(prefix)?.[1];
  const sender = email ?? trailingSender?.[1] ?? (person ? readName(person.replace(/\s+with$/i, "")) : undefined);
  const namedSubject = !id && !sender && !subject
    ? /^(?:the )?(.+?)\s+e-?mail$/i.exec(reference)?.[1] : undefined;
  if (!id && !sender && !subject && (!namedSubject || /^(?:this|that|the|an?|my|our|latest|newest|recent)$/i.test(namedSubject))) {
    throw new ToolInputError("Which email should I read? Include its sender address, exact subject, or message ID.");
  }
  return { id, sender, subject: subject ?? namedSubject, latest };
}

function mailMatches(mail: EmailMessage, selector: MailSelector, now: Date): boolean {
  const { id, sender, subject } = selector;
  if (Date.parse(mail.receivedAt) > now.getTime() || (id && mail.id !== id) || (subject && normalize(mail.subject) !== normalize(subject))) return false;
  if (!sender) return true;
  if (sender.includes("@")) return normalize(mail.from) === normalize(sender);
  const mailbox = normalize(mail.from.split("@")[0]).split(/[._+-]/);
  return normalize(sender).split(/\s+/).every(word => mailbox.includes(word));
}

function fromDocument(sections: SourceSection[], headers: readonly string[]) {
  const tables = new Map<string, SpreadsheetCell[][]>();
  const paragraphs: string[] = [];
  for (const { text, location } of sections) {
    const table = /^(.*\bTable \d+) row \d+$/.exec(location)?.[1];
    if (!table) { paragraphs.push(text); continue; }
    const rows = tables.get(table) ?? [];
    const cells = text.split("\t");
    rows.push(rows.length ? cells.map(csvValue) : cells);
    tables.set(table, rows);
  }
  const matched = [...tables.values()].flatMap(table => {
    const rows = mapSourceTable(table, headers);
    return rows ? [rows] : [];
  });
  if (matched.length > 1) throw new ToolInputError("Several tables match. Provide one source table at a time.");
  return matched.length ? matched[0] : rowsFromText(paragraphs.join("\n"), headers);
}

/** Models and direct tool calls cannot request this action. Only the trusted review handler can save its proposal. */
export class ReviewedSheetAppend {
  constructor(private readonly registry: ToolRegistry, private readonly workspace: ArtifactWorkspace,
    private readonly spreadsheet: LocalSpreadsheetProvider | undefined, private readonly email: EmailProvider | undefined) {
    const provider = this.spreadsheet;
    if (!provider) return;
    registry.register(defineTool({
      name: TOOL,
      description: "Append exact rows from a privately reviewed, authorized source.",
      approvalOnly: true,
      allowedRoles: ["manager"], inputSchema: reviewedInput, outputSchema: sheetWriteResult, resultKind: "spreadsheet_update",
      metadata: { category: "business", access: "business_write", effect: "local_write", approval: "always", business: true },
      intent: text => sourcedSheetAppend(text)?.explicit === true,
      execute: async (input, ctx) => {
        this.requirePermissions(ctx, input.source);
        await this.checkSource(input.source, ctx);
        // This import receipt is stable across fresh approvals. The execution ledger keys each
        // approval separately, so a denied or stale attempt cannot block a reviewed retry.
        return provider.append(input, { ...ctx, exactWorkbookId: true, operationKey: importReceiptKey(ctx.actor.companyId, input) });
      },
      verify: async (input, output, ctx) => {
        if (output.workbook.id !== input.workbook) return { status: "uncertain", evidence: { summary: "The appended workbook could not be verified." } };
        const checked = await provider.verifyAppend(input, output, { ...ctx, operationKey: importReceiptKey(ctx.actor.companyId, input) });
        if (checked.status !== "verified") return checked;
        return { ...checked, evidence: { ...checked.evidence,
          summary: `Appended ${output.rows} ${output.rows === 1 ? "row" : "rows"} to ${output.workbook.name} (revision ${output.workbook.revision}).` } };
      },
      recover: (input, ctx) => {
        const ref = provider.recover({ ...ctx, operationKey: importReceiptKey(ctx.actor.companyId, input) });
        return ref?.revision === input.revision + 1 ? { workbook: ref, rows: input.rows.length, operation: "append" as const } : undefined;
      },
    }));
  }

  async handle(text: string, original: ToolContext, options: RequestOptions): Promise<string | undefined> {
    const request = sourcedSheetAppend(text, !!options.attached);
    if (!request) return;
    if (original.actor.role !== "manager" || original.actor.group || original.sessionId.startsWith("imessage:group:")) {
      return "Only a manager can review a source-to-spreadsheet append in a private conversation.";
    }
    if (!request.explicit) return "No rows were appended. Ask me to append a named source to an editable workbook when you want a row preview.";
    const { body } = request;
    const limit = AbortSignal.timeout(12_000);
    const ctx = { ...original, signal: original.signal ? AbortSignal.any([original.signal, limit]) : limit };
    if (!this.spreadsheet) return "This workspace does not have an editable local spreadsheet provider.";
    try {
      this.requirePermissions(ctx);
      const { book, reference, singleRow } = splitRequest(body, this.workspace.list(ctx.actor, "spreadsheet"));
      options.onRead?.();
      const target = await this.spreadsheet.appendTarget(book.id, ctx);
      const source = namesEmail(reference) ? await this.readMail(reference, target.headers, ctx) :
        await this.readUpload(reference, target.headers, ctx, options);
      if (!source.rows.length) {
        throw new ToolInputError("I couldn't find a complete table or labeled row matching these columns: " + target.headers.join(", ") + ".");
      }
      if (singleRow && source.rows.length !== 1) {
        throw new ToolInputError("The source contains multiple rows. Provide an extract containing only the row you want to append.");
      }
      const rows = reviewedStoredRows(source.rows, target.format);
      const input = reviewedInput.safeParse({ workbook: target.ref.id, revision: target.ref.revision, rows, source: source.proof });
      if (!input.success || rows.length + target.dataRows >= 10_000 || (1 + rows.length + target.dataRows) * target.headers.length > 100_000) {
        throw new ToolInputError("Those rows exceed the supported size, cell or workbook limit. Provide a smaller extract.");
      }
      const prior = this.workspace.findOperation(ctx.actor, importReceiptKey(ctx.actor.companyId, input.data));
      if (prior) return `This source was already appended to ${prior.name} at revision ${prior.revision}.`;
      const sheetPreview: SheetAppendPreview = {
        source: source.details,
        destination: { name: target.ref.name, tab: target.tab, revision: target.ref.revision },
        headers: target.headers,
        rows: input.data.rows.map((cells, index) => ({ number: target.dataRows + index + 2, cells })),
      };
      const preview = [
        `Source: ${source.label}`,
        `Destination: ${JSON.stringify(sheetPreview.destination.name)} · tab ${JSON.stringify(sheetPreview.destination.tab)} · revision ${sheetPreview.destination.revision}`,
        `Headers: ${sheetPreview.headers.map(value => JSON.stringify(value)).join(" | ")}`,
        ...sheetPreview.rows.map(({ number, cells }) => `Row ${number}: ${cells.map(value => JSON.stringify(value)).join(" | ")}`),
      ].join("\n");
      if (preview.length > MAX_PREVIEW || Buffer.byteLength(preview) > 3_400) {
        throw new ToolInputError("The exact row preview is too long to display in one reply. Provide a smaller source extract.");
      }
      ctx.signal.throwIfAborted();
      const heading = `Proposed append of ${rows.length} ${rows.length === 1 ? "row" : "rows"}. Nothing appended yet.`;
      const exactAction = `Append ${rows.length} ${rows.length === 1 ? "row" : "rows"} to ${target.ref.name} using ${source.label}.`;
      let approval;
      try {
        approval = options.approvals.request({
          tool: TOOL, input: input.data, ctx, summary: preview, uniquePending: true, fullPreviewFallback: exactAction,
        });
      } catch (error) {
        if (error instanceof ApprovalAlreadyPendingError) return `This exact append is already waiting for approval. Use the code in the original preview.\n\n${preview}`;
        throw error;
      }
      const note = "Approve the exact rows shown here within 15 minutes in this conversation.";
      if (options.fileReview) options.fileReview.proposals = { heading, items: [{ ...approval, sheetPreview }], note };
      return `${heading}\n\n${preview}\n\n${note}\nAPPROVE ${approval.token}\nCANCEL ${approval.token}`;
    } catch (error) {
      original.signal?.throwIfAborted();
      const message = isServiceError(error) || error instanceof ToolInputError ? error.message :
        error instanceof Error && error.message.includes("too many pending") ? "Review or cancel an existing proposal first." :
        "I couldn't finish reading the source and spreadsheet for a verified preview.";
      return `${message} No rows were appended.`;
    }
  }

  private requirePermissions(ctx: ToolContext, source?: SourceProof) {
    const allowed = (name: string) => this.registry.isAvailable(name) && this.registry.isAllowed(name, ctx.actor, ctx.sessionId);
    const readable = (name: string) => this.registry.isAvailable(name) && this.registry.allowsWithoutApproval(name, ctx.actor, ctx.sessionId);
    if (!allowed(TOOL) || !allowed("sheet_append") || !readable("sheet_query")) {
      throw new ServiceError("permission_denied", "Your permissions don't allow reading and appending to the destination spreadsheet here.");
    }
    if (source?.kind === "file" && !readable("file_read")) throw new ServiceError("permission_denied", "Your permissions don't allow reading that upload here.");
    if (source?.kind === "email" && !readable("email_read")) {
      throw new ServiceError("permission_denied", "Your permissions don't allow reading that email here.");
    }
  }

  private async checkSource(source: SourceProof, ctx: ToolContext) {
    if (source.kind === "file") {
      const { ref } = this.workspace.read(ctx.actor, source.id);
      if (ref.kind === "upload" && ref.revision === source.revision && ref.sha256 === source.sha256) return;
    } else if (this.email) {
      const mail = await this.email.message(source.id, ctx);
      if (mail.id === source.id && emailDigest(mail) === source.sha256) return;
    }
    throw new ServiceError("conflict", "The original source changed after the preview. Ask for a fresh review before appending.");
  }

  private async readUpload(reference: string, headers: readonly string[], ctx: ToolContext, options: RequestOptions) {
    if (!this.registry.isAvailable("file_read") || !this.registry.allowsWithoutApproval("file_read", ctx.actor, ctx.sessionId)) {
      throw new ServiceError("permission_denied", "Your permissions don't allow reading an upload here.");
    }
    const file = pickFile(reference, this.workspace.list(ctx.actor, "upload"), options.attached, options.focused?.());
    return this.readFile(file, headers, ctx);
  }

  private async readFile(file: ArtifactRef, headers: readonly string[], ctx: ToolContext): Promise<Source> {
    const proof: SourceProof = { kind: "file", id: file.id, revision: file.revision, sha256: file.sha256 };
    this.requirePermissions(ctx, proof);
    const { ref, bytes } = this.workspace.read(ctx.actor, file.id);
    if (ref.kind !== "upload" || ref.revision !== file.revision || ref.sha256 !== file.sha256) {
      throw new ServiceError("conflict", "The upload changed before it could be reviewed.");
    }
    const extension = extname(file.name).toLowerCase();
    let rows: SpreadsheetCell[][];
    if (extension === ".csv" || extension === ".xlsx") {
      const tables = await parseSpreadsheet(file.name, bytes, ctx.signal);
      if (tables.length !== 1 || tables[0].hasFormulas || tables[0].unavailableCells?.length) {
        throw new ToolInputError("Provide one value-only source table, with all values available.");
      }
      rows = mapSourceTable(tables[0].rows, headers) ?? [];
    } else if (extension === ".docx" || extension === ".pdf") {
      const doc = extension === ".docx" ? await readDocxText(bytes, ctx.signal) : await readPdfText(bytes, ctx.signal);
      if (doc.truncated || ("unreadPages" in doc && doc.unreadPages?.length) || ("ocrPages" in doc && doc.ocrPages?.length)) {
        throw new ToolInputError("I can't use an incomplete or scanned document for an exact append. Provide a text extract or table.");
      }
      rows = fromDocument(doc.sections, headers);
    } else if (extension === ".txt" || extension === ".md") {
      rows = rowsFromText(decodeUtf8(bytes), headers);
    } else throw new ToolInputError("Use an uploaded CSV, XLSX, TXT, Markdown, Word document, or text PDF with matching columns.");
    return { proof, label: JSON.stringify(file.name), details: { kind: "file", name: file.name, details: `Revision ${file.revision}` }, rows };
  }

  private async readMail(reference: string, headers: readonly string[], ctx: ToolContext): Promise<Source> {
    const selector = selectMail(reference);
    if (!this.email || !this.registry.isAvailable("email_read") || !this.registry.allowsWithoutApproval("email_read", ctx.actor, ctx.sessionId)) {
      throw new ServiceError("permission_denied", "An authorized mailbox is unavailable for this spreadsheet request.");
    }
    let id = selector.id;
    if (!id) {
      if (!this.registry.isAvailable("email_search") || !this.registry.allowsWithoutApproval("email_search", ctx.actor, ctx.sessionId)) {
        throw new ServiceError("permission_denied", "Your permissions don't allow searching that mailbox here.");
      }
      const candidates = await this.email.search(selector.sender?.includes("@") ? selector.sender : selector.subject ?? selector.sender!, MAX_SOURCE_MATCHES + 1, ctx);
      const matches = candidates.filter(mail => mailMatches(mail, selector, ctx.now))
        .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
      if (candidates.length > MAX_SOURCE_MATCHES || matches.length > 1 && (!selector.latest ||
          Date.parse(matches[0].receivedAt) === Date.parse(matches[1].receivedAt))) {
        throw new ToolInputError("More than one email may match. Include its exact subject and sender or message ID.");
      }
      id = matches[0]?.id;
      if (!id) throw new ToolInputError("I couldn't find an email with that sender or subject. Give the exact sender, subject, or message ID.");
    }
    const mail = await this.email.message(id, ctx);
    if (mail.id !== id || !mailMatches(mail, selector, ctx.now)) {
      throw new ServiceError("conflict", "The email changed while I was identifying it. Ask again using its message ID.");
    }
    const envelope = new Map<string, SpreadsheetCell>([["from", mail.from], ["sender", mail.from], ["subject", mail.subject],
      ["received at", mail.receivedAt], ["email date", mail.receivedAt.slice(0, 10)]]);
    return { proof: { kind: "email", id: mail.id, sha256: emailDigest(mail) },
      label: `${JSON.stringify(mail.subject)} from ${mail.from} · ${mail.receivedAt}`,
      details: { kind: "email", name: mail.subject, details: `From ${mail.from}\nReceived ${mail.receivedAt}` },
      rows: rowsFromText(mail.body, headers, envelope) };
  }
}
