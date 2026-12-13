import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ServiceError } from "../contracts/errors";
import { neutralizeInstructions } from "../external/injection";
import { canonicalJson } from "../harness/executionLedger";
import { defineTool, ToolInputError, type ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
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

type JsonRow = { payload: string };
function decoded<T>(row: JsonRow | undefined, schema: z.ZodType<T>): T | undefined {
  return row ? schema.parse(JSON.parse(row.payload)) : undefined;
}

const bareSubject = (subject: string) => subject.replace(/^(?:re|fwd?):\s*/i, "").trim().toLowerCase();

/**
 * A draft to one sender with that sender's subject is a reply even when the model omits replyTo.
 * Link it only when exactly one thread matches, so the draft stays in that conversation.
 */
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

async function linkReply(provider: EmailProvider, input: EmailDraftInput, ctx: EmailContext): Promise<EmailDraftInput> {
  if (input.replyTo || input.to?.length !== 1 || !input.subject) return input;
  const sender = input.to[0].toLowerCase();
  const candidates = (await provider.search(sender, 20, ctx))
    .filter((mail) => mail.from.toLowerCase() === sender && bareSubject(mail.subject) === bareSubject(input.subject!));
  if (!candidates.length || new Set(candidates.map((mail) => mail.threadId)).size !== 1) return input;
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
      "CREATE TABLE IF NOT EXISTS mock_email_drafts (" +
      "company_id TEXT NOT NULL,id TEXT NOT NULL,operation_key TEXT,payload TEXT NOT NULL," +
      "PRIMARY KEY(company_id,id),UNIQUE(company_id,operation_key)); " +
      "CREATE TABLE IF NOT EXISTS mock_email_receipts (" +
      "company_id TEXT NOT NULL,draft_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(company_id,draft_id));"
    );
  }

  capabilities() { return ["search", "message", "thread", "draft", "send", "attachment_refs"]; }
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
    const rows = this.db.prepare("SELECT payload FROM mock_emails WHERE company_id = ? ORDER BY received_at DESC,id LIMIT 500")
      .all(ctx.actor.companyId) as JsonRow[];
    const tokens = query.toLowerCase().match(/[\w@.+-]{2,}/g)?.filter((word) => !["email", "the", "from", "about", "and", "for", "with"].includes(word)) ?? [];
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
    if (ctx.actor.role !== "manager") throw new ServiceError("permission_denied", "This mailbox is available to company managers.");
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
/** Drafting only: "send" stays with email_send, which always waits for approval. */
const isDraftIntent = (text: string) =>
  (/\b(draft|write|compose|prepare)\b/i.test(text) && /\b(email|e-mail|reply|response|answer|outreach|message|note|letter)\b/i.test(text)) ||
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
  registry.register(defineTool({
    name: "email_search", description: "Find inbox messages by sender, subject, or keywords. Returns message IDs and short excerpts.",
    inputSchema: z.strictObject({ query: z.string().trim().min(2).max(200), limit: z.number().int().min(1).max(8).optional() }),
    outputSchema: z.array(messageSchema), allowedRoles: roles, metadata: { ...read, keywords: ["find", "search", "inbox", "customer", "email"] },
    available, execute: ({ query, limit }, ctx) => provider.search(query, limit ?? 4, ctx),
    formatForModel: (messages) => JSON.stringify({ untrusted: true, messages: messages.map((mail) => mailView(mail, 300)) }),
  }));
  registry.register(defineTool({
    name: "email_read", description: "Read one authorized email. Use the messageId from email_search.",
    inputSchema: z.strictObject({ messageId: refId }), outputSchema: messageSchema, allowedRoles: roles,
    metadata: { ...read, keywords: ["read", "open", "message", "summarize"] }, available,
    execute: ({ messageId }, ctx) => provider.message(messageId, ctx),
    formatForModel: (message) => JSON.stringify({ untrusted: true, message: mailView(message, 2800) }),
  }));
  registry.register(defineTool({
    name: "email_thread", description: "Read the latest messages in an email conversation. Use the threadId returned by a mailbox tool.",
    inputSchema: z.strictObject({ threadId: refId }), outputSchema: z.array(messageSchema), allowedRoles: roles,
    metadata: { ...read, keywords: ["thread", "conversation", "history"] }, available,
    execute: ({ threadId }, ctx) => provider.thread(threadId, ctx),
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
      if (ctx.source === "agent") await assertRecipientsGiven(provider, input, ctx);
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
    execute: (_, ctx) => provider.listDrafts(ctx),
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
