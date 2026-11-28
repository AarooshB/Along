import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCompanyPolicies, PermissionPolicy, SqliteApprovalStore, type ToolPolicy } from "../src/harness/permissions";
import type { ToolContext } from "../src/harness/types";
import { openDatabase, type DB } from "../src/local/db";

const publicRead = { access: "public_read", effect: "none", approval: "never" } satisfies ToolPolicy;
const internalRead = { access: "internal_read", effect: "none", approval: "never" } satisfies ToolPolicy;
const recordWrite = { access: "business_write", effect: "local_write", approval: "never" } satisfies ToolPolicy;
const communication = { access: "external_communication", effect: "external_write", approval: "always" } satisfies ToolPolicy;
const destroy = { access: "destructive", effect: "destructive", approval: "never" } satisfies ToolPolicy;

const context: ToolContext = {
  actor: { companyId: "crunch", userId: "manager-1", role: "manager", displayName: "Manager" },
  sessionId: "conversation-1",
  now: new Date("2026-11-26T17:00:00Z"),
  source: "agent",
};

describe("company tool permissions", () => {
  it("preserves default employee access to tickets and denies sending or destructive actions", () => {
    const policy = new PermissionPolicy();
    const employee = { role: "employee" };
    expect(policy.allows("get_company_profile", internalRead, employee)).toBe(true);
    expect(policy.allows("update_ticket", recordWrite, employee)).toBe(true);
    expect(policy.allows("send_email", communication, employee)).toBe(false);
    expect(policy.allows("delete_ticket", destroy, employee)).toBe(false);
    expect(policy.allows("search", publicRead, { role: "guest" })).toBe(true);
    expect(policy.allows("find_files", internalRead, { role: "guest" })).toBe(false);
    expect(policy.allows("send_email", { ...publicRead, effect: "external_write" }, employee)).toBe(false);
  });

  it("uses exact tenant rules and supports additional roles", () => {
    const policy = new PermissionPolicy(parseCompanyPolicies(JSON.stringify({
      crunch: { roleAccess: { reviewer: ["internal_read"], manager: ["public_read", "internal_read"] }, deniedTools: ["find_files"] },
    })));
    expect(policy.allows("get_company_profile", internalRead, { ...context.actor, role: "reviewer" })).toBe(true);
    expect(policy.allows("find_files", internalRead, { ...context.actor, role: "reviewer" })).toBe(false);
    expect(policy.allows("update_ticket", recordWrite, context.actor)).toBe(false);
    expect(policy.allows("find_files", internalRead, { ...context.actor, companyId: "other" })).toBe(true);
    expect(policy.allows("update_ticket", recordWrite, { ...context.actor, companyId: "other" })).toBe(true);
  });

  it("defaults to approval for external actions and never waives confirmation for destruction", () => {
    const policy = new PermissionPolicy({
      crunch: { externalWithoutApproval: ["send_email", "delete_ticket", "post_status"], requireApproval: ["post_status", "update_ticket"] },
    });
    expect(policy.requiresApproval("send_email", communication, context.actor)).toBe(false);
    expect(policy.requiresApproval("send_email", { ...communication, approval: "never" }, { role: "manager" })).toBe(true);
    expect(policy.requiresApproval("post_status", communication, context.actor)).toBe(true);
    expect(policy.requiresApproval("delete_ticket", destroy, context.actor)).toBe(true);
    expect(policy.requiresApproval("update_ticket", recordWrite, context.actor)).toBe(true);
    expect(policy.requiresApproval("update_profile", { ...recordWrite, approval: "always" }, context.actor)).toBe(true);
    expect(policy.requiresApproval("search", publicRead, context.actor)).toBe(false);
  });

  it("rejects malformed operator configuration without including its content in the error", () => {
    expect(() => parseCompanyPolicies('{"crunch":{"key":"secret"}}')).toThrow("Invalid company tool policy.");
    expect(() => parseCompanyPolicies('{"crunch":{"roleAccess":{"manager":["allow_all"]}}}')).toThrow("Invalid company tool policy.");
    expect(() => parseCompanyPolicies("secret")).toThrow("must be a JSON object");
  });
});

describe("durable tool approvals", () => {
  let db: DB;
  beforeEach(() => { db = openDatabase(":memory:"); });
  afterEach(() => { db.close(); });

  it("snapshots the exact call, scopes the claim and consumes it once across store instances", () => {
    const writer = new SqliteApprovalStore(db);
    const reader = new SqliteApprovalStore(db);
    const input = { draftId: "draft-1", recipients: ["alice@example.org"] };
    const conversation = { userMessage: "Send this draft", priorUserMessages: ["Draft a reply."] };
    const { token, expiresAt, summary } = writer.request({ tool: "send_email", input, ctx: { ...context, conversation }, summary: "Send draft-1" });
    expect(token).toMatch(/^[0-9A-F]{32}$/);
    expect(summary).toBe("Send draft-1");
    expect(expiresAt).toBe("2026-11-26T17:15:00.000Z");
    input.recipients[0] = "someone-else@example.org";
    conversation.priorUserMessages.push("Send something else.");
    expect(reader.take(token, { ...context, actor: { ...context.actor, companyId: "other" } })).toBeUndefined();
    expect(reader.take(token, { ...context, actor: { ...context.actor, userId: "different-manager" } })).toBeUndefined();
    expect(reader.take(token, { ...context, sessionId: "conversation-2" })).toBeUndefined();
    expect(reader.take(token.toLowerCase(), { ...context, source: "direct" })).toEqual({
      tool: "send_email",
      input: { draftId: "draft-1", recipients: ["alice@example.org"] },
      source: "agent",
      conversation: { userMessage: "Send this draft", priorUserMessages: ["Draft a reply."] },
    });
    expect(writer.take(token, context)).toBeUndefined();
  });

  it("cancels only within the same scope and expires pending actions exactly at their deadline", () => {
    const store = new SqliteApprovalStore(db, { ttlMs: 10 });
    const pending = { tool: "send_email", input: { draftId: "draft-2" }, ctx: context, summary: "Send draft-2" };
    const cancelled = store.request(pending);
    expect(store.cancel(cancelled.token, { ...context, sessionId: "other" })).toBe(false);
    expect(store.cancel(cancelled.token, context)).toBe(true);
    expect(store.take(cancelled.token, context)).toBeUndefined();

    const repeated = store.request(pending);
    const afterExpiry = { ...context, now: new Date(repeated.expiresAt) };
    expect(store.take(repeated.token, afterExpiry)).toBeUndefined();
    expect(store.cancel(repeated.token, afterExpiry)).toBe(false);
  });

  it("bounds pending actions and prunes expired payloads before adding new ones", () => {
    const store = new SqliteApprovalStore(db, { ttlMs: 10, maxPendingPerSession: 1 });
    const pending = { tool: "send_email", input: { draftId: "draft-3" }, ctx: context, summary: "Send draft-3" };
    const first = store.request(pending);
    expect(() => store.request(pending)).toThrow("too many pending approvals");
    const afterExpiry = { ...context, now: new Date(first.expiresAt) };
    const next = store.request({ ...pending, ctx: afterExpiry });
    expect(store.take(first.token, afterExpiry)).toBeUndefined();
    expect(store.take(next.token, afterExpiry)).toMatchObject({ tool: "send_email", input: { draftId: "draft-3" } });
    expect(() => store.request({ ...pending, input: "x".repeat(150_000) })).toThrow("too large to approve");
  });
});
