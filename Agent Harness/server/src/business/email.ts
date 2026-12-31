import { randomUUID } from "node:crypto";
import { assertBillingRecipient, assertOutstandingDraft } from "./billing";
import { z } from "zod";
import { ServiceError } from "../contracts/errors";
import { neutralizeInstructions } from "../external/injection";
import { canonicalJson } from "../harness/executionLedger";
import { defineTool, ToolInputError, type ToolRegistry } from "../harness/toolRegistry";
import type { HarnessActor, ToolContext, ToolResultSummary } from "../harness/types";
import type { DB } from "../local/db";
import { artifactRefSchema, type ArtifactWorkspace } from "./workspace";

const refId = z.string().trim().min(1).max(128).regex(/^[\w.:-]+$/);
const address = z.email().max(254);
const subject = z.string().trim().min(1).max(150).refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s), "Use a single-line subject.");
const messageSchema = z.object({
  id: refId, threadId: refId, from: address, to: z.array(address).max(8), subject,
  body: z.string().max(24_000), receivedAt: z.iso.datetime(),
  attachments: z.array(artifactRefSchema).max(8),
});
const headerSchema = messageSchema.pick({ id: true, threadId: true, from: true, subject: true, receivedAt: true });
const recentSchema = z.strictObject({
  kind: z.literal("recent"), mailbox: z.enum(["mock", "inbox"]), readStatus: z.literal("unavailable"),
  messages: z.array(headerSchema).max(8),
});
const draftInput = z.strictObject({
  to: z.array(address).min(1).max(5).optional().describe("Omit for a reply; uses the original sender."),
  subject: subject.optional().describe("Omit for a reply to keep the original subject."),
  body: z.string().trim().min(1).max(1600),
  replyTo: refId.optional().describe("Original message ID for a reply."),
  attachments: z.array(z.uuid()).max(4).optional().describe("Authorized workspace file IDs."),
});
const draftSchema = z.object({
  id: refId, to: z.array(address).min(1).max(5), subject, body: z.string().min(1).max(1600),
  replyTo: refId.optional(), threadId: refId.optional(), attachments: z.array(artifactRefSchema).max(4), createdAt: z.iso.datetime(),
});
const receiptSchema = z.object({
  id: refId, draftId: refId, provider: z.string(), acceptedAt: z.iso.datetime(), simulated: z.boolean(),
});

export type EmailMessage = z.infer<typeof messageSchema>;
export type EmailDraft = z.infer<typeof draftSchema>;
export type EmailReceipt = z.infer<typeof receiptSchema>;
export type EmailDraftInput = z.infer<typeof draftInput>;
type EmailContext = Pick<ToolContext, "actor" | "signal" | "operationKey" | "now">;

export interface EmailProvider {
  capabilities(): string[];
  available(): boolean;
  health(): Promise<{ ok: boolean; mode: string }>;
  search(query: string, limit: number, ctx: EmailContext): Promise<EmailMessage[]>;
  message(id: string, ctx: EmailContext): Promise<EmailMessage>;
  thread(id: string, ctx: EmailContext): Promise<EmailMessage[]>;
  createDraft(input: EmailDraftInput, ctx: EmailContext): Promise<EmailDraft>;
  getDraft(id: string, ctx: EmailContext): Promise<EmailDraft>;
  findDraft(operationKey: string, ctx: EmailContext): Promise<EmailDraft | undefined>;
  listDrafts(ctx: EmailContext): Promise<EmailDraft[]>;
  send(draftId: string, ctx: EmailContext): Promise<EmailReceipt>;
  receipt(draftId: string, ctx: EmailContext): Promise<EmailReceipt | undefined>;
}

const RECENT = ":recent";
const REVIEW_UNAVAILABLE = "I couldn’t verify the latest messages in this inbox.";
function supportsRecent(provider: EmailProvider) {
  // Providers that don't advertise the convention keep normal keyword search.
  try { return provider.capabilities().includes("recent"); } catch { return false; }
}

/** Match one complete inbox review request. A sender, topic, date range or
 * second action needs its own search and must never fall back to the whole inbox. */
function recentLimit(text: string): number | undefined {
  const q = text.trim().toLowerCase().replace(/[.!?]+$/, "").replace(/\s+/g, " ")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, "").replace(/,? please$/, "");
  if (/^(?:check|review|show(?: me)?|open) (?:my |our |the )?(?:inbox|mailbox)$/.test(q) ||
      /^(?:anything(?: new| unread)?|what(?:['’]s| is)(?: new| unread)?|what do (?:i|we) have) in (?:my |our |the )?(?:inbox|mailbox)$/.test(q)) return 4;
  const mail = q.replace(/^(?:show(?: me)?|list|check(?: for)?|review|did (?:i|we) (?:get|receive)|have (?:i|we) (?:got|received)|do (?:i|we) have|are there|is there|what(?:['’]s| is| are)) /, "");
  const match = /^(?:(?:my|our|the|any) )?(?:(new|latest|recent|newest|last|unread) )?(?:([1-8]) )?(e-?mails?|mail)(?: in (?:my |our |the )?(?:inbox|mailbox))?$/.exec(mail);
  if (!match || (mail === q && !match[1] && !q.startsWith("any "))) return undefined;
  // "What's my email?" asks for an address. "New email" could begin a draft.
  if ((!match[1] && /^what(?:['’]s| is) /.test(q)) || /^new e-?mail$/.test(q)) return undefined;
  if (match[2]) return Number(match[2]);
  return /^(?:latest|last|newest)$/.test(match[1]) && /^e-?mail$/.test(match[3]) ? 1 : 4;
}

export function recentEmailRoute(provider: EmailProvider | undefined, input: {
  actor: HarnessActor; offeredTools: string[]; text: string;
}) {
  if (input.actor.group || input.actor.role !== "manager" || !input.offeredTools.includes("email_search")) return undefined;
  const limit = recentLimit(input.text);
  if (!limit || !provider?.available() || !supportsRecent(provider)) return undefined;
  return [{ name: "email_search", arguments: { query: RECENT, limit } }];
}

function renderRecent({ mailbox, messages }: z.infer<typeof recentSchema>): string {
  const inbox = mailbox === "mock" ? "mock inbox" : "inbox";
  const heading = messages.length ? "Latest messages in the " + inbox + " (UTC)." : "No messages found in the " + inbox + ".";
  const lines = messages.map((mail) => mail.receivedAt.slice(0, 16).replace("T", " ") + " · " + mail.from + " · “" + mail.subject + "”");
  return [heading + " Read/unread status is unavailable.", ...lines].join("\n");
}

/** Inbox metadata is the source of truth. A provider failure is never an empty inbox. */
export function recentEmailReply(text: string, results: ToolResultSummary[]) {
  if (!recentLimit(text) || results.some((r) => r.status === "awaiting_approval")) return undefined;
  const review = results.find((r) => r.tool === "email_search" && r.ok && (r.input as { query?: string })?.query === RECENT &&
    r.verification?.status === "verified");
  return { reply: review?.verification?.evidence.summary ?? REVIEW_UNAVAILABLE, reason: "checked recent inbox headers" };
}

type JsonRow = { payload: string };
function decoded<T>(row: JsonRow | undefined, schema: z.ZodType<T>): T | undefined {
  return row ? schema.parse(JSON.parse(row.payload)) : undefined;
}

const bareSubject = (subject: string) => subject.replace(/^(?:re|fwd?):\s*/i, "").trim().toLowerCase();

/**
 * A recipient the model supplies must come from the user's own messages or the mailbox. Live 2026-12-13:
 * "write an email to the Garcias" was drafted to an invented garcia@example.com.
 */
async function assertRecipientsGiven(provider: EmailProvider, input: EmailDraftInput, ctx: ToolContext): Promise<void> {
  if (input.replyTo || !input.to?.length) return;
  const said = [...(ctx.conversation?.priorUserMessages ?? []), ctx.conversation?.userMessage ?? ""].join("\n").toLowerCase();
  for (const address of input.to) {
    const a = address.toLowerCase();
    if (said.includes(a)) continue;
    const known = (await provider.search(a, 5, ctx)).some((mail) => mail.from.toLowerCase() === a);
    if (!known) {
      throw new ToolInputError(`The address ${address} was not given by the user and is not in the mailbox. ` +
        "Do not guess addresses: ask the user for the recipient's email address.");
    }
  }
}

/** A paraphrased subject is safe only if the user asked for a reply to a named address
 * and that sender has exactly one known conversation. A new subject alone isn't enough. */
async function linkReply(provider: EmailProvider, input: EmailDraftInput, ctx: ToolContext): Promise<EmailDraftInput> {
  if (input.replyTo || input.to?.length !== 1 || !input.subject) return input;
  const sender = input.to[0].toLowerCase();
  const results = await provider.search(sender, 20, ctx);
  const fromSender = results.filter((mail) => mail.from.toLowerCase() === sender);
  const subjectMatches = fromSender.filter((mail) => bareSubject(mail.subject) === bareSubject(input.subject!));
  const request = ctx.conversation?.userMessage ?? "";
  const explicit = /\b(?:reply|respond|write back|get back)\b/i.test(request) &&
    request.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g)?.includes(sender);
  const candidates = subjectMatches.length || !explicit ? subjectMatches : fromSender;
  if (explicit && (results.length >= 20 || new Set(candidates.map((mail) => mail.threadId)).size !== 1)) {
    throw new ToolInputError("I need the original message to link this reply. Please specify its subject or message ID.");
  }
  if (!candidates.length || results.length >= 20 || new Set(candidates.map((mail) => mail.threadId)).size !== 1) return input;
  const latest = [...candidates].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
  return { ...input, replyTo: latest.id };
}

/** Development mailbox. Receipt creation is local and never contacts a mail server. */
export class MockEmailProvider implements EmailProvider {
  constructor(private readonly db: DB, private readonly workspace: ArtifactWorkspace) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS mock_emails (" +
      "company_id TEXT NOT NULL,id TEXT NOT NULL,thread_id TEXT NOT NULL,received_at TEXT NOT NULL,payload TEXT NOT NULL," +
      "PRIMARY KEY(company_id,id)); " +
      "CREATE INDEX IF NOT EXISTS mock_emails_thread ON mock_emails(company_id,thread_id,received_at); " +
      "CREATE INDEX IF NOT EXISTS mock_emails_recent ON mock_emails(company_id,julianday(received_at) DESC,id); " +
      "CREATE TABLE IF NOT EXISTS mock_email_drafts (" +
      "company_id TEXT NOT NULL,id TEXT NOT NULL,operation_key TEXT,payload TEXT NOT NULL," +
      "PRIMARY KEY(company_id,id),UNIQUE(company_id,operation_key)); " +
      "CREATE TABLE IF NOT EXISTS mock_email_receipts (" +
      "company_id TEXT NOT NULL,draft_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(company_id,draft_id));"
    );
  }

  capabilities() { return ["search", "recent", "message", "thread", "draft", "send", "attachment_refs"]; }
  available() { return this.db.open; }
  async health() { return { ok: this.available(), mode: "mock" }; }

  /** Explicit operator/test input. Never exposed as a model tool. */
  seed(companyId: string, messages: EmailMessage[]): void {
    if (messages.length > 500) throw new ToolInputError("Seed no more than 500 mock messages at once.");
    const insert = this.db.prepare("INSERT OR IGNORE INTO mock_emails (company_id,id,thread_id,received_at,payload) VALUES (?,?,?,?,?)");
    this.db.transaction(() => {
      for (const input of messages) {
        const mail = messageSchema.parse(input);
        insert.run(companyId, mail.id, mail.threadId, mail.receivedAt, JSON.stringify(mail));
      }
    }).immediate();
  }

  async search(query: string, limit: number, ctx: EmailContext): Promise<EmailMessage[]> {
    this.requireManager(ctx);
    if (query === RECENT) {
      // ISO strings with and without fractional seconds do not sort correctly as text.
      const rows = this.db.prepare("SELECT payload FROM mock_emails WHERE company_id = ? AND julianday(received_at) <= julianday(?) " +
        "ORDER BY julianday(received_at) DESC,id LIMIT ?")
        .all(ctx.actor.companyId, ctx.now.toISOString(), Math.max(0, Math.min(8, limit))) as JsonRow[];
      return rows.map((row) => decoded(row, messageSchema)!);
    }
    const tokens = query.toLowerCase().match(/[\w@.+-]{2,}/g)?.filter((word) => !["email", "the", "from", "about", "and", "for", "with"].includes(word)) ?? [];
    if (!tokens.length) return [];
    const rows = this.db.prepare("SELECT payload FROM mock_emails WHERE company_id = ? ORDER BY received_at DESC,id LIMIT 500")
      .all(ctx.actor.companyId) as JsonRow[];
    return rows.map((row) => decoded(row, messageSchema)!).filter((mail) => {
      const key = [mail.from, mail.subject, mail.body].join("\n").toLowerCase();
      return tokens.every((word) => key.includes(word));
    }).slice(0, limit);
  }

  async message(id: string, ctx: EmailContext): Promise<EmailMessage> {
    this.requireManager(ctx);
    const row = this.db.prepare("SELECT payload FROM mock_emails WHERE company_id = ? AND id = ?")
      .get(ctx.actor.companyId, id) as JsonRow | undefined;
    const mail = decoded(row, messageSchema);
    if (!mail) throw new ServiceError("not_found", "This message is unavailable in your inbox.");
    return mail;
  }

  async thread(id: string, ctx: EmailContext): Promise<EmailMessage[]> {
    this.requireManager(ctx);
    const rows = this.db.prepare("SELECT payload FROM mock_emails WHERE company_id = ? AND thread_id = ? ORDER BY received_at DESC,id LIMIT 8")
      .all(ctx.actor.companyId, id) as JsonRow[];
    if (!rows.length) throw new ServiceError("not_found", "This thread is unavailable in your inbox.");
    return rows.reverse().map((row) => decoded(row, messageSchema)!);
  }

  async createDraft(input: EmailDraftInput, ctx: EmailContext): Promise<EmailDraft> {
    this.requireManager(ctx);
    const original = input.replyTo ? await this.message(input.replyTo, ctx) : undefined;
    const to = original ? [original.from] : input.to;
    if (original && input.to && canonicalJson(input.to.map((a) => a.toLowerCase())) !== canonicalJson([original.from.toLowerCase()])) {
      throw new ToolInputError("A reply can only address the sender of the original message.");
    }
    if (!to?.length || new Set(to.map((a) => a.toLowerCase())).size !== to.length) throw new ToolInputError("Provide a unique recipient address for each recipient.");
    const label = input.subject ?? (original ? ("Re: " + original.subject.replace(/^Re:\s*/i, "")).slice(0, 150) : undefined);
    if (!label) throw new ToolInputError("Provide a subject for the email.");
    const attachments = (input.attachments ?? []).map((id) => this.workspace.read(ctx.actor, id).ref);
    if (attachments.reduce((total, item) => total + item.size, 0) > 10 * 1024 * 1024) throw new ToolInputError("Attachment total exceeds 10 MiB.");
    this.requireManager(ctx);
    const draft = draftSchema.parse({
      id: randomUUID(), to, subject: label, body: input.body, replyTo: original?.id, threadId: original?.threadId,
      attachments, createdAt: ctx.now.toISOString(),
    });
    this.db.prepare("INSERT INTO mock_email_drafts (company_id,id,operation_key,payload) VALUES (?,?,?,?)")
      .run(ctx.actor.companyId, draft.id, ctx.operationKey ?? null, JSON.stringify(draft));
    return draft;
  }

  async getDraft(id: string, ctx: EmailContext): Promise<EmailDraft> {
    this.requireManager(ctx);
    const row = this.db.prepare("SELECT payload FROM mock_email_drafts WHERE company_id = ? AND id = ?").get(ctx.actor.companyId, id) as JsonRow | undefined;
    const draft = decoded(row, draftSchema);
    if (!draft) throw new ServiceError("not_found", "The email draft is unavailable in your workspace.");
    return draft;
  }

  async findDraft(operationKey: string, ctx: EmailContext): Promise<EmailDraft | undefined> {
    this.requireManager(ctx);
    const row = this.db.prepare("SELECT payload FROM mock_email_drafts WHERE company_id = ? AND operation_key = ?")
      .get(ctx.actor.companyId, operationKey) as JsonRow | undefined;
    return decoded(row, draftSchema);
  }

  async listDrafts(ctx: EmailContext): Promise<EmailDraft[]> {
    this.requireManager(ctx);
    const rows = this.db.prepare("SELECT payload FROM mock_email_drafts WHERE company_id = ? ORDER BY rowid DESC LIMIT 12").all(ctx.actor.companyId) as JsonRow[];
    return rows.map((row) => decoded(row, draftSchema)!);
  }

  async send(id: string, ctx: EmailContext): Promise<EmailReceipt> {
    const draft = await this.getDraft(id, ctx);
    for (const attachment of draft.attachments) {
      if (this.workspace.read(ctx.actor, attachment.id).ref.sha256 !== attachment.sha256) {
        throw new ServiceError("conflict", "An attachment changed. Prepare a new draft with the current file before sending.");
      }
    }
    this.requireManager(ctx);
    return this.db.transaction(() => {
      const existing = this.findReceipt(id, ctx);
      if (existing) return existing;
      const receipt = { id: randomUUID(), draftId: draft.id, provider: "mock", simulated: true, acceptedAt: ctx.now.toISOString() };
      this.db.prepare("INSERT INTO mock_email_receipts (company_id,draft_id,payload) VALUES (?,?,?)")
        .run(ctx.actor.companyId, draft.id, JSON.stringify(receipt));
      return receipt;
    }).immediate();
  }

  async receipt(id: string, ctx: EmailContext): Promise<EmailReceipt | undefined> {
    this.requireManager(ctx);
    return this.findReceipt(id, ctx);
  }

  private requireManager(ctx: EmailContext) {
    ctx.signal?.throwIfAborted();
    if (ctx.actor.role !== "manager" || ctx.actor.group) throw new ServiceError("permission_denied", "This mailbox is available privately to company managers.");
  }

  private findReceipt(id: string, ctx: EmailContext): EmailReceipt | undefined {
    return decoded(this.db.prepare("SELECT payload FROM mock_email_receipts WHERE company_id = ? AND draft_id = ?")
      .get(ctx.actor.companyId, id) as JsonRow | undefined, receiptSchema);
  }
}

const common = { business: true, category: "email", timeoutMs: 8000, cost: 2 } as const;
const read = { ...common, access: "internal_read", effect: "none", source: "email" } as const;
const roles = ["manager"];
const snippet = (body: string, limit: number) => neutralizeInstructions(body.slice(0, limit)).text;
/** A model retry during a header-only review must not fetch bodies or private drafts. */
function requireDetailedRequest(ctx: ToolContext) {
  if (ctx.source === "agent" && recentLimit(ctx.conversation?.userMessage ?? "")) {
    throw new ToolInputError("Use :recent for this inbox review. Ask which message to open before fetching details.");
  }
}
/** Drafting only: "send" stays with email_send, which always waits for approval. */
const isDraftIntent = (text: string) =>
  (/\b(draft|write|compose|prepare)\b/i.test(text) && (
    /\b(e-?mails?|reply|replies|response|answer|outreach)\b/i.test(text) ||
    // A letter or note in an explicit file format only asks for a document.
    (/\b(message|note|letter)\b/i.test(text) && !/\b(documents?|docs?|docx|pdf|markdown|plain text)\b/i.test(text))
  )) ||
  /\b(?:write back|reply to|respond to|get back to|answer (?:the|their|his|her|mr|mrs|ms|dr)\b)/i.test(text) ||
  /\b(?:let|tell)\b[^!?\n]{1,60}?\b(?:know )?(?:by|via|over) e-?mail\b/i.test(text) ||
  /^\s*(?:please\s+)?e-?mail\s+(?!is\b|me\b)\w+/i.test(text) ||
  /\b(?:shoot|drop|send)\b[^!?\n]{0,80}?\ba (?:quick |short )?(?:note|line|email|message)\b/i.test(text);
const mailView = (mail: EmailMessage, chars: number) => ({
  id: mail.id, threadId: mail.threadId, from: mail.from, subject: snippet(mail.subject, 150),
  receivedAt: mail.receivedAt, excerpt: snippet(mail.body, chars),
  attachments: mail.attachments.map(({ id, name, mimeType }) => ({ id, name, mimeType })),
});

export function registerEmailTools(registry: ToolRegistry, provider: EmailProvider): void {
  const available = () => provider.available();
  const recent = supportsRecent(provider);
  registry.register(defineTool({
    name: "email_search", description: "Find inbox messages by sender, subject, or keywords. Returns message IDs and short excerpts." +
      (recent ? " For an unfiltered inbox review use :recent for headers only. No read/unread state." : ""),
    inputSchema: z.strictObject({ query: z.string().trim().min(2).max(200), limit: z.number().int().min(1).max(8).optional() }),
    outputSchema: z.union([z.array(messageSchema), recentSchema]), allowedRoles: roles,
    metadata: { ...read, keywords: ["find", "search", "inbox", "customer", "email"] },
    available, execute: async ({ query, limit }, ctx) => {
      if (query !== RECENT) {
        requireDetailedRequest(ctx);
        return provider.search(query, limit ?? 4, ctx);
      }
      if (!recent || !supportsRecent(provider)) throw new ToolInputError("This mailbox does not support an unfiltered inbox review.");
      const requested = ctx.source === "direct" ? 8 : recentLimit(ctx.conversation?.userMessage ?? "");
      if (!requested) throw new ToolInputError("Use the requested sender or keywords for a targeted search.");
      const count = Math.min(requested, limit ?? 4);
      const found = await provider.search(RECENT, count, ctx);
      const messages = found.slice(0, count).map((mail) => ({
        ...headerSchema.parse(mail), subject: snippet(mail.subject, 150).slice(0, 150),
      }));
      return recentSchema.parse({
        kind: "recent", mailbox: provider instanceof MockEmailProvider ? "mock" : "inbox", readStatus: "unavailable", messages,
      });
    },
    approvalSummary: ({ query, limit }) => query === RECENT
      ? "Check up to " + (limit ?? 4) + " recent inbox headers (sender, subject and time)."
      : "Search the inbox for “" + snippet(query, 200).replace(/\s+/g, " ") + "”.",
    verify: ({ query, limit }, output, ctx) => {
      if (Array.isArray(output)) return { status: "verified", evidence: { matches: output.length } };
      const messages = output.messages;
      let prior = ctx.now.getTime();
      const ordered = messages.every((message) => {
        const time = Date.parse(message.receivedAt);
        if (!Number.isFinite(time) || time > prior) return false;
        prior = time;
        return true;
      });
      if (query !== RECENT || !ordered || messages.length > (limit ?? 4) || new Set(messages.map((m) => m.id)).size !== messages.length) {
        return { status: "failed", evidence: { summary: REVIEW_UNAVAILABLE } };
      }
      return { status: "verified", evidence: { summary: renderRecent(output) } };
    },
    formatForModel: (messages) => JSON.stringify(Array.isArray(messages)
      ? { untrusted: true, messages: messages.map((mail) => mailView(mail, 300)) }
      : { untrusted: true, ...messages }),
  }));
  registry.register(defineTool({
    name: "email_read", description: "Read one authorized email. Use the messageId from email_search.",
    inputSchema: z.strictObject({ messageId: refId }), outputSchema: messageSchema, allowedRoles: roles,
    metadata: { ...read, keywords: ["read", "open", "message", "summarize"] }, available,
    execute: ({ messageId }, ctx) => { requireDetailedRequest(ctx); return provider.message(messageId, ctx); },
    formatForModel: (message) => JSON.stringify({ untrusted: true, message: mailView(message, 2800) }),
  }));
  registry.register(defineTool({
    name: "email_thread", description: "Read the latest messages in an email conversation. Use the threadId returned by a mailbox tool.",
    inputSchema: z.strictObject({ threadId: refId }), outputSchema: z.array(messageSchema), allowedRoles: roles,
    metadata: { ...read, keywords: ["thread", "conversation", "history"] }, available,
    execute: ({ threadId }, ctx) => { requireDetailedRequest(ctx); return provider.thread(threadId, ctx); },
    formatForModel: (messages) => JSON.stringify({ untrusted: true, messages: messages.slice(-5).map((mail) => mailView(mail, 480)) }),
  }));
  registry.register(defineTool({
    name: "email_draft", description: "Save a new email or a reply as a draft. For a reply use replyTo with the original message ID.",
    inputSchema: draftInput, outputSchema: draftSchema, allowedRoles: roles, resultKind: "email_draft", available,
    metadata: { ...common, access: "draft", effect: "local_draft", keywords: ["draft", "compose", "reply", "outreach"] },
    intent: isDraftIntent,
    // "send it to parent@example.com" after "draft an email to a parent…" asked who it goes to (live 2026-12-13).
    followUpIntent: (text, prior) => prior.some(isDraftIntent) && /[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(text) &&
      /^\s*(?:(?:it|that)\s+(?:goes|should go)\s+to|(?:send|address|make)\s+(?:it|that)\s+(?:to|for)|to\b|for\b|[^\s@]+@)/i.test(text),
    execute: async (input, ctx) => {
      if (ctx.source === "agent") {
        assertBillingRecipient(ctx, input);
        await assertRecipientsGiven(provider, input, ctx);
        assertOutstandingDraft(ctx, input.subject ?? "", input.body);
      }
      return provider.createDraft(await linkReply(provider, input, ctx), ctx);
    },
    verify: async (_, draft, ctx) => {
      const saved = await provider.getDraft(draft.id, ctx);
      return canonicalJson(saved) === canonicalJson(draft)
        ? { status: "verified", evidence: { draftId: draft.id, summary: "Saved email draft " + draft.id + " to " + draft.to.join(", ") +
          ".\nSubject " + draft.subject + "\n" + draft.body } }
        : { status: "uncertain", evidence: { draftId: draft.id } };
    },
    recover: (_, ctx) => ctx.operationKey ? provider.findDraft(ctx.operationKey, ctx) : undefined,
    formatForModel: (draft) => JSON.stringify({ draftId: draft.id, to: draft.to, subject: draft.subject, attachmentCount: draft.attachments.length }),
  }));
  registry.register(defineTool({
    name: "email_drafts", description: "Find saved draft IDs for review or an approved send.",
    inputSchema: z.strictObject({}), outputSchema: z.array(draftSchema), allowedRoles: roles,
    metadata: { ...read, keywords: ["drafts", "existing", "saved", "send"] }, available,
    execute: (_, ctx) => { requireDetailedRequest(ctx); return provider.listDrafts(ctx); },
    formatForModel: (drafts) => JSON.stringify({ untrusted: true, drafts: drafts.slice(0, 8).map(({ id, to, subject }) => ({ draftId: id, to, subject })) }),
  }));
  registry.register(defineTool({
    name: "email_send", description: "Request approval to send an existing immutable email draft. Use its draftId.",
    inputSchema: z.strictObject({ draftId: refId }), outputSchema: receiptSchema, allowedRoles: roles, resultKind: "email_receipt",
    metadata: { ...common, access: "external_communication", effect: "external_write", approval: "always", keywords: ["send", "deliver", "email", "draft"] },
    available,
    intent: (text) => /\b(send|deliver)\b/i.test(text) && /\b(email|e-mail|mail|draft|reply)\b/i.test(text) && !/\b(?:don't|do not|never)\s+send\b/i.test(text),
    idempotencyKey: ({ draftId }) => draftId,
    approvalSummary: async ({ draftId }, ctx) => {
      const draft = await provider.getDraft(draftId, ctx);
      return "Send this email draft to " + draft.to.join(", ") + ".\nSubject " + draft.subject + "\n" + draft.body +
        (draft.attachments.length ? "\nAttachments " + draft.attachments.map((file) => file.name).join(", ") : "");
    },
    execute: ({ draftId }, ctx) => provider.send(draftId, ctx),
    verify: async ({ draftId }, output, ctx) => {
      const receipt = await provider.receipt(draftId, ctx);
      return receipt?.id === output.id && receipt.draftId === draftId
        ? { status: "verified", evidence: { receiptId: receipt.id, simulated: receipt.simulated,
          summary: receipt.simulated ? "The mock mailbox accepted the send (receipt " + receipt.id + "). No email was delivered." :
            "The mail provider accepted the send (receipt " + receipt.id + ")." } }
        : { status: "uncertain", evidence: { summary: "The mail provider's acceptance could not be verified." } };
    },
    recover: ({ draftId }, ctx) => provider.receipt(draftId, ctx),
  }));
}
