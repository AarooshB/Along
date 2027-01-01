import { requestedWrite, writeRequested } from "./toolSelection";
import { randomUUID } from "node:crypto";
import type { ServiceHttpExchange } from "../contracts";
import { z } from "zod";
import { MemoryExecutionLedger, operationDigest, providerOperationKey, type ExecutionLedger } from "./executionLedger";
import { PermissionPolicy, type ApprovalRequest, type ApprovalSelection, type ApprovalStore, type CancelledApproval, type ReviewedApproval, type ToolPolicy } from "./permissions";
import type {
  ExecutionStatus,
  HarnessActor,
  LLMToolSpec,
  ToolContext,
  ToolErrorType,
  SessionKey,
  ToolExecutionResult,
  ToolVerification,
  ValidationIssue,
} from "./types";

export type ToolSource = "web" | "browser" | "file" | "email" | "spreadsheet";
/** A tool may resolve a mutable alias to an exact input before asking for approval. */
type ApprovalPreview<T> = string | { summary: string; input: T };

export interface ToolMetadata extends ToolPolicy {
  category: string;
  timeoutMs: number;
  /** Additional attempts after a transient read failure. */
  readRetries: number;
  /** Relative execution budget units. Network and intensive tools cost more. */
  cost: number;
  business: boolean;
  source?: ToolSource;
  /** Natural-language synonyms for ranking. */
  keywords?: readonly string[];
  /** Include in deterministic selection. Legacy extension tools opt in. */
  selectable: boolean;
}

/**
 * A tool the agent can call. Register new ones with `registry.register(defineTool({...}))`;
 * the harness loop never needs to change.
 */
export interface ToolDefinition<TInput = any, TOutput = any> {
  name: string;
  description: string;
  /** Only a proposal saved by trusted application code can reach this tool. */
  approvalOnly?: true;
  /** Zod schema for direct (dashboard / integration) calls. Also used for agent calls unless `agentInputSchema` is set. */
  inputSchema: z.ZodType<TInput>;
  /**
   * Optional narrower schema for MODEL-generated calls (and the JSON schema the
   * model sees). Use it to keep fields the model must never fill in (e.g. a
   * roster) out of its reach.
   */
  agentInputSchema?: z.ZodType<Partial<TInput>>;
  outputSchema?: z.ZodType<TOutput>;
  metadata?: Partial<ToolMetadata>;
  available?(): boolean;
  /** Trusted user text only. Strong match for selection and authorization of business writes. */
  intent?(text: string): boolean;
  /**
   * A write asked for in a follow-up that names no target ("add Sam, 120, no" right after "make a payments
   * sheet"). Gets one trusted user clause and the user's previous messages; still needs an affirmative request.
   */
  followUpIntent?(text: string, priorUserTexts: string[]): boolean;
  execute(input: TInput, ctx: ToolContext): Promise<TOutput> | TOutput;
  /**
   * Selection signal for read tools: does this company's own data mention what the user is asking
   * about? Read-only, tenant-scoped through `actor`, bounded by the registry, never shown to the model.
   */
  probe?: ToolProbe;
  /** Deterministic numeric operands available to subsequent calculation tools. */
  calculationValues?(output: TOutput): number[];
  verify?(input: TInput, output: TOutput, ctx: ToolContext): ToolVerification | Promise<ToolVerification>;
  /** Look up an earlier write by its operation key. This hook may only read. */
  recover?(input: TInput, ctx: ToolContext): TOutput | undefined | Promise<TOutput | undefined>;
  /**
   * Coarser identity for cross-turn reconciliation when a retry may reword the payload (a document's
   * title and format). An earlier unresolved write with the same key is checked before this one runs.
   */
  reconcileKey?(input: TInput): unknown;
  /** Optional provider-scoped stable operation identity, such as an immutable email draft ID. */
  idempotencyKey?(input: TInput): string;
  /** Canonical form of the input for the execution ledger (e.g. a sheet named two ways → its id). */
  ledgerInput?(input: TInput, ctx: ToolContext): TInput | Promise<TInput>;
  onReplay?(output: TOutput): TOutput;
  approvalSummary?(input: TInput, ctx: ToolContext): ApprovalPreview<TInput> | Promise<ApprovalPreview<TInput>>;
  /**
   * Optional: what the model sees as the tool result. Defaults to JSON.stringify(output).
   * Use it to give a small model a compact summary while the UI/trace keeps the full output.
   */
  formatForModel?(output: TOutput): string;
  /** Roles allowed to use this tool. Omit = everyone. Enforced on every call AND used to hide the tool from the model. */
  allowedRoles?: string[];
  /** True if the tool changes state (used by the reply guard to catch false success claims). */
  mutating?: boolean;
  /** Optional hint so UIs know how to render the output (e.g. "schedule", "ticket"). */
  resultKind?: string;
  /** Optional example inputs, offered as presets in the playground's direct tool runner. */
  examples?: { label: string; input: unknown }[];
  /**
   * Dynamic tool selection: return false to leave this tool out of the model's tool list for
   * this turn (keeps small-model prompts short). Omit = always offered. Never widens permissions.
   * `recentTools` are the tools called in the previous turn, so follow-ups keep their tools.
   */
  offer?: (turn: { text: string; recentTools: string[] }) => boolean;
  /** Loop guard: executions allowed per agent turn (duplicates of an identical call never re-run). */
  maxCallsPerTurn?: number;
  /**
   * The output contains third-party content (web pages, search snippets). After such a result,
   * mutating tools are refused for the rest of the turn and replies are citation-checked.
   */
  untrustedOutput?: boolean;
  /** Other names a small model tends to use for this tool ("calculator", "websearch"). */
  aliases?: string[];
  /**
   * Optional repair of model-shaped arguments before validation (e.g. "3" -> 3, null -> omitted).
   * Applied to agent calls only; direct calls must already match the schema.
   */
  repairArgs?: (args: unknown) => unknown;
  /** Ground an agent call in trusted turn context before recording or approving the final input. */
  groundAgentInput?(input: TInput, ctx: ToolContext): TInput | Promise<TInput>;
}

export type ToolProbe = (input: { text: string; actor: HarnessActor }) => boolean | Promise<boolean>;

export type RegisteredTool = ToolDefinition & { metadata: ToolMetadata; outputSchema: z.ZodType };

/** Common small-model argument slips: null for "not given", numbers sent as strings. */
export function repairLooseArgs(numberFields: string[] = []) {
  return (args: unknown): unknown => {
    if (!args || typeof args !== "object" || Array.isArray(args)) return args;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      if (v === null || v === "") continue;
      out[k] = numberFields.includes(k) && typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : v;
    }
    return out;
  };
}

/**
 * Application authorization after role and schema checks, before any tool side effects.
 * Throw to refuse. Return `{ input }` to run the tool with resolved arguments instead
 * (for example a self-assignment "me" replaced with the actor's name), and optionally
 * the narrower conversation the arguments were grounded in.
 */
export interface AuthorizedCall {
  input: unknown;
  conversation?: ToolContext["conversation"];
  /** The application has already verified these exact arguments (same as a confirmed proposal). */
  verified?: boolean;
}
export type ToolAuthorization = ((tool: ToolDefinition, input: unknown, ctx: ToolContext) =>
  void | AuthorizedCall | Promise<void | AuthorizedCall>) & {
  /** Optional: fill application defaults into model arguments before schema validation. */
  prepareArgs?: (toolName: string, args: unknown, ctx: ToolContext) => unknown;
};

/** Base class for errors a tool throws on purpose. The registry maps `code` to a structured tool error. */
export class ToolError extends Error {
  constructor(
    readonly code: "invalid_input" | "permission_denied" | "not_found" | "provider_unconfigured",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Input is well-formed but semantically unacceptable (e.g. not grounded in the
 * user's request, ambiguous employee). Reported as validation_error so the model
 * can fix the call or ask the user.
 */
export class ToolInputError extends ToolError {
  constructor(message: string) {
    super("invalid_input", message);
  }
}

export class ToolPermissionError extends ToolError {
  constructor(message: string) {
    super("permission_denied", message);
  }
}

/** Identity helper that preserves type inference between schema and execute(). */
export function defineTool<TInput, TOutput>(
  def: ToolDefinition<TInput, TOutput>,
): ToolDefinition<TInput, TOutput> {
  return def;
}

const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Argument names that identify the tenant or the caller. They come from the
 * authenticated identity only; if a model (or a direct caller) sends them they
 * are dropped before validation and reported in the trace.
 */
export const TRUSTED_ARGUMENT_NAMES = ["companyId", "company_id", "company", "userId", "user_id", "actor", "role", "level", "group", "directMessage"];

const ERROR_CODE_MAP: Record<string, ToolErrorType> = {
  invalid_input: "validation_error",
  conflict: "conflict",
  permission_denied: "permission_denied",
  not_found: "not_found",
  provider_unconfigured: "provider_unconfigured",
  unavailable: "provider_unavailable",
};

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly modelSpecs = new Map<string, LLMToolSpec>();
  private readonly policy: PermissionPolicy;
  private readonly approvals: ApprovalStore | undefined;
  private readonly ledger: ExecutionLedger;

  constructor(options: { policy?: PermissionPolicy; approvals?: ApprovalStore; ledger?: ExecutionLedger } = {}) {
    this.policy = options.policy ?? new PermissionPolicy();
    this.approvals = options.approvals;
    this.ledger = options.ledger ?? new MemoryExecutionLedger();
  }

  register(tool: ToolDefinition): this {
    if (!TOOL_NAME.test(tool.name)) {
      throw new Error(`Invalid tool name "${tool.name}" (letters, digits, _ and - only).`);
    }
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered.`);
    }
    const metadata: ToolMetadata = {
      category: "general",
      access: tool.mutating ? "business_write" : tool.untrustedOutput ? "public_read" : "internal_read",
      effect: tool.mutating ? "local_write" : "none",
      approval: "never",
      timeoutMs: 30_000,
      readRetries: 0,
      cost: 1,
      business: false,
      selectable: false,
      ...(tool.untrustedOutput ? { source: "web" as const } : {}),
      ...tool.metadata,
    };
    const outputSchema = tool.outputSchema ?? z.unknown();
    if (metadata.business && (!tool.outputSchema || (metadata.effect !== "none" && (!tool.verify || !tool.intent)))) {
      throw new Error(`Business tool ${tool.name} needs an output schema and every write needs intent and verification.`);
    }
    if (!Number.isFinite(metadata.timeoutMs) || metadata.timeoutMs <= 0 || metadata.timeoutMs > 120_000 ||
        !Number.isInteger(metadata.readRetries) || metadata.readRetries < 0 || metadata.readRetries > 2 ||
        !Number.isFinite(metadata.cost) || metadata.cost <= 0) {
      throw new Error(`Invalid execution limits for ${tool.name}.`);
    }
    const registered = { ...tool, outputSchema, mutating: metadata.effect !== "none", metadata };
    if (!tool.approvalOnly) this.modelSpecs.set(tool.name, {
      name: tool.name,
      description: tool.description,
      parameters: toJsonSchema(tool.agentInputSchema ?? tool.inputSchema),
    });
    this.tools.set(tool.name, registered);
    return this;
  }

  /** Replace an existing registration (useful when swapping in a real engine at runtime). */
  replace(tool: ToolDefinition): this {
    this.unregister(tool.name);
    return this.register(tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /**
   * Repair a tool name a small model got slightly wrong ("WebSearch", "web-search", "calculator").
   * Exact name first, then a case/punctuation-insensitive match, then declared aliases.
   * Returns undefined when nothing matches unambiguously.
   */
  resolveName(name: string): string | undefined {
    if (typeof name !== "string") return undefined;
    if (this.tools.has(name)) return name;
    const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const wanted = key(name.replace(/^functions?[.:]/i, ""));
    if (!wanted) return undefined;
    const matches = [...this.tools.values()].filter((t) =>
      key(t.name) === wanted || (t.aliases ?? []).some((a) => key(a) === wanted));
    return matches.length === 1 ? matches[0].name : undefined;
  }

  /** Attach a data-aware selection probe from the composition root (it may combine several providers). */
  addProbe(name: string, probe: ToolProbe): void {
    const tool = this.tools.get(name);
    if (!tool || tool.mutating) throw new Error(`Probes are for registered read tools (${name}).`);
    tool.probe = probe;
  }

  /**
   * Runs the probes of the given read tools in parallel. A probe that throws, or misses the shared
   * deadline, counts as no evidence: selection must never fail or stall because of a provider.
   */
  async probe(names: readonly string[], text: string, actor: HarnessActor, budgetMs = 250): Promise<Set<string>> {
    const hits = new Set<string>();
    const probes = names.flatMap((name) => {
      const tool = this.tools.get(name);
      // A selection probe can read the provider directly. It cannot collect an approval.
      return tool?.probe && !tool.mutating && this.isAvailable(name) && this.allowsWithoutApproval(name, actor)
        ? [{ name, probe: tool.probe }] : [];
    });
    if (!probes.length) return hits;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, budgetMs); });
    await Promise.race([
      Promise.all(probes.map(async ({ name, probe }) => {
        try { if (await probe({ text, actor })) hits.add(name); } catch { /* no evidence */ }
      })),
      deadline,
    ]);
    clearTimeout(timer);
    return new Set(hits);
  }

  /** Remove a tool (TOOLS_DISABLED). Returns true if it was registered. */
  unregister(name: string): boolean {
    this.modelSpecs.delete(name);
    return this.tools.delete(name);
  }

  names(): string[] {
    return [...this.modelSpecs.keys()];
  }

  isAllowed(name: string, actor: Pick<HarnessActor, "role"> & Partial<HarnessActor>, sessionId?: string): boolean {
    const tool = this.tools.get(name);
    if (!tool) return false;
    const group = !!actor.group || sessionId?.startsWith("imessage:group:");
    const staff = group || actor.directMessage || sessionId?.startsWith("imessage:");
    if (group && tool.resultKind === "relay") return false;
    // In staff chat only a manager's own DM accepts APPROVE. Never leave a
    // proposal waiting for approval in a conversation that cannot grant it.
    if (staff && (group || actor.role !== "manager") && this.policy.requiresApproval(name, tool.metadata, actor)) return false;
    return (!tool.allowedRoles || tool.allowedRoles.includes(actor.role)) &&
      // Business tools (documents, spreadsheets, email, browser) reach the iMessage channel only for a
      // manager; staff keep availability/ticket tools there. Role policy and approval gates still apply.
      (!tool.metadata.business || !staff || (!group && actor.role === "manager")) &&
      this.policy.allows(name, tool.metadata, actor);
  }

  allowsAccess(name: string, policy: ToolPolicy, actor: HarnessActor): boolean {
    return this.policy.allows(name, policy, actor);
  }

  /** For direct channel workflows that cannot collect a separate tool approval. */
  allowsWithoutApproval(name: string, actor: HarnessActor, sessionId?: string): boolean {
    const tool = this.tools.get(name);
    return !!tool && this.isAllowed(name, actor, sessionId) && !this.policy.requiresApproval(name, tool.metadata, actor);
  }

  canFollowUntrusted(name: string, actor: HarnessActor, text: string): boolean {
    const tool = this.tools.get(name);
    if (!tool?.metadata.business || !requestedWrite(text, tool.intent)) return false;
    return tool.metadata.effect === "local_draft" || this.policy.requiresApproval(name, tool.metadata, actor);
  }

  /** Names of the tools this actor may use (and the ones they may not). */
  partition(actor: Pick<HarnessActor, "role"> & Partial<HarnessActor>, sessionId?: string): { allowed: string[]; denied: string[] } {
    const allowed: string[] = [];
    const denied: string[] = [];
    for (const name of this.names()) (this.isAllowed(name, actor, sessionId) ? allowed : denied).push(name);
    return { allowed, denied };
  }

  /** Tool descriptions for the LLM, limited to what `actor` may use (all tools if no actor). */
  toLLMTools(actor?: Pick<HarnessActor, "role"> & Partial<HarnessActor>, selected?: readonly string[]): LLMToolSpec[] {
    return (selected ?? this.names()).filter((name) => this.modelSpecs.has(name) && (!actor || this.isAllowed(name, actor)) && this.isAvailable(name))
      .map((name) => this.modelSpecs.get(name)!);
  }

  isAvailable(name: string): boolean {
    try {
      const tool = this.tools.get(name);
      return !!tool && (tool.available?.() ?? true);
    } catch {
      return false;
    }
  }

  /** Tool metadata for the playground UI. */
  describe() {
    return [...this.tools.values()].filter((t) => !t.approvalOnly).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: toJsonSchema(t.inputSchema),
      agentParameters: t.agentInputSchema ? toJsonSchema(t.agentInputSchema) : undefined,
      output: toJsonSchema(t.outputSchema, "output"),
      metadata: t.metadata,
      verifies: !!t.verify,
      available: this.isAvailable(t.name),
      allowedRoles: t.allowedRoles ?? null,
      mutating: !!t.mutating,
      resultKind: t.resultKind,
      dynamic: !!t.offer || t.metadata.selectable || t.metadata.business,
      untrustedOutput: !!t.untrustedOutput,
      examples: t.examples ?? [{ label: "Empty", input: {} }],
    }));
  }

  execute(name: string, rawArgs: unknown, ctx: ToolContext, authorize?: ToolAuthorization,
    turnApprovals?: Map<string, ApprovalRequest>): Promise<ToolExecutionResult> {
    return this.dispatch(name, rawArgs, ctx, authorize, false, turnApprovals);
  }

  /** Only an authenticated interaction adapter should resolve an approval. */
  async resolveApproval(action: "approve" | "cancel", ctx: ToolContext, selection?: ApprovalSelection): Promise<{
    pending: number;
    claimed: boolean;
    proposalId?: string;
    summary?: string;
    result?: ToolExecutionResult;
  }> {
    if (ctx.signal?.aborted || !this.approvals) return { pending: 0, claimed: false };
    const { pending, claim } = this.approvals.claim(ctx, selection);
    if (!claim) return { pending, claimed: false };
    const { call, key, proposalId } = claim;
    const summary = this.isAllowed(call.tool, ctx.actor, ctx.sessionId) ? claim.summary : undefined;
    if (action === "cancel") return { pending, claimed: true, summary, proposalId };
    const result = await this.dispatch(call.tool, call.input, {
      ...ctx,
      source: call.source,
      conversation: call.conversation,
      idempotencyKey: `approval:${selection && "token" in selection ? operationDigest(selection.token.toUpperCase()) : key}`,
    }, undefined, true);
    return { pending, claimed: true, summary, result, proposalId };
  }

  async confirm(token: string, ctx: ToolContext): Promise<ToolExecutionResult | undefined> {
    return (await this.resolveApproval("approve", ctx, { token })).result;
  }

  pendingApprovals(ctx: ToolContext): number {
    return this.approvals?.count(ctx) ?? 0;
  }

  hasRecentApprovalReview(ctx: ToolContext): boolean {
    return this.approvals?.hasRecentReview(ctx) ?? false;
  }

  reviewApprovals(ctx: ToolContext): ReviewedApproval[] {
    return this.approvals?.review(ctx, name => this.isAllowed(name, ctx.actor, ctx.sessionId)) ?? [];
  }

  cancelReviewedApprovals(ctx: ToolContext): CancelledApproval[] {
    if (ctx.signal?.aborted) return [];
    return this.approvals?.cancelReviewed(ctx, name => this.isAllowed(name, ctx.actor, ctx.sessionId)) ?? [];
  }

  resetApprovalReview(key: SessionKey): void {
    this.approvals?.resetReview(key);
  }

  /**
   * Never re-run a write whose earlier identical attempt (an earlier turn, same caller and payload)
   * may have applied. Ask the tool's read-only `recover` hook first: found → report the earlier
   * result; not found → record that it did not apply and let this call run; no hook or lookup
   * failure → stay uncertain. Returns the result to use instead of executing, or undefined to execute.
   */
  private async reconcile(
    tool: RegisteredTool, input: unknown, execution: ToolContext, scope: string, digest: string | undefined, key: string,
    complete: Complete, fail: Fail,
  ): Promise<ToolExecutionResult | undefined> {
    const earlier = this.ledger.unresolved(scope, digest, key, tool.metadata.timeoutMs * 2);
    for (const priorKey of earlier) {
      const blocked = () => ({
        ...fail("verification_failed", "An earlier identical request may already have applied and could not be checked. Check the current state before asking again.",
          { status: "uncertain", hint: "Do not claim success or retry. Tell the user to check the current state." }),
        reconciled: "unknown" as const,
      });
      if (!tool.recover) return blocked();
      const priorCtx = { ...execution, operationKey: priorKey };
      let raw: unknown;
      try {
        raw = await abortable(execution.signal!, () => tool.recover!(input, priorCtx));
      } catch {
        return blocked();
      }
      if (raw === undefined) {
        this.ledger.finish(priorKey, { ...fail("execution_error", "Reconciled later: the earlier attempt did not apply."), reconciled: "not_applied" });
        continue;
      }
      const recovered = await complete(raw, priorCtx);
      if (!recovered.ok) {
        // Matched by the coarse key: the earlier write exists but differs from this request. Never save it twice.
        if (digest === undefined) {
          return { ...fail("conflict", "The earlier attempt already saved this item, so it was not saved again. Ask the user whether to replace it.",
            { hint: "Tell the user the earlier version exists. Do not claim a new save." }), reconciled: "already_applied" as const };
        }
        return blocked();
      }
      this.ledger.finish(priorKey, recovered);
      return { ...recovered, replayed: true, reconciled: "already_applied" };
    }
    return undefined;
  }

  private async dispatch(name: string, rawArgs: unknown, ctx: ToolContext, authorize: ToolAuthorization | undefined, approved: boolean,
    turnApprovals?: Map<string, ApprovalRequest>): Promise<ToolExecutionResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    name = this.resolveName(name) ?? name;
    const tool = this.tools.get(name);
    const httpTrace: ServiceHttpExchange[] = [];
    let permission: ToolExecutionResult["permission"] = "unchecked";
    let attempts = 0;
    let input: unknown;
    let ignored: string[] = [];
    let reservation: string | undefined;
    let invoked = false;
    let executionReturned = false;
    let signal = ctx.signal;
    const base = () => ({
      tool: name, durationMs: elapsed(), permission, attempts,
      ...(input === undefined ? {} : { input }),
      ...(ignored.length ? { ignoredArguments: ignored } : {}),
      ...(httpTrace.length ? { httpTrace } : {}),
    });
    const fail = (
      errorType: ToolErrorType,
      message: string,
      extra: { status?: ExecutionStatus; issues?: ValidationIssue[]; hint?: string; verification?: ToolVerification; approval?: ToolExecutionResult["approval"] } = {},
    ): ToolExecutionResult => {
      const status = extra.status ?? "failed";
      return {
        ...base(), ok: false, status, errorType, message,
        issues: extra.issues, verification: extra.verification, approval: extra.approval,
        modelContent: JSON.stringify({ error: errorType, status, message, hint: extra.hint,
          ...(extra.approval ? { expiry: extra.approval.expiresAt } : {}) }),
      };
    };

    try {
      ctx.signal?.throwIfAborted();
      if (!tool) {
        const allowed = this.partition(ctx.actor, ctx.sessionId).allowed.filter((t) => this.isAvailable(t));
        return fail("unknown_tool", `Unknown tool "${name}". Available tools: ${allowed.join(", ") || "(none)"}.`);
      }
      if ((!approved && tool.approvalOnly) || !this.isAllowed(name, ctx.actor, ctx.sessionId)) {
        permission = "denied";
        return fail("permission_denied", `The current user (role: ${ctx.actor.role}) is not allowed to use "${name}".`,
          { hint: "Do not retry. Explain the permission restriction." });
      }
      permission = "allowed";
      if (!this.isAvailable(name)) return fail("provider_unavailable", `The provider for ${name} is unavailable.`);

      const deadline = AbortSignal.timeout(tool.metadata.timeoutMs);
      signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
      const schema = ctx.source === "agent" && tool.agentInputSchema ? tool.agentInputSchema : tool.inputSchema;
      const loose = normalizeArgs(rawArgs);
      const normalized = !approved && ctx.source === "agent" && tool.repairArgs ? tool.repairArgs(loose) : loose;
      const clean = stripTrustedArgs(authorize?.prepareArgs ? authorize.prepareArgs(name, normalized, ctx) : normalized);
      ignored = clean.ignored;
      const parsed = schema.safeParse(clean.args);
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 12).map((issue) => ({
          path: issue.path.length ? issue.path.join(".") : "(root)", message: issue.message,
        }));
        return fail("validation_error", `Invalid arguments for "${name}": ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`, {
          issues, hint: "Correct the fields once using supplied information, or ask for what's missing.",
        });
      }
      input = parsed.data;
      if (tool.mutating && tool.metadata.business && !approved &&
          ctx.source === "agent" && !writeRequested(tool, ctx.conversation?.userMessage ?? "", ctx.conversation?.priorUserMessages ?? [])) {
        permission = "denied";
        return fail("permission_denied", "This operation needs a request from the user in their current message.");
      }
      if (ctx.untrustedData && tool.mutating && !this.canFollowUntrusted(name, ctx.actor, ctx.conversation?.userMessage ?? "")) {
        permission = "denied";
        return fail("permission_denied", "Request this action in a separate message after reviewing the retrieved content.");
      }
      const authorized = authorize ? await abortable(signal, () => authorize(tool, input, { ...ctx, signal })) : undefined;
      if (authorized) {
        // Previously approved legacy routes may supply trusted fields resolved by the application.
        input = (authorized.verified ? tool.inputSchema : schema).parse(authorized.input);
      }

      const execution: ToolContext = {
        ...ctx, signal,
        ...(authorized?.conversation ? { conversation: authorized.conversation } : {}),
        ...(authorized?.verified ? { confirmedProposal: true, proposalTime: ctx.now } : {}),
        traceHttp: (event) => {
          if (httpTrace.length < 8) httpTrace.push(event);
          ctx.traceHttp?.(event);
        },
      };
      if (tool.groundAgentInput && ctx.source === "agent" && !approved && !execution.confirmedProposal) {
        input = schema.parse(await abortable(signal, () => tool.groundAgentInput!(input, execution)));
      }
      if (!approved && this.policy.requiresApproval(name, tool.metadata, ctx.actor)) {
        if (!this.approvals) return fail("permission_denied", "No approval service is configured for this action.");
        const preview = tool.approvalSummary
          ? await abortable(signal, () => tool.approvalSummary!(input, execution))
          : `Run ${name} with ${JSON.stringify(input).slice(0, 500)}`;
        if (typeof preview !== "string") input = tool.inputSchema.parse(preview.input);
        const summary = typeof preview === "string" ? preview : preview.summary;
        // The execution ledger is entered only after approval. A repeated
        // proposal in the same turn must not create a second usable token.
        const key = operationDigest([ctx.actor.companyId, ctx.actor.userId, ctx.sessionId, ctx.turnId, name, input]);
        const pending = turnApprovals?.get(key);
        if (pending) return {
          ...fail("approval_required", "The operation is awaiting explicit approval.", { status: "awaiting_approval", approval: pending }),
          replayed: true,
        };
        signal.throwIfAborted();
        const approval = this.approvals.request({ tool: name, input, ctx, summary });
        turnApprovals?.set(key, approval);
        return fail("approval_required", "The operation is awaiting explicit approval.", { status: "awaiting_approval", approval });
      }

      const complete = async (rawOutput: unknown, verificationContext: ToolContext): Promise<ToolExecutionResult> => {
        const output = tool.outputSchema.parse(rawOutput);
        const verification = tool.verify
          ? await abortable(verificationContext.signal!, () => tool.verify!(input, output, verificationContext))
          : undefined;
        if (verification && verification.status !== "verified") {
          const status = verification.status === "failed" ? "failed" : verification.status;
          return fail("verification_failed", verification.evidence.summary ?? "The action outcome could not be verified.", { status, verification });
        }
        return {
          ...base(), ok: true, status: "succeeded", input, output, verification,
          modelContent: (tool.formatForModel?.(output) ?? JSON.stringify(output)) || "null",
          resultKind: tool.resultKind,
        };
      };

      if (tool.mutating) {
        let keyed: unknown = input;
        try {
          if (tool.ledgerInput) keyed = await abortable(signal, () => tool.ledgerInput!(input, execution));
        } catch {
          // The tool reports ordinary validation errors. A timed-out lookup
          // must never proceed to reserve or execute a state change.
          signal.throwIfAborted();
        }
        const digest = operationDigest(keyed);
        const providerKey = tool.idempotencyKey?.(input);
        const requestKey = ctx.source === "direct" && ctx.idempotencyKey
          ? ["direct", ctx.idempotencyKey]
          : ["turn", ctx.sessionId, ctx.idempotencyKey ?? ctx.turnId ?? randomUUID(), digest];
        const key = providerKey
          ? providerOperationKey(ctx.actor.companyId, name, providerKey)
          : operationDigest([ctx.actor.companyId, ctx.actor.userId, name, requestKey]);
        // Provider keys are already stable across turns. Turn keys are not, so they get a reconciliation scope.
        const coarse = tool.reconcileKey?.(input as never);
        const scope = providerKey ? undefined
          : operationDigest(["reconcile", ctx.actor.companyId, ctx.actor.userId, name, coarse === undefined ? null : coarse]);
        execution.operationKey = key;
        const prior = this.ledger.reserve(key, digest, scope);
        if (prior.state === "conflict") return fail("conflict", "The request key was used with different arguments.");
        if (prior.state === "replay" && prior.result.status !== "uncertain") {
          const replay = { ...prior.result, replayed: true, attempts: 0, durationMs: elapsed() };
          if (!replay.ok || !tool.onReplay) return replay;
          const output = tool.onReplay(replay.output);
          return { ...replay, output, modelContent: tool.formatForModel?.(output) ?? JSON.stringify(output) };
        }
        if (prior.state !== "new") {
          if (tool.recover) {
            try {
              const raw = await abortable(signal, () => tool.recover!(input, execution));
              if (raw !== undefined) {
                const recovered = await complete(raw, execution);
                if (recovered.ok) {
                  this.ledger.finish(key, recovered);
                  return { ...recovered, replayed: true };
                }
              }
            } catch { /* Keep the earlier state uncertain if the lookup fails. */ }
          }
          return fail("verification_failed", "The earlier execution may have applied. Check the current state before requesting another change.",
            { status: "uncertain" });
        }
        reservation = key;
        if (scope) {
          const reconciled = await this.reconcile(tool, input, execution, scope, coarse === undefined ? digest : undefined, key, complete, fail);
          if (reconciled) {
            this.ledger.finish(key, reconciled);
            return reconciled;
          }
        }
      }

      let rawOutput: unknown;
      for (;;) {
        try {
          signal.throwIfAborted();
          attempts += 1;
          invoked = true;
          rawOutput = await abortable(signal, () => tool.execute(input, execution));
          executionReturned = true;
          break;
        } catch (err) {
          if (signal.aborted || tool.mutating || (err as { code?: unknown })?.code !== "unavailable" ||
              attempts > tool.metadata.readRetries) throw err;
        }
      }
      const result = await complete(rawOutput, execution);
      if (reservation) this.ledger.finish(reservation, result);
      return result;
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      const mapped = typeof code === "string" && Object.hasOwn(ERROR_CODE_MAP, code) ? ERROR_CODE_MAP[code] : undefined;
      if (mapped === "permission_denied") permission = "denied";
      const providerFailure = mapped === "provider_unavailable" || mapped === "provider_unconfigured";
      const preflight = !invoked || (!executionReturned && !!mapped && !providerFailure);
      const status = tool?.mutating && !preflight ? "uncertain" : "failed";
      const errorType = signal?.aborted ? ctx.signal?.aborted ? "cancelled" : "timeout"
        : mapped === "provider_unavailable" && !tool?.metadata.business ? "execution_error" : mapped ?? "execution_error";
      const reason = err instanceof Error ? err.message : "Unexpected provider error";
      const message = status === "uncertain" ? "The request failed before the write could be verified. The write may have applied."
        : errorType === "timeout" ? `Tool "${name}" timed out.`
        : errorType === "cancelled" ? "The request was cancelled."
        : mapped === "validation_error" ? `Invalid arguments for "${name}": ${reason}`
        : mapped ? reason : `Tool "${name}" failed: ${tool?.metadata.business ? "unexpected provider error" : reason}`;
      const result = fail(errorType, message, {
        status, hint: status === "uncertain" ? "The action did NOT complete verification. Do not claim success or retry the write."
          : "The action did NOT complete. Report the outcome accurately.",
      });
      // A ledger error must not convert an unresolved write into another execution.
      if (reservation) {
        try { this.ledger.finish(reservation, result); } catch { /* The reserved key remains blocked. */ }
      }
      return result;
    }
  }
}

type Complete = (raw: unknown, ctx: ToolContext) => Promise<ToolExecutionResult>;
type Fail = (errorType: ToolErrorType, message: string, extra?: { status?: ExecutionStatus; hint?: string }) => ToolExecutionResult;

function abortable<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Models sometimes send arguments as a JSON string, or null for "no arguments". */
function normalizeArgs(raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === "") return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw; // let Zod report it
    }
  }
  return raw;
}

function stripTrustedArgs(args: unknown): { args: unknown; ignored: string[] } {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { args, ignored: [] };
  const copy = { ...(args as Record<string, unknown>) };
  const ignored = TRUSTED_ARGUMENT_NAMES.filter((k) => k in copy);
  for (const k of ignored) delete copy[k];
  return { args: copy, ignored };
}

export function toJsonSchema(schema: z.ZodType, io: "input" | "output" = "input"): Record<string, unknown> {
  // io: "input" => fields with defaults are not marked required.
  const json = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}
