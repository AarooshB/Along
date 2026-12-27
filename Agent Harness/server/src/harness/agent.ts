import { createHash, randomUUID } from "node:crypto";
import { ToolRegistry, type ToolAuthorization } from "./toolRegistry";
import { guardReply, type ReplyGuardResult } from "./replyGuard";
import { checkCitations, sameUrl, sourcesFromOutput, urlsIn } from "./citationGuard";
import { InMemorySessionStore, type ProcessedMessageStore, type SessionStore } from "./sessionStore";
import { isSimpleAcknowledgement, rankTools, requestedWrite } from "./toolSelection";
import { budgetContext, payloadBytes, shapeHistory } from "./contextBudget";
import { operationDigest } from "./executionLedger";
import { parseToolApprovalCommand, resolveToolApproval } from "./approvalCommands";
import { renderToolOutcome, summarizeToolResult, turnStatus } from "./outcomes";
import { redactTrace } from "./traceRedaction";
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
  TurnUsage,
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
  userText: string;
  /** The tools actually offered to the model this turn (after focus and dynamic selection). */
  offeredTools?: string[];
}) => Promise<TurnContext> | TurnContext;

/** A tool call the harness runs in code before the first model call. */
/** User messages that count as "the user said it" for grounding guards. */
const GROUNDING_TURNS = 20;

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
  preRoute?: (input: { actor: HarnessActor; text: string; offeredTools: string[] }) => RoutedCall[] | undefined | Promise<RoutedCall[] | undefined>;
  /** Stop calling tools after this many consecutive rounds in which every call failed. Default 2. */
  maxFailedRounds?: number;
  /** Check URLs and [n] citations in replies that used web content. Default true. */
  citationGuard?: boolean;
  /** Project bulky user input for chat only. Tools and stored history retain the original. */
  projectUserMessage?: (text: string) => string;
  /** Serialized prompt budget, including tool schemas and active results. */
  promptBudgetBytes?: number;
  maxOutputTokens?: number;
  dynamicToolSelection?: boolean;
  redactTraces?: boolean;
  maxToolCost?: number;
  selectionHints?: (actor: HarnessActor) => string | undefined;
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
  /** Core tools that fit this message, from the understanding step. Narrows what is offered, never widens it. */
  coreTools?: string[];
  selectReply?: (reply: string, results: ToolResultSummary[]) => ReplyGuardResult;
  /** Rewrite or drop (undefined) earlier messages in the model's view of history. Stored history is unchanged. */
  viewHistory?: (message: ChatMessage) => ChatMessage | undefined;
  /** Persist the complete exchange in the caller's transaction. */
  saveTurn?: (result: AgentTurnResult, messages: ChatMessage[]) => void;
}

/** A sentence that reports doing something (receipts already say that, verified). */
const SUCCESS_WORDS = /\b(?:created|saved|made|drafted|done|generated|added|exported|built|prepared|wrote|sent|attached|here(?:['’]s| is) (?:the|your))\b/i;
/** The request also asks for information back ("…then tell me what's outstanding"). */
const ASKS_FOR_INFO = /\b(?:tell me|let me know|what(?:['’]s| is| are)?|how (?:much|many)|which|who|show me)\b|\?\s*$/i;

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
  private readonly maxOutputTokens: number | undefined;
  private readonly dynamicToolSelection: boolean;
  private readonly redactTraces: boolean;
  private readonly maxToolCost: number;
  private readonly selectionHints: AgentHarnessOptions["selectionHints"];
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
    this.maxOutputTokens = opts.maxOutputTokens;
    this.dynamicToolSelection = opts.dynamicToolSelection ?? true;
    this.redactTraces = opts.redactTraces ?? false;
    this.maxToolCost = opts.maxToolCost ?? 16;
    this.selectionHints = opts.selectionHints;
    this.buildContext = opts.buildContext;
    this.clock = opts.clock ?? (() => new Date());
    this.onTrace = opts.onTrace;
  }

  private readonly activeMessages = new Map<string, { digest: string; result: Promise<AgentTurnResult> }>();

  async handleMessage(input: HandleMessageInput): Promise<AgentTurnResult> {
    if (!input.messageId) return this.runMessage(input);
    const { actor, messageId, sessionId } = input;
    const key = JSON.stringify([actor.companyId, actor.userId, sessionId, messageId]);
    const digest = operationDigest(input.text);
    const active = this.activeMessages.get(key);
    if (active) {
      if (active.digest !== digest) throw new Error("That message ID already identifies another request.");
      return { ...await active.result, replayed: true };
    }
    const result = this.runMessage(input, digest);
    this.activeMessages.set(key, { digest, result });
    try { return await result; } finally { this.activeMessages.delete(key); }
  }

  private async runMessage(input: HandleMessageInput, requestDigest?: string): Promise<AgentTurnResult> {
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
      const raw = { seq: trace.length + 1, correlationId: turnId, timestamp: new Date().toISOString(), ...data } as TraceEvent;
      const event = this.redactTraces ? redactTrace(raw) : raw;
      trace.push(event);
      this.onTrace?.(sessionId, event);
    };

    if (messageId && this.sessions.getProcessed) {
      const previous = this.sessions.getProcessed(key, messageId);
      if (previous) {
        if (previous.requestDigest && previous.requestDigest !== requestDigest) throw new Error("That message ID already identifies another request.");
        return {
          ...previous,
          replayed: true,
          trace: [
            ...previous.trace,
            { seq: previous.trace.length + 1, correlationId: previous.turnId, timestamp: new Date().toISOString(), type: "turn_replayed",
              messageId: this.redactTraces ? "[redacted]" : messageId },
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
      ...(requestDigest ? { requestDigest } : {}),
      actor,
      reply: finalReply,
      iterations,
      trace,
      toolResults,
      durationMs: Math.round(performance.now() - turnStarted),
      failed,
      status: turnStatus(toolResults, failed),
      usage: turnUsage(trace),
    });

    record({ type: "user_message", content: userText });

    try {
      signal?.throwIfAborted();
      const command = parseToolApprovalCommand(userText);
      if (command && !sessionId.startsWith("imessage:")) {
        const resolution = await resolveToolApproval(this.registry, command, { actor, now, sessionId, source: "direct", turnId, signal });
        if (resolution.toolResult) toolResults.push(summarizeToolResult("approval", resolution.toolResult));
        const result = finish(false, resolution.reply);
        record({ type: "final_response", content: resolution.reply, status: result.status, totalDurationMs: result.durationMs });
        const messages: ChatMessage[] = [{ role: "user", content: `${command.action} a pending action` }, { role: "assistant", content: resolution.reply }];
        if (input.saveTurn) input.saveTurn(result, messages);
        else {
          this.sessions.append(key, messages);
          if (messageId) this.sessions.putProcessed?.(key, messageId, result);
        }
        return result;
      }
      const { allowed, denied } = this.registry.partition(actor, sessionId);
      const focus = this.focusTools?.({ actor, text: userText, allowedTools: allowed })?.filter((t) => allowed.includes(t));
      const history = this.sessions.get(key);
      // Dynamic tool selection: optional tools (web, calculator, dates) are offered only when the
      // message calls for them, or when the previous turn used them (follow-up questions).
      const recentTools = lastTurnTools(history);
      // When app routing has focused the turn (a pasted staff thread, a task text), optional tools stay out.
      const eligible = allowed.filter((t) => {
        const offer = this.registry.get(t)?.offer;
        if (!this.registry.isAvailable(t) || (focus && (!focus.includes(t) || offer))) return false;
        if (offer) return offer({ text: userText, recentTools });
        return !input.coreTools || focus !== undefined || !!this.registry.get(t)?.metadata.business || input.coreTools.includes(t);
      });
      // Data-aware selection: business read tools whose company data mentions the request's terms.
      const probeHits = this.dynamicToolSelection && !focus && !isSimpleAcknowledgement(userText)
        ? await this.registry.probe(eligible.filter((t) => !this.registry.get(t)?.mutating), userText, actor)
        : undefined;
      const selection = rankTools(this.registry, eligible, {
        text: userText, recentTools, companyHints: this.selectionHints?.(actor) ?? actor.companyId.replace(/[-_]/g, " "), probeHits,
        priorUserTexts: history.filter((m) => m.role === "user").map((m) => m.content),
      }, this.dynamicToolSelection, Boolean(focus));
      let offered = selection.offered;
      let fallbackUsed = false;
      const widen = (preferred?: string) => {
        if (fallbackUsed || !selection.fallback.length) return false;
        const names = preferred ? [preferred, ...selection.fallback.filter((t) => t !== preferred)] : selection.fallback;
        offered = [...names.slice(0, 2), ...offered.slice(0, 5)];
        fallbackUsed = true;
        record({ type: "loop_guard", reason: "tool selection expanded once" });
        return true;
      };
      const ctx =
        typeof this.buildContext === "string"
          ? { systemPrompt: this.buildContext }
          : await this.buildContext({ actor, sessionId, now, allowedTools: allowed, deniedTools: denied, offeredTools: offered, userText });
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
          ...(probeHits?.size ? { probedTools: [...probeHits] } : {}),
        },
      });

      const lastAssistant = [...history].reverse().find((m) => m.role === "assistant" && !m.toolCalls?.length);
      const conversation = {
        userMessage: userText,
        lastAssistantMessage: lastAssistant?.content,
        // Grounding checks ("did the user say this?") look at recent messages only, as before history grew.
        priorUserMessages: history.filter((m) => m.role === "user").map((m) => m.content).slice(-GROUNDING_TURNS),
      };
      const project = (message: ChatMessage): ChatMessage =>
        message.role === "user" && this.projectUserMessage
          ? { ...message, content: this.projectUserMessage(message.content) }
          : message;
      const modelHistory = history.map(project)
        .flatMap((message) => { const seen = input.viewHistory ? input.viewHistory(message) : message; return seen ? [seen] : []; });
      const shaped = shapeHistory(modelHistory);
      const modelUser = project(turnMessages[0]);
      const system: ChatMessage = { role: "system", content: ctx.systemPrompt };
      const buildRequest = (final = false): LLMRequest => ({
        ...budgetContext({
          system, user: modelUser, history: shaped.recent, earlier: shaped.earlier, current: turnMessages.slice(1),
          tools: final ? [] : this.registry.toLLMTools(actor, offered),
          bytes: this.promptBudgetBytes,
          final: final ? { role: "system", content: FINAL_ANSWER_NUDGE } : undefined,
        }),
        signal,
        maxOutputTokens: this.maxOutputTokens,
      });

      // ── Tool execution with loop guards ──
      const seenCalls = new Set<string>();
      const callCounts = new Map<string, number>();
      let tainted = false;
      let privateInput = false;
      let remainingToolCost = this.maxToolCost;
      let failedRounds = 0;
      let writeNudged = false;
      const refuse = (call: ToolCall, iteration: number, tool: string, reason: string, message: string) => {
        record({ type: "loop_guard", reason, tool });
        record({ type: "tool_error", iteration, callId: call.id, tool, errorType: "call_limit", message, input: call.arguments, durationMs: 0 });
        toolResults.push({ callId: call.id, tool, ok: false, input: call.arguments, errorType: "call_limit", error: message });
        turnMessages.push({ role: "tool", content: JSON.stringify({ error: "call_limit", message }), toolName: call.name, toolCallId: call.id });
        return false;
      };
      /** Runs one call; returns true when it produced a usable result. */
      const runCall = async (call: ToolCall, iteration: number, visible = offered): Promise<boolean> => {
        signal?.throwIfAborted();
        const name = this.registry.resolveName(call.name) ?? call.name;
        const def = this.registry.get(name);
        // Optional (dynamically offered) and business tools run only on turns where they were offered.
        // Core company tools stay callable: ranking only trims the prompt, and execution still checks roles.
        if ((def?.offer || def?.metadata.business) && !visible.includes(name) && this.registry.isAllowed(name, actor, sessionId)) {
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
        if (remainingToolCost < (def?.metadata.cost ?? 1)) {
          return refuse(call, iteration, name, "execution budget reached", "Use the available results and explain unfinished steps.");
        }
        if (def?.maxCallsPerTurn !== undefined && count >= def.maxCallsPerTurn) {
          record({ type: "tool_call", iteration, callId: call.id, tool: name, arguments: call.arguments });
          return refuse(call, iteration, name, "per-turn limit",
            `Limit of ${def.maxCallsPerTurn} ${name} call(s) per request reached. Answer with the results you have.`);
        }
        if (tainted && def?.mutating && !this.registry.canFollowUntrusted(name, actor, userText)) {
          record({ type: "tool_call", iteration, callId: call.id, tool: name, arguments: call.arguments });
          return refuse(call, iteration, name, "action after web content",
            "Not done yet: no changes are made in the same message as a web lookup. Answer the question, " +
              "then ask the user if they want it done (for example: \"Want me to add that task?\").");
        }
        if (privateInput && (def?.metadata.source === "web" || def?.metadata.source === "browser")) {
          return refuse(call, iteration, name, "public request after private content", "Public lookups must happen before reading private sources.");
        }
        // Exfiltration guard: a web tool may only open a URL the user sent (this or recent messages)
        // or one this turn's search/research returned, never one the model or a page made up
        // (e.g. https://attacker.example/?d=<company data>).
        const url = def?.metadata.source === "web" || def?.metadata.source === "browser" ? urlArgument(call.arguments) : undefined;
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
        remainingToolCost -= def?.metadata.cost ?? 1;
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
          signal,
          untrustedData: tainted,
          trustedCalculationValues: toolResults.flatMap((r) =>
            r.ok ? this.registry.get(r.tool)?.calculationValues?.(r.output) ?? [] : []),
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
            status: result.status, verification: result.verification, attempts: result.attempts, permission: result.permission,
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
            status: result.status, verification: result.verification, attempts: result.attempts, permission: result.permission,
          });
        }
        toolResults.push(summarizeToolResult(call.id, result));
        turnMessages.push({ role: "tool", content: result.modelContent, toolName: call.name, toolCallId: call.id });
        if (result.ok) {
          // A successful change makes earlier reads stale: allow them again.
          if (def?.mutating) seenCalls.clear();
          else seenCalls.add(signature);
          if (def?.metadata.source) {
            tainted = true;
            if (def.metadata.source !== "web" && def.metadata.source !== "browser") privateInput = true;
          }
        }
        return result.ok;
      };

      const routed = (focus ? undefined : await this.preRoute?.({ actor, text: userText, offeredTools: offered }))
        ?.map((c) => ({ ...c, name: this.registry.resolveName(c.name) ?? c.name }))
        .filter((c) => offered.includes(c.name));
      if (routed?.length) {
        record({ type: "pre_route", tools: routed.map((c) => c.name) });
        const calls = routed.map((c, i) => ({ id: `route_${i + 1}`, name: c.name, arguments: c.arguments }));
        turnMessages.push({ role: "assistant", content: "", toolCalls: calls });
        for (const call of calls) await runCall(call, 0);
      }

      let bonusRounds = 0;
      /** One reminder per turn, naming the business write the user asked for that has not been attempted. */
      const remindWrite = (round: number): boolean => {
        const pending = !writeNudged && toolResults.some((r) => r.ok)
          ? pendingRequestedWrite(this.registry, offered, toolResults, userText) : undefined;
        if (!pending) return false;
        writeNudged = true;
        if (round >= this.maxIterations) bonusRounds = 1;
        record({ type: "loop_guard", reason: "requested write not attempted; reminding once", tool: pending });
        turnMessages.push({ role: "system", content: `The user asked for ${pending.replaceAll("_", " ")}. Call ${pending} now using the results above. Do not answer in text first.` });
        return true;
      };
      for (let round = 1; round <= this.maxIterations + bonusRounds; round++) {
        iterations++;
        const request = buildRequest();
        record({
          type: "llm_request",
          iteration: iterations,
          messageCount: request.messages.length,
          tools: (request.tools ?? []).map((t) => t.name),
          ...(Number.isFinite(this.promptBudgetBytes) ? { promptBytes: payloadBytes([request.messages, request.tools]) } : {}),
        });
        const started = performance.now();
        const response = await this.chatWithRetry(request, iterations, record);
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
          if (round < this.maxIterations && /\b(no access|can(?:not|'t) access|no tools? available)\b/i.test(response.content) && widen()) continue;
          // The 4B model often gathers sources and then stops (empty reply, or the content as chat text)
          // without the write the user asked for. Remind it once, naming the tool; code still validates,
          // authorizes and verifies whatever it calls next.
          if (remindWrite(round)) {
            // Keep any text the model wrote ahead of the reminder so the next call sees the conversation in order.
            if (response.content.trim()) turnMessages.splice(-1, 0, { role: "assistant", content: response.content });
            continue;
          }
          reply = response.content.trim() || "Sorry, I lost track of that one. Can you say it another way?";
          break;
        }

        turnMessages.push({ role: "assistant", content: response.content, toolCalls });

        // Run requested tools sequentially (order can matter, e.g. create then list).
        const outcomes: boolean[] = [];
        const visible = (request.tools ?? []).map((tool) => tool.name);
        for (const call of toolCalls) outcomes.push(await runCall(call, iterations, visible));
        const missed = toolCalls.find((call) => !offered.includes(call.name) && selection.fallback.includes(call.name));
        if (missed && round < this.maxIterations && widen(missed.name)) continue;
        failedRounds = outcomes.every((ok) => !ok) ? failedRounds + 1 : 0;
        // Out of rounds while still reading: give the requested write its one reminder before the forced answer.
        if (round === this.maxIterations + bonusRounds) remindWrite(round);
        if (failedRounds >= this.maxFailedRounds) {
          record({ type: "loop_guard", reason: `${failedRounds} rounds in a row where every tool call failed; answering now` });
          break;
        }
      }

      if (reply === undefined) {
        record({ type: "max_iterations_reached", iterations: this.maxIterations });
        iterations++;
        const request = buildRequest(true);
        record({ type: "llm_request", iteration: iterations, messageCount: request.messages.length, tools: [],
          ...(Number.isFinite(this.promptBudgetBytes) ? { promptBytes: payloadBytes([request.messages, []]) } : {}) });
        const started = performance.now();
        const response = await this.chatWithRetry(request, iterations, record);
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
        // A loop-guard refusal (call_limit) never ran: it has no receipt, and its text is written for the model.
        const business = toolResults.filter((result, i) => {
          const def = this.registry.get(result.tool);
          return def?.metadata.business && def.mutating && result.errorType !== "call_limit" &&
            (result.ok || result.status === "uncertain" || result.status === "awaiting_approval" ||
              !toolResults.slice(i + 1).some((later) => later.tool === result.tool && later.ok));
        });
        const failedReads = toolResults.filter((r, i) => !r.ok && r.errorType !== "call_limit" && !this.registry.get(r.tool)?.mutating &&
          !toolResults.slice(i + 1).some((later) => later.tool === r.tool && later.ok));
        // The model rejected its own malformed write and asked the user for what's missing
        // ("I need the parent's email address…?"): that question is the answer, not the validation text.
        const askedForDetails = business.length > 0 && business.every((r) => !r.ok && r.errorType === "validation_error") &&
          /\?\s*$/.test(reply.trim()) && !SUCCESS_WORDS.test(reply);
        // "make the sheet, then tell me what's outstanding": keep the model's answer after the verified receipts.
        const answer = business.length && business.every((r) => r.ok && r.status !== "uncertain") && ASKS_FOR_INFO.test(userText)
          ? reply.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim() && !SUCCESS_WORDS.test(s) && !/\b(?:can(?:no|['’])?t|unable|let me know|want me to|would you like|anything else)\b/i.test(s)).join(" ")
          : "";
        const selected = askedForDetails
          ? { reply, reason: "model asked for missing details" }
          : business.length
            ? { reply: [...new Set([...business, ...failedReads].map(renderToolOutcome)), ...(answer ? [answer] : [])].join("\n"), reason: "rendered business operation receipts" }
            : input.selectReply?.(reply, toolResults);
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
      record({ type: "final_response", content: reply, status: turnStatus(toolResults), totalDurationMs: Math.round(performance.now() - turnStarted) });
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
      const done = toolResults.filter((r) => this.registry.get(r.tool)?.mutating && (r.ok || r.status !== "failed")).map(renderToolOutcome);
      return finish(
        true,
        `The request could not finish: ${this.redactTraces ? "an execution step failed." : message}` +
          (done.length ? `\n${[...new Set(done)].join("\n")}` : ""),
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
      if (m.role !== "tool") return m;
      const definition = this.registry.get(m.toolName);
      if (definition?.metadata.source && !definition.untrustedOutput) {
        return { ...m, content: JSON.stringify({ note: "Retrieved content omitted. Retrieve it again when needed." }) };
      }
      if (!definition?.untrustedOutput) return m;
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
        // A tool call Ollama can't parse keeps failing the same way (live 2026-12-13: "how many weeks until
        // june 1" ended the turn). Last resort: one plain-text answer with no tools, over the same context.
        if (retryable && attempt >= this.llmRetries && req.tools?.length && /could not parse/i.test(String((err as Error)?.message))) {
          record({ type: "llm_retry", iteration, attempt: attempt + 1, message: "Tool call unparseable; answering without tools." });
          return await this.llm.chat({ ...req, tools: [] });
        }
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

/** Sums model calls, tokens, prompt size and tool counts from one turn's trace. */
export function turnUsage(trace: TraceEvent[]): TurnUsage {
  const usage: TurnUsage = { modelCalls: 0, promptTokens: 0, outputTokens: 0, maxPromptBytes: 0, toolsOfferedPerCall: 0, modelMs: 0, toolCalls: 0 };
  let offered = 0;
  for (const event of trace) {
    if (event.type === "llm_request") {
      usage.modelCalls += 1;
      offered += event.tools.length;
      if (typeof event.promptBytes === "number") usage.maxPromptBytes = Math.max(usage.maxPromptBytes, event.promptBytes);
    } else if (event.type === "llm_response") {
      const meta = event.meta ?? {};
      usage.promptTokens += typeof meta.promptTokens === "number" ? meta.promptTokens : 0;
      usage.outputTokens += typeof meta.outputTokens === "number" ? meta.outputTokens : 0;
      usage.modelMs += event.durationMs;
    } else if (event.type === "tool_call") usage.toolCalls += 1;
  }
  usage.toolsOfferedPerCall = usage.modelCalls ? Math.round((offered / usage.modelCalls) * 10) / 10 : 0;
  return usage;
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
  return operationDigest(value ?? {});
}

/** An offered business write the user explicitly requested that this turn has not attempted. */
function pendingRequestedWrite(registry: ToolRegistry, offered: string[], results: ToolResultSummary[], text: string): string | undefined {
  const attempted = new Set(results.map((r) => r.tool));
  return offered.find((name) => {
    const tool = registry.get(name);
    return tool?.metadata.business && tool.mutating && !attempted.has(name) && requestedWrite(text, tool.intent);
  });
}
