import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { DB } from "../local/db";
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
}

export interface ApprovalRequest {
  token: string;
  summary: string;
  expiresAt: string;
}

export interface ApprovalStore {
  request(record: { tool: string; input: unknown; ctx: ToolContext; summary: string }): ApprovalRequest;
  take(token: string, ctx: ToolContext): ApprovalCall | undefined;
  cancel(token: string, ctx: ToolContext): boolean;
  /**
   * A bare "approve" / "cancel" from the same caller in the same conversation: claims the pending action
   * only when exactly one is waiting. `key` stands in for the token in the idempotency key.
   */
  /** How many actions wait for this caller in this conversation. Claims nothing. */
  count?(ctx: ToolContext): number;
  takeOnly?(ctx: ToolContext, action: "approve" | "cancel"): { pending: number; call?: ApprovalCall; key?: string };
}

interface ApprovalLimits {
  ttlMs?: number;
  maxPendingPerSession?: number;
}

const MAX_EXPIRY_MS = 15 * 60_000;
const MAX_PENDING = 256;
const MAX_PENDING_PER_SESSION = 8;
const SNAPSHOT_MAX_BYTES = 128 * 1024;
const APPROVAL_CODE = /^[a-f\d]{32}$/i;

const tokenDigest = (token: string): string => createHash("sha256").update(token.toUpperCase()).digest("hex");
const scope = (ctx: ToolContext) => [ctx.actor.companyId, ctx.actor.userId, ctx.sessionId] as const;

function limit(value: number | undefined, max: number): number {
  if (value === undefined) return max;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError("Invalid approval limit.");
  return value;
}

/** Durable proposals contain validated snapshots. Only a trusted confirmation route can claim them. */
export class SqliteApprovalStore implements ApprovalStore {
  private readonly ttlMs: number;
  private readonly maxPendingPerSession: number;

  constructor(private readonly db: DB, options: ApprovalLimits = {}) {
    this.ttlMs = limit(options.ttlMs, MAX_EXPIRY_MS);
    this.maxPendingPerSession = limit(options.maxPendingPerSession, MAX_PENDING_PER_SESSION);
    db.exec(`
      CREATE TABLE IF NOT EXISTS tool_approvals (
        token_hash  TEXT PRIMARY KEY,
        company_id  TEXT NOT NULL,
        user_id     TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        expires_at  INTEGER NOT NULL,
        payload     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tool_approvals_scope ON tool_approvals (company_id, user_id, session_id);
    `);
  }

  request({ tool, input, ctx, summary }: Parameters<ApprovalStore["request"]>[0]): ApprovalRequest {
    const token = randomBytes(16).toString("hex").toUpperCase();
    const expires = ctx.now.getTime() + this.ttlMs;
    const expiresAt = new Date(expires).toISOString();
    const snapshot: ApprovalCall = { tool, input, source: ctx.source, conversation: ctx.conversation };
    const payload = JSON.stringify(snapshot);
    if (Buffer.byteLength(payload) > SNAPSHOT_MAX_BYTES) throw new Error("The pending action is too large to approve.");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM tool_approvals WHERE expires_at <= ?").run(ctx.now.getTime());
      const count = this.db.prepare("SELECT COUNT(*) AS total FROM tool_approvals").get() as { total: number };
      const scoped = this.db.prepare(`
        SELECT COUNT(*) AS total FROM tool_approvals WHERE company_id = ? AND user_id = ? AND session_id = ?
      `).get(...scope(ctx)) as { total: number };
      if (count.total >= MAX_PENDING || scoped.total >= this.maxPendingPerSession) {
        throw new Error("There are too many pending approvals. Confirm or cancel one before requesting another.");
      }
      this.db.prepare(`
        INSERT INTO tool_approvals (token_hash, company_id, user_id, session_id, expires_at, payload)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(tokenDigest(token), ...scope(ctx), expires, payload);
    }).immediate();
    return { token, summary, expiresAt };
  }

  take(token: string, ctx: ToolContext): ApprovalCall | undefined {
    if (!APPROVAL_CODE.test(token)) return undefined;
    const row = this.db.prepare(`
      DELETE FROM tool_approvals WHERE token_hash = ? AND company_id = ? AND user_id = ? AND session_id = ? AND expires_at > ?
      RETURNING payload
    `).get(tokenDigest(token), ...scope(ctx), ctx.now.getTime()) as { payload: string } | undefined;
    return row ? JSON.parse(row.payload) as ApprovalCall : undefined;
  }

  count(ctx: ToolContext): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM tool_approvals WHERE company_id = ? AND user_id = ? AND session_id = ? AND expires_at > ?`)
      .get(...scope(ctx), ctx.now.getTime()) as { n: number }).n;
  }

  takeOnly(ctx: ToolContext, _action: "approve" | "cancel"): { pending: number; call?: ApprovalCall; key?: string } {
    return this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT token_hash AS key, payload FROM tool_approvals
        WHERE company_id = ? AND user_id = ? AND session_id = ? AND expires_at > ?
      `).all(...scope(ctx), ctx.now.getTime()) as Array<{ key: string; payload: string }>;
      if (rows.length !== 1) return { pending: rows.length };
      this.db.prepare("DELETE FROM tool_approvals WHERE token_hash = ?").run(rows[0].key);
      return { pending: 1, call: JSON.parse(rows[0].payload) as ApprovalCall, key: rows[0].key };
    }).immediate();
  }

  cancel(token: string, ctx: ToolContext): boolean {
    if (!APPROVAL_CODE.test(token)) return false;
    return this.db.prepare(`
      DELETE FROM tool_approvals WHERE token_hash = ? AND company_id = ? AND user_id = ? AND session_id = ? AND expires_at > ?
    `).run(tokenDigest(token), ...scope(ctx), ctx.now.getTime()).changes === 1;
  }
}
