import { createHash, randomUUID } from "node:crypto";
import { ToolRegistry, type ToolAuthorization } from "./toolRegistry";
import { guardReply, type ReplyGuardResult } from "./replyGuard";
import { checkCitations, sameUrl, sourcesFromOutput, urlsIn } from "./citationGuard";
import { InMemorySessionStore, type ProcessedMessageStore, type SessionStore } from "./sessionStore";
import type {
  AgentTurnResult,
  ChatMessage,
  HarnessActor,
  LLMClient,
  LLMRequest,
  LLMResponse,
  SessionKey,
  ToolResultSummary,
  TraceEvent,
  ToolCall,
  TraceEventData,
} from "./types";

/** What the app-specific context builder returns for one turn. */
export interface TurnContext {
  systemPrompt: string;
  /** Shown in the trace's `context` event (company name, profile status, ...). */
  info?: Record<string, unknown>;
}

export type ContextBuilder = (input: {
  actor: HarnessActor;
  sessionId: string;
  now: Date;
  allowedTools: string[];
  deniedTools: string[];
  /** The tools actually offered to the model this turn (after focus and dynamic selection). */
  offeredTools?: string[];
}) => Promise<TurnContext> | TurnContext;

/** A tool call the harness runs in code before the first model call. */
export interface RoutedCall {
  name: string;
  arguments: unknown;
}

export interface AgentHarnessOptions {
  llm: LLMClient;
  registry: ToolRegistry;
  /** Builds the per-turn system prompt from TRUSTED data (identity, stored profile, date). */
  buildContext: ContextBuilder | string;
  sessions?: SessionStore & Partial<ProcessedMessageStore>;
  /** Max rounds of "LLM asks for tools -> harness runs them". Default 5. */
  maxIterations?: number;
  maxToolCallsPerRound?: number;
  /** Extra attempts for LLM errors marked `retryable`. Default 1. */
  llmRetries?: number;
  /** Append a system note when the reply claims a success the tool results contradict. Default true. */
  replyGuard?: boolean;
  checkToolReply?: (reply: string, results: ToolResultSummary[], userText: string) => ReplyGuardResult;
  /**
   * Deterministic per-turn routing: return the subset of allowed tools to offer for this
   * message (e.g. hide generate_schedule when the user pasted a staff text thread), or
   * undefined to offer every allowed tool. Never widens permissions.
   */
  focusTools?: (input: { actor: HarnessActor; text: string; allowedTools: string[] }) => string[] | undefined;
  /**
   * Deterministic routing: tool calls to run BEFORE the first model call when the request
   * unambiguously needs them (a pasted URL to read, a fully numeric calculation, an explicit
   * web research request). Saves one model round; the model only synthesizes the answer.
   * Only offered tools run, through the same registry checks as model calls.
   */
  preRoute?: (input: { actor: HarnessActor; text: string; offeredTools: string[] }) => RoutedCall[] | undefined;
  /** Stop calling tools after this many consecutive rounds in which every call failed. Default 2. */
  maxFailedRounds?: number;
  /** Check URLs and [n] citations in replies that used web content. Default true. */
  citationGuard?: boolean;
  /** Project bulky user input for chat only. Tools and stored history retain the original. */
  projectUserMessage?: (text: string) => string;
  /** Approximate serialized prompt budget. The system prompt and current turn are always kept. */
  promptBudgetBytes?: number;
  clock?: () => Date;
  /** Called for every trace event as it happens (e.g. console logging). */
  onTrace?: (sessionId: string, event: TraceEvent) => void;
}

export interface HandleMessageInput {
  sessionId: string;
  /** Trusted identity, resolved by the caller from authentication — never from the model. */
  actor: HarnessActor;
  text: string;
  /** Optional idempotency key: the same messageId returns the stored result instead of re-running. */
  messageId?: string;
  turnId?: string;
  signal?: AbortSignal;
  authorizeTool?: ToolAuthorization;
  /** Select what the manager receives and what subsequent turns see. */
  selectReply?: (reply: string, results: ToolResultSummary[]) => ReplyGuardResult;
  /** Rewrite or drop (undefined) earlier messages in the model's view of history. Stored history is unchanged. */
  viewHistory?: (message: ChatMessage) => ChatMessage | undefined;
  /** Persist the complete exchange in the caller's transaction. */
  saveTurn?: (result: AgentTurnResult, messages: ChatMessage[]) => void;
}

const FINAL_ANSWER_NUDGE =
  "You have reached the tool-call limit for this request. Do not call any more tools. " +
  "Answer the user now using only the tool results above, and say clearly if something is incomplete.";

/**
 * The agent loop:
 *   identity -> context (stored profile, permissions) -> LLM (with allowed tool schemas)
 *   -> authorize + validate args (Zod) -> run tool with trusted companyId
 *   -> feed result back -> ... -> reply guard -> natural-language reply.
 */
export class AgentHarness {
  readonly llm: LLMClient;
  readonly registry: ToolRegistry;
  readonly sessions: SessionStore & Partial<ProcessedMessageStore>;
  readonly maxIterations: number;
  private readonly llmRetries: number;
  private readonly maxToolCallsPerRound: number;
  private readonly replyGuard: boolean;
  private readonly checkToolReply: AgentHarnessOptions["checkToolReply"];
  private readonly focusTools: AgentHarnessOptions["focusTools"];
  private readonly preRoute: AgentHarnessOptions["preRoute"];
  private readonly maxFailedRounds: number;
  private readonly citationGuard: boolean;
  private readonly projectUserMessage: AgentHarnessOptions["projectUserMessage"];
  private readonly promptBudgetBytes: number;
  private readonly buildContext: AgentHarnessOptions["buildContext"];
  private readonly clock: () => Date;
  private readonly onTrace?: AgentHarnessOptions["onTrace"];

  constructor(opts: AgentHarnessOptions) {
    this.llm = opts.llm;
    this.registry = opts.registry;
    this.sessions = opts.sessions ?? new InMemorySessionStore();
    this.maxIterations = opts.maxIterations ?? 5;
    this.llmRetries = opts.llmRetries ?? 1;
    this.maxToolCallsPerRound = opts.maxToolCallsPerRound ?? Infinity;
    this.replyGuard = opts.replyGuard ?? true;
    this.checkToolReply = opts.checkToolReply;
    this.focusTools = opts.focusTools;
    this.preRoute = opts.preRoute;
    this.maxFailedRounds = opts.maxFailedRounds ?? 2;
    this.citationGuard = opts.citationGuard ?? true;
    this.projectUserMessage = opts.projectUserMessage;
    this.promptBudgetBytes = opts.promptBudgetBytes ?? Infinity;
    this.buildContext = opts.buildContext;
    this.clock = opts.clock ?? (() => new Date());
    this.onTrace = opts.onTrace;
  }

  async handleMessage(input: HandleMessageInput): Promise<AgentTurnResult> {
    const { sessionId, actor, text: userText, messageId, signal } = input;
    const key: SessionKey = { companyId: actor.companyId, userId: actor.userId, sessionId };
    const turnId = input.turnId ?? randomUUID();
    const idempotencyKey = messageId
      ? `message:${createHash("sha256").update(JSON.stringify([actor.userId, sessionId, messageId])).digest("hex")}`
      : undefined;
    const turnStarted = performance.now();
    const now = this.clock();
    const trace: TraceEvent[] = [];
    const record = (data: TraceEventData) => {
      const event = { seq: trace.length + 1, timestamp: new Date().toISOString(), ...data } as TraceEvent;
      trace.push(event);
      this.onTrace?.(sessionId, event);
    };

    if (messageId && this.sessions.getProcessed) {
      const previous = this.sessions.getProcessed(key, messageId);
      if (previous) {
        return {
          ...previous,
          replayed: true,
          trace: [
            ...previous.trace,
            { seq: previous.trace.length + 1, timestamp: new Date().toISOString(), type: "turn_replayed", messageId },
          ],
        };
      }
    }

    const toolResults: ToolResultSummary[] = [];
    const turnMessages: ChatMessage[] = [{ role: "user", content: userText }];
    let iterations = 0;
    let reply: string | undefined;
    const finish = (failed: boolean, finalReply: string): AgentTurnResult => ({
      sessionId,
      turnId,
      actor,
      reply: finalReply,
      iterations,
      trace,
      toolResults,
      durationMs: Math.round(performance.now() - turnStarted),
      failed,
    });

    record({ type: "user_message", content: userText });

    try {
      signal?.throwIfAborted();
      const { allowed, denied } = this.registry.partition(actor);
      const focus = this.focusTools?.({ actor, text: userText, allowedTools: allowed })?.filter((t) => allowed.includes(t));
      const history = this.sessions.get(key);
      // Dynamic tool selection: optional tools (web, calculator, dates) are offered only when the
      // message calls for them, or when the previous turn used them (follow-up questions).
      const recentTools = lastTurnTools(history);
      // When app routing has focused the turn (a pasted staff thread, a task text), optional tools stay out.
      const offered = allowed.filter((t) => {
        const offer = this.registry.get(t)?.offer;
        if (focus && (!focus.includes(t) || offer)) return false;
        return offer ? offer({ text: userText, recentTools }) : true;
      });
      const ctx =
        typeof this.buildContext === "string"
          ? { systemPrompt: this.buildContext }
          : await this.buildContext({ actor, sessionId, now, allowedTools: allowed, deniedTools: denied, offeredTools: offered });
      record({
        type: "context",
        actor,
        sessionId,
        allowedTools: allowed,
        deniedTools: denied,
        historyMessages: history.length,
        systemPromptChars: ctx.systemPrompt.length,
        info: {
          ...(ctx.info ?? {}),
          ...(focus ? { focusedTools: focus } : {}),
          ...(offered.length !== allowed.length ? { offeredTools: offered } : {}),
        },
      });

      const lastAssistant = [...history].reverse().find((m) => m.role === "assistant" && !m.toolCalls?.length);
      const conversation = {
        userMessage: userText,
        lastAssistantMessage: lastAssistant?.content,
        priorUserMessages: history.filter((m) => m.role === "user").map((m) => m.content),
      };
      const tools = this.registry.toLLMTools(actor).filter((t) => offered.includes(t.name));
      const project = (message: ChatMessage): ChatMessage =>
        message.role === "user" && this.projectUserMessage
          ? { ...message, content: this.projectUserMessage(message.content) }
          : message;
      const modelHistory = history.map(project)
        .flatMap((message) => { const seen = input.viewHistory ? input.viewHistory(message) : message; return seen ? [seen] : []; });
      const modelUser = project(turnMessages[0]);
      const system: ChatMessage = { role: "system", content: ctx.systemPrompt };
      const buildMessages = (final = false): ChatMessage[] => {
        const current = [modelUser, ...turnMessages.slice(1)];
        if (final) current.push({ role: "system", content: FINAL_ANSWER_NUDGE });
        const historyBudget = this.promptBudgetBytes - payloadBytes([system, ...current]) - payloadBytes(final ? [] : tools);
        return [system, ...recentTurns(modelHistory, historyBudget), ...current];
      };

      // ── Tool execution with loop guards ──
      const seenCalls = new Map<string, string>(); // signature -> model content
      const callCounts = new Map<string, number>();
      let tainted = false; // third-party (web) content entered this turn
      let failedRounds = 0;
      const refuse = (call: ToolCall, iteration: number, tool: string, reason: string, message: string) => {
        record({ type: "loop_guard", reason, tool });
        record({ type: "tool_error", iteration, callId: call.id, tool, errorType: "call_limit", message, input: call.arguments, durationMs: 0 });
        toolResults.push({ callId: call.id, tool, ok: false, input: call.arguments, errorType: "call_limit", error: message });
        turnMessages.push({ role: "tool", content: JSON.stringify({ error: "call_limit", message }), toolName: call.name, toolCallId: call.id });
        return false;
      };
      /** Runs one call; returns true when it produced a usable result. */
      const runCall = async (call: ToolCall, iteration: number): Promise<boolean> => {
        signal?.throwIfAborted();
        const name = this.registry.resolveName(call.name) ?? call.name;
        const def = this.registry.get(name);
        // Optional (dynamically offered) tools run only on turns where they were offered.
        if (def?.offer && !offered.includes(name) && this.registry.isAllowed(name, actor)) {
          record({ type: "tool_call", iteration, callId: call.id, tool: name, arguments: call.arguments });
          return refuse(call, iteration, name, "tool not offered this turn",
            `${name} is not available for this request. Answer with the other tools or from what you know.`);
        }
        const signature = `${name}:${stableJson(call.arguments)}`;
        // Identical read calls are a loop: don't re-run them. Identical state changes still reach the
        // service, whose own idempotency returns the earlier record (e.g. a deduplicated ticket).
        if (seenCalls.has(signature) && !def?.mutating) {
          record({ type: "tool_call", iteration, callId: call.id, tool: name, arguments: call.arguments });
          return refuse(call, iteration, name, "duplicate call",
            `You already called ${name} with these arguments; the result is above. Use it and answer now.`);
        }
        const count = callCounts.get(name) ?? 0;
        if (def?.maxCallsPerTurn !== undefined && count >= def.maxCallsPerTurn) {
          record({ type: "tool_call", iteration, callId: call.id, tool: name, arguments: call.arguments });
          return refuse(call, iteration, name, "per-turn limit",
            `Limit of ${def.maxCallsPerTurn} ${name} call(s) per request reached. Answer with the results you have.`);
        }
        if (tainted && def?.mutating) {
          record({ type: "tool_call", iteration, callId: call.id, tool: name, arguments: call.arguments });
          return refuse(call, iteration, name, "action after web content",
            "Not done yet: no changes are made in the same message as a web lookup. Answer the question, " +
              "then ask the user if they want it done (for example: \"Want me to add that task?\").");
        }
        // Exfiltration guard: a web tool may only open a URL the user sent (this or recent messages)
        // or one this turn's search/research returned, never one the model or a page made up
        // (e.g. https://attacker.example/?d=<company data>).
        const url = def?.untrustedOutput ? urlArgument(call.arguments) : undefined;
        if (url !== undefined) {
          const known = [
            ...urlsIn([userText, ...conversation.priorUserMessages.slice(-3)].join("\n")),
            ...toolResults.filter((r) => r.ok && this.registry.get(r.tool)?.untrustedOutput)
              .flatMap((r) => sourcesFromOutput(r.output).map((x) => x.url)),
            // Sources from the last few turns' web results ("open the second link").
            ...history.slice(-12).flatMap((m) =>
              m.role === "tool" && this.registry.get(m.toolName)?.untrustedOutput ? urlsIn(m.content) : []),
          ];
          if (!known.some((k) => sameUrl(k, url))) {
            record({ type: "tool_call", iteration, callId: call.id, tool: name, arguments: call.arguments });
            return refuse(call, iteration, name, "URL not from the user or search results",
              "Not opened: only links the user sent or that a search returned can be opened. Use those, or answer without it.");
          }
        }
        callCounts.set(name, count + 1);
        call = { ...call, name };
        record({ type: "tool_call", iteration, callId: call.id, tool: call.name, arguments: call.arguments });
        const result = await this.registry.execute(call.name, call.arguments, {
          sessionId,
          now,
          actor,
          source: "agent",
          turnId,
          idempotencyKey,
          conversation,
        }, input.authorizeTool);
        for (const exchange of result.httpTrace ?? []) {
          record({ type: "tool_http", iteration, callId: call.id, tool: call.name, exchange });
        }
        if (result.ok) {
          record({
            type: "tool_result",
            iteration,
            callId: call.id,
            tool: call.name,
            input: result.input,
            output: result.output,
            resultKind: result.resultKind,
            ignoredArguments: result.ignoredArguments,
            durationMs: result.durationMs,
          });
          toolResults.push({
            callId: call.id,
            tool: call.name,
            ok: true,
            resultKind: result.resultKind,
            input: result.input,
            output: result.output,
          });
        } else {
          record({
            type: "tool_error",
            iteration,
            callId: call.id,
            tool: call.name,
            errorType: result.errorType,
            message: result.message,
            input: result.input,
            issues: result.issues,
            ignoredArguments: result.ignoredArguments,
            durationMs: result.durationMs,
          });
          toolResults.push({
            callId: call.id,
            tool: call.name,
            ok: false,
            input: result.input ?? call.arguments,
            errorType: result.errorType,
            error: result.message,
          });
        }
        turnMessages.push({ role: "tool", content: result.modelContent, toolName: call.name, toolCallId: call.id });
        if (result.ok) {
          // A successful change makes earlier reads stale: allow them again.
          if (def?.mutating) seenCalls.clear();
          else seenCalls.set(signature, result.modelContent);
          if (def?.untrustedOutput) tainted = true;
        }
        return result.ok;
      };

      const routed = (focus ? undefined : this.preRoute?.({ actor, text: userText, offeredTools: offered }))
        ?.map((c) => ({ ...c, name: this.registry.resolveName(c.name) ?? c.name }))
        .filter((c) => offered.includes(c.name));
      if (routed?.length) {
        record({ type: "pre_route", tools: routed.map((c) => c.name) });
        const calls = routed.map((c, i) => ({ id: `route_${i + 1}`, name: c.name, arguments: c.arguments }));
        turnMessages.push({ role: "assistant", content: "", toolCalls: calls });
        for (const call of calls) await runCall(call, 0);
      }

      for (let round = 1; round <= this.maxIterations; round++) {
        iterations++;
        const messages = buildMessages();
        record({
          type: "llm_request",
          iteration: iterations,
          messageCount: messages.length,
          tools: tools.map((t) => t.name),
        });
        const started = performance.now();
        const response = await this.chatWithRetry({ messages, tools, signal }, iterations, record);
        signal?.throwIfAborted();
        const toolCalls = response.toolCalls.slice(0, this.maxToolCallsPerRound).map((c, idx) => ({
          ...c,
          // Repair near-miss names ("WebSearch", "calculator") before anything records them.
          name: this.registry.resolveName(c.name) ?? c.name,
          id: c.id || `call_${iterations}_${idx + 1}`,
        }));
        record({
          type: "llm_response",
          iteration: iterations,
          content: response.content,
          toolCalls: toolCalls.map(({ id, name, arguments: a }) => ({ id, name, arguments: a })),
          durationMs: Math.round(performance.now() - started),
          meta: response.meta,
        });

        if (toolCalls.length === 0) {
          reply = response.content.trim() || "(The model returned an empty response.)";
          break;
        }

        turnMessages.push({ role: "assistant", content: response.content, toolCalls });

        // Run requested tools sequentially (order can matter, e.g. create then list).
        const outcomes: boolean[] = [];
        for (const call of toolCalls) outcomes.push(await runCall(call, iterations));
        failedRounds = outcomes.every((ok) => !ok) ? failedRounds + 1 : 0;
        if (failedRounds >= this.maxFailedRounds) {
          record({ type: "loop_guard", reason: `${failedRounds} rounds in a row where every tool call failed; answering now` });
          break;
        }
      }

      if (reply === undefined) {
        record({ type: "max_iterations_reached", iterations: this.maxIterations });
        iterations++;
        const messages = buildMessages(true);
        record({ type: "llm_request", iteration: iterations, messageCount: messages.length, tools: [] });
        const started = performance.now();
        const response = await this.chatWithRetry({ messages, tools: [], signal }, iterations, record);
        record({
          type: "llm_response",
          iteration: iterations,
          content: response.content,
          toolCalls: [],
          durationMs: Math.round(performance.now() - started),
          meta: response.meta,
        });
        reply =
          response.content.trim() ||
          `I stopped after ${this.maxIterations} rounds of tool calls without a final answer.`;
      }

      signal?.throwIfAborted();
      if (this.replyGuard) {
        const selected = input.selectReply?.(reply, toolResults);
        const checked = selected?.reason ? selected : this.checkToolReply?.(reply, toolResults, userText);
        const guarded = checked?.reason ? checked : guardReply(reply, toolResults, (t) => !!this.registry.get(t)?.mutating);
        if (guarded.reason) {
          record({ type: "reply_guard", reason: guarded.reason, originalReply: reply });
          reply = guarded.reply;
        }
      }
      const webResults = toolResults.filter((r) => this.registry.get(r.tool)?.untrustedOutput);
      if (this.citationGuard && webResults.length) {
        const cited = checkCitations(reply, webResults, userText);
        if (cited.reason) {
          record({ type: "citation_guard", reason: cited.reason, removedUrls: cited.removedUrls });
          reply = cited.reply;
        }
      }

      turnMessages.push({ role: "assistant", content: reply });
      record({ type: "final_response", content: reply, totalDurationMs: Math.round(performance.now() - turnStarted) });
      const result = finish(false, reply);
      if (input.saveTurn) {
        input.saveTurn(result, this.forHistory(turnMessages));
      } else {
        this.sessions.append(key, this.forHistory(turnMessages));
        if (messageId && this.sessions.putProcessed) this.sessions.putProcessed(key, messageId, result);
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      record({ type: "error", message });
      // The failed turn is not persisted, so a transient LLM outage doesn't pollute context.
      // Note: tools that already ran in this turn DID run; toolResults reports them.
      const done = toolResults.filter((r) => r.ok && this.registry.get(r.tool)?.mutating).map((r) => r.tool);
      return finish(
        true,
        `Sorry, the agent hit an error: ${message}` +
          (done.length ? ` (Before the error, these actions completed: ${done.join(", ")}.)` : ""),
      );
    }
  }

  /**
   * Web pages and search results are kept in stored history only as their sources (title + URL):
   * later turns can still refer to them, but third-party text does not ride along into every
   * future prompt (context growth) or into a later turn where the taint guard no longer applies.
   */
  private forHistory(messages: ChatMessage[]): ChatMessage[] {
    return messages.map((m) => {
      if (m.role !== "tool" || !this.registry.get(m.toolName)?.untrustedOutput) return m;
      let sources: { title?: string; url: string }[] = [];
      try {
        const parsed = JSON.parse(m.content) as Record<string, unknown>;
        const list = (parsed.sources ?? parsed.results) as unknown;
        if (Array.isArray(list)) sources = list.filter((x) => x && typeof x.url === "string").slice(0, 6).map((x) => ({ title: x.title, url: x.url }));
        else if (typeof parsed.source === "string") sources = [{ title: parsed.title as string | undefined, url: parsed.source }];
        if (parsed.error) return m;
      } catch {
        return m;
      }
      return { ...m, content: JSON.stringify({ sources, note: "Web text omitted from history. Call the tool again if details are needed." }) };
    });
  }

  resetSession(key: SessionKey): void {
    this.sessions.reset(key);
  }

  private async chatWithRetry(
    req: LLMRequest,
    iteration: number,
    record: (e: TraceEventData) => void,
  ): Promise<LLMResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        req.signal?.throwIfAborted();
        return await this.llm.chat(req);
      } catch (err) {
        req.signal?.throwIfAborted();
        const retryable = (err as { retryable?: unknown })?.retryable === true;
        if (!retryable || attempt >= this.llmRetries) throw err;
        record({
          type: "llm_retry",
          iteration,
          attempt: attempt + 1,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

function urlArgument(args: unknown): string | undefined {
  let a = args;
  if (typeof a === "string") {
    try { a = JSON.parse(a); } catch { return undefined; }
  }
  const url = a && typeof a === "object" ? (a as { url?: unknown }).url : undefined;
  return typeof url === "string" ? url : undefined;
}

/** Tools the assistant called in the most recent complete turn of `history`. */
function lastTurnTools(history: ChatMessage[]): string[] {
  const lastUser = history.map((m) => m.role).lastIndexOf("user");
  if (lastUser < 0) return [];
  return history.slice(lastUser).flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []).map((c) => c.name) : []));
}

/** Order-independent JSON for duplicate-call detection (string arguments are parsed first). */
function stableJson(value: unknown): string {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return JSON.stringify(value);
    }
  }
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
      : typeof v === "string" ? v.trim().toLowerCase() : v;
  return JSON.stringify(sort(value ?? {}));
}

function payloadBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Use a contiguous suffix of complete turns so old tool responses are never orphaned. */
function recentTurns(history: ChatMessage[], bytes: number): ChatMessage[] {
  let start = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    bytes -= payloadBytes(history[i]) + 1;
    if (bytes < 0) break;
    if (history[i].role === "user") start = i;
  }
  return history.slice(start);
}
