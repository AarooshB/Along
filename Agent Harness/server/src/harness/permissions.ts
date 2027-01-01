import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { DB } from "../local/db";
import { redactApprovalCodes } from "./approvalText";
import type { HarnessActor, ToolContext } from "./types";

const accessLevels = ["public_read", "internal_read", "draft", "business_write", "external_communication", "destructive"] as const;
export type ToolAccess = (typeof accessLevels)[number];
export type ToolEffect = "none" | "local_draft" | "local_write" | "external_write" | "destructive";

export interface ToolPolicy {
  access: ToolAccess;
  effect: ToolEffect;
  approval: "never" | "always";
}

const toolNames = z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)).max(200);
const companyPolicySchema = z.strictObject({
  roleAccess: z.record(z.string().min(1).max(80), z.array(z.enum(accessLevels)).max(accessLevels.length)).optional(),
  deniedTools: toolNames.optional(),
  requireApproval: toolNames.optional(),
  externalWithoutApproval: toolNames.optional(),
});

export type CompanyToolPolicy = z.infer<typeof companyPolicySchema>;
export type CompanyToolPolicies = Readonly<Record<string, CompanyToolPolicy>>;

/** Policies come from operator configuration, independently of editable company profiles. */
export function parseCompanyPolicies(json?: string): CompanyToolPolicies {
  if (!json?.trim()) return {};
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    throw new Error("Company tool policies must be a JSON object keyed by company ID.");
  }
  const result = z.record(z.string().min(1).max(160), companyPolicySchema).safeParse(input);
  if (!result.success) throw new Error("Invalid company tool policy. Check the company IDs, access levels and tool names.");
  return result.data;
}

type PolicyActor = Pick<HarnessActor, "role"> & Partial<Pick<HarnessActor, "companyId" | "userId">>;

const effectAccess: Record<Exclude<ToolEffect, "none">, ToolAccess> = {
  local_draft: "draft",
  local_write: "business_write",
  external_write: "external_communication",
  destructive: "destructive",
};

const defaultAccess = new Map<string, readonly ToolAccess[]>([
  ["manager", accessLevels],
  ["employee", ["public_read", "internal_read", "business_write"]],
]);
const publicAccess: readonly ToolAccess[] = ["public_read"];

export class PermissionPolicy {
  constructor(private readonly companies: CompanyToolPolicies = {}) {}

  /** Combine with any actor roles and resource permissions required by the tool or provider. */
  allows(name: string, policy: ToolPolicy, actor: PolicyActor): boolean {
    const rule = this.companyRule(actor);
    if (rule?.deniedTools?.includes(name)) return false;
    const custom = rule?.roleAccess;
    const grants = custom && Object.hasOwn(custom, actor.role)
      ? custom[actor.role] : (defaultAccess.get(actor.role) ?? publicAccess);
    return grants.includes(policy.access) && (policy.effect === "none" || grants.includes(effectAccess[policy.effect]));
  }

  requiresApproval(name: string, policy: ToolPolicy, actor: PolicyActor): boolean {
    if (policy.access === "destructive" || policy.effect === "destructive") return true;
    const rule = this.companyRule(actor);
    if (rule?.requireApproval?.includes(name)) return true;
    if (policy.access === "external_communication" || policy.effect === "external_write") {
      return !rule?.externalWithoutApproval?.includes(name);
    }
    return policy.approval === "always";
  }

  private companyRule(actor: PolicyActor): CompanyToolPolicy | undefined {
    const id = actor.companyId;
    return id && Object.hasOwn(this.companies, id) ? this.companies[id] : undefined;
  }
}

export interface ApprovalCall {
  tool: string;
  input: unknown;
  source: ToolContext["source"];
  conversation?: ToolContext["conversation"];
  originalPreviewOnly?: true;
}

export interface ApprovalRequest {
  /** Public correlation ID for receipts. Older cached proposals may omit it. */
  proposalId?: string;
  token: string;
  summary: string;
  expiresAt: string;
}

export interface ApprovalClaim {
  key: string;
  proposalId: string;
  call: ApprovalCall;
  summary?: string;
}

export type ApprovalSelection = { token: string } | { number: number };

export interface ReviewedApproval {
  tool: string;
  summary?: string;
  /** A number is available only when the complete summary fits the review. */
  number?: number;
}

export type CancelledApproval = ReviewedApproval & { proposalId: string };

export interface ApprovalStore {
  request(record: {
    tool: string; input: unknown; ctx: ToolContext; summary: string; uniquePending?: boolean;
    /** Use the full, verbatim preview for numbering, or show this label and refer to its code. */
    fullPreviewFallback?: string;
  }): ApprovalRequest;
  claim(ctx: ToolContext, selection?: ApprovalSelection): { pending: number; claim?: ApprovalClaim };
  count(ctx: ToolContext): number;
  review(ctx: ToolContext, canReview: (tool: string) => boolean): ReviewedApproval[];
  hasRecentReview(ctx: ToolContext): boolean;
  cancelReviewed(ctx: ToolContext, canReview: (tool: string) => boolean): CancelledApproval[];
  resetReview(key: Pick<HarnessActor, "companyId" | "userId"> & { sessionId: string }): void;
}

export class ApprovalAlreadyPendingError extends Error {}

interface ApprovalLimits {
  ttlMs?: number;
  maxPendingPerSession?: number;
}

interface ApprovalRow {
  key: string;
  tool: string;
  summary: string | null;
  originalPreviewOnly: 1 | null;
}

interface ReviewState {
  next_number: number;
  entries: string;
}

type ReviewNumbers = [key: string, number: number][];

const MAX_EXPIRY_MS = 15 * 60_000;
const MAX_PENDING = 256;
const MAX_PENDING_PER_SESSION = 8;
const SNAPSHOT_MAX_BYTES = 128 * 1024;
const REVIEW_SUMMARY_CHARS = 365;
const APPROVAL_CODE = /^[a-f\d]{32}$/i;
const SCOPE = "company_id = ? AND user_id = ? AND session_id = ? AND channel = ?";

const tokenDigest = (token: string): string => createHash("sha256").update(token.toUpperCase()).digest("hex");
// A receipt can identify one proposal without disclosing its code or internal operation key.
const receiptId = (key: string): string => createHash("sha256").update("along:approval-receipt:").update(key).digest("hex");
const scope = (ctx: ToolContext) => [ctx.actor.companyId, ctx.actor.userId, ctx.sessionId, ctx.approvalChannel ?? ""] as const;
const privateScope = (ctx: ToolContext) => !ctx.actor.group && !ctx.sessionId.startsWith("imessage:group:") &&
  (!ctx.approvalChannel || ctx.actor.role === "manager");

function limit(value: number | undefined, max: number): number {
  if (value === undefined) return max;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError("Invalid approval limit.");
  return value;
}

function reviewSummary(summary: string): string {
  return redactApprovalCodes(summary).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, REVIEW_SUMMARY_CHARS + 1);
}

/** Durable proposals contain validated snapshots. Only a trusted confirmation route can claim them. */
export class SqliteApprovalStore implements ApprovalStore {
  private readonly ttlMs: number;
  private readonly maxPendingPerSession: number;

  constructor(private readonly db: DB, options: ApprovalLimits = {}) {
    this.ttlMs = limit(options.ttlMs, MAX_EXPIRY_MS);
    this.maxPendingPerSession = limit(options.maxPendingPerSession, MAX_PENDING_PER_SESSION);
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tool_approvals (
          token_hash  TEXT PRIMARY KEY,
          company_id  TEXT NOT NULL,
          user_id     TEXT NOT NULL,
          session_id  TEXT NOT NULL,
          channel     TEXT NOT NULL DEFAULT '',
          expires_at  INTEGER NOT NULL,
          payload     TEXT NOT NULL,
          summary     TEXT
        );
        CREATE INDEX IF NOT EXISTS tool_approvals_scope ON tool_approvals (company_id, user_id, session_id);
        CREATE TABLE IF NOT EXISTS tool_approval_reviews (
          company_id  TEXT NOT NULL,
          user_id     TEXT NOT NULL,
          session_id  TEXT NOT NULL,
          channel     TEXT NOT NULL,
          next_number INTEGER NOT NULL,
          reviewed_at INTEGER NOT NULL,
          entries     TEXT NOT NULL,
          PRIMARY KEY (company_id, user_id, session_id, channel)
        );
      `);
      const columns = new Set((db.prepare("PRAGMA table_info(tool_approvals)").all() as { name: string }[]).map(c => c.name));
      if (!columns.has("summary")) db.exec("ALTER TABLE tool_approvals ADD COLUMN summary TEXT");
      if (!columns.has("channel")) {
        db.exec(`ALTER TABLE tool_approvals ADD COLUMN channel TEXT NOT NULL DEFAULT '';
          UPDATE tool_approvals SET channel = CASE
            WHEN session_id LIKE 'imessage:telegram:%' THEN 'telegram'
            WHEN session_id LIKE 'imessage:whatsapp:%' THEN 'whatsapp'
            ELSE 'imessage' END
          WHERE session_id LIKE 'imessage:%' AND session_id NOT LIKE 'imessage:group:%';
        `);
      }
    }).immediate();
  }

  request({ tool, input, ctx, summary, uniquePending, fullPreviewFallback }: Parameters<ApprovalStore["request"]>[0]): ApprovalRequest {
    if (!privateScope(ctx)) throw new Error("Tool approvals require a private conversation.");
    const token = randomBytes(16).toString("hex").toUpperCase();
    const key = tokenDigest(token);
    const expires = ctx.now.getTime() + this.ttlMs;
    const expiresAt = new Date(expires).toISOString();
    const fitsVerbatim = summary.length <= REVIEW_SUMMARY_CHARS && redactApprovalCodes(summary) === summary && !/[\u0000-\u0009\u000b-\u001f\u007f\p{Cf}]/u.test(summary);
    const originalPreviewOnly = fullPreviewFallback !== undefined && !fitsVerbatim;
    const storedSummary = fullPreviewFallback === undefined ? reviewSummary(summary) :
      originalPreviewOnly ? reviewSummary(fullPreviewFallback) : summary;
    const snapshot: ApprovalCall = {
      tool, input, source: ctx.source, conversation: ctx.conversation,
      ...(originalPreviewOnly ? { originalPreviewOnly: true } : {}),
    };
    const payload = JSON.stringify(snapshot);
    if (Buffer.byteLength(payload) > SNAPSHOT_MAX_BYTES) throw new Error("The pending action is too large to approve.");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM tool_approvals WHERE expires_at <= ?").run(ctx.now.getTime());
      if (uniquePending && this.db.prepare(`SELECT 1 FROM tool_approvals WHERE ${SCOPE} AND payload = ?`).get(...scope(ctx), payload)) {
        throw new ApprovalAlreadyPendingError("This exact action is already waiting for approval.");
      }
      const count = this.db.prepare("SELECT COUNT(*) AS total FROM tool_approvals").get() as { total: number };
      if (count.total >= MAX_PENDING || this.count(ctx) >= this.maxPendingPerSession) {
        throw new Error("There are too many pending approvals. Confirm or cancel one before requesting another.");
      }
      this.db.prepare(`
        INSERT INTO tool_approvals (token_hash, company_id, user_id, session_id, channel, expires_at, payload, summary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(key, ...scope(ctx), expires, payload, storedSummary);
    }).immediate();
    return { token, summary, expiresAt, proposalId: receiptId(key) };
  }

  take(token: string, ctx: ToolContext): ApprovalCall | undefined {
    return this.claim(ctx, { token }).claim?.call;
  }

  cancel(token: string, ctx: ToolContext): boolean {
    return !!this.claim(ctx, { token }).claim;
  }

  count(ctx: ToolContext): number {
    if (!privateScope(ctx)) return 0;
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM tool_approvals WHERE ${SCOPE} AND expires_at > ?`)
      .get(...scope(ctx), ctx.now.getTime()) as { n: number }).n;
  }

  private pendingRows(ctx: ToolContext): ApprovalRow[] {
    return this.db.prepare(`SELECT token_hash AS key, json_extract(payload, '$.tool') AS tool, summary,
      json_extract(payload, '$.originalPreviewOnly') AS originalPreviewOnly
      FROM tool_approvals WHERE ${SCOPE} AND expires_at > ? ORDER BY rowid`)
      .all(...scope(ctx), ctx.now.getTime()) as ApprovalRow[];
  }

  private reviewState(ctx: ToolContext): ReviewState | undefined {
    return this.db.prepare(`SELECT next_number, entries FROM tool_approval_reviews WHERE ${SCOPE}`).get(...scope(ctx)) as ReviewState | undefined;
  }

  hasRecentReview(ctx: ToolContext): boolean {
    return privateScope(ctx) && !!this.db.prepare(`SELECT 1 FROM tool_approval_reviews WHERE ${SCOPE} AND reviewed_at > ?`)
      .get(...scope(ctx), ctx.now.getTime() - this.ttlMs);
  }

  /** Keep each reviewed number attached to one exact proposal, also across refreshes and restarts. */
  review(ctx: ToolContext, canReview: (tool: string) => boolean): ReviewedApproval[] {
    if (!privateScope(ctx)) return [];
    return this.db.transaction(() => {
      const rows = this.pendingRows(ctx).filter(row => canReview(row.tool));
      const state = this.reviewState(ctx);
      const previous = new Map<string, number>(state ? JSON.parse(state.entries) as ReviewNumbers : []);
      let nextNumber = state?.next_number ?? 1;
      const entries: ReviewNumbers = [];
      const items = rows.map(({ key, tool, summary, originalPreviewOnly }): ReviewedApproval => {
        if (!summary) return { tool };
        if (originalPreviewOnly) return { tool, summary };
        if (summary.length > REVIEW_SUMMARY_CHARS) return { tool, summary: summary.slice(0, REVIEW_SUMMARY_CHARS) + "…" };
        const number = previous.get(key) ?? nextNumber++;
        entries.push([key, number]);
        return { tool, summary, number };
      });
      this.db.prepare(`INSERT INTO tool_approval_reviews (company_id, user_id, session_id, channel, next_number, reviewed_at, entries)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(company_id, user_id, session_id, channel) DO UPDATE SET
        next_number = excluded.next_number, reviewed_at = excluded.reviewed_at, entries = excluded.entries`)
        .run(...scope(ctx), nextNumber, ctx.now.getTime(), JSON.stringify(entries));
      return items;
    }).immediate();
  }

  claim(ctx: ToolContext, selection?: ApprovalSelection): { pending: number; claim?: ApprovalClaim } {
    if (!privateScope(ctx)) return { pending: 0 };
    return this.db.transaction(() => {
      if (selection && "token" in selection) {
        const claim = APPROVAL_CODE.test(selection.token) ? this.claimKey(tokenDigest(selection.token), ctx) : undefined;
        return { pending: claim ? 1 : 0, claim };
      }
      if (selection) {
        const state = this.reviewState(ctx);
        const key = (state ? JSON.parse(state.entries) as ReviewNumbers : []).find(([, number]) => number === selection.number)?.[0];
        const claim = key ? this.claimKey(key, ctx) : undefined;
        return { pending: claim ? 1 : 0, claim };
      }
      const rows = this.pendingRows(ctx);
      return { pending: rows.length, ...(rows.length === 1 ? { claim: this.claimKey(rows[0].key, ctx) } : {}) };
    }).immediate();
  }

  cancelReviewed(ctx: ToolContext, canReview: (tool: string) => boolean): CancelledApproval[] {
    if (!privateScope(ctx)) return [];
    return this.db.transaction(() => {
      const state = this.reviewState(ctx);
      if (!state) return [];
      const numbers = new Map<string, number>(JSON.parse(state.entries) as ReviewNumbers);
      const cancelled: CancelledApproval[] = [];
      for (const { key, tool, summary } of this.pendingRows(ctx)) {
        const number = numbers.get(key);
        if (number === undefined || !canReview(tool)) continue;
        const claim = this.claimKey(key, ctx);
        if (claim) {
          cancelled.push({ tool, summary: summary ?? undefined, number, proposalId: claim.proposalId });
        }
      }
      return cancelled;
    }).immediate();
  }

  resetReview(key: Pick<HarnessActor, "companyId" | "userId"> & { sessionId: string }): void {
    // Keep the number counter so a late message can't select an action from a new review.
    this.db.prepare(`UPDATE tool_approval_reviews SET entries = '[]', reviewed_at = 0
      WHERE company_id = ? AND user_id = ? AND session_id = ? AND channel = ''`)
      .run(key.companyId, key.userId, key.sessionId);
  }

  private claimKey(key: string, ctx: ToolContext): ApprovalClaim | undefined {
    const row = this.db.prepare(`DELETE FROM tool_approvals WHERE token_hash = ? AND ${SCOPE} AND expires_at > ?
      RETURNING payload, summary`)
      .get(key, ...scope(ctx), ctx.now.getTime()) as { payload: string; summary: string | null } | undefined;
    return row ? { key, proposalId: receiptId(key), call: JSON.parse(row.payload) as ApprovalCall, summary: row.summary ?? undefined } : undefined;
  }
}
