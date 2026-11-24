import { createHash, randomUUID } from "node:crypto";
import { ToolRegistry, type ToolAuthorization } from "./toolRegistry";
import { guardReply, type ReplyGuardResult } from "./replyGuard";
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
}) => Promise<TurnContext> | TurnContext;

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
      const ctx =
        typeof this.buildContext === "string"
          ? { systemPrompt: this.buildContext }
          : await this.buildContext({ actor, sessionId, now, allowedTools: allowed, deniedTools: denied });
      record({
        type: "context",
        actor,
        sessionId,
        allowedTools: allowed,
        deniedTools: denied,
        historyMessages: history.length,
        systemPromptChars: ctx.systemPrompt.length,
        info: { ...(ctx.info ?? {}), ...(focus ? { focusedTools: focus } : {}) },
      });

      const lastAssistant = [...history].reverse().find((m) => m.role === "assistant" && !m.toolCalls?.length);
      const conversation = {
        userMessage: userText,
        lastAssistantMessage: lastAssistant?.content,
        priorUserMessages: history.filter((m) => m.role === "user").map((m) => m.content),
      };
      const tools = this.registry.toLLMTools(actor).filter((t) => !focus || focus.includes(t.name));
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
        for (const call of toolCalls) {
          signal?.throwIfAborted();
          record({ type: "tool_call", iteration: iterations, callId: call.id, tool: call.name, arguments: call.arguments });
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
            record({ type: "tool_http", iteration: iterations, callId: call.id, tool: call.name, exchange });
          }
          if (result.ok) {
            record({
              type: "tool_result",
              iteration: iterations,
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
              iteration: iterations,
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

      turnMessages.push({ role: "assistant", content: reply });
      record({ type: "final_response", content: reply, totalDurationMs: Math.round(performance.now() - turnStarted) });
      const result = finish(false, reply);
      if (input.saveTurn) {
        input.saveTurn(result, turnMessages);
      } else {
        this.sessions.append(key, turnMessages);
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
