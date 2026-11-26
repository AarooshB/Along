import type { ServiceHttpExchange } from "../contracts";
import { z } from "zod";
import type {
  HarnessActor,
  LLMToolSpec,
  ToolContext,
  ToolErrorType,
  ToolExecutionResult,
  ValidationIssue,
} from "./types";

/**
 * A tool the agent can call. Register new ones with `registry.register(defineTool({...}))`;
 * the harness loop never needs to change.
 */
export interface ToolDefinition<TInput = any, TOutput = any> {
  name: string;
  description: string;
  /** Zod schema for direct (dashboard / integration) calls. Also used for agent calls unless `agentInputSchema` is set. */
  inputSchema: z.ZodType<TInput>;
  /**
   * Optional narrower schema for MODEL-generated calls (and the JSON schema the
   * model sees). Use it to keep fields the model must never fill in (e.g. a
   * roster) out of its reach.
   */
  agentInputSchema?: z.ZodType<Partial<TInput>>;
  outputSchema?: z.ZodType<TOutput>;
  execute(input: TInput, ctx: ToolContext): Promise<TOutput> | TOutput;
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
}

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
    readonly code: "invalid_input" | "permission_denied" | "not_found",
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
export const TRUSTED_ARGUMENT_NAMES = ["companyId", "company_id", "company", "userId", "user_id", "actor", "role"];

const ERROR_CODE_MAP: Record<string, ToolErrorType> = {
  invalid_input: "validation_error",
  conflict: "conflict",
  permission_denied: "permission_denied",
  not_found: "not_found",
};

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): this {
    if (!TOOL_NAME.test(tool.name)) {
      throw new Error(`Invalid tool name "${tool.name}" (letters, digits, _ and - only).`);
    }
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered.`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  /** Replace an existing registration (useful when swapping in a real engine at runtime). */
  replace(tool: ToolDefinition): this {
    this.tools.delete(tool.name);
    return this.register(tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): ToolDefinition | undefined {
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

  /** Remove a tool (TOOLS_DISABLED). Returns true if it was registered. */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  isAllowed(name: string, actor: Pick<HarnessActor, "role">): boolean {
    const tool = this.tools.get(name);
    return !!tool && (!tool.allowedRoles || tool.allowedRoles.includes(actor.role));
  }

  /** Names of the tools this actor may use (and the ones they may not). */
  partition(actor: Pick<HarnessActor, "role">): { allowed: string[]; denied: string[] } {
    const allowed: string[] = [];
    const denied: string[] = [];
    for (const name of this.tools.keys()) (this.isAllowed(name, actor) ? allowed : denied).push(name);
    return { allowed, denied };
  }

  /** Tool descriptions for the LLM, limited to what `actor` may use (all tools if no actor). */
  toLLMTools(actor?: Pick<HarnessActor, "role">): LLMToolSpec[] {
    return [...this.tools.values()]
      .filter((t) => !actor || this.isAllowed(t.name, actor))
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: toJsonSchema(t.agentInputSchema ?? t.inputSchema),
      }));
  }

  /** Tool metadata for the playground UI. */
  describe() {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: toJsonSchema(t.inputSchema),
      agentParameters: t.agentInputSchema ? toJsonSchema(t.agentInputSchema) : undefined,
      allowedRoles: t.allowedRoles ?? null,
      mutating: !!t.mutating,
      resultKind: t.resultKind,
      dynamic: !!t.offer,
      untrustedOutput: !!t.untrustedOutput,
      examples: t.examples ?? [{ label: "Empty", input: {} }],
    }));
  }

  /**
   * Authorize, validate and run a tool. Never throws: every failure becomes a
   * structured error result that can be fed back to the model and shown in the trace.
   */
  async execute(name: string, rawArgs: unknown, ctx: ToolContext, authorize?: ToolAuthorization): Promise<ToolExecutionResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    name = this.resolveName(name) ?? name;
    const tool = this.tools.get(name);
    const httpTrace: ServiceHttpExchange[] = [];
    const fail = (
      errorType: ToolErrorType,
      message: string,
      extra: { issues?: ValidationIssue[]; hint?: string; ignoredArguments?: string[]; input?: unknown } = {},
    ): ToolExecutionResult => ({
      ok: false,
      tool: name,
      errorType,
      message,
      ...(extra.input === undefined ? {} : { input: extra.input }),
      ...(httpTrace.length ? { httpTrace } : {}),
      ...(extra.issues ? { issues: extra.issues } : {}),
      ...(extra.ignoredArguments?.length ? { ignoredArguments: extra.ignoredArguments } : {}),
      modelContent: JSON.stringify({ error: errorType, message, ...(extra.hint ? { hint: extra.hint } : {}) }),
      durationMs: elapsed(),
    });

    if (!tool) {
      return fail("unknown_tool", `Unknown tool "${name}". Available tools: ${this.names().join(", ") || "(none)"}.`);
    }

    if (!this.isAllowed(name, ctx.actor)) {
      return fail(
        "permission_denied",
        `The current user (role: ${ctx.actor.role}) is not allowed to use "${name}". ` +
          `Allowed roles: ${tool.allowedRoles!.join(", ")}.`,
        { hint: "Do not retry. Tell the user this action requires a manager." },
      );
    }

    const loose = normalizeArgs(rawArgs);
    const normalized = ctx.source === "agent" && tool.repairArgs ? tool.repairArgs(loose) : loose;
    const { args, ignored } = stripTrustedArgs(authorize?.prepareArgs ? authorize.prepareArgs(name, normalized, ctx) : normalized);
    const schema = ctx.source === "agent" && tool.agentInputSchema ? tool.agentInputSchema : tool.inputSchema;
    const parsed = schema.safeParse(args);
    if (!parsed.success) {
      const issues: ValidationIssue[] = parsed.error.issues.map((i) => ({
        path: i.path.length ? i.path.join(".") : "(root)",
        message: i.message,
      }));
      return fail(
        "validation_error",
        `Invalid arguments for "${name}": ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
        {
          issues,
          ignoredArguments: ignored,
          hint: "Fix the arguments and call the tool again, or ask the user for the missing information.",
        },
      );
    }

    try {
      const authorized = authorize ? await authorize(tool, parsed.data, ctx) : undefined;
      const input = authorized ? authorized.input : parsed.data;
      const rawOutput = await tool.execute(input, {
        ...ctx,
        ...(authorized?.conversation ? { conversation: authorized.conversation } : {}),
        ...(authorized?.verified ? { confirmedProposal: true, proposalTime: ctx.now } : {}),
        traceHttp: (event) => {
          httpTrace.push(event);
          ctx.traceHttp?.(event);
        },
      });
      const output = tool.outputSchema ? tool.outputSchema.parse(rawOutput) : rawOutput;
      const modelContent = tool.formatForModel ? tool.formatForModel(output) : JSON.stringify(output);
      return {
        ok: true,
        tool: name,
        input,
        output,
        modelContent,
        ...(httpTrace.length ? { httpTrace } : {}),
        resultKind: tool.resultKind,
        ...(ignored.length ? { ignoredArguments: ignored } : {}),
        durationMs: elapsed(),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: unknown })?.code;
      const mapped = typeof code === "string" ? ERROR_CODE_MAP[code] : undefined;
      if (mapped) {
        return fail(mapped, mapped === "validation_error" ? `Invalid arguments for "${name}": ${message}` : message, {
          ignoredArguments: ignored,
          input: parsed.data,
          hint:
            mapped === "permission_denied"
              ? "Do not retry. Explain to the user that they are not allowed to do this."
              : "Do not guess. Fix the call only with information the user gave, or ask the user.",
        });
      }
      return fail("execution_error", `Tool "${name}" failed: ${message}`, {
        ignoredArguments: ignored,
        input: parsed.data,
        hint: "The action did NOT complete. Tell the user it failed; do not claim success.",
      });
    }
  }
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

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // io: "input" => fields with defaults are not marked required.
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}
