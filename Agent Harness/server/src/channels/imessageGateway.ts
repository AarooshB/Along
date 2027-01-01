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
import type { Actor, CompanyProfileService, EmployeeDirectory, IdentityService, SchedulingService, ServiceContext, Ticket, TicketService } from "../contracts";
import { handleShiftSwap } from "../scheduling/swaps";
import type { AgentHarness } from "../harness/agent";
import type { AgentTurnResult } from "../harness/types";
import { type Attachment, turnAttachments } from "../business/attachments";
import { type Outbound, turnRelays } from "./relays";
import { type DueMessage, type Reminders } from "../reminders/service";
import type { Channel, ClaimReceipt, OutboxItem, SendReport } from "./outbox";
import { contextOf, firstName, renderRelay, waitingQuestions, type PeopleMessenger } from "./messenger";
import { RELAY_PAGE, type PendingRelay, type QueuedRelay } from "./pendingRelays";
import { ChannelReceipts, receiptKey } from "./receipts";
import { asksForPrivateRelay, asksForSchedule, groupCoverage, GroupRouting, type GroupStore, groupShiftQuestion, knownProfileAnswer, profileQuestion, taskInstruction } from "./groups";
import { renderToolOutcome, summarizeToolResult } from "../harness/outcomes";
import { isSimpleAcknowledgement } from "../harness/toolSelection";
import { appliesToApprovalQueue, isBareApproval, parseToolApprovalCommand, resolveToolApproval } from "../harness/approvalCommands";
import { reminderEdit } from "../reminders/parse";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { DB } from "../local/db";
import { Actions, isRelayClarificationDecision, taskLabel, type ActionContext } from "../understanding/actions";
import { Clarifications, type Clarification, type ClarificationTurn } from "../understanding/clarifications";
import { asksThroughAssistant, saidIn } from "../understanding/grounding";
import { FINISHED_AND_NOTIFY, isShiftSwap, needsCover, negatedTask, retractedInstruction } from "../understanding/staffIntent";
import { assignmentCorrection, explicitTaskPart, groundRequestPart, numberedTaskPair, readOnlyPart, REQUEST_CONDITION, requestParts, taskFocusQuestion } from "../understanding/requestParts";
import { recapPeriod, staffRecap } from "./recap";
import { toolsForTopic } from "../understanding/topics";
import type { Act, Interpreter, Topic } from "../understanding/types";
import { dateInTimezone } from "../util/dates";
import { can, levelOf } from "../access/levels";
import { classifyStaffText, describeForSender, staffAvailabilityPart, type StaffTextReading } from "./classifyStaffText";
import { maskPhone, normalizePhone, telegramUserId } from "./phone";
import type { StaffTextStore } from "./staffTexts";
import type { LongTermMemory } from "../memory";
import { isAvailabilityCorrection, isMonthPattern } from "../scheduling/intake/standing";
import { monthAvailabilityLines } from "../scheduling/intake/staffHistory";
import type { QueueBookingNotice, StaffBookings } from "../bookings";
import { answerTaskQuestion, taskQuestion } from "./taskAnswers";
import { answerCompanyQuestion, answerRosterQuestion, companyQuestion } from "./companyAnswers";
import { staffHelp, staffHelpTopic } from "./staffHelp";

export const imessageInboundSchema = z.strictObject({
  /** Provider conversation (Photon space) id. One agent session per conversation and sender. */
  conversationId: z.string().trim().min(1).max(200),
  /** Provider message id: redelivery of the same id is answered from the stored result. */
  messageId: z.string().trim().min(1).max(200),
  /** Trusted E.164 or tg:<numeric Telegram user ID>. Never inferred from message text. */
  sender: z.string().trim().min(3).max(64),
  text: z.string().trim().min(1).max(4096),
  sentAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)), "sentAt must be an ISO timestamp").optional(),
  chatType: z.enum(["dm", "group"]).default("dm"),
  /** Which app the text came through. Same people, rules and tools on each. */
  channel: z.enum(["imessage", "whatsapp", "telegram"]).default("imessage"),
  /** Authenticated listener snapshot. Never persist it or include it in prompts or receipt keys. */
  telegramReady: z.array(z.string().regex(/^[1-9]\d{0,15}$/)).max(1000).optional(),
});

export type ImessageInbound = z.input<typeof imessageInboundSchema>;

export type ImessageRoute =
  | "unknown_sender"
  | "booking"
  | "briefing"
  | "file_review"
  | "approval"
  | "staff_text_ack"
  | "understood"
  | "agent"
  | "group_observed";

const PRIVATE_REMINDER = Symbol("private reminder history");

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
  [PRIVATE_REMINDER]?: true;
}

export interface ImessageGatewayOptions {
  identities: IdentityService;
  employees: EmployeeDirectory;
  tickets: TicketService;
  scheduling: SchedulingService;
  companyProfile: CompanyProfileService;
  harness: AgentHarness;
  staffTexts: StaffTextStore;
  groups: GroupStore;
  /** Long-term memory: transcript of every conversation + consolidated facts. Optional. */
  memory?: LongTermMemory;
  /** Messages and questions between people. */
  messenger: PeopleMessenger;
  /** Timed reminders and queued relays. Absent in manager-only mode. */
  reminders?: Reminders;
  helpChannels: { replyOnly: boolean; telegramUploads: boolean };
  bookings?: StaffBookings;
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
const DIRECT_ANSWER = /^(?:(?:yes+|yeah|yep|yup|sure|absolutely|no|nope|nah)(?:[,\s]+(?:i can(?: do it| cover)?|i can['’]?t(?: do it| cover)?|sorry|that['’]?s fine))?|i can(?: do it| cover)|i can['’]?t(?: do it| cover)|👍|👎)[.! ]*$/iu;
const first = (actor: Pick<Actor, "displayName">) => firstName(actor.displayName);

/** Problem reports or task requests mixed into an availability text still go to the agent. */
const TASK_HINT =
  /\b(broken|broke|leak\w*|fix|repair|ticket|task|remind\w*|clean\w*|restock|order|out of|ran out|spill\w*|not working|stopped working)\b/i;

/** "ask the manager …", "tell Maya …": a request to pass a message on goes to the agent, not just capture. */
const RELAY_HINT = /\b(?:tell|ask|let|remind|text|message|forward)\s+(?:the\s+)?[a-z]{2,}/i;

type Message = z.infer<typeof imessageInboundSchema>;
const sessionFor = (msg: Message) => msg.chatType === "group"
  ? `imessage:group:${msg.channel}:${msg.conversationId}`
  : directSession(msg.conversationId);
// Escape the two reserved namespaces. Preserve existing sessions, including legitimate "group:" provider IDs.
const directSession = (id: string) => /^(:|group:)/.test(id) ? `imessage::${id}` : `imessage:${id}`;
const groupFor = (msg: Message) => ({ channel: msg.channel, conversationId: msg.conversationId });

export class ImessageGateway {
  private readonly groupRouting: GroupRouting;
  private readonly actions: Actions;
  private readonly clarifications: Clarifications;
  private readonly receipts: ChannelReceipts;

  constructor(private readonly opts: ImessageGatewayOptions) {
    this.groupRouting = new GroupRouting(opts.wakeWord ?? "along");
    this.receipts = new ChannelReceipts(opts.db, opts.clock);
    this.clarifications = new Clarifications(opts.db);
    this.actions = new Actions({
      messenger: opts.messenger, registry: opts.registry, staffTexts: opts.staffTexts, employees: (actor) => opts.employees.listEmployees(contextOf(actor)),
      outboxRelayStatus: (actor, channel, recipient, id) => opts.reminders?.relayStatus(actor, channel, recipient, id),
    });
  }

  async handle(raw: ImessageInbound, options: { queueRelays?: boolean } = {}): Promise<ImessageOutcome> {
    const { telegramReady, ...msg } = imessageInboundSchema.parse(raw);
    const contact = msg.channel === "telegram" ? (telegramUserId(msg.sender) && msg.sender) : normalizePhone(msg.sender);
    const handle = contact || msg.sender;
    const actor = contact && this.opts.identities.resolvePhone ? await this.opts.identities.resolvePhone(contact) : null;
    if (!actor || (msg.chatType === "group" && !this.opts.groups.admit(actor.companyId, groupFor(msg)))) {
      this.log(`imessage ${msg.chatType} from unknown ${maskPhone(handle)}: ${msg.chatType === "dm" ? "refused" : "ignored"}`);
      return {
        reply: msg.chatType === "dm" ? UNKNOWN_SENDER_REPLY : null,
        route: "unknown_sender",
        sender: { known: false, handle },
      };
    }
    const reminders = options.queueRelays ? this.opts.reminders : undefined;
    return this.receipts.run(actor, handle, msg, (key) =>
      this.opts.messenger.inTurn(() => this.processTurn(msg, handle, actor, key),
        reminders && ((relay) => reminders.enqueueRelay(actor, msg.channel, key, relay)),
        msg.channel === "telegram" && telegramReady ? new Set(telegramReady) : undefined));
  }

  private async processTurn(msg: Message, handle: string, actor: Actor, key: string): Promise<ImessageOutcome> {
    const help = msg.chatType === "dm" ? staffHelpTopic(msg.text) : undefined;
    if (help) {
      // Examples do not need the inbox, pending notices, conversation focus or another model turn.
      const reply = this.helpReply(help, msg, actor);
      const outcome: ImessageOutcome = { reply, route: "understood", sender: { known: true, handle, actor } };
      this.opts.db.transaction(() => {
        const thread = { actor, channel: msg.channel, conversationId: msg.conversationId };
        // Help ends the immediately preceding follow-up. A later "yes" cannot confirm an older draft.
        this.clarifications.discard(thread, msg.sentAt);
        this.opts.reminders?.consumeFocus(thread);
        this.receipts.finish(actor.companyId, key, outcome);
      }).immediate();
      return outcome;
    }
    const waiting = msg.chatType === "dm" && actor.employeeId ? this.opts.messenger.collect(actor) : [];
    const held: QueuedRelay[] = [];
    let chars = 0;
    for (const row of waiting) {
      chars += renderRelay(row).length + 1;
      // Keep the first item whole even for a long note. Only shown items are acknowledged.
      if (held.length >= RELAY_PAGE || (held.length && chars > 2200)) break;
      held.push(row);
    }
    // What is delivered with this reply is part of the conversation: without it the assistant would say
    // "yes, we're open" right above "we're closed Monday".
    const contextRelays = held.filter((row) => row.kind !== "manager_review");
    if (contextRelays.length) {
      const bosses = (await this.opts.messenger.managers(actor.companyId)).map((m) => first(m));
      const from = [...new Set(contextRelays.filter((r) => r.kind === "said" && bosses.includes(r.fromName)).map((r) => r.fromName))];
      const newer = from.map((name) => `\n(${name} is a manager, so this is newer than the stored company details.)`).join("") + "\n(They have seen this, so I don't need to repeat it.)";
      this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId: sessionFor(msg) },
        [{ role: "user", content: "(My waiting messages were shown to me.)" }, { role: "assistant", content: contextRelays.map(renderRelay).join("\n") + newer }]);
    }
    const thread = { actor, channel: msg.channel, conversationId: msg.conversationId };
    const clarification: ClarificationTurn | undefined = msg.chatType === "dm"
      ? { previous: this.clarifications.get(thread, this.opts.clock().getTime(), msg.sentAt) } : undefined;
    let outcome: ImessageOutcome;
    let routed = false;
    try {
      const previous = msg.chatType === "dm" ? this.opts.reminders?.consumeFocus({ actor, channel: msg.channel, conversationId: msg.conversationId }) : undefined;
      outcome = await this.route(msg, handle, actor, held, previous, clarification);
      routed = true;
    } catch (err) {
      // Still include messages from other people when the assistant is unavailable.
      if (!held.length) throw err;
      this.log(`imessage turn failed: ${err instanceof Error ? err.name : "error"}`);
      outcome = { reply: TROUBLE_REPLY, route: "agent", sender: { known: true, handle, actor } };
    }
    if (outcome.turn?.failed) outcome.reply = this.failureReply(outcome.turn);
    if (msg.chatType === "group" && outcome.turn) this.notifyAssignments(actor, msg, outcome);
    if (msg.channel === "whatsapp") {
      for (const [i, o] of (outcome.outbound ?? []).entries()) await this.noteSent(o.toPhone, o.text, `${msg.messageId}:${i}`);
    }
    const consumeDue = await this.opts.reminders?.prepareReply(actor, msg.channel,
      msg.chatType === "group" ? { conversationId: msg.conversationId } : { employeeId: actor.employeeId }, handle, sessionFor(msg));
    let memoryReply = outcome.reply;
    // A provider retry replays even a failed answer. A person trying again sends a new message ID.
    this.opts.db.transaction(() => {
      if (held.length) {
        // The manager may already have decided the booking in this DM or during the same turn.
        const current = held.filter((row) => row.kind !== "manager_review" ||
          this.opts.bookings?.needsReview(actor.companyId, row.bookingReviewId));
        if (current.length) {
          outcome.reply = withWaitingMessages(outcome.reply, current, outcome.route === "understood");
          if (waiting.length > held.length) outcome.reply += "\n\nMore messages are waiting. Text “next messages” to read them.";
        }
        this.opts.messenger.shown(actor, held);
      }
      memoryReply = outcome.reply;
      const due = consumeDue?.();
      if (due?.length) {
        memoryReply = [outcome.reply, ...due.filter(r => !r.private).map(r => r.text)].filter(Boolean).join("\n\n") || null;
        const extras = due.filter(r => !r.private || r.text !== outcome.reply);
        outcome.reply = [outcome.reply, ...extras.map(r => r.text)].filter(Boolean).join("\n\n");
      }
      this.receipts.finish(actor.companyId, key, outcome);
      if (clarification) this.clarifications.finish(thread, clarification, this.opts.clock().getTime());
    }).immediate();
    // Customer names and confirmation codes belong only in the booking book and the
    // short-lived replay receipt. Never add them to searchable chat or model history.
    // On an exception before routing finishes we don't know whether this text was private booking input.
    if (this.opts.memory && routed && !outcome[PRIVATE_REMINDER] && !["booking", "briefing", "file_review", "approval"].includes(outcome.route)) {
      try {
        this.opts.memory.recordExchange({
          actor,
          channel: msg.channel,
          conversationId: msg.conversationId,
          chatType: msg.chatType,
          messageId: msg.messageId,
          text: msg.text,
          sentAt: msg.sentAt ? new Date(msg.sentAt).toISOString() : this.opts.clock().toISOString(),
          reply: memoryReply,
        });
      } catch (err) {
        this.log(`memory: could not save the exchange: ${String(err)}`);
      }
    }
    return outcome;
  }

  private helpReply(topic: NonNullable<ReturnType<typeof staffHelpTopic>>, msg: Message, actor: Actor): string {
    const { registry, helpChannels } = this.opts;
    const manager = actor.role === "manager";
    const linkedStaff = !!actor.employeeId;
    const trusted = { ...actor, directMessage: true as const };
    const available = (name: string) => registry.isAvailable(name) && registry.allowsWithoutApproval(name, trusted, sessionFor(msg));
    const taskRead = available("list_tickets");
    const reminders = !!this.opts.reminders && linkedStaff && (msg.channel === "imessage" || !helpChannels.replyOnly);
    const workspace = manager && !!this.opts.harness.fileRequests;
    const fileRead = workspace && available("file_read");
    const fileUpload = fileRead && msg.channel === "telegram" && helpChannels.telegramUploads &&
      registry.allowsAccess("upload_file", { access: "business_write", effect: "local_write", approval: "never" }, trusted);
    return staffHelp(topic, {
      channel: msg.channel, replyOnly: helpChannels.replyOnly, manager, linkedStaff,
      teamTasks: can(actor, "tasks.view_team"), taskRead, taskWrite: available("create_ticket"),
      scheduleRead: available("get_schedule"), scheduleDraft: manager && available("schedule_from_staff_texts"),
      companyRead: available("get_company_profile"), messages: available("message_person"),
      reminders, taskAlerts: reminders && taskRead, workspace, fileRead, fileUpload,
      fileChecks: workspace && available("file_list"),
      reviewEmail: manager && registry.isAvailable("email_send") && registry.isAllowed("email_send", trusted, sessionFor(msg))
        && !available("email_send"),
    });
  }

  /** A verified assignment can notify its assignee. Never forward group text, model prose
   * or a private task, even if the model included them in the surrounding explanation. */
  private notifyAssignments(actor: Actor, msg: Message, outcome: ImessageOutcome) {
    if (!can(actor, "tasks.assign_others") || !this.opts.registry.allowsWithoutApproval("message_person", actor)) return;
    const room = groupFor(msg);
    const notices = new Map<number, Ticket>();
    for (const result of outcome.turn?.toolResults ?? []) {
      if (!result.ok || result.replayed || result.verification?.status !== "verified" || result.resultKind !== "ticket") continue;
      const { ticket, previous, deduplicated } = result.output as { ticket: Ticket; previous?: { assignee: string }; deduplicated?: boolean };
      if (!ticket || deduplicated || !this.opts.groups.contains({ ...actor, group: room }, ticket)) continue;
      if (result.tool === "create_ticket" || (result.tool === "update_ticket" && previous && previous.assignee !== ticket.assignee) ||
          notices.has(ticket.id)) notices.set(ticket.id, ticket);
    }
    for (const t of notices.values()) {
      if (t.status === "done" || !t.assigneeEmployeeId || t.assigneeEmployeeId === actor.employeeId) continue;
      const sent = this.opts.messenger.deliver(actor.companyId, {
        toEmployeeId: t.assigneeEmployeeId, toName: t.assignee, fromName: first(actor), kind: "answered",
        // Always include an explicit date. A reply-only recipient could see this on a later day.
        text: `${first(actor)} gave you a task: ${taskLabel(t)}.`,
      });
      if (sent.outbound) (outcome.outbound ??= []).push(sent.outbound);
      if (!sent.reached) outcome.reply = [outcome.reply, `I saved #${t.id} but couldn't send a private notification.`].filter(Boolean).join("\n");
    }
  }

  /** Messages the channel should send now without being texted first. */
  async outbox(channel: Channel = "whatsapp", limit?: number, legacyWhatsapp = false): Promise<DueMessage[]> {
    return this.opts.reminders ? this.opts.reminders.due(channel, limit, legacyWhatsapp) : [];
  }

  async outboxResult(id: number, result: SendReport, receipt?: ClaimReceipt): Promise<void> {
    const item = this.opts.db.transaction(() => this.opts.reminders?.settle(id, result, receipt)).immediate();
    if (!item || item.status !== "sent" || item.repeat?.check || item.kind === "task_alert") return;
    if (item.conversationId) {
      this.opts.memory?.transcript.record(item.companyId, {
        channel: item.channel, conversationId: item.conversationId, messageId: `sent:outbox:${item.id}`,
        chatType: "group", audience: "company", senderKind: "assistant", senderName: "Along",
        text: item.text, sentAt: this.opts.clock().toISOString(),
      });
      return;
    }
    const phone = item.employeeId ? this.opts.identities.phoneFor?.(item.companyId, { employeeId: item.employeeId }) : undefined;
    if (phone) await this.noteSent(phone, item.text, `outbox:${item.id}`, item);
  }

  /**
   * A message sent into someone's own chat is part of that conversation, so "what was that about?" or "done"
   * makes sense afterwards. WhatsApp chats are named by the person's number, so the chat is known in advance.
   */
  private async noteSent(phone: string, text: string, id: string, item?: OutboxItem): Promise<void> {
    const to = await this.opts.identities.resolvePhone?.(phone);
    if (!to || (item && (item.companyId !== to.companyId || item.employeeId !== to.employeeId))) return;
    const channel = item?.channel ?? "whatsapp";
    const conversationId = channel === "whatsapp" ? `whatsapp:${phone}` :
      (this.opts.db.prepare(`SELECT conversation_id FROM channel_messages WHERE company_id = ? AND sender_user_id = ?
        AND channel = ? AND chat_type = 'dm' AND sender_kind = 'person' ORDER BY seq DESC LIMIT 1`)
        .get(to.companyId, to.userId, channel) as { conversation_id: string } | undefined)?.conversation_id;
    if (!conversationId) return;
    this.opts.harness.sessions.append({ companyId: to.companyId, userId: to.userId, sessionId: directSession(conversationId) },
      [{ role: "user", content: "(A message was sent to me.)" }, { role: "assistant", content: text }]);
    try {
      this.opts.memory?.recordSent({ actor: to, channel, conversationId, messageId: `sent:${id}`, text });
    } catch (err) {
      this.log(`memory: could not save a sent message: ${String(err)}`);
    }
  }

  private async route(
    msg: Message, handle: string, actor: Actor, held: PendingRelay[], previous?: number, clarification?: ClarificationTurn,
  ): Promise<ImessageOutcome> {
    const sentAt = msg.sentAt ? new Date(msg.sentAt).toISOString() : this.opts.clock().toISOString();
    const sender = { known: true as const, handle, actor };

    const room = msg.chatType === "group" ? this.groupRouting.read(msg.text) : undefined;
    const addressed = !room || room.addressed;
    const text = room?.text ?? msg.text;
    // A short decision about the immediately preceding relay draft takes priority
    // over an unrelated pending approval, reminder or incoming question.
    if (!room && isRelayClarificationDecision(clarification?.previous, text)) {
      const understood = await this.understand(msg, actor, sender, sentAt, held, clarification);
      if ("outcome" in understood) return understood.outcome;
    }
    const alert = await this.opts.reminders?.taskAlert({ ...msg, actor, handle, text, sessionId: sessionFor(msg) });
    if (alert !== undefined) return { reply: alert, route: "briefing", sender };
    if (!room && msg.channel === "telegram" && /^(?:(?:please |can you )?(?:show|list|name|tell me) (?:me )?(?:all )?(?:(?:my|our|the|current) )*(?:staff|team|employees|team members|roster)|who(?:['’]s| is| are|s) (?:on |in )?(?:my|our|the) (?:team|staff|employees|roster)|how many (?:staff|employees|people|team members|workers)(?: (?:do (?:we|i) (?:currently )?have|are there|are (?:in|on) (?:our|my|the) team|work (?:here|for me|at crunch tutor)|does (?:my company|our company|crunch tutor) have|are (?:in|at) (?:my company|our company|crunch tutor)))?(?: in total| right now| currently| at the moment)?|(?:what(?:['’]s| is) )?(?:our |my |the )?(?:team size|headcount|employee count))[?.! ]*$/i.test(text)) {
      const team = await this.opts.messenger.team(actor);
      const names = team.map(p => p.fullName).join(", ");
      const reply = team.length === 1 && team[0].employeeId === actor.employeeId
        ? "You’re the only person on the team, " + actor.displayName + ". No other employees are linked yet."
        : "Team size including you: " + team.length + ". " + names;
      return { reply, route: "understood", sender };
    }
    if (!room && /^(?:next|more) messages[!.?]*$/i.test(text)) {
      return { reply: held.length ? null : "No more messages are waiting.", route: "understood", sender };
    }
    if (!room && /^(?:(?:do i have|are there) )?any (?:pending |open )?questions(?: for me)?[?!.]*$/i.test(text)
        && this.opts.registry.allowsWithoutApproval("message_person", actor, sessionFor(msg))) {
      // Newly delivered questions are appended after routing and only then marked seen.
      const waiting = waitingQuestions(this.opts.messenger.waitingFor(actor));
      const reply = waiting.join("\n") || (held.length ? null : "No questions are waiting for you.");
      return { reply, route: "understood", sender };
    }
    if (msg.channel === "telegram" && addressed && ["/start", "/help", "/stop"].includes(text)) {
      const greeting = text === "/start" ? `Hi ${first(actor)}! I can send you reminders and team messages here. ` : "";
      const reply = text === "/stop" ? "Proactive DMs are off. You can still ask me questions. Send /start to turn them back on."
        : greeting + (room
          ? 'Tag me, reply to me or try “remind us in 15 minutes to check the front desk”. DM me for private requests.'
          : 'Try “my day” for your assignments, “my tasks every weekday at 9am” for private updates, “when do I work?” or “bookings tomorrow”. Send /stop to pause proactive DMs.');
      const files = !room && actor.role === "manager" && this.opts.harness.fileRequests && text === "/help"
        ? '\nSend a document or photo here. Try “propose tasks from this file” or “check for new files every weekday at 9am”.' : "";
      return { reply: reply + files, route: "understood", sender };
    }
    // Handle pasted notes before a line in them can be interpreted as a booking or reminder.
    if (addressed && this.opts.harness.fileRequests) {
      const answer = await this.opts.harness.fileRequests.handle(text, {
        actor, now: this.opts.clock(), sessionId: sessionFor(msg), approvalChannel: msg.channel, source: "direct",
      });
      if (answer !== undefined) return { reply: answer, route: "file_review", sender };
    }
    if (addressed && this.opts.reminders) {
      const reply = await this.opts.reminders.briefing({ ...msg, actor, handle, text, previous });
      if (reply !== undefined) return { reply, route: "briefing", sender };
    }
    const notices: Outbound[] = [];
    const booking = await this.opts.bookings?.handle({
      actor, text, chatType: msg.chatType, messageKey: receiptKey(msg),
      conversationId: JSON.stringify([msg.channel, msg.conversationId]),
    }, () => this.prepareBookingNotice(actor, notices));
    if (booking) return { reply: booking.reply, route: "booking", sender, ...(notices.length ? { outbound: notices } : {}) };
    const period = recapPeriod(text);
    if (period && addressed) {
      if (room) return { route: "understood", sender, reply: "DM me for a private work recap." };
      const profile = await this.opts.companyProfile.getCompanyProfile(contextOf(actor)).catch(() => null);
      if (!profile?.timezone) return { route: "understood", sender, reply: "I couldn’t check the company time zone for this recap." };
      const reply = await staffRecap({
        actor, period, sessionId: sessionFor(msg), now: this.opts.clock(), timezone: profile.timezone,
        registry: this.opts.registry, messenger: this.opts.messenger, bookings: this.opts.bookings,
      });
      return { route: "understood", sender, reply };
    }
    if (room) {
      if (room.withdrawn) {
        return { route: addressed ? "understood" : "group_observed", sender,
          reply: addressed ? "I left the tasks unchanged and didn’t notify anyone." : null };
      }
      if (room.tagged && asksForPrivateRelay(text)) {
        const contact = await this.coverageFromGroup(actor, text);
        return { route: "understood", sender, ...contact };
      }
      // Never guess on an unaddressed question. These answers are built from stored records alone.
      const topic = profileQuestion(text);
      const shift = groupShiftQuestion(text, room.tagged);
      if ((topic || shift) && this.opts.registry.allowsWithoutApproval(
        topic ? "get_company_profile" : "get_schedule", { ...actor, group: groupFor(msg) }, sessionFor(msg))) {
        const profile = await this.opts.companyProfile.getCompanyProfile(contextOf(actor)).catch(() => null);
        const now = this.opts.clock();
        const answer = topic
          ? profile && knownProfileAnswer(profile, topic, now)
          : shift && profile && await this.actions.groupSchedule({
              actor, now, text, today: dateInTimezone(now, profile?.timezone ?? this.opts.defaultTimezone ?? "UTC"),
              earlier: [], replies: [], only: true, sessionId: sessionFor(msg), messageKey: receiptKey(msg), topic: "schedule",
            }, shift);
        if (answer) return { reply: answer, route: "understood", sender };
      }
      if (room.tagged && (shift || asksForSchedule(text)) && !isShiftSwap(text)) {
        return { reply: "I can’t verify that here. Try “who’s working Friday?” or DM me about the draft.", route: "understood", sender };
      }
      if (addressed && (parseToolApprovalCommand(text) ||
          /^(?:(?:please|can you)\s+)*(?:(?:send|draft|write|read|show|make|create|update|change|check)\b.{0,45}\b(?:payroll|emails?|inbox|spreadsheet|documents?|pdf|files?|company profile)\b|(?:approve|deny)\b|(?:what|who|show|read)\b.{0,30}\b(?:private|waiting|pending|direct) messages?\b)/i.test(text))) {
        return { reply: "Please text me privately for that. Everyone here can see my replies.", route: "understood", sender };
      }
    }
    const managerDm = actor.role === "manager" && msg.chatType === "dm";
    if (isShiftSwap(text)) {
      if (!addressed) return { reply: null, route: "group_observed", sender };
      if (!managerDm) return { reply: "Please ask a manager in a direct message to review the shift swap.", route: "understood", sender };
      const trusted = { ...actor, directMessage: true as const };
      if (!["get_schedule", "generate_schedule", "validate_schedule"].every((tool) =>
          this.opts.registry.allowsWithoutApproval(tool, trusted, sessionFor(msg)))) {
        return { reply: "Your scheduling permissions require a separate review. I left the draft unchanged.", route: "understood", sender };
      }
      const swapped = await handleShiftSwap({
        scheduling: this.opts.scheduling, ctx: { ...contextOf(actor), idempotencyKey: receiptKey(msg) }, text,
      });
      const reply = swapped?.reply ?? "Which two people and days should I swap? For example, “swap Maya Monday and Lucas Tuesday”.";
      this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId: sessionFor(msg) },
        [{ role: "user", content: msg.text }, { role: "assistant", content: reply }]);
      return { reply, route: "understood", sender };
    }

    let topic: Topic | undefined;
    const command = parseToolApprovalCommand(text);
    const reminder = previous ? reminderEdit(text, previous) : undefined;
    const cancelsReminder = reminder && ("reply" in reminder || reminder.cancel);
    if (command && managerDm && !cancelsReminder) {
      const decided = await this.approve(command, msg, actor, previous);
      if (decided) return { ...decided, route: "approval", sender };
    } else if (command && msg.chatType === "dm" && !managerDm && !isBareApproval(command) && !(command.action === "list" && command.implicit)) {
      return { reply: "Only a manager can review proposals in their own private conversation.", route: "approval", sender };
    }
    if (this.opts.reminders && addressed) {
      const set = await this.opts.reminders.handle({
        actor, text, messageId: msg.messageId, conversationId: msg.conversationId, chatType: msg.chatType, channel: msg.channel,
        // A timed reminder has its own audience checks. Check the operator's policy here
        // independently from the model tool list (which never includes relays in groups).
        previous, allowMessages: this.opts.registry.allowsWithoutApproval("message_person", actor),
      });
      if (set) {
        if (room) this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId: sessionFor(msg) },
          [{ role: "user", content: msg.text }, { role: "assistant", content: set.reply }]);
        const privacy = room ? {} : { [PRIVATE_REMINDER]: true as const };
        if (!set.rest) return { reply: set.reply, route: "understood", sender, ...privacy };
        const restClarification: ClarificationTurn | undefined = clarification ? {} : undefined;
        const other = await this.route({ ...msg, text: set.rest }, handle, actor, held, undefined, restClarification);
        if (clarification) clarification.next = restClarification?.next;
        // The reminder is set either way, so a failure in the rest must not read as "nothing happened".
        const reply = [set.reply, other.turn?.failed ? this.failureReply(other.turn) : other.reply].filter(Boolean).join("\n\n");
        return { ...other, reply, ...privacy,
          ...(other.turn ? { turn: { ...other.turn, failed: false } } : {}) };
      }
    }
    if (!room && !command) {
      const factual = await this.factRead(msg, actor, sender, sentAt, held, clarification);
      if (factual) return factual;
    }
    if (msg.chatType === "dm" && (this.opts.interpreter || clarification?.previous || DIRECT_ANSWER.test(text)
        || numberedTaskPair(text) || assignmentCorrection(text)) && (!command || managerDm)) {
      const understood = await this.understand(msg, actor, sender, sentAt, held, clarification);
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
        if (room && !room.tagged) return { reply: null, route: "group_observed", sender, staffText };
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

  private factualReply(msg: Message, actor: Actor, sender: ImessageOutcome["sender"], reply: string): ImessageOutcome {
    this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId: sessionFor(msg) },
      [{ role: "user", content: msg.text }, { role: "assistant", content: reply }]);
    return { reply, route: "understood", sender };
  }

  private async taskRead(msg: Message, actor: Actor, sender: ImessageOutcome["sender"], query: NonNullable<ReturnType<typeof taskQuestion>>) {
    if (!this.opts.registry.allowsWithoutApproval("list_tickets", { ...actor, directMessage: true }, sessionFor(msg))) {
      return this.factualReply(msg, actor, sender, "I can’t check tasks with your current permissions.");
    }
    try {
      const reply = await answerTaskQuestion(query, {
        actor, tickets: this.opts.tickets, employees: this.opts.employees,
        profile: () => this.opts.companyProfile.getCompanyProfile(contextOf(actor)),
        now: this.opts.clock(), timezoneFallback: this.opts.defaultTimezone ?? "UTC",
      });
      return this.factualReply(msg, actor, sender, reply);
    } catch {
      return this.factualReply(msg, actor, sender, "I couldn’t verify the task records just now. Please try again.");
    }
  }

  private async factRead(msg: Message, actor: Actor, sender: ImessageOutcome["sender"], sentAt: string, held: PendingRelay[],
    clarification?: ClarificationTurn): Promise<ImessageOutcome | undefined> {
    if (clarification?.previous?.kind === "task_focus" && taskFocusQuestion(msg.text)) {
      clarification.next = clarification.previous;
      return this.taskRead(msg, actor, sender, { kind: "detail", id: clarification.previous.ticketId });
    }
    const now = this.opts.clock();
    const recent = this.opts.memory?.transcript.list(actor.companyId, msg.conversationId, {
      channel: msg.channel, chatType: "dm", limit: 12, viewer: actor,
      from: new Date(Date.parse(sentAt) - 30 * 60_000).toISOString(),
    }).filter(m => m.sentAt <= sentAt) ?? [];
    const own = recent.filter(m => m.senderKind === "person" && m.senderUserId === actor.userId);
    // Exact reads can stand alone. A short follow-up never competes with an active clarification.
    const active = clarification?.previous;
    const earlier = active && active.kind !== "task_focus" && active.kind !== "relay_status" ? [] : own.slice(-6).map(m => m.text);
    const task = taskQuestion(msg.text, earlier);
    if (task) return this.taskRead(msg, actor, sender, task);
    const company = companyQuestion(msg.text, earlier);
    if (!company) return;

    const roster = company.kind === "skill" || company.kind === "ownSkills" || company.kind === "teamSkills";
    if (roster && company.kind !== "ownSkills" && !can(actor, "tasks.view_team")) {
      return this.factualReply(msg, actor, sender, "A lead or manager can check the team’s listed skills.");
    }
    const allowed = this.opts.registry.allowsWithoutApproval(
      roster ? "get_schedule" : "get_company_profile", { ...actor, directMessage: true }, sessionFor(msg));
    if (!allowed && roster) {
      return this.factualReply(msg, actor, sender, "I can’t check those records with your current permissions.");
    }
    // A newer message can override the regular profile. Keep the established read-only conversation path for that case.
    if (!roster && (!allowed || held.length || recent.some(m => m.senderKind === "assistant" && / says: "/.test(m.text)
        && own.some(person => m.messageId === "reply:" + person.messageId)))) {
      const turn = await this.agentTurn(actor, msg, msg.text, "company", true);
      return { ...this.factualReply(msg, actor, sender, turn.reply), route: "agent", turn };
    }
    try {
      const ctx = contextOf(actor);
      const reply = roster
        ? answerRosterQuestion(company, await this.opts.employees.listEmployees(ctx), actor.employeeId)
        : answerCompanyQuestion(company, await this.opts.companyProfile.getCompanyProfile(ctx), now);
      if (reply !== undefined) return this.factualReply(msg, actor, sender, reply);
    } catch {
      return this.factualReply(msg, actor, sender, "I couldn’t verify the saved records just now. Please try again.");
    }
  }

  private async prepareBookingNotice(actor: Actor, outbound: Outbound[]): Promise<QueueBookingNotice> {
    const { messenger, registry } = this.opts;
    const unavailable = actor.role === "manager"
      ? " I couldn't notify the requester here."
      : " Please ask a manager to check pending bookings. I couldn't notify one here.";
    if (!registry.allowsWithoutApproval("message_person", actor)) return () => unavailable;
    const accounts = actor.role === "manager" ? [] : await messenger.managers(actor.companyId);
    return ({ id, action, status, created_employee_id }) => {
      const request = action === "requested";
      const employee = request
        ? accounts.find((a) => a.employeeId && messenger.readyHandle(actor.companyId, a.employeeId))?.employeeId
        : created_employee_id;
      if (!employee || employee === actor.employeeId) return unavailable;
      const text = request
        ? `Booking request #${id} needs review. Text “booking #${id}” for details.`
        : `Your booking #${id} was ${action}${action === "moved" ? ` (${status})` : ""}. Text “booking #${id}” for details.`;
      const sent = messenger.deliver(actor.companyId, {
        toEmployeeId: employee, fromName: "Along", text,
        ...(request ? { kind: "manager_review", bookingReviewId: id } : { kind: "answered" }),
      });
      if (!sent.reached) return unavailable;
      if (sent.outbound) outbound.push(sent.outbound);
      return request ? " I queued a private notice for a manager." : " I queued a private notice for the requester.";
    };
  }

  /** A tagged, fully specified shift query is a separate command. Never run a private
   * conversation or expose outstanding private requests to answer a group message. */
  private async coverageFromGroup(actor: Actor, text: string): Promise<{ reply: string; outbound?: Outbound[] }> {
    const privately = { reply: "Please DM me to contact a teammate. For coverage here, tag me and say “ask Maya if she can cover Friday”." };
    if (!this.opts.registry.allowsWithoutApproval("message_person", actor)) {
      return { reply: "Your current messaging permissions don't allow me to contact a teammate here." };
    }
    const profile = await this.opts.companyProfile.getCompanyProfile(contextOf(actor)).catch(() => null);
    if (!profile?.timezone) return privately;
    const request = groupCoverage(text, dateInTimezone(this.opts.clock(), profile.timezone));
    if (!request) return privately;
    const who = await this.opts.messenger.find(actor, request.name);
    if (who.status !== "found") return { reply: "Which teammate should I ask? Please include their full name and the day." };
    const asked = await this.opts.messenger.ask(actor, who.person, request.question);
    if (!asked.reached) return { reply: asked.reply.includes("/start") ? asked.reply : "I couldn't reach that teammate here. Please check with them directly." };
    return {
      reply: `I'll check with ${who.person.name} and pass their answer to you privately. The schedule is unchanged.`,
      ...(asked.outbound ? { outbound: [asked.outbound] } : {}),
    };
  }

  /**
   * "APPROVE" from a manager in their own chat. The store only releases actions proposed to this person in
   * this conversation. A bare "approve" that could also mean a coworker's question is asked about, not guessed.
   */
  private async approve(command: NonNullable<ReturnType<typeof parseToolApprovalCommand>>, msg: Message, actor: Actor, previous?: number) {
    const registry = this.opts.registry;
    const ctx = { actor: { ...actor, directMessage: true as const }, now: this.opts.clock(), sessionId: sessionFor(msg), approvalChannel: msg.channel, source: "direct" as const };
    if (!appliesToApprovalQueue(registry, command, ctx)) return undefined;
    if (isBareApproval(command)) {
      const questions = this.opts.messenger.waitingFor(actor);
      const pending = registry.pendingApprovals(ctx);
      if (previous && pending && /^cancel[.! ]*$/i.test(msg.text)) {
        return { reply: `Which one should I cancel? Use “cancel reminder ${previous}” for the reminder, or “show my pending approvals” for the proposal.` };
      }
      if (questions.length) {
        if (!pending) return undefined;
        return { reply: `Which one: the action I'm holding for you, or ${questions.slice(0, 4).map((r) => `${r.fromName}'s question`).join(" or ")}? ` +
          `For the action, reply ${command.action === "approve" ? "APPROVE" : "CANCEL"} with its code. For a question, say who, like "yes to ${questions[0].fromName}".` };
      }
    }
    const { reply, toolResult } = await resolveToolApproval(registry, command, ctx);
    if (!toolResult) return { reply };
    const result = { toolResults: [summarizeToolResult("approval", toolResult)] };
    return { reply, attachments: turnAttachments(result), outbound: turnRelays(result) };
  }

  /**
   * Understanding first: the model reads the text in context and fills in a form, then code checks it and
   * acts. Anything it doesn't cover goes to the agent with the tools that fit its topic.
   */
  private async understand(
    msg: Message, actor: Actor, sender: ImessageOutcome["sender"], sentAt: string, held: PendingRelay[],
    clarification?: ClarificationTurn,
  ): Promise<{ outcome: ImessageOutcome } | { topic?: Topic }> {
    const sessionId = sessionFor(msg);
    const finish = (reply: string, extra: Partial<ImessageOutcome> = {}) => {
      // The agent's own history needs these turns too, or its next answer ignores what was just said.
      this.opts.harness.sessions.append({ companyId: actor.companyId, userId: actor.userId, sessionId },
        [{ role: "user", content: msg.text }, { role: "assistant", content: reply }]);
      return { outcome: { reply, route: "understood" as const, sender, ...extra } };
    };
    if (held.length && /^(?:(?:hi|hey|good (?:morning|evening)|morning)[,!.\s]+)*(?:what['’]?s new|any(?:thing)? (?:new|updates?|news|messages?|i should know))[\s!?.,]*$/i.test(msg.text)) {
      return finish("");
    }
    if (isSimpleAcknowledgement(msg.text)) {
      // "hi" or "thanks" needs no model. With something waiting, what is waiting is the reply.
      if (held.length) return finish(GREETING.test(msg.text) ? `Hey ${first(actor)}!` : "");
      return finish(/thank|thx|^ty\b/i.test(msg.text) ? "Anytime!" : /bye/i.test(msg.text) ? "Talk soon!" : GREETING.test(msg.text) ? `Hey ${first(actor)}! What do you need?` : "👍");
    }

    const profile = await this.opts.companyProfile.getCompanyProfile(contextOf(actor)).catch(() => null);
    const timezone = profile?.timezone ?? this.opts.defaultTimezone ?? "UTC";
    const now = this.opts.clock();
    const recent = this.opts.memory?.transcript.list(actor.companyId, msg.conversationId, { limit: 8, viewer: actor }) ?? [];
    const fromSender = recent.filter((m) => m.senderKind === "person").map((m) => m.text);
    const base = { actor, now, sessionId, messageKey: `channel:${receiptKey(msg)}` };
    const context = {
      ...base, text: msg.text, earlier: fromSender, timezone, channel: msg.channel, today: dateInTimezone(now, timezone),
      delivered: held.flatMap((r) => (r.requestId ? [r.requestId] : [])),
      replies: recent.filter((m) => m.senderKind === "assistant").map((m) => m.text),
      taskFocus: clarification?.previous?.kind === "task_focus" ? clarification.previous : undefined,
    };
    const direct = await this.actions.correctAssignment({ ...context, only: true }) ??
      await this.actions.runNumberedTaskPair({ ...context, only: false });
    if (direct) {
      if (clarification) clarification.next = direct.clarification;
      return finish(direct.reply, { outbound: direct.outbound });
    }
    if (clarification?.previous) {
      const resumed = await this.actions.resume(clarification.previous, { ...context, only: true });
      if (resumed) {
        clarification.next = resumed.clarification;
        return finish(resumed.reply, { outbound: resumed.outbound });
      }
    }
    const roster = await this.opts.employees.listEmployees(contextOf(actor));
    const { messenger } = this.opts;
    const waiting = messenger.waitingFor(actor);
    const clauses = requestParts(msg.text);
    const finished = FINISHED_AND_NOTIFY.test(msg.text);
    const cover = actor.role !== "manager" && needsCover(msg.text)
      ? { intent: "ask_person", text: clauses[0], person: "the manager", task: "", due: "", answer: "none", change: "none" } satisfies Act
      : undefined;
    const answer = waiting.length > 0 && DIRECT_ANSWER.test(msg.text);
    // Only handle explicit decisions when the recipient has already seen a question.
    const forced: Act | undefined = finished || answer ? {
      intent: finished ? "change_task" : "answer_request",
      text: msg.text, person: finished ? "me" : answer ? "" : "the manager",
      task: "", due: "", answer: "none", change: finished ? "done" : "none",
    } : clauses.length === 1 ? cover : undefined;
    const interpreted = forced ? { topic: "chat" as const, acts: [forced] } : await this.opts.interpreter?.interpret({
      text: msg.text,
      sender: { name: first(actor), level: levelOf(actor) },
      managers: (await messenger.managers(actor.companyId)).map((m) => first(m)),
      team: roster.map((e) => e.name),
      recent: recent.slice(-6).map((m) => ({ from: m.senderKind === "assistant" ? "Along" : m.senderName.split(" ")[0], text: m.text })),
      waitingForSender: waiting.slice(-6).map((r) => ({ from: r.fromName, text: r.text.slice(0, 400) })),
      askedBySender: messenger.askedBy(actor).slice(-3).map((r) => ({ to: r.toName, text: r.text, status: r.decision ?? "no answer yet" })),
      tasks: (await this.actions.openTasks(base)).map((t) => ({ id: t.id, title: t.title, assignee: t.assignee })),
    });
    // A clear request for shift coverage can be handled without sending the manager the rest of the text.
    const reading = cover && !forced ? {
      topic: interpreted?.topic ?? "chat" as const,
      acts: [cover, ...(interpreted?.acts ?? []).filter((a) => groundRequestPart(a, clauses) !== cover.text)],
    } : interpreted;
    if (!reading) return {};
    this.log(`imessage understood: ${reading.acts.map((a) => a.intent).join(" + ")} (${reading.topic})`);

    // "when do i work next week" is a question, never a statement about availability.
    // Managers' "Sam can't work Saturday" is an instruction for the schedule, which the agent handles.
    // A request repeated from the context, not from this text, is dropped when the text also says something else.
    const before = reading.acts.length > 1 ? messenger.askedBy(actor) : [];
    const repeated = (a: Act) => reading.acts.length > 1 && (a.intent === "ask_person" || a.intent === "pass_message") && !!a.text &&
      !saidIn(a.text, msg.text) && before.some((r) => saidIn(a.text, r.text));
    // "have jamie call the repair guy" is one task, not a task and a message with the same words.
    const alsoTask = (a: Act) => a.intent === "pass_message" && reading.acts.some((t) => t.intent === "create_task" && t.person === a.person && !!t.task && saidIn(t.task, a.text));
    const fresh = reading.acts.filter((a) => !repeated(a) && !alsoTask(a));
    // Repeated identical acts must not create a second task, send or acknowledgement.
    const unique = new Map((fresh.length ? fresh : reading.acts).map((a) => [
      JSON.stringify([a.intent, a.person, a.text, a.answer, a.task, a.change, a.due]), a,
    ]));
    const acts = [...unique.values()];

    const ctx: ActionContext = { ...context, only: acts.length === 1 && clauses.length === 1, topic: reading.topic };
    const replies: string[] = [];
    const outbound: Outbound[] = [];
    const followUps: Clarification[] = [];
    const forAgent: string[] = [];
    const needsRepeat = new Set<string>();
    const covered = new Set<string>();
    // An independent clause can narrow a task without dropping a message-wide veto or condition.
    const scopedWrites = !negatedTask(msg.text) && !retractedInstruction(msg.text) && !REQUEST_CONDITION.test(msg.text);
    let agentTopic = reading.topic;
    let staffText: ImessageOutcome["staffText"];
    let absorbed = false;
    let capturedAvailability = false;
    const defer = (part: string, grounded?: string) => {
      if (part && (!grounded || readOnlyPart(grounded))) forAgent.push(part);
      else if (grounded || clauses.length === 1) needsRepeat.add(grounded ?? "");
    };
    for (const [index, rawAct] of acts.entries()) {
      const grounded = groundRequestPart(rawAct, clauses);
      const act: Act = rawAct.intent === "availability" && (actor.role === "manager" || QUESTION.test(grounded ?? msg.text))
        ? { ...rawAct, intent: "other" } : rawAct;
      // "can maya take it" was already turned into a question for the manager.
      if (absorbed && !grounded && ["pass_message", "ask_person"].includes(act.intent)) continue;
      if (grounded) covered.add(grounded);
      const part = grounded ?? (act.text && saidIn(act.text, msg.text) ? act.text : "");
      if (act.intent === "availability") {
        // One provider message has one inbox row. Read its complete availability once,
        // even if the interpreter split the same statement into multiple actions.
        if (capturedAvailability) continue;
        capturedAvailability = true;
        const mixed = clauses.length > 1 || acts.some((a) => a.intent !== "availability");
        const statement = mixed ? grounded ?? staffAvailabilityPart(msg.text, part, taskInstruction) : msg.text;
        if (!statement) {
          replies.push("Please send your availability in a separate text so I can keep the dates and hours together.");
          continue;
        }
        const captured = await this.captureStaffText(actor, msg, statement, sentAt, false, true);
        if (captured) {
          staffText = captured.staffText;
          replies.push(acknowledgement(actor, captured.reading));
        } else defer(part, grounded);
        continue;
      }
      const local = grounded && ((scopedWrites && explicitTaskPart(act.intent, grounded)) || rawAct === cover ||
        act.intent === "list_tasks" || act.intent === "other" && readOnlyPart(grounded));
      const result = await this.actions.run(act, local ? { ...ctx, text: grounded, only: true, earlier: [] } : ctx, index);
      if (!result.handled) {
        defer(part, grounded);
        agentTopic = result.topic ?? agentTopic;
        continue;
      }
      absorbed ||= !!result.absorbs;
      if (result.clarification) followUps.push(result.clarification);
      // "Nothing new" next to something new would contradict it.
      // Two readings of one request say the same thing: once is enough.
      const repeats = replies.some((r) => r.includes(result.reply));
      if (!repeats && (!held.length || !result.reply.startsWith("Nothing new"))) replies.push(result.reply);
      outbound.push(...(result.outbound ?? []));
    }
    if (clauses.length > 1) for (const clause of clauses.filter((part) => !covered.has(part))) defer(clause, clause);
    if (clarification && followUps.length === 1) clarification.next = followUps[0];
    if (!replies.length && (forAgent.length || needsRepeat.size)) return { topic: agentTopic };
    const rest = [...new Set(forAgent)].join("\n");
    if (needsRepeat.size) replies.push("I couldn’t finish the other part. Could you send it on its own?");
    if (!rest) return finish(replies.join("\n\n"), { staffText, outbound });
    // The agent gets only the part that is still open, so it can't redo what is already done.
    const turn = await this.agentTurn(actor, msg, rest, agentTopic, true);
    const reply = [...replies, turn.failed ? this.failureReply(turn) : turn.reply].join("\n\n");
    return finish(reply, { route: "agent", staffText, turn: { ...turn, failed: false }, attachments: turnAttachments(turn), outbound: [...outbound, ...turnRelays(turn)] });
  }

  private failureReply(turn: AgentTurnResult): string {
    const receipts = turn.toolResults.filter((r) => this.opts.registry.get(r.tool)?.mutating &&
      (r.ok || r.status === "uncertain" || r.status === "partial" || r.status === "awaiting_approval")).map(renderToolOutcome);
    return receipts.length ? [...new Set(receipts)].join("\n") + "\nI couldn't finish the rest." : TROUBLE_REPLY;
  }

  private async agentTurn(actor: Actor, msg: Message, text: string, topic?: Topic, partial = false) {
    // A model-selected fragment can drop "do not", a name or a condition. Never let that
    // fragment authorize a write, even if the words it kept all occur in the original.
    const allowed = msg.chatType === "group" ? this.groupRouting.read(msg.text).allowedTools : undefined;
    const allowedTools = partial ? (allowed ?? this.opts.registry.names()).filter((n) => this.opts.registry.get(n)?.mutating === false) : allowed;
    return this.opts.harness.handleMessage({
      ...(topic ? { coreTools: toolsForTopic(topic) } : {}),
      sessionId: sessionFor(msg),
      ...(msg.chatType === "dm" ? { approvalChannel: msg.channel } : {}),
      actor: msg.chatType === "group" ? { ...actor, group: groupFor(msg) } : { ...actor, directMessage: true },
      ...(allowedTools ? { allowedTools } : {}),
      text,
      messageId: `channel:${receiptKey(msg)}`,
      ...(partial ? { saveTurn: () => {} } : {}),
    });
  }

  private async captureStaffText(actor: Actor, msg: Message, text: string, sentAt: string, understoodOtherwise = false, saidAvailability = false) {
    if (!actor.employeeId || taskInstruction(text)) return undefined;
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
    const correction = !reading.schedulingRelated && isAvailabilityCorrection(text);
    // Read as availability but not a pattern the rules know: kept word for word for the manager's next schedule.
    const unsure = saidAvailability && /\b(?:work|free|available|availability|mornings?|afternoons?|evenings?|nights?|weekends?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b/i.test(text);
    if (!reading.schedulingRelated && !correction && !unsure) return undefined;
    // The model read this as something else ("and what are our hours"): only a plain, complete statement overrides it.
    if (understoodOtherwise && !correction && !reading.constraints.some((c) => c.status === "apply")) return undefined;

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
      reading: correction && /\b(?:actually|after all|never ?mind|no longer|instead|correction)\b/i.test(text)
        ? { ...reading, correction: true } : reading,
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
    return `Got it, ${first}. I've noted the change for your manager to review with the next schedule.`;
  }
  const describe = (status: string) => {
    const lines: string[] = [];
    const monthly = [];
    for (const c of reading.constraints) {
      if (c.status !== status) continue;
      if (c.kind !== "available" && c.employeeId === actor.employeeId && c.date && isMonthPattern(c.evidence)) {
        monthly.push(c);
      } else lines.push(describeForSender(c, actor.employeeId));
    }
    return [...lines, ...monthAvailabilityLines(monthly).map((line) => `you're ${line}`)];
  };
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
    parts.push(`Noted, ${first}. Your manager can review this when making the next schedule.`);
  }
  return parts.join(" ");
}

/** Keep genuine notes intact. Fold a generated assignment notice into the matching list entry. */
function withWaitingMessages(reply: string | null, held: PendingRelay[], scopedTaskList: boolean) {
  const delivered = held.map(renderRelay);
  const own = (reply ?? "").split("\n").filter((line) => !delivered.includes(line.trim()));
  const separate: string[] = [];
  for (const [index, row] of held.entries()) {
    const assignment = row.kind === "answered" && !row.requestId && /^(.+ gave you a task: )(#(\d+) .+)\.$/.exec(row.text);
    const exact = assignment ? own.findIndex(line => line.trim() === assignment[2]) : -1;
    if (exact >= 0) {
      own[exact] = delivered[index];
      continue;
    }
    // Scoped task lines include the current deadline and status. Keep those details when folding in the sender.
    const prefix = assignment && scopedTaskList ? "• #" + assignment[3] + " " : undefined;
    const current = prefix ? own.findIndex(line => line.startsWith(prefix) && line.includes(" · ")) : -1;
    if (assignment && current >= 0) own[current] = assignment[1] + own[current].slice(2);
    else separate.push(delivered[index]);
  }
  return [own.join("\n").trim(), separate.join("\n")].filter(Boolean).join("\n\n");
}

function joinList(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join("; ")} and ${items[items.length - 1]}`;
}
