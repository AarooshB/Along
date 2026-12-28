/**
 * iMessage channel: inbound text → trusted identity → staff-text capture and/or agent turn → reply.
 *
 * The Photon Interaction Engine (or the playground simulator) posts every inbound text here.
 * Routing is deterministic code, not model judgement:
 *
 *   sender phone ──► IdentityService.resolvePhone ──► unknown? DM: polite refusal · group: silent
 *        │
 *        ├─ staff text with scheduling content (availability, time off, swaps, preferences)
 *        │     → stored per company (StaffTextStore) for the manager's next schedule run
 *        │     → DM: deterministic acknowledgement of what was understood (no LLM)
 *        │     → group: silent unless the bot is addressed ("Along, ...")
 *        │
 *        ├─ group text that reports a problem or says a task is done ("the dishwasher is leaking",
 *        │     "fixed the dishwasher") → the agent, even unaddressed, so tasks stay up to date
 *        │
 *        └─ anything else (tickets, questions, manager requests) → the normal agent loop,
 *              same tools, permissions and guards as the playground chat.
 *
 * Every text from a known sender and every reply is saved to the transcript (long-term memory),
 * so the next turn — and the next day — sees the conversation (see docs/memory.md).
 *
 * Managers texting in a DM always reach the agent: their messages are instructions
 * ("make next week's schedule from the staff texts", "Sam can't work Saturday"), not availability.
 */
import { z } from "zod";
import type { Actor, CompanyProfileService, EmployeeDirectory, IdentityService, ServiceContext } from "../contracts";
import type { AgentHarness } from "../harness/agent";
import type { AgentTurnResult } from "../harness/types";
import { type Attachment, turnAttachments } from "../business/attachments";
import { type Outbound, turnRelays } from "./relays";
import { type DueMessage, type Reminders } from "../reminders/service";
import type { SendReport } from "./outbox";
import { contextOf, firstName, renderRelay, type PeopleMessenger } from "./messenger";
import type { PendingRelay } from "./pendingRelays";
import { isSimpleAcknowledgement } from "../harness/toolSelection";
import { parseToolApprovalCommand, resolveToolApproval } from "../harness/approvalCommands";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { DB } from "../local/db";
import { Actions, type ActionContext } from "../understanding/actions";
import { asksThroughAssistant, saidIn } from "../understanding/grounding";
import { toolsForTopic } from "../understanding/topics";
import type { Act, Interpreter, Topic } from "../understanding/types";
import { dateInTimezone } from "../util/dates";
import { levelOf } from "../access/levels";
import { classifyStaffText, describeForSender, type StaffTextReading } from "./classifyStaffText";
import { maskPhone, normalizePhone } from "./phone";
import type { StaffTextStore } from "./staffTexts";
import type { LongTermMemory } from "../memory";
import { isCorrection } from "../memory/extract";
import { STAFF_TEXT_LOOKBACK_DAYS } from "../tools/scheduleFromStaffTextsTool";

export const imessageInboundSchema = z.strictObject({
  /** Provider conversation (Photon space) id. One agent session per conversation and sender. */
  conversationId: z.string().trim().min(1).max(200),
  /** Provider message id: redelivery of the same id is answered from the stored result. */
  messageId: z.string().trim().min(1).max(200),
  /** Sender handle (E.164 phone). The ONLY input that decides identity and company. */
  sender: z.string().trim().min(3).max(64),
  text: z.string().trim().min(1).max(4000),
  sentAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)), "sentAt must be an ISO timestamp").optional(),
  chatType: z.enum(["dm", "group"]).default("dm"),
  /** Which app the text came through. Same people, rules and tools on each. */
  channel: z.enum(["imessage", "whatsapp"]).default("imessage"),
});

export type ImessageInbound = z.input<typeof imessageInboundSchema>;

export type ImessageRoute =
  | "unknown_sender"
  | "staff_text_ack"
  | "understood"
  | "agent"
  | "group_observed";

export interface ImessageOutcome {
  /** Text to send back into the same conversation, or null to stay silent. */
  reply: string | null;
  route: ImessageRoute;
  sender: { known: false; handle: string } | { known: true; handle: string; actor: Actor };
  staffText?: {
    recorded: boolean;
    duplicate: boolean;
    constraints: { status: string; description: string; reason?: string }[];
    questions: string[];
  };
  /** Present when the agent loop ran (trace for the playground inspector). */
  turn?: AgentTurnResult;
  /** Files the turn created, for the channel to send after the reply. Present whenever `turn` is. */
  attachments?: Attachment[];
  /** Messages the turn relays to other people, for the channel to send into their threads. */
  outbound?: Outbound[];
}

export interface ImessageGatewayOptions {
  identities: IdentityService;
  employees: EmployeeDirectory;
  companyProfile: CompanyProfileService;
  harness: AgentHarness;
  staffTexts: StaffTextStore;
  /** Long-term memory: transcript of every conversation + consolidated facts. Optional. */
  memory?: LongTermMemory;
  /** Messages and questions between people. */
  messenger: PeopleMessenger;
  /** Timed reminders. Absent on a channel that can only reply. */
  reminders?: Reminders;
  registry: ToolRegistry;
  db: DB;
  /** Reads each direct text before anything acts on it. Without it (or when it fails) keyword routing decides. */
  interpreter?: Interpreter;
  clock: () => Date;
  /** Word that addresses the assistant in a group chat ("Along, who's on Friday?"). */
  wakeWord?: string;
  defaultTimezone?: string;
  log?: (line: string) => void;
}

export const UNKNOWN_SENDER_REPLY =
  "Hi! This number isn't linked to a team account yet, so I can't help from here. Ask your manager to add your number.";

/** Shown instead of internal errors when a turn can't finish. */
const TROUBLE_REPLY = "Sorry, I couldn't get that done just now. Give me a minute and send it again.";
const QUESTION = /^\W*(?:what|when|who|which|where|how|am|is|are|do|does|did)\b/i;
const GREETING = /^\s*(?:h(?:i|ey)|hello|hiya|yo|sup|good (?:morning|evening))/i;
const first = (actor: Pick<Actor, "displayName">) => firstName(actor.displayName);

/** Problem reports or task requests mixed into an availability text still go to the agent. */
const TASK_HINT =
  /\b(broken|broke|leak\w*|fix|repair|ticket|task|remind\w*|clean\w*|restock|order|out of|ran out|spill\w*|not working|stopped working)\b/i;

/** "ask the manager …", "tell Maya …": a request to pass a message on goes to the agent, not just capture. */
const RELAY_HINT = /\b(?:tell|ask|let|remind|text|message|forward)\s+(?:the\s+)?[a-z]{2,}/i;

/** In a group chat, these go to the assistant even when it isn't addressed: a problem report or a finished task. */
const GROUP_TASK_HINT =
  /\b(broken|broke|leak(?:s|ing|y)?|jammed|not working|stopped working|ran out of|run out of|we(?:'re| are) out of|spill(?:ed)?|fixed|repaired|restocked|took care of|(?:is|are) done|all done|finished (?:the|cleaning|restocking|fixing)|task|ticket|remind (?:me|us|everyone))\b/i;

export class ImessageGateway {
  private readonly wake: RegExp;
  private readonly actions: Actions;

  constructor(private readonly opts: ImessageGatewayOptions) {
    const word = (opts.wakeWord ?? "along").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.wake = new RegExp(`^\\s*(?:hey\\s+|hi\\s+|ok\\s+)?@?${word}\\b[\\s,:;!.-]*`, "i");
    this.actions = new Actions({
      messenger: opts.messenger, registry: opts.registry, staffTexts: opts.staffTexts, employees: (actor) => opts.employees.listEmployees(contextOf(actor)),
    });
  }

  async handle(raw: ImessageInbound): Promise<ImessageOutcome> {
    const msg = imessageInboundSchema.parse(raw);
    const handle = normalizePhone(msg.sender) ?? msg.sender;
    const actor = this.opts.identities.resolvePhone ? await this.opts.identities.resolvePhone(handle) : null;
    if (!actor) {
      this.log(`imessage ${msg.chatType} from unknown ${maskPhone(handle)}: ${msg.chatType === "dm" ? "refused" : "ignored"}`);
      return {
        reply: msg.chatType === "dm" ? UNKNOWN_SENDER_REPLY : null,
        route: "unknown_sender",
        sender: { known: false, handle },
      };
    }
    const replayKey = JSON.stringify([actor.userId, msg.conversationId, msg.messageId, msg.text]);
    const earlier = this.replay(actor.companyId, replayKey);
    if (earlier) return earlier;

    const held = msg.chatType === "dm" && actor.employeeId ? this.opts.messenger.collect(actor) : [];
    // What is delivered with this reply is part of the conversation: without it the assistant would say
    // "yes, we're open" right above "we're closed Monday".
    if (held.length) {
      const bosses = (await this.opts.messenger.managers(actor.companyId)).map((m) => first(m));
      const from = [...new Set(held.filter((r) => r.kind === "said" && bosses.includes(r.fromName)).map((r) => r.fromName))];
      const newer = from.map((name) => `\n(${name} is a manager, so this is newer than the stored company details.)`).join("") + "\n(They have seen this, so I don't need to repeat it.)";
      this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId: `imessage:${msg.conversationId}` },
        [{ role: "user", content: "(My waiting messages were shown to me.)" }, { role: "assistant", content: held.map(renderRelay).join("\n") + newer }]);
    }
    let outcome: ImessageOutcome;
    try {
      outcome = await this.route(msg, handle, actor, held);
    } catch (err) {
      // Messages from other people were already taken out of the queue: they must still arrive.
      if (!held.length) throw err;
      this.log(`imessage turn failed: ${err instanceof Error ? err.name : "error"}`);
      outcome = { reply: TROUBLE_REPLY, route: "agent", sender: { known: true, handle, actor } };
    }
    if (outcome.turn?.failed) outcome.reply = TROUBLE_REPLY;
    if (held.length) {
      this.opts.messenger.shown(actor, held);
      // Their own text is answered first, then what others sent. Whatever is being delivered is said only once.
      const delivered = held.map(renderRelay);
      const own = (outcome.reply ?? "").split("\n").filter((line) => !delivered.includes(line.trim())).join("\n").trim();
      outcome.reply = [own, delivered.join("\n")].filter(Boolean).join("\n\n");
    }
    if (msg.channel === "whatsapp" && !outcome.turn?.failed) {
      for (const [i, o] of (outcome.outbound ?? []).entries()) await this.noteSent(o.toPhone, o.text, `${msg.messageId}:${i}`);
    }
    // A failed turn is not kept, so sending the text again can still work.
    if (!outcome.turn?.failed) this.remember(actor.companyId, replayKey, outcome);
    if (this.opts.memory) {
      try {
        this.opts.memory.recordExchange({
          actor,
          channel: msg.channel,
          conversationId: msg.conversationId,
          chatType: msg.chatType,
          messageId: msg.messageId,
          text: msg.text,
          sentAt: msg.sentAt ? new Date(msg.sentAt).toISOString() : this.opts.clock().toISOString(),
          reply: outcome.reply,
        });
      } catch (err) {
        this.log(`memory: could not save the exchange: ${String(err)}`);
      }
    }
    return outcome;
  }

  /** Messages the channel should send now without being texted first. */
  async outbox(): Promise<DueMessage[]> {
    return this.opts.reminders ? this.opts.reminders.due() : [];
  }

  async outboxResult(id: number, result: SendReport): Promise<void> {
    const item = this.opts.reminders?.settle(id, result);
    if (!item || item.status !== "sent") return;
    const phone = item.employeeId ? this.opts.identities.phoneFor?.(item.companyId, { employeeId: item.employeeId }) : undefined;
    if (phone) await this.noteSent(phone, item.text, `outbox:${item.id}`);
  }

  /**
   * A message sent into someone's own chat is part of that conversation, so "what was that about?" or "done"
   * makes sense afterwards. WhatsApp chats are named by the person's number, so the chat is known in advance.
   */
  private async noteSent(phone: string, text: string, id: string): Promise<void> {
    const to = await this.opts.identities.resolvePhone?.(phone);
    if (!to) return;
    const conversationId = `whatsapp:${phone}`;
    this.opts.harness.sessions.append({ companyId: to.companyId, userId: to.userId, sessionId: `imessage:${conversationId}` },
      [{ role: "user", content: "(A message was sent to me.)" }, { role: "assistant", content: text }]);
    try {
      this.opts.memory?.recordSent({ actor: to, channel: "whatsapp", conversationId, messageId: `sent:${id}:${phone}`, text });
    } catch (err) {
      this.log(`memory: could not save a sent message: ${String(err)}`);
    }
  }

  private replay(companyId: string, key: string): ImessageOutcome | undefined {
    const row = this.opts.db.prepare(`SELECT outcome_json FROM channel_outcomes WHERE company_id = ? AND message_key = ?`)
      .get(companyId, key) as { outcome_json: string } | undefined;
    if (!row) return undefined;
    const outcome = JSON.parse(row.outcome_json) as ImessageOutcome;
    return outcome.staffText ? { ...outcome, staffText: { ...outcome.staffText, duplicate: true } } : outcome;
  }

  private remember(companyId: string, key: string, outcome: ImessageOutcome): void {
    const now = this.opts.clock();
    this.opts.db.prepare(`DELETE FROM channel_outcomes WHERE created_at < ?`).run(new Date(now.getTime() - 7 * 86_400_000).toISOString());
    // The trace is for the live playground view only; a redelivery needs the reply, files and relays.
    const { turn: _turn, ...kept } = outcome;
    this.opts.db.prepare(`INSERT OR IGNORE INTO channel_outcomes (company_id, message_key, outcome_json, created_at) VALUES (?, ?, ?, ?)`)
      .run(companyId, key, JSON.stringify(kept), now.toISOString());
  }

  private async route(msg: z.infer<typeof imessageInboundSchema>, handle: string, actor: Actor, held: PendingRelay[]): Promise<ImessageOutcome> {
    const sentAt = msg.sentAt ? new Date(msg.sentAt).toISOString() : this.opts.clock().toISOString();
    const sender = { known: true as const, handle, actor };

    const wakeWord = this.wake.test(msg.text);
    const addressed = msg.chatType === "dm" || wakeWord || GROUP_TASK_HINT.test(msg.text);
    const text = msg.chatType === "group" ? msg.text.replace(this.wake, "").trim() || msg.text : msg.text;
    const managerDm = actor.role === "manager" && msg.chatType === "dm";

    let topic: Topic | undefined;
    const command = parseToolApprovalCommand(msg.text);
    if (command && managerDm) {
      const decided = await this.approve(command, msg, actor);
      if (decided) return { reply: decided, route: "understood", sender };
    }
    if (this.opts.reminders && addressed) {
      const set = await this.opts.reminders.handle({ actor, text, messageId: msg.messageId, conversationId: msg.conversationId, chatType: msg.chatType });
      if (set) {
        this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId: `imessage:${msg.conversationId}` },
          [{ role: "user", content: msg.text }, { role: "assistant", content: set.reply }]);
        if (!set.rest) return { reply: set.reply, route: "understood", sender };
        const other = await this.route({ ...msg, text: set.rest }, handle, actor, held);
        // The reminder is set either way, so a failure in the rest must not read as "nothing happened".
        const reply = [set.reply, other.turn?.failed ? TROUBLE_REPLY : other.reply].filter(Boolean).join("\n\n");
        return { ...other, reply, ...(other.turn ? { turn: { ...other.turn, failed: false } } : {}) };
      }
    }
    if (msg.chatType === "dm" && this.opts.interpreter && (!command || managerDm)) {
      const understood = await this.understand(msg, actor, sender, sentAt, held);
      if ("outcome" in understood) return understood.outcome;
      topic = understood.topic;
    }

    let staffText: ImessageOutcome["staffText"];
    let reading: StaffTextReading | undefined;
    // Asking for a day off is a question for the manager. It only counts once they say yes.
    if (!managerDm && !asksThroughAssistant(text)) {
      const captured = await this.captureStaffText(actor, msg, text, sentAt, topic !== undefined);
      if (captured) ({ reading, staffText } = captured);
    }

    if (!addressed) {
      this.log(`imessage group text from ${actor.displayName}: ${staffText?.recorded ? "stored for scheduling" : "observed"}`);
      return { reply: null, route: "group_observed", sender, staffText };
    }

    if (reading && staffText?.recorded) {
      const ack = acknowledgement(actor, reading);
      if (!TASK_HINT.test(text) && !RELAY_HINT.test(text)) {
        // In a group, an availability text that isn't addressed to the assistant is saved quietly.
        if (msg.chatType === "group" && !wakeWord) return { reply: null, route: "group_observed", sender, staffText };
        return { reply: ack, route: "staff_text_ack", sender, staffText };
      }
      // "I can't do Saturday, and the dishwasher is leaking" / "ask the manager if I can take Friday off":
      // acknowledge the availability and let the agent handle the task or relay in the rest of the message.
      const turn = await this.agentTurn(actor, msg, text, topic);
      return { reply: `${ack}\n\n${turn.reply}`, route: "agent", sender, staffText, turn, attachments: turnAttachments(turn), outbound: turnRelays(turn) };
    }

    const turn = await this.agentTurn(actor, msg, text, topic);
    return { reply: turn.reply, route: "agent", sender, staffText, turn, attachments: turnAttachments(turn), outbound: turnRelays(turn) };
  }

  /**
   * "APPROVE" from a manager in their own chat. The store only releases actions proposed to this person in
   * this conversation. A bare "approve" that could also mean a coworker's question is asked about, not guessed.
   */
  private async approve(command: NonNullable<ReturnType<typeof parseToolApprovalCommand>>, msg: z.infer<typeof imessageInboundSchema>, actor: Actor): Promise<string | undefined> {
    const ctx = { actor, now: this.opts.clock(), sessionId: `imessage:${msg.conversationId}`, source: "direct" as const };
    const questions = this.opts.messenger.waitingFor(actor);
    if (!command.token && questions.length) {
      if (!this.opts.registry.pendingApprovals(ctx)) return undefined;
      return `Which one: the action I'm holding for you, or ${questions.map((r) => `${r.fromName}'s question`).join(" or ")}? ` +
        `For the action, reply ${command.action === "approve" ? "APPROVE" : "CANCEL"} with its code. For a question, say who, like "yes to ${questions[0].fromName}".`;
    }
    return (await resolveToolApproval(this.opts.registry, command, ctx)).reply;
  }

  /**
   * Understanding first: the model reads the text in context and fills in a form, then code checks it and
   * acts. Anything it doesn't cover goes to the agent with the tools that fit its topic.
   */
  private async understand(
    msg: z.infer<typeof imessageInboundSchema>, actor: Actor, sender: ImessageOutcome["sender"], sentAt: string, held: PendingRelay[],
  ): Promise<{ outcome: ImessageOutcome } | { topic?: Topic }> {
    const sessionId = `imessage:${msg.conversationId}`;
    const finish = (reply: string, extra: Partial<ImessageOutcome> = {}) => {
      // The agent's own history needs these turns too, or its next answer ignores what was just said.
      this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId },
        [{ role: "user", content: msg.text }, { role: "assistant", content: reply }]);
      return { outcome: { reply, route: "understood" as const, sender, ...extra } };
    };
    if (isSimpleAcknowledgement(msg.text)) {
      // "hi" or "thanks" needs no model. With something waiting, what is waiting is the reply.
      if (held.length) return finish(GREETING.test(msg.text) ? `Hey ${first(actor)}!` : "");
      return finish(/thank/i.test(msg.text) ? "Anytime!" : /bye/i.test(msg.text) ? "Talk soon!" : GREETING.test(msg.text) ? `Hey ${first(actor)}! What do you need?` : "👍");
    }

    const profile = await this.opts.companyProfile.getCompanyProfile(contextOf(actor)).catch(() => null);
    const timezone = profile?.timezone ?? this.opts.defaultTimezone ?? "UTC";
    const now = this.opts.clock();
    const recent = this.opts.memory?.transcript.list(actor.companyId, msg.conversationId, { limit: 8, viewer: actor }) ?? [];
    const fromSender = recent.filter((m) => m.senderKind === "person").map((m) => m.text);
    const base = { actor, now, sessionId, messageKey: `imessage:${msg.messageId}` };
    const roster = await this.opts.employees.listEmployees(contextOf(actor));
    const { messenger } = this.opts;
    const reading = await this.opts.interpreter!.interpret({
      text: msg.text,
      sender: { name: first(actor), level: levelOf(actor) },
      managers: (await messenger.managers(actor.companyId)).map((m) => first(m)),
      team: roster.map((e) => e.name),
      recent: recent.slice(-6).map((m) => ({ from: m.senderKind === "assistant" ? "Along" : m.senderName.split(" ")[0], text: m.text })),
      waitingForSender: messenger.waitingFor(actor).map((r) => ({ from: r.fromName, text: r.text })),
      askedBySender: messenger.askedBy(actor).slice(-3).map((r) => ({ to: r.toName, text: r.text, status: r.decision ?? "no answer yet" })),
      tasks: (await this.actions.openTasks(base)).slice(0, 12).map((t) => ({ id: t.id, title: t.title, assignee: t.assignee })),
    });
    if (!reading) return {};
    this.log(`imessage understood: ${reading.acts.map((a) => a.intent).join(" + ")} (${reading.topic})`);

    // "when do i work next week" is a question, never a statement about availability.
    // Managers' "Sam can't work Saturday" is an instruction for the schedule, which the agent handles.
    // A request repeated from the context, not from this text, is dropped when the text also says something else.
    const before = messenger.askedBy(actor);
    const repeated = (a: Act) => reading.acts.length > 1 && (a.intent === "ask_person" || a.intent === "pass_message") && !!a.text &&
      !saidIn(a.text, msg.text) && before.some((r) => saidIn(a.text, r.text));
    // "have jamie call the repair guy" is one task, not a task and a message with the same words.
    const alsoTask = (a: Act) => a.intent === "pass_message" && reading.acts.some((t) => t.intent === "create_task" && t.person === a.person && !!t.task && saidIn(t.task, a.text));
    const fresh = reading.acts.filter((a) => !repeated(a) && !alsoTask(a));
    const acts = (fresh.length ? fresh : reading.acts).map((a): Act => (a.intent === "availability" && (actor.role === "manager" || QUESTION.test(msg.text)) ? { ...a, intent: "other" } : a));

    const ctx: ActionContext = {
      ...base, text: msg.text, earlier: fromSender, today: dateInTimezone(now, timezone), only: reading.acts.length === 1, delivered: held.flatMap((r) => (r.requestId ? [r.requestId] : [])), topic: reading.topic,
      replies: recent.filter((m) => m.senderKind === "assistant").map((m) => m.text),
    };
    const replies: string[] = [];
    const outbound: Outbound[] = [];
    const forAgent: string[] = [];
    let agentTopic = reading.topic;
    let staffText: ImessageOutcome["staffText"];
    let absorbed = false;
    for (const [index, act] of acts.entries()) {
      // "can maya take it" was already turned into a question for the manager.
      if (absorbed && ["pass_message", "ask_person"].includes(act.intent)) continue;
      const part = act.text && saidIn(act.text, msg.text) ? act.text : "";
      if (act.intent === "availability") {
        const captured = await this.captureStaffText(actor, msg, acts.length > 1 && part ? part : msg.text, sentAt, false, true);
        if (captured) {
          staffText = captured.staffText;
          replies.push(acknowledgement(actor, captured.reading));
        } else forAgent.push(part);
        continue;
      }
      const result = await this.actions.run(act, ctx, index);
      if (!result.handled) { forAgent.push(part); agentTopic = result.topic ?? agentTopic; continue; }
      absorbed ||= !!result.absorbs;
      // "Nothing new" next to something new would contradict it.
      // Two readings of one request say the same thing: once is enough.
      const repeats = replies.some((r) => r.includes(result.reply));
      if (!repeats && (!held.length || !result.reply.startsWith("Nothing new"))) replies.push(result.reply);
      outbound.push(...(result.outbound ?? []));
    }
    if (!replies.length && forAgent.length) return { topic: agentTopic };
    const rest = [...new Set(forAgent.filter(Boolean))].join("\n");
    if (!rest) return finish(replies.join("\n\n"), { staffText, outbound });
    // The agent gets only the part that is still open, so it can't redo what is already done.
    const turn = await this.agentTurn(actor, msg, rest, agentTopic);
    const reply = [...replies, turn.failed ? TROUBLE_REPLY : turn.reply].join("\n\n");
    return { outcome: { reply, route: "agent", sender, staffText, turn: { ...turn, failed: false }, attachments: turnAttachments(turn), outbound: [...outbound, ...turnRelays(turn)] } };
  }

  private async agentTurn(actor: Actor, msg: z.infer<typeof imessageInboundSchema>, text: string, topic?: Topic) {
    return this.opts.harness.handleMessage({
      ...(topic ? { coreTools: toolsForTopic(topic) } : {}),
      sessionId: `imessage:${msg.conversationId}`,
      actor,
      text,
      messageId: `imessage:${msg.messageId}`,
    });
  }

  private async captureStaffText(actor: Actor, msg: z.infer<typeof imessageInboundSchema>, text: string, sentAt: string, understoodOtherwise = false, saidAvailability = false) {
    if (!actor.employeeId) return undefined;
    const ctx: ServiceContext = {
      companyId: actor.companyId,
      actor: { userId: actor.userId, role: actor.role, employeeId: actor.employeeId },
    };
    const roster = await this.opts.employees.listEmployees(ctx);
    const speaker = roster.find((e) => e.id === actor.employeeId);
    if (!speaker) return undefined;
    const profile = await this.opts.companyProfile.getCompanyProfile(ctx).catch(() => null);
    const timezone = profile?.timezone ?? this.opts.defaultTimezone ?? "UTC";
    const reading = await classifyStaffText({ text, sentAt, actor, speaker, roster, timezone, now: this.opts.clock() });
    // "Actually I can work Saturday after all" states nothing new, but it cancels an earlier text:
    // save it with the others so the schedule intake sees the late correction.
    const correction = !reading.schedulingRelated && isCorrection(text) && this.hasRecentStaffText(actor.companyId, speaker.id, sentAt);
    // Read as availability but not a pattern the rules know: kept word for word for the manager's next schedule.
    const unsure = saidAvailability && /\b(?:work|free|available|availability|mornings?|afternoons?|evenings?|nights?|weekends?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b/i.test(text);
    if (!reading.schedulingRelated && !correction && !unsure) return undefined;
    // The model read this as something else ("and what are our hours"): only a plain, complete statement overrides it.
    if (understoodOtherwise && !reading.constraints.some((c) => c.status === "apply")) return undefined;

    const { duplicate } = this.opts.staffTexts.record(actor.companyId, {
      channel: msg.channel,
      conversationId: msg.conversationId,
      messageId: msg.messageId,
      employeeId: speaker.id,
      speaker: speaker.name,
      text,
      sentAt,
      chatType: msg.chatType,
    });
    return {
      reading: correction ? { ...reading, correction: true } : reading,
      staffText: {
        recorded: true,
        duplicate,
        constraints: reading.constraints.map((c) => ({
          status: c.status,
          description: describeForSender(c, actor.employeeId),
          ...(c.reason ? { reason: c.reason } : {}),
        })),
        questions: reading.questions,
      },
    };
  }

  private hasRecentStaffText(companyId: string, employeeId: string, sentAt: string): boolean {
    const from = new Date(Date.parse(sentAt) - STAFF_TEXT_LOOKBACK_DAYS * 86_400_000).toISOString();
    return this.opts.staffTexts.list(companyId, { from, to: sentAt }).some((t) => t.employeeId === employeeId);
  }

  private log(line: string) {
    this.opts.log?.(line);
  }
}

/**
 * Deterministic reply to a staff availability text. It states only what the rules read and
 * makes no promise about the schedule: the manager's run decides.
 */
export function acknowledgement(actor: Actor, reading: StaffTextReading & { correction?: boolean }): string {
  const first = actor.displayName.replace(/\s*\(.*\)\s*$/, "").split(/\s+/)[0] || "there";
  if (reading.correction && !reading.constraints.length) {
    return `Got it, ${first}. I've noted the change to what you said earlier; your manager will see it when the next schedule is made.`;
  }
  const describe = (status: string) =>
    reading.constraints.filter((c) => c.status === status).map((c) => describeForSender(c, actor.employeeId));
  const applied = describe("apply");
  const confirm = describe("needs_confirmation");
  const parts: string[] = [];
  if (applied.length) {
    parts.push(`Got it, ${first}. Noted for the next schedule: ${joinList(applied)}.`);
  }
  if (confirm.length) {
    parts.push(`${applied.length ? "I'll also" : `Thanks, ${first}. I'll`} ask your manager to confirm: ${joinList(confirm)}.`);
  }
  if (!parts.length) {
    parts.push(`Thanks, ${first}. I passed this to your manager; it will be reviewed when the next schedule is made.`);
  }
  return parts.join(" ");
}

function joinList(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join("; ")} and ${items[items.length - 1]}`;
}
