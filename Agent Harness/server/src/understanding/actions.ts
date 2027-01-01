/**
 * Does what a text was understood to ask for. Every action re-checks the model's reading against the words
 * that were sent (grounding.ts), runs through the same tools and permissions as the agent, and replies from
 * the result, so a reply can't claim something that didn't happen.
 */
import { can } from "../access/levels";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { firstName, type PeopleMessenger, type Person } from "../channels/messenger";
import type { Outbound } from "../channels/relays";
import type { Channel, OutboxStatus } from "../channels/outbox";
import type { StaffTextStore } from "../channels/staffTexts";
import type { GroupShiftQuestion } from "../channels/groups";
import { reviewAvailabilityUpdates } from "../scheduling/intake/staffHistory";
import type { Actor, Employee, ScheduleDraft, Ticket } from "../contracts";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { groundedShare, stems } from "../tools/common";
import { addDays, WEEKDAYS, weekdayOf } from "../util/dates";
import { resolveRelativeDate } from "../utility/dateTime";
import { datesIn, decisionIn, implicitLeaveRequest, needsDecisionClarification, relayTextFor, saidIn, wordsToPass } from "./grounding";
import { coverageQuestion, FINISHED_AND_NOTIFY, needsCover, negatedTask, referencesExistingTask, retractedInstruction, safeCompletion, unrelatedDecision } from "./staffIntent";
import { isSimpleAcknowledgement } from "../harness/toolSelection";
import { operationDigest } from "../harness/executionLedger";
import type { Clarification, RelayFocus, TaskFocus } from "./clarifications";
import { assignmentCorrection, numberedTaskPair, statesAvailability } from "./requestParts";
import { deadlineReply, requestedDeadline } from "./taskDeadline";
import { NOT_ON_TEAM } from "./interpret";
import type { Act, Topic } from "./types";

export interface ActionContext {
  actor: Actor;
  /** The text as sent. */
  text: string;
  /** The sender's earlier texts in this conversation, oldest first. */
  earlier: string[];
  /** The assistant's recent replies, oldest first. */
  replies: string[];
  now: Date;
  today: string;
  timezone?: string;
  sessionId: string;
  messageKey: string;
  /** True when the text holds a single request. */
  only: boolean;
  topic?: Topic;
  /** Questions whose answer is delivered with this reply, so it isn't said twice. */
  delivered?: number[];
  taskFocus?: TaskFocus;
  channel?: Channel;
}

/** `handled: false` hands this part of the text to the agent. */
type HandledAction = { handled: true; reply: string; outbound?: Outbound[]; absorbs?: boolean; clarification?: Clarification };
export type ActionResult = HandledAction | { handled: false; topic?: Topic };

const taskStamp = (ticket: Ticket) => operationDigest([
  ticket.updatedAt, ticket.status, ticket.assigneeEmployeeId, ticket.title, ticket.description, ticket.dueDate, ticket.dueTime,
]);
const taskFocus = (ticket: Ticket): TaskFocus | undefined => ticket.assigneeEmployeeId
  ? { kind: "task_focus", ticketId: ticket.id, assigneeId: ticket.assigneeEmployeeId, stamp: taskStamp(ticket) } : undefined;
const reply = (text: string, ...outbound: (Outbound | undefined)[]): HandledAction =>
  ({ handled: true, reply: text, outbound: outbound.filter((o): o is Outbound => !!o) });
const clarify = (text: string, clarification: Clarification): HandledAction => ({ ...reply(text), clarification });
const AGENT: ActionResult = { handled: false };
const MESSAGING_RESTRICTED = reply("I can't send staff messages here under your current permissions. I didn't send anything.");
const isSelf = (who: string) => !who.trim() || /^(?:me|myself|i|self)$/i.test(who.trim());
const EVERYONE = /^(?:everyone|everybody|all|the team|team|staff|the staff|us|we)$/i;
/** Asked in `answer` when several questions are open; the next text only has to name one. */
const WHICH = "Which one is that for?";
/** "make a doc of our refund policy": the thing itself is wanted now. "remind me to make a doc" is a task. */
const MAKE_FILE = /^\W*(?:(?:hey|hi|ok|along|please|pls|can|could|would|you|i|need|want|to|just)\W+)*(?:make|create|write|draft|put together|generate|build|prepare|send|export|give)\b(?=.*\b(?:docs?|documents?|pdf|docx|word|spreadsheets?|excel|xlsx|csv|one.?pager|reports?|handouts?|flyers?|memo|checklists?|table)\b)(?!.*\b(?:tasks?\s+(?:to|for|called|named)|to-?do|remind)\b)/is;
/** "am I working friday", "who's on tomorrow": a question the saved schedule answers. */
const WHO_WORKS = /\b(?:(?:am|is|are|do|does|when|who(?:['’]?s)?|what (?:days?|times?|hours)|which days?)\b.{0,40}\b(?:work(?:s|ing)?|(?:on|in)(?=\W*$| shift| to(?:day|night|morrow)| tmrw| this| next| (?:mon|tue|wed|thu|fri|sat|sun))|scheduled|shifts?)|(?:my|whose) (?:shifts?|schedule|hours))\b/i;
/** Anything that asks for a new or different schedule, or who could step in, needs the solver or the agent. */
const SCHEDULE_CHANGE = /\b(?:make|create|generate|build|draft|redo|remake|plan|change|update|fix|swap|switch|cover|free|available|can|could|should|validate|check)\b/i;
/** Something at work is broken or has run out: someone has to deal with it, so it always becomes a ticket. */
const PROBLEM = /\b(?:is|are|'s|s|we're|were|got|keeps?|has|have|just)\s+(?:\w+\s+){0,2}(?:broken|broke|jammed|jamming|leaking|leaks?|clogged|flooded|not working|stopped working|ran out|out of (?!town|office|the|work|it|my|here|school))\b|\b(?:stopped working|isn['’]?t working|doesn['’]?t work|won['’]?t (?:turn on|start|open|close|print)|ran out of)\b/i;
const TO_EVERYONE = /^\W*(?:(?:hey|hi|ok|along|please|pls|can|could|would|you|u|also|and)\W+)*(?:tell|let|text|message|remind|inform|notify)\s+(?:the\s+)?(?:(?:whole|entire)\s+)?(?:team|staff|crew|everyone|everybody|all(?:\s+the)?\s+(?:tutors|staff|team))\b/i;
const MAKE_SCHEDULE = /\b(?:make|create|generate|build|draft|redo|remake|do|plan)\b(?:\W+[\w'’]+){0,4}\W+(?:schedule|roster|rota)\b/i;
/** "she's not able to do it" is a sentence about someone, not the name of a task. */
const NOT_A_TITLE = /^(?:an?\s+|the\s+|new\s+)*(?:task|to-?do|reminder|something)$|^(?:i|he|she|they|we|you|it|this|that)(?:['’]?(?:s|re|m|ll|ve|d))?\s+(?:is|are|was|not|can|can't|cant|could|wants?|needs?|has|have)\b/i;
/** "did alex say anything about …", "what did jordan ask me": looking back, never a new question for them. */
const LOOKING_BACK = /\b(?:did|has|have|what|any(?:thing)?)\b.{0,40}\b(?:say|said|ask(?:ed)?|answer(?:ed)?|repl(?:y|ied)|respond(?:ed)?|gotten back|get back|got back|mention(?:ed)?)\b/i;
const ABOUT_TASKS = /\b(?:tasks?|to-?dos?|(?:have|has|need|needs|left|still) to (?:do|finish)|my plate|my list)\b|\bworking on\W*$/i;
/** The person whose task list a reply showed ("You have 2 open tasks", "Maya has no open tasks"). */
const SHOWED_TASKS = /\b(You|The team|\p{Lu}[\p{L}'-]*) (?:have|has) (?:no|\d+)(?: open)? tasks?\b/u;

/** "wait, actually", "scratch that": something said before is being changed. */
const REVERSAL = /\b(?:actually|scratch that|never ?mind|nvm|(?:changed?|changing) my mind|on second thought|wait|take (?:that|it) back|turns out|after all|cancel|undo|revoke)\b/i;
/** "who sent that", right after someone's message or reminder arrived. */
const WHO_SENT = /\bwho(?:['’]?s)?\b.{0,12}\b(?:sen[dt]|said|wrote|asked|from|was|is)\b.{0,12}(?:\b(?:that|this|it)\b|$)/i;
const CAME_FROM = /(?:^|\n)(?:Reminder from ([\p{L}'-]+):|([\p{L}'-]+) (?:says|asks): )/u;
const TELLING = /\b(?:tell|let|text|message|remind|inform|ask)\b/i;
const WHEN_CAN = /\b(?:when|what (?:days?|hours|times?))\s+(?:(?:can|could)\b.{0,30}\bwork|(?:is|are|am)\b.{0,30}\b(?:free|available))\b|\bavailability\b/i;
const WHO_OFF = /\b(?:who(?:['’]?s|\s+is|\s+has|\s+all)?|any(?:one|body)|is|does|has|when(?:['’]?s| is)?)\b.{0,40}\b(?:off|on (?:vacation|leave|pto))\b/i;
const CANCEL_CLARIFICATION = /^(?:(?:actually|wait|sorry|please)[\s,]+)*(?:no(?:[, ]+thanks)?|nevermind|never mind|nvm|cancel(?: (?:it|that|this|the request))?|scratch (?:it|that|this)|(?:don['’]?t|do not) (?:send|change|rename)(?: (?:it|that|this))?)(?:,? please)?[\s.!]*$/i;
const SEND_CONFIRMED = /^(?:yes|yep|yeah|sure|send it|go ahead|yes,? (?:please|send it))[\s.!]*$/i;

export function isRelayClarificationDecision(pending: Clarification | undefined, raw: string): boolean {
  return !!pending && (pending.kind === "relay_recipient" || pending.kind === "relay_body" || pending.kind === "relay_confirm") &&
    (CANCEL_CLARIFICATION.test(raw.trim()) || SEND_CONFIRMED.test(raw.trim()));
}
const RELAY_STATUS = /^(?:did (?:it|that|the message) (?:go through|get sent|send)|did you send (?:it|that|the message)|(?:was|has) (?:it|that|the message) (?:been )?(?:sent|delivered))[\s.?!]*$/i;
const RELAY_RECIPIENT_STATUS = /^(?:did|has)\s+([\p{L}][\p{L}\p{M}'’-]*(?:[ \t]+[\p{L}][\p{L}\p{M}'’-]*){0,3})\s+(?:get|got|receive[ds]?|read|see|seen)\s+(?:it|that|(?:(?:my|the|that) )message)[\s.?!]*$/iu;
const RELAY_FOCUS_MS = 15 * 60_000;
const RELAY_STATE_TEXT = {
  held: "It’s held for their next DM with me. I haven’t included it in a reply yet.",
  included: "I included it in a reply to them. I can’t tell whether they received or read that reply.",
  scheduled: "It’s queued to send. The channel hasn’t confirmed a send.",
  sending: "The channel picked up the send request. I’m waiting for its result.",
  sent: "The messaging provider accepted it. I can’t tell whether they received or read it.",
  failed: "The send failed.",
  uncertain: "The send result was uncertain. I can’t verify whether they received it.",
  cancelled: "The queued send was cancelled.",
} satisfies Record<OutboxStatus | "held" | "included", string>;
const MESSAGE_START = /^(?:(?:hey|hi|ok(?:ay)?|please|pls|can you|could you|would you)[\s,]+)*(?:tell|text|message|notify|inform|let)(?:\s+|$)/i;
const RENAME_REQUEST = /\b(?:rename|(?:call|name)\s+(?:it|that|this|task|#)|(?:change|new) (?:the )?(?:title|name))\b/i;
const DUE_REQUEST = /\b(?:due|deadline|move|reschedule|postpone|push (?:it|that|this|back|out))\b/i;
const NEW_REQUEST = /^(?:(?:hey|hi|ok(?:ay)?|actually|instead|and|also|please|pls)[\s,.]+)*(?:\/\w+|(?:who|what|when|where|why|how|can|could|would|should|do|does|did|is|are|am)\b|(?:my|our)\s+(?:tasks?|schedule|day|shifts?|messages?|bookings?|reminders?)\b|(?:show|list|check|read)\s+(?:me\s+)?(?:my|our|the|all)\s+(?:tasks?|schedule|shifts?|messages?|bookings?|reminders?|hours|files?|email|inbox)\b|(?:add|create|make|start|stop|draft|write|generate|move|rename|reopen|mark|assign|close|complete|finish|approve)\b.{0,35}(?:#\s*\d+|\b(?:tasks?|tickets?|reminders?|briefings?|bookings?|shifts?|schedules?|emails?|documents?|spreadsheets?)\b)|(?:ask|tell|text|message|notify|inform|remind|book|reschedule|send)\b)/i;

export class Actions {
  constructor(private readonly deps: {
    messenger: PeopleMessenger; registry: ToolRegistry; staffTexts?: StaffTextStore; employees?: (actor: Actor) => Promise<Employee[]>;
    outboxRelayStatus?: (actor: Actor, channel: Channel, recipientId: string, id: number) => OutboxStatus | undefined;
  }) {}

  private mayMessage(ctx: ActionContext): boolean {
    return this.deps.registry.allowsWithoutApproval("message_person", ctx.actor, ctx.sessionId);
  }

  async runNumberedTaskPair(ctx: ActionContext): Promise<HandledAction | undefined> {
    if (negatedTask(ctx.text)) return;
    const pair = numberedTaskPair(ctx.text);
    if (!pair) return;
    if (pair.conditional) return reply("I left both tasks unchanged. Tell me which changes to make once the condition is met.");
    const { updates } = pair;
    if (updates[0].ticketId === updates[1].ticketId) {
      return reply(`Both changes point to #${updates[0].ticketId}. Which change should I make first?`);
    }
    const plan = updates.map((update) => ({ ...update, deadline: update.due ? deadlineReply(update.due, ctx.today) : undefined }));
    const invalidDue = plan.find((item) => item.deadline && !item.deadline.date && !item.deadline.time);
    if (invalidDue) return reply(`I left both tasks unchanged. What date or time should #${invalidDue.ticketId} be due?`);
    const results: HandledAction[] = [];
    for (const [index, update] of plan.entries()) {
      const act: Act = {
        intent: "change_task", text: update.text, task: "", person: "", answer: "none",
        change: update.due ? "due" : "done", due: update.due ?? "",
      };
      const fallback = reply(`I couldn’t verify a change to #${update.ticketId}.`);
      try {
        const result = await this.changeTask(act, { ...ctx, text: update.text, only: true, earlier: [], replies: [], taskFocus: undefined },
          index, { ticketId: update.ticketId, due: update.deadline });
        results.push(result.handled ? result : fallback);
      } catch {
        results.push(fallback);
      }
    }
    return reply(results.map((result) => result.reply).join("\n\n"), ...results.flatMap((result) => result.outbound ?? []));
  }

  async correctAssignment(ctx: ActionContext): Promise<HandledAction | undefined> {
    const correction = assignmentCorrection(ctx.text);
    if (!correction) return;
    const focus = ctx.taskFocus;
    if (!focus) return reply("Which task should I reassign? Send the task number and who should take it.");
    if (!can(ctx.actor, "tasks.edit_team")) return reply("A lead or manager can reassign a task. I left it unchanged.");
    const people = await this.deps.messenger.team(ctx.actor);
    const exact = (name: string) => people.filter((p) =>
      [p.fullName, firstName(p.fullName)].some((label) => label.toLowerCase() === name.toLowerCase()));
    const to = exact(correction.to);
    const from = exact(correction.from);
    if (to.length !== 1 || from.length !== 1) {
      return clarify(`I couldn’t match both names to one teammate each. Please use their full names for task #${focus.ticketId}.`, focus);
    }
    if (from[0].employeeId !== focus.assigneeId || to[0].employeeId === focus.assigneeId) {
      return reply(`That doesn’t match the last assignment I verified for #${focus.ticketId}. I left it unchanged.`);
    }
    const recipient = to[0];
    const act: Act = { intent: "change_task", text: ctx.text, task: "", person: recipient.fullName, answer: "none", change: "assign", due: "" };
    const result = await this.changeTask(act, ctx, 0, { ticketId: focus.ticketId, assignment: { recipient, focus } });
    return result.handled ? result : undefined;
  }

  /** Resume only the exact slot the previous reply asked for. An unmarked message body needs confirmation. */
  async resume(pending: Clarification, ctx: ActionContext): Promise<HandledAction | undefined> {
    const text = ctx.text.trim();
    if (pending.kind === "task_focus") return;
    if (pending.kind === "relay_status") return this.relayStatus(pending, ctx);
    if (CANCEL_CLARIFICATION.test(text)) return reply("Okay, I dropped that request.");

    if (pending.kind === "relay_recipient") {
      if (RELAY_STATUS.test(text)) return clarify("Nothing has been sent. Who should I tell?", pending);
      if (SEND_CONFIRMED.test(text)) return clarify("Who should I tell?", pending);
      const target = text.replace(/^(?:(?:send (?:it|that) to|tell|to)\s+)/i, "")
        .replace(/^@|[.!]+$|,?\s+(?:please|pls)$/gi, "").trim();
      // Resolve a whole name as written, never a name merely mentioned in a sentence.
      if (!/^[\p{L}][\p{L}'’\p{M}-]*(?:\s+[\p{L}][\p{L}'’\p{M}-]*){0,4}$/u.test(target)) return;
      const people = await this.deps.messenger.team(ctx.actor);
      const named = people.filter((p) => [p.fullName, firstName(p.fullName)].some((n) => n.toLowerCase() === target.toLowerCase()));
      if (!named.length && !/^(?:the|my|our) (?:manager|boss|owner)$/i.test(target)) return;
      if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
      const who = await this.person(target, ctx);
      if ("ask" in who) return clarify(who.ask, pending);
      if (pending.body) return this.resumedRelay(who.person, pending.body, ctx);
      return clarify(`What should I tell ${who.person.name}?`, { kind: "relay_body", recipientId: who.person.employeeId });
    }
    if (pending.kind === "relay_body" || pending.kind === "relay_confirm") {
      const statusTarget = RELAY_RECIPIENT_STATUS.exec(text)?.[1];
      if (RELAY_STATUS.test(text) || statusTarget) {
        try {
          if (statusTarget && !await this.matchesRelayRecipient(ctx.actor, pending.recipientId, statusTarget)) return;
        } catch {
          return clarify("I couldn’t verify who you meant. There’s still a message waiting for your reply.", pending);
        }
        return clarify(pending.kind === "relay_confirm"
          ? "Nothing has been sent. Reply yes to send the message, or cancel to drop it."
          : "Nothing has been sent. I’m still waiting for the message you want me to pass on.", pending);
      }
      const explicit = /^(?:say\s*[,:]?\s+|the message is\s*[:,]?\s*|message\s*:\s*)(\S[\s\S]*)$/i.exec(text)?.[1]
        ?? /^(?:"([^"]+)"|“([^”]+)”)$/u.exec(text)?.slice(1).find(Boolean);
      const confirmed = SEND_CONFIRMED.test(text);
      if (pending.kind === "relay_confirm" && !confirmed && !explicit) return;
      if (!explicit && !confirmed && (NEW_REQUEST.test(text) || statesAvailability(text) || PROBLEM.test(text) || isSimpleAcknowledgement(text) || /[?\n]/.test(text))) return;
      if (pending.kind === "relay_body" && confirmed && !explicit) {
        return clarify("I’m still waiting for the message you want me to pass on.", pending);
      }
      if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
      const to = (await this.deps.messenger.team(ctx.actor)).find((p) => p.employeeId === pending.recipientId);
      if (!to || to.employeeId === ctx.actor.employeeId) return reply("I couldn’t verify that teammate. Who should I tell?");
      if (explicit) return this.resumedRelay(to, explicit, ctx);
      if (pending.kind === "relay_confirm") return this.resumedRelay(to, pending.body, ctx);
      if (text.length > 1000 || retractedInstruction(text)) return;
      return clarify(`Tell ${to.name} “${text}”? Reply yes to send it.`, { kind: "relay_confirm", recipientId: to.employeeId, body: text });
    }

    const explicitTitle = /^(?:(?:call it|rename it to|the new (?:name|title) is)\s+)(.+)$/i.exec(text)?.[1]
      ?? /^(?:"([^"]+)"|“([^”]+)”)$/u.exec(text)?.slice(1).find(Boolean);
    const title = (explicitTitle ?? text).replace(/^["“]|["”.!]+$/g, "").trim();
    const due = pending.kind === "task_deadline" ? deadlineReply(text, ctx.today) : undefined;
    const rename = pending.kind === "task_rename" && title.length >= 3 && title.length <= 120 && !/[?\n]/.test(text)
      && (explicitTitle || (!isSimpleAcknowledgement(text) && !NEW_REQUEST.test(text) && !statesAvailability(text) &&
        !PROBLEM.test(text) && !negatedTask(text) && !/^(?:yep|yeah|yes|no|sure|go ahead)[\s.!]*$/i.test(text)));
    if (!rename && !due?.date && !due?.time) return;
    if (due?.time && !due.date && pending.kind === "task_deadline" && pending.date) due.date = pending.date;
    const act: Act = {
      intent: "change_task", person: "", text: rename ? title : text, answer: "none",
      task: "", change: rename ? "rename" : "due", due: text,
    };
    const result = await this.changeTask(act, ctx, 0, { ticketId: pending.ticketId, title: rename ? title : undefined, due });
    return result.handled ? result : undefined;
  }

  private async resumedRelay(to: Person, body: string, ctx: ActionContext): Promise<HandledAction> {
    const sent = await this.deps.messenger.say(ctx.actor, to, body);
    const result = reply(sent.reply, sent.outbound);
    if (!sent.receipt || !ctx.only || !ctx.actor.employeeId) return result;
    return { ...result, clarification: {
      kind: "relay_status", recipientId: to.employeeId, receipt: sent.receipt, until: ctx.now.getTime() + RELAY_FOCUS_MS,
    } };
  }

  private async matchesRelayRecipient(actor: Actor, recipientId: string, target: string): Promise<boolean> {
    if (/^(?:he|she|they)$/i.test(target)) return true;
    const matches = (await this.deps.messenger.team(actor)).filter((person) =>
      [person.fullName, firstName(person.fullName)].some((label) => label.toLowerCase() === target.toLowerCase()));
    return matches.length === 1 && matches[0].employeeId === recipientId;
  }

  private async relayStatus(focus: RelayFocus, ctx: ActionContext): Promise<HandledAction | undefined> {
    const target = RELAY_RECIPIENT_STATUS.exec(ctx.text.trim())?.[1];
    if (!target && !RELAY_STATUS.test(ctx.text.trim())) return;
    if (!ctx.actor.employeeId || !ctx.channel || focus.until <= ctx.now.getTime()) {
      return reply("I don’t have a current status for that message.");
    }
    try {
      if (target && !await this.matchesRelayRecipient(ctx.actor, focus.recipientId, target)) return;
      const { kind, id } = focus.receipt;
      const state = kind === "held"
        ? this.deps.messenger.heldRelayStatus(ctx.actor.companyId, focus.recipientId, id)
        : this.deps.outboxRelayStatus?.(ctx.actor, ctx.channel, focus.recipientId, id);
      if (state) return clarify(RELAY_STATE_TEXT[state], focus);
    } catch {
      // A transient lookup failure doesn't affect the original relay or authorize a retry.
    }
    return clarify("I couldn’t verify the status of that message.", focus);
  }

  async run(act: Act, ctx: ActionContext, index: number): Promise<ActionResult> {
    if (ctx.only) {
      const changed = await this.changedMind(act, ctx) ?? await this.readAvailability(act, ctx);
      if (changed) return changed;
    }
    // "let the whole team know …" is for everyone, whichever single person the model picked.
    if (ctx.only && TO_EVERYONE.test(ctx.text)) return this.tellEveryone(act, ctx);
    // "am I working friday", "is maya on wednesday": the saved schedule knows, whatever the text was read as.
    if (ctx.only && ["other", "ask_person", "check_messages", "list_tasks"].includes(act.intent) && this.asksWhoWorks(ctx)) return this.readSchedule(ctx);
    const sender = ctx.only && WHO_SENT.test(ctx.text) ? CAME_FROM.exec(ctx.replies.at(-1) ?? "") : null;
    if (sender) return reply(`That was from ${sender[1] ?? sender[2]}.`);
    switch (act.intent) {
      case "pass_message": return this.passMessage(act, ctx);
      case "ask_person": return this.askPerson(act, ctx);
      case "answer_request": return this.answerRequest(act, ctx);
      case "check_messages": return this.checkMessages(act, ctx);
      case "list_tasks": return this.listTasks(act, ctx);
      case "create_task": return this.createTask(act, ctx, index);
      case "change_task": return this.changeTask(act, ctx, index);
      default:
        if (!ctx.only) return AGENT;
        if (PROBLEM.test(ctx.text) && !/\?|^\W*(?:what|who|when|where|why|how|did|is|are|was)\b/i.test(ctx.text) && ctx.text.length <= 160) return this.reportProblem(ctx, index);
        if (/^\W*(?:what|whats|what's|show|list|anything|do i)\b/i.test(ctx.text) && ABOUT_TASKS.test(ctx.text)) return this.listTasks(act, ctx);
        return AGENT;
    }
  }

  // ── People ──

  private async person(who: string, ctx: ActionContext): Promise<{ person: Person } | { ask: string }> {
    const found = await this.deps.messenger.find(ctx.actor, who);
    if (found.status === "found") return { person: found.person };
    if (found.status === "ambiguous") return { ask: `Which one do you mean: ${found.names.join(" or ")}?` };
    if (found.status === "self") return { ask: "That would go to you. Who should I send it to?" };
    return { ask: who === NOT_ON_TEAM ? "I don't see that person on the team list. Who did you mean?" : `I don't see "${who}" on the team list. Who did you mean?` };
  }

  /**
   * "Wait, actually no, I need Maya Friday" after a yes. Without this the day stays marked off and Maya still
   * hears yes. It has to point at one decision, by person, date or right after it, and say the opposite.
   */
  private async changedMind(act: Act, ctx: ActionContext): Promise<ActionResult | undefined> {
    if (["create_task", "list_tasks"].includes(act.intent) || MAKE_SCHEDULE.test(ctx.text) || /\?\s*$/.test(ctx.text)) return undefined;
    let decided = await this.deps.messenger.decidedBy(ctx.actor);
    if (!decided.length) return undefined;
    const t = ctx.text.replace(/[‘’]/g, "'");
    const named = (await this.namedIn(ctx)).filter((p) => p.employeeId !== ctx.actor.employeeId);
    const dates = datesIn(t.replace(/\b(\w+day)'?s\b/gi, "$1"), ctx.today);
    if (named.length) decided = decided.filter((r) => named.some((p) => p.employeeId === r.fromEmployeeId));
    if (dates.length) decided = decided.filter((r) => r.dates.some((d) => dates.includes(d)));
    const last = ctx.replies.at(-1) ?? "";
    const justNow = decided.filter((r) => new RegExp(`(?:tell|told) ${r.fromName}\\b`, "i").test(last));
    if (decided.length > 1 && justNow.length) decided = justNow.slice(-1);
    if (decided.length !== 1) return undefined;
    const [request] = decided;
    if (request.kind === "time_off" && dates.length && (request.dates.length !== dates.length ||
      !dates.every((day) => request.dates.includes(day)))) return undefined;
    if (this.deps.messenger.waitingFor(ctx.actor).some((r) => r.fromEmployeeId === request.fromEmployeeId)) return undefined;

    const reversal = REVERSAL.test(t);
    const off = /\b(?:off|leave)\b/i.test(t);
    const needed = new RegExp(`(?<!\\bno )(?<!don't )\\bneed(?:s|ed)?\\s+(?:her|him|them|${request.fromName})\\b|\\bshort(?:[- ]?staffed)?\\b`, "i").test(t);
    const points = dates.length ? (named.length > 0 || reversal || justNow.length > 0) && (off || needed || reversal) : reversal && (named.length > 0 || justNow.length > 0);
    // "actually tell maya to bring the keys" is a new message.
    if (!points || (TELLING.test(t) && !off && !needed)) return undefined;
    if (needsDecisionClarification(t)) return reply("I haven't changed that decision. Is that a definite yes or no?");
    const said = decisionIn(t, act.answer);
    const next = request.decision === "yes" ? "no" : "yes";
    const agrees = next === "no"
      ? (said === "no" || needed || /\b(?:cancel|undo|revoke|take (?:that|it) back)\b/i.test(t)) && !/\b(?:can't|cant|cannot|won't|wont)\s+(?:work|come|make|be)\b/i.test(t)
      : said === "yes" || (said !== "no" && /\bcan\s+(?:have|take|go|leave|get)\b/i.test(t));
    if (!agrees) return undefined;
    if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
    const done = await this.deps.messenger.revise(ctx.actor, request, next, wordsToPass(ctx.text, "", true));
    return reply(done.reply, done.outbound);
  }

  /** "when can maya work", "who's off friday": from the roster, approved days off and the person's own texts. */
  private async readAvailability(act: Act, ctx: ActionContext): Promise<ActionResult | undefined> {
    if (!this.deps.employees || !["other", "availability", "ask_person", "check_messages"].includes(act.intent)) return undefined;
    if (TELLING.test(ctx.text) || MAKE_SCHEDULE.test(ctx.text) || /\b(?:can|could|may) i\b.{0,30}\boff\b/i.test(ctx.text)) return undefined;
    const when = WHEN_CAN.test(ctx.text) && !/\b(?:meet|students?|customers?|we|you)\b/i.test(ctx.text);
    const off = !when && WHO_OFF.test(ctx.text) && !/\b(?:turn|switch|take|day off work policy|percent|%|sale)\b/i.test(ctx.text);
    if (!when && !off) return undefined;
    const named = await this.namedIn(ctx);
    const self = /\b(?:i|me|my)\b/i.test(ctx.text) && !named.length;
    const wholeTeam = off && !named.length && /\b(?:who|whos|who's|any(?:one|body))\b/i.test(ctx.text.replace(/’/g, "'"));
    if (named.length > 1 || (!named.length && !self && !wholeTeam)) return undefined;
    const id = named[0]?.employeeId ?? (self ? ctx.actor.employeeId : undefined);
    if (id !== ctx.actor.employeeId && ctx.actor.role !== "manager") return undefined;
    const people = (await this.deps.employees(ctx.actor)).filter((e) => (id ? e.id === id : true));
    if (id && !people.length) return undefined;
    const upcoming = (e: Employee) => [...new Set((e.approvedTimeOff ?? []).map((o) => o.date))].filter((d) => d >= ctx.today);
    const subject = (e: Employee) => (e.id === ctx.actor.employeeId ? "You" : firstName(e.name));
    if (off) {
      const days = datesIn(ctx.text, ctx.today);
      const day = days.length === 1 && !/\bweek\b/i.test(ctx.text) ? days[0] : undefined;
      if (days.length && !day) return undefined;
      const lines = people.flatMap((e) => { const d = upcoming(e).filter((x) => !day || x === day); return d.length ? [`${subject(e)}: ${d.map(shortDate).join(", ")}`] : []; });
      const span = day ? shortDate(day) : "coming up";
      if (!lines.length) return reply(id ? `${subject(people[0])} ${id === ctx.actor.employeeId ? "have" : "has"} no approved time off ${day ? `on ${span}` : span}.` : `No one has approved time off ${day ? `on ${span}` : span}.`);
      return reply(`Approved time off:\n${lines.join("\n")}`);
    }
    const [e] = people;
    if (!e) return undefined;
    const hours = new Map<string, string[]>();
    for (const w of e.availability) {
      const span = `${shortTime(w.start)}–${shortTime(w.end)}`;
      hours.set(span, [...(hours.get(span) ?? []), `${w.day[0].toUpperCase()}${w.day.slice(1, 3)}`]);
    }
    const updates: string[] = [];
    if (this.deps.staffTexts && ctx.timezone) {
      const rows = this.deps.staffTexts.history(ctx.actor.companyId, ctx.now.toISOString(), e.id);
      updates.push(...reviewAvailabilityUpdates(rows, e, {
        companyId: ctx.actor.companyId, now: ctx.now, timezone: ctx.timezone,
      }));
    }
    const you = e.id === ctx.actor.employeeId;
    return reply([
      hours.size ? `${subject(e)} can usually work:\n${[...hours].map(([span, days]) => `${days.join(", ")} ${span}`).join("\n")}` : `I don't have usual hours for ${you ? "you" : subject(e)}.`,
      ...(upcoming(e).length ? [`Approved off: ${upcoming(e).map(shortDate).join(", ")}`] : []),
      ...(updates.length ? [`Texted availability:\n${updates.join("\n")}`] : []),
    ].join("\n"));
  }

  /** Teammates named in the text itself ("mayas tasks"), whoever the reading picked. */
  private async namedIn(ctx: ActionContext): Promise<Person[]> {
    const said = new Set(ctx.text.toLowerCase().replace(/[‘’]/g, "'").match(/[\p{L}]+(?:'[\p{L}]+)*/gu) ?? []);
    return (await this.deps.messenger.team(ctx.actor)).filter((p) => {
      const name = firstName(p.fullName).toLowerCase();
      return said.has(name) || said.has(`${name}s`) || said.has(`${name}'s`);
    });
  }

  /** Never let the model select a recipient mentioned only in the body or in an old conversation. */
  private async relaySource(ctx: ActionContext, to: Person): Promise<string | undefined> {
    const manager = await this.deps.messenger.find(ctx.actor, "the manager");
    const managerTarget = manager.status === "found" && manager.person.employeeId === to.employeeId;
    return relayTextFor(ctx.text, to.name, { manager: managerTarget, fullName: to.fullName, priorReply: ctx.replies.at(-1) });
  }

  private async groundedAssignee(ctx: ActionContext, to: Person) {
    const named = await this.namedIn(ctx);
    if (named.length) {
      if (negatedTask(ctx.text)) return false;
      const pattern = /\b(?:(?:give|have|get|ask|tell|remind|assign|reassign|let)\s+(?:to\s+)?([\p{L}'-]+)|(?:can|could|will)\s+([\p{L}'-]+)\s+(?:please\s+)?(?:take|do|handle)|(?:to|for)\s+([\p{L}'-]+)(?=\s*(?:(?:instead|please|pls)\s*)?[.?!]*$))/giu;
      const words = [...ctx.text.matchAll(pattern)].map((m) => (m[1] ?? m[2] ?? m[3]).toLowerCase());
      const target = named.filter((p) => words.includes(firstName(p.fullName).toLowerCase()));
      const possible = target.length ? target : named;
      return possible.length === 1 && possible[0].employeeId === to.employeeId;
    }
    if (/\b(?:manager|boss|owner|supervisor)\b/i.test(ctx.text)) {
      const manager = await this.deps.messenger.find(ctx.actor, "the manager");
      return manager.status === "found" && manager.person.employeeId === to.employeeId;
    }
    // Follow-up answers to "what should I call Maya's task?" or "give it to her".
    const recent = [...ctx.earlier.slice(-1), ...ctx.replies.slice(-1)].join("\n");
    const prior = await this.namedIn({ ...ctx, text: recent });
    const byTask = this.deps.messenger.waitingFor(ctx.actor).filter((r) => r.handoff);
    if (byTask.length === 1 && byTask[0].handoff?.toEmployeeId === to.employeeId) return true;
    return prior.length === 1 && prior[0].employeeId === to.employeeId;
  }

  /**
   * "so yes or no?" is read by the model as asking or telling the manager something new. A new message names
   * someone or is about the sender; a few words that do neither follow up on the last question they asked.
   */
  private async followsUp(act: Act, ctx: ActionContext): Promise<boolean> {
    const before = this.deps.messenger.askedBy(ctx.actor).at(-1);
    if (!before) return false;
    // "So yes or no?" brings nothing new. "what subject do i like teaching" is its own question.
    const asked = stems(before.text);
    const short = [...stems(ctx.text)].filter((s) => !asked.has(s)).length <= 2;
    if (short && act.intent === "ask_person" && act.text && !saidIn(act.text, ctx.text) && saidIn(act.text, before.text)) return true;
    return ctx.text.trim().split(/\s+/).length <= 5 && !/\b(?:i|me|my|we|us|our|he|she|him|her|them|tell|ask|check|let|manager|boss)\b/i.test(ctx.text) &&
      /\?|\b(?:yes|no\w?|approved|or|so|and|well|news|update)\b/i.test(ctx.text) && !(await this.namedIn(ctx)).length;
  }

  private async passMessage(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
    if (await this.followsUp(act, ctx)) return this.checkMessages({ ...act, person: "", text: "" }, { ...ctx, topic: undefined });
    // "maya wanted to set a task": about a task, with nothing to pass on.
    if (ctx.only && !TELLING.test(ctx.text) && /\b(?:set|add|make|create|give)\b.{0,12}\b(?:task|to-?do|reminder)\b/i.test(ctx.text)) return this.createTask({ ...act, task: "", due: "" }, ctx, 0);
    // "have jamie call the repair guy tmrw" gives Jamie a job.
    const job = ctx.only && can(ctx.actor, "tasks.assign_others") ? /^\W*(?:(?:hey|hi|ok|also|please|pls|and|can|could|you|u)\W+)*(?:have|get)\s+[\p{L}'-]+\s+(?:to\s+)?(?!to\b)(\p{L}.{4,})$/iu.exec(ctx.text)?.[1] : undefined;
    if (job && (await this.namedIn(ctx)).length === 1) {
      const due = /\b(?:by\s+|on\s+|before\s+)?((?:today|tonight|tomorrow|tmrw|tmr|(?:next\s+|this\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day)(?:\s+(?:morning|afternoon|evening|night))?(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm))?)\W*$/i.exec(job);
      return this.createTask({ ...act, task: due ? job.slice(0, due.index).trim() : job, due: due?.[1] ?? "" }, ctx, 0);
    }
    if (!act.person) {
      const command = MESSAGE_START.exec(ctx.text);
      const rest = command && ctx.text.slice(command[0].length).trim();
      const missing = rest !== null && /^\s*(?:(?:someone|somebody|a teammate)(?:\s+know)?(?:[\s,:]+(?:that\s+)?([\s\S]+))?)?[.!]*$/i.exec(rest);
      if (ctx.only && missing && !retractedInstruction(ctx.text)) {
        return clarify("Who should I tell?", { kind: "relay_recipient", body: missing[1]?.trim() ?? "" });
      }
      return reply("Who should I tell?");
    }
    if (/\be-?mail\b/i.test(ctx.text) && !(await this.namedIn(ctx)).length) return { handled: false, topic: "email" };
    if (EVERYONE.test(act.person)) return this.tellEveryone(act, ctx);
    const who = await this.person(act.person, ctx);
    if ("ask" in who) return reply(who.ask);
    const source = await this.relaySource(ctx, who.person);
    if (!source) {
      const target = MESSAGE_START.test(ctx.text)
        ? ctx.text.replace(MESSAGE_START, "").replace(/^@|\s+know[.!?]*$|[.!?]+$/gi, "").trim()
        : "";
      const names = [who.person.name, who.person.fullName, act.person].map((name) => name.toLowerCase());
      if (ctx.only && names.includes(target.toLowerCase()) && !retractedInstruction(ctx.text)) {
        return clarify(`What should I tell ${who.person.name}?`, { kind: "relay_body", recipientId: who.person.employeeId });
      }
      return reply("I haven't sent a message. Who should I tell, and what should I say?");
    }
    // A small model can classify “ask Priya if she can” as a one-way message. Keep the
    // question and its reply thread, including the link to the earlier shift request.
    if (/^(?:(?:hey|hi|ok|please|pls|can you|could you|would you|can u)[,\s]+)*ask\s+/i.test(source)) {
      return this.askPerson({ ...act, intent: "ask_person" }, ctx);
    }
    const words = wordsToPass(source, act.text, source !== ctx.text || ctx.only);
    // "tell maya yes" answers Maya's open question, if she has one the sender has seen.
    const open = this.deps.messenger.waitingFor(ctx.actor).filter((r) => r.fromEmployeeId === who.person.employeeId);
    if (open.length && decisionIn(words, act.answer) !== "other") return this.answerRequest({ ...act, person: who.person.fullName }, ctx);
    // "tell jordan priya's got him covered" answers "can someone cover my shift?" in other words.
    const about = [...stems(words)];
    if (open.length === 1 && open[0].kind === "question" && !open[0].handoff && about.some((s) => stems(open[0].text).has(s))) {
      const done = await this.deps.messenger.answer(ctx.actor, open[0], "other", words);
      return reply(done.reply, done.outbound);
    }
    if (!stems(words).size && words.split(/\s+/).length < 2 && /^(?:that|this|it|him|her|them)$/i.test(words)) {
      return reply(`What should I tell ${who.person.name}?`);
    }
    return this.resumedRelay(who.person, words, ctx);
  }

  private async tellEveryone(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
    if (!can(ctx.actor, "people.broadcast")) return reply("Only a lead or manager can message the whole team. I can pass it on to one person. Who should I tell?");
    const source = relayTextFor(ctx.text, "", { broadcast: true });
    if (!source) return reply("I haven't sent a team message. Who should I tell?");
    const words = wordsToPass(source, ctx.only ? "" : act.text, ctx.only || source !== ctx.text);
    const others = (await this.deps.messenger.team(ctx.actor)).filter((p) => p.employeeId !== ctx.actor.employeeId);
    const sent = others.map((p) => ({ p, ...this.deps.messenger.deliver(ctx.actor.companyId, {
      toEmployeeId: p.employeeId, toName: p.name, fromName: firstName(ctx.actor.displayName), text: words, kind: "said",
    }) }));
    const reached = sent.filter((s) => s.reached).map((s) => s.p.name);
    const missed = sent.filter((s) => !s.reached).map((s) => s.p.name);
    if (!reached.length) return reply(this.deps.messenger.unavailable("anyone else on the team"));
    return reply(`I'll tell ${missed.length ? reached.join(", ") : "everyone"}: "${words}".${this.deps.messenger.promise("Each of them")}` +
      (missed.length ? " " + this.deps.messenger.unavailable(missed.join(", ")) : ""), ...sent.map((s) => s.outbound));
  }

  /** "The printer is jammed again": filed for the nearest manager in the sender's words. */
  private async reportProblem(ctx: ActionContext, index: number): Promise<ActionResult> {
    const above = await this.deps.messenger.find(ctx.actor, "the manager");
    const boss = above.status === "found" && ctx.actor.role !== "manager" ? above.person : undefined;
    const assignee = boss?.employeeId ?? ctx.actor.employeeId;
    if (!assignee) return AGENT;
    const plain = ctx.text.replace(/^\W*(?:(?:hey|hi|ok|along|btw|fyi|um|the|our)\W+)*/i, "").replace(/[\s.!]+$/, "");
    const title = `${plain[0]?.toUpperCase() ?? ""}${plain.slice(1)}`.slice(0, 120);
    const known = (await this.deps.registry.execute("create_ticket", { title, assignee }, this.toolContext(ctx, `problem${index}`)));
    if (!known.ok) return AGENT;
    const { ticket, deduplicated } = known.output as { ticket: Ticket; deduplicated: boolean };
    if (deduplicated) return reply(`${boss?.name ?? "You"} already ${boss ? "has" : "have"} that one: #${ticket.id} ${ticket.title}.`);
    const told = boss && this.mayMessage(ctx) ? this.deps.messenger.deliver(ctx.actor.companyId, {
      toEmployeeId: boss.employeeId, fromName: firstName(ctx.actor.displayName), kind: "answered",
      text: `${firstName(ctx.actor.displayName)} reported a problem: #${ticket.id} ${ticket.title}.`,
    }) : undefined;
    return reply(`Thanks for the heads up. I filed #${ticket.id} ${ticket.title}${boss ? ` for ${boss.name}` : ""}.`, told?.outbound);
  }

  private async askPerson(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
    if (await this.followsUp(act, ctx)) return this.checkMessages({ ...act, person: "", text: "" }, { ...ctx, topic: undefined });
    if (LOOKING_BACK.test(ctx.text) && !/\b(?:ask|tell|check with)\s+(?:the\s+)?(?:manager|boss|\p{L}+)\s+(?:if|whether|what|when|why|how)\b/iu.test(ctx.text)) return this.checkMessages(act, ctx);
    // The reading repeated an old question the sender didn't ask again.
    const before = this.deps.messenger.askedBy(ctx.actor);
    if (act.text && !saidIn(act.text, ctx.text) && before.some((r) => saidIn(act.text, r.text))) return AGENT;
    const implied = needsCover(ctx.text) || implicitLeaveRequest(ctx.text);
    const who = await this.person(implied ? "the manager" : act.person || "the manager", ctx);
    // The top of the company asking "the manager" is really talking to the assistant.
    if ("ask" in who) return isSelf(act.person) || /manager|boss|owner/i.test(act.person) ? AGENT : reply(who.ask);
    const source = implied ? ctx.text : await this.relaySource(ctx, who.person);
    if (!source) return reply("I haven't asked anyone. Who should I ask, and what should I say?");
    let question = asQuestion(wordsToPass(source, act.text, ctx.only || source !== ctx.text));
    // "ask priya if she can" right after Jordan's question: on its own it means nothing to Priya.
    if (!stems(question.replace(/\b(?:if|whether|can|could|would|will|is|able|free|to|do|it|that|this|he|she|they|you|instead|please)\b/gi, "")).size) {
      const waiting = this.deps.messenger.waitingFor(ctx.actor);
      const about = waiting.length === 1 && waiting[0].fromEmployeeId !== who.person.employeeId
        ? coverageQuestion(waiting[0], ctx.timezone ?? "UTC") : undefined;
      if (!about) return reply(`What should I ask ${who.person.name} about?`);
      question = about;
    }
    const sent = await this.deps.messenger.ask(ctx.actor, who.person, question);
    return reply(sent.reply, sent.outbound);
  }

  private async answerRequest(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
    const waiting = this.deps.messenger.waitingFor(ctx.actor);
    let open = waiting.filter((r) => r.kind !== "time_off" || (r.dates.length > 0 && r.dates.every((date) => date >= ctx.today)));
    if (waiting.length && !open.length) return reply("That time-off request has already passed. I haven't marked any days off.");
    if (!open.length) return AGENT;
    if (unrelatedDecision(ctx.text)) return this.checkMessages({ ...act, person: "", text: "" }, { ...ctx, topic: undefined });
    // With several people waiting, a name counts only if the sender said it or their last reply was about one
    // person. A yes sent to the wrong person is worse than one more short question.
    const named = (await this.namedIn(ctx)).filter((p) => p.employeeId !== ctx.actor.employeeId);
    const explicit = open.filter((r) => named.some((p) => p.employeeId === r.fromEmployeeId));
    if (explicit.length) open = explicit;
    else if (named.length && !open.some((r) => r.handoff && named.some((p) => p.employeeId === r.handoff!.toEmployeeId))) {
      if (named.length === 1 && await this.relaySource(ctx, named[0])) {
        return this.passMessage({ ...act, person: named[0].fullName, answer: "none" }, ctx);
      }
      return reply("I couldn't match that answer to a question. Whose request are you answering?");
    }
    // A date is a constraint, even when there's only one request. Don't partially approve a set of days.
    const dates = datesIn(ctx.text.replace(/\b(\w+day)['’]?s\b/gi, "$1"), ctx.today);
    if (dates.length && open.some((r) => r.kind === "time_off")) {
      const narrowed = open.filter((r) => r.dates.length === dates.length && r.dates.every((d) => dates.includes(d)));
      if (!narrowed.length) return reply("Those dates don't match the time-off request. Which person and dates are you answering for?");
      open = narrowed;
    }
    if (open.length > 1) {
      return reply(`${WHICH} ${open.slice(0, 5).map((r) => `${r.fromName} ("${r.text.slice(0, 200)}")`).join(" or ")}?` +
        (open.length > 5 ? ` There are ${open.length - 5} more. Please include a name and date.` : ""));
    }
    if ((open[0].kind === "time_off" || open[0].handoff) && needsDecisionClarification(ctx.text)) {
      return reply(`I haven't changed anything. Is that a definite yes or no to ${open[0].fromName}'s request?`);
    }
    let words = wordsToPass(ctx.text, act.text, ctx.only, false);
    let decision = decisionIn(words, act.answer);
    // "yes" → "Which one is that for?" → "maya's": the decision was in the previous text.
    if (decision === "other" && ctx.replies.at(-1)?.includes(WHICH) && ctx.earlier.length) {
      const previous = ctx.earlier.at(-1)!;
      decision = decisionIn(previous, act.answer);
      if (decision !== "other") words = previous;
    }
    const { handoff } = open[0];
    if (handoff && decision === "other") return reply(`Is that a yes or no to moving task #${handoff.taskId}?`);
    if (!handoff || decision !== "yes") {
      if (decision === "other" && open[0].kind !== "time_off" && (!words || /\?/.test(ctx.text) || !saidIn(words, ctx.text))) {
        return reply(`What should I tell ${open[0].fromName}?`);
      }
      const done = await this.deps.messenger.answer(ctx.actor, open[0], decision, words);
      return reply(done.reply, done.outbound);
    }
    const current = (await this.tickets(ctx)).find((t) => t.id === handoff.taskId);
    if (!current || current.status === "done" || current.assigneeEmployeeId !== open[0].fromEmployeeId) {
      const stale = await this.deps.messenger.answer(ctx.actor, open[0], "other", "The task has changed since your request. I left it as it is.");
      return reply(`Task #${handoff.taskId} has changed since the request. I left it as it is.`, stale.outbound);
    }
    if (!this.deps.registry.allowsWithoutApproval("update_ticket", ctx.actor, ctx.sessionId)) {
      return reply("I can't approve that handoff here. I haven't moved the task or sent an answer.");
    }
    const moved = await this.deps.registry.execute("update_ticket", { ticketId: handoff.taskId, assignee: handoff.toEmployeeId }, this.toolContext(ctx, "handoff"));
    if (!moved.ok) return reply("I couldn't confirm the task transfer, so I haven't sent an answer. Please check the task.");
    const done = await this.deps.messenger.answer(ctx.actor, open[0], decision, words);
    const { ticket } = moved.output as { ticket: Ticket };
    const told = this.deps.messenger.deliver(ctx.actor.companyId, {
      toEmployeeId: handoff.toEmployeeId, fromName: firstName(ctx.actor.displayName), kind: "answered",
      text: `${firstName(ctx.actor.displayName)} gave you a task: ${taskLabel(ticket, ctx.today)}.`,
    });
    return reply(`${done.reply} ${taskLabel(ticket, ctx.today)} is now ${firstName(ticket.assignee)}'s.`, done.outbound, told.outbound);
  }

  private async checkMessages(act: Act, ctx: ActionContext): Promise<ActionResult> {
    // "check again" repeats the last look at a task list; "what does everyone still have to do" is one.
    const shown = /\bagain\b/i.test(ctx.text) && ctx.text.trim().split(/\s+/).length <= 4 ? SHOWED_TASKS.exec(ctx.replies.at(-1) ?? "") : null;
    if (shown) return this.listTasks({ ...act, person: shown[1] === "You" ? "me" : shown[1] === "The team" ? "everyone" : shown[1] }, ctx);
    // "which folder was it?" asks about a detail of something already said.
    if (ctx.only && /^\W*(?:which|where|what (?:time|day|room|color|was)|how)\b/i.test(ctx.text) && isSelf(act.person) && !ABOUT_TASKS.test(ctx.text) && !LOOKING_BACK.test(ctx.text)) {
      return { handled: false, topic: "memory" };
    }
    if (ABOUT_TASKS.test(ctx.text) || (ctx.topic === "tasks" && isSelf(act.person))) return this.listTasks(act, ctx);
    let person: Person | undefined;
    if (!isSelf(act.person) && !EVERYONE.test(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "found") person = found.person;
    }
    // An old, settled question from them is only news to someone asking about it.
    const settled = /\b(?:ask(?:ed|ing)?|questions?|want(?:ed|s)?|said|say)\b/i.test(ctx.text);
    let lines = this.deps.messenger.status(ctx.actor, person, settled, ctx.delivered);
    // "what did maya say about weekends?" looks for something in old conversations unless a question covers it.
    const about = /\babout\s+(.{3,})/i.exec(ctx.text)?.[1];
    if (about) {
      const topic = stems(about);
      lines = lines.filter((line) => [...stems(line)].some((s) => topic.has(s)));
      if (!lines.length) return { handled: false, topic: "memory" };
    }
    return reply(lines.join("\n") || (person ? `Nothing new from ${person.name}.` : "Nothing new for you right now."));
  }

  // ── Tasks ──

  private toolContext(ctx: ActionContext, step: string): ToolContext {
    // "direct": the arguments were already checked against the sender's words here. Roles, access levels,
    // assignee lookup, past-date checks and verification still run inside the tool.
    return { sessionId: ctx.sessionId, now: ctx.now, actor: ctx.actor, source: "direct", idempotencyKey: `${ctx.messageKey}:${step}` };
  }

  private async ticketPage(ctx: ActionContext, limit: number, status?: Ticket["status"]): Promise<Ticket[]> {
    const result = await this.deps.registry.execute("list_tickets", { limit, status }, this.toolContext(ctx, "list"));
    if (!result.ok) throw new Error(result.message);
    return (result.output as { tickets: Ticket[] }).tickets;
  }

  private async tickets(ctx: ActionContext, limit = 100): Promise<Ticket[]> {
    const recent = await this.ticketPage(ctx, limit);
    if (recent.length < limit || !recent.some(t => t.status === "done")) return recent;
    // Completed tasks may fill the whole page. Keep them for status questions
    // and fetch active work separately, under the same visibility rules.
    const [open, started] = await Promise.all([
      this.ticketPage(ctx, limit, "open"), this.ticketPage(ctx, limit, "in_progress"),
    ]);
    return [...recent.filter(t => t.status === "done"), ...open, ...started].sort((a, b) => b.id - a.id);
  }

  /** Open tasks the sender may see, for the interpreter ("which task do they mean?"). */
  async openTasks(ctx: Pick<ActionContext, "actor" | "now" | "sessionId" | "messageKey">): Promise<Ticket[]> {
    return (await this.tickets(ctx as ActionContext, 12).catch(() => [])).filter((t) => t.status !== "done").slice(0, 12);
  }

  private async listTasks(act: Act, ctx: ActionContext): Promise<ActionResult> {
    const readAsSelf = isSelf(act.person) || firstName(act.person) === firstName(ctx.actor.displayName);
    if (readAsSelf && !/\b(?:i|my|mine)\b/i.test(ctx.text)) {
      const named = await this.namedIn(ctx);
      if (named.length === 1) act = { ...act, person: named[0].fullName };
      else if (/\b(?:everyone|everybody|the team|whole team)\b/i.test(ctx.text)) act = { ...act, person: "everyone" };
    }
    const all = await this.tickets(ctx);
    // "are the packets done": one task, yes or no.
    if (/^\W*(?:(?:hey|ok|so|and)\W+)*(?:is|are|did|has|have)\b.*\b(?:done|finish(?:ed)?|complete[d]?|ready)\b/i.test(ctx.text) && can(ctx.actor, "tasks.view_team")) {
      const words = stems(ctx.text.replace(/\b(?:done|finish(?:ed)?|completed?|ready|tasks?)\b/gi, ""));
      const about = all.filter((t) => [...stems(t.title)].some((s) => words.has(s)));
      if (about.length === 1) {
        const [t] = about;
        const whose = t.assigneeEmployeeId === ctx.actor.employeeId ? "You have" : `${firstName(t.assignee)} has`;
        return reply(t.status === "done" ? `Yes, #${t.id} ${t.title} is done.` : `Not yet. ${whose} ${taskLabel(t, ctx.today)}${t.status === "in_progress" ? ", started" : ""}.`);
      }
    }
    let tasks = all.filter((t) => t.status !== "done");
    let owner = "You have";
    let whose = "";
    if (EVERYONE.test(act.person) && can(ctx.actor, "tasks.view_team")) {
      owner = "The team has";
      whose = "all";
    } else if (!isSelf(act.person) && !EVERYONE.test(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "ambiguous") return reply(`Which one do you mean: ${found.names.join(" or ")}?`);
      if (found.status === "unknown") return reply("I don't see that person on the team list. Whose tasks did you mean?");
      if (found.status === "found") {
        if (!can(ctx.actor, "tasks.view_team")) {
          return reply(`I can only show you your own tasks. ${found.person.name}'s are visible to ${found.person.name}, leads and managers.`);
        }
        tasks = tasks.filter((t) => t.assigneeEmployeeId === found.person.employeeId);
        owner = `${found.person.name} has`;
        whose = "one";
      }
    }
    if (!whose) tasks = tasks.filter((t) => t.assigneeEmployeeId === ctx.actor.employeeId || (!t.assigneeEmployeeId && forRole(t.assignee, ctx.actor)));

    let when = "";
    if (/\b(?:overdue|late|past due)\b/i.test(ctx.text)) {
      tasks = tasks.filter((t) => t.dueDate && t.dueDate < ctx.today);
      when = " overdue";
    } else if (/\bthis week\b/i.test(ctx.text) || (act.due && saidIn(act.due, ctx.text))) {
      const week = /\bthis week\b/i.test(ctx.text) ? addDays(ctx.today, 6 - WEEKDAYS.indexOf(weekdayOf(ctx.today))) : undefined;
      const day = week ?? resolveRelativeDate(act.due, ctx.today)?.date;
      if (day) {
        tasks = tasks.filter((t) => t.dueDate && (week ? t.dueDate <= day : t.dueDate === day));
        when = week ? " due this week" : ` due ${shortDate(day)}`;
      }
    }
    if (!tasks.length) return reply(`${owner} no${when ? "" : " open"} tasks${when}.`);
    tasks.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.id - b.id);
    const shown = tasks.slice(0, 15).map((t) => `#${t.id} ${t.title}${whose === "all" ? ` (${firstName(t.assignee)})` : ""}${dueText(t, ctx.today)}${t.status === "in_progress" ? ", started" : ""}`);
    if (tasks.length > shown.length) shown.push(`…and ${tasks.length - shown.length} more.`);
    return reply(`${owner} ${tasks.length}${when ? "" : " open"} task${tasks.length === 1 ? "" : "s"}${when}:\n${shown.join("\n")}`);
  }

  private async createTask(act: Act, ctx: ActionContext, index: number): Promise<ActionResult> {
    if (negatedTask(ctx.text) || referencesExistingTask(ctx.text)) return reply("I haven't created a task.");
    if (MAKE_FILE.test(ctx.text)) return { handled: false, topic: "files" };
    // "checkup 3": the number is part of the name, not a deadline.
    if (/^\d+$/.test(act.due.trim()) && ctx.text.toLowerCase().includes(`${act.task} ${act.due}`.toLowerCase())) act = { ...act, task: `${act.task} ${act.due.trim()}`, due: "" };
    if (MAKE_SCHEDULE.test(ctx.text) && !/\b(?:tasks?|remind|to-?do)\b/i.test(ctx.text)) return { handled: false, topic: "schedule" };
    const mine = isSelf(act.person) || EVERYONE.test(act.person);
    const explicitSelf = /\b(?:remind me|give me (?:a |the )?task|my (?:tasks?|to-?do) list|task for (?:me|myself)|assign (?:me|to me))\b/i.test(ctx.text);
    if (mine && !explicitSelf && /\b(?:give|have|assign|ask|get|remind|for|on)\s+(?!(?:me|my|us|a|the|myself)\b)[\p{L}'’-]+/iu.test(ctx.text)) {
      const others = (await this.namedIn(ctx)).filter((p) => p.employeeId !== ctx.actor.employeeId);
      if (others.length) return reply("Who's responsible for this task? I haven't added it yet.");
    }
    let assignee = ctx.actor.employeeId ?? act.person;
    let name = "you";
    if (!mine) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "ambiguous") return reply(`Who is it for: ${found.names.join(" or ")}?`);
      if (found.status === "unknown") return reply("I don't see that person on the team list. Who should do it?");
      if (found.status === "found") {
        if (!await this.groundedAssignee(ctx, found.person)) return reply("Who should do that task?");
        assignee = found.person.employeeId;
        name = found.person.name;
      }
    }
    if (!assignee) return reply("Who should do it?");
    const said = [...ctx.earlier.slice(-3), ctx.text].join("\n");
    const title = act.task.replace(/^["'“]+|["'”.]+$/g, "").trim();
    // A name is only a name if the sender said it: "maya wanted to set a task" doesn't have one yet.
    if (title.length < 3 || !stems(title).size && !saidIn(title, said) || NOT_A_TITLE.test(title) || groundedShare(title, said) < 0.75) {
      return reply(`Sure. What should I call ${name === "you" ? "the task" : `${name}'s task`}?`);
    }
    const due = requestedDeadline(act.due, said, ctx.text, ctx.today);
    const dueDate = due.date ?? (due.time ? ctx.today : undefined);
    // "It's due tomorrow" right after "add X" completes X. It isn't a second X.
    const same = (await this.tickets(ctx)).find((t) => t.status !== "done" && t.assigneeEmployeeId === assignee && t.title.toLowerCase() === title.toLowerCase());
    if (same && dueDate && !same.dueDate) return this.changeTask({ ...act, change: "due", task: title }, ctx, index, { ticketId: same.id, due });
    const result = await this.deps.registry.execute("create_ticket", {
      title, assignee, ...(dueDate ? { dueDate } : {}), ...(due.time ? { dueTime: due.time } : {}),
    }, this.toolContext(ctx, `create${index}`));
    if (!result.ok) {
      if (result.errorType === "permission_denied") {
        // "remind jordan to bring the calculators" from a coworker is a message, which anyone may send.
        const to = await this.deps.messenger.find(ctx.actor, act.person);
        if (to.status === "found" && TELLING.test(ctx.text)) {
          if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
          const source = await this.relaySource(ctx, to.person);
          if (!source) return reply("I haven't sent anything. Who should I tell, and what should I say?");
          const words = wordsToPass(source, act.text, source !== ctx.text || ctx.only).replace(/^to\s+/i, "");
          if (!words) return reply(`What should I tell ${name}?`);
          const sent = await this.deps.messenger.say(ctx.actor, to.person, words);
          return reply(sent.reply, sent.outbound);
        }
        return reply(`Only a lead or manager can give ${name} a task. Want me to send ${name} a message about it instead?`);
      }
      return reply(plainError(result.message));
    }
    const { ticket, deduplicated } = result.output as { ticket: Ticket; deduplicated: boolean };
    if (deduplicated) return reply(`That one's already on the list: ${taskLabel(ticket, ctx.today)}.`);
    const note = act.due && !dueDate ? " I didn't catch when it's due. When should it be done?" : "";
    const told = name !== "you" && ticket.assigneeEmployeeId && this.mayMessage(ctx)
      ? this.deps.messenger.deliver(ctx.actor.companyId, {
          toEmployeeId: ticket.assigneeEmployeeId, toName: name, fromName: firstName(ctx.actor.displayName), kind: "answered",
          text: `${firstName(ctx.actor.displayName)} gave you a task: ${taskLabel(ticket, ctx.today)}.`,
        })
      : undefined;
    const warning = told?.reached === false ? " " + this.deps.messenger.unavailable(name) : "";
    const added = reply(`Added ${name === "you" ? "" : `for ${name}: `}${taskLabel(ticket, ctx.today)}.${note}${warning}`, told?.outbound);
    if (note) return { ...added, clarification: { kind: "task_deadline", ticketId: ticket.id } };
    return can(ctx.actor, "tasks.edit_team") ? { ...added, clarification: taskFocus(ticket) } : added;
  }

  private async changeTask(
    act: Act, ctx: ActionContext, index: number,
    continuation?: {
      ticketId: number;
      title?: string;
      due?: { date?: string; time?: string };
      assignment?: { recipient: Person; focus: TaskFocus };
    },
  ): Promise<ActionResult> {
    if (negatedTask(continuation?.title !== undefined ? continuation.title : ctx.text)) return reply("I haven't changed any tasks.");
    const numbers = [...ctx.text.matchAll(/#\s*(\d+)|\b(?:task|ticket|number)\s+(\d+)\b/gi)].map((m) => m[1] ?? m[2]);
    if (new Set(numbers).size > 1) return reply("Which task should I change? Please send one number at a time.");
    const pool = act.change === "reopen" ? await this.ticketPage(ctx, 100, "done")
      : (await this.tickets(ctx)).filter((t) => t.status !== "done");
    const picked = continuation ? pool.find((t) => t.id === continuation.ticketId) ?? "none" : this.pickTask(act, pool, ctx);
    if (continuation?.assignment && (picked === "none" || Array.isArray(picked) ||
        picked.assigneeEmployeeId !== continuation.assignment.focus.assigneeId || taskStamp(picked) !== continuation.assignment.focus.stamp)) {
      return reply(`Task #${continuation.ticketId} changed since the last update I showed you. Please check it before reassigning it.`);
    }
    if (picked === "none") return reply("I don't see a matching open task. Which one do you mean?");
    if (Array.isArray(picked)) return reply(`Which one: ${picked.slice(0, 5).map((t) => `#${t.id} ${t.title}`).join(", ")}?`);

    if (/\b(?:delete|remove|get rid of|cancel|scrap)\b/i.test(ctx.text) && ["done", "none"].includes(act.change)) {
      return reply(`I can't delete tasks. I can mark #${picked.id} ${picked.title} as done, or give it to someone else. Which would you like?`);
    }
    const change: Record<string, unknown> = { ticketId: picked.id };
    let person: Person | undefined;
    switch (act.change) {
      case "done": {
        if (!safeCompletion(ctx.text, picked.title)) return reply(`I left #${picked.id} open. Is it finished?`);
        if (FINISHED_AND_NOTIFY.test(ctx.text) && picked.assigneeEmployeeId !== ctx.actor.employeeId) {
          return reply("Which of your tasks did you finish?");
        }
        change.status = "done";
        break;
      }
      case "start":
        if (!/\b(?:start(?:ed|ing)?|in progress|working on|began|begin|picked up)\b/i.test(ctx.text)) return reply(`Should I mark #${picked.id} as started?`);
        change.status = "in_progress";
        break;
      case "reopen":
        if (!/\b(?:reopen|open again|still (?:open|unfinished|incomplete)|not (?:done|finished|complete)(?: after all)?)\b/i.test(ctx.text)) return reply(`Should I reopen #${picked.id}?`);
        change.status = "open";
        break;
      case "rename": {
        const title = continuation?.title ?? (act.text || ctx.text).replace(/^\W*(?:(?:actually|please|pls|no|ok)\W+)*(?:(?:re)?name|call|change)\b.*?\b(?:it|that|this|name|title|\d+)(?:\s+to)?\s+/i, "")
          .replace(/\s+(?:instead|please|pls)\W*$/i, "").replace(/^["'“]+|["'”.]+$/g, "").trim();
        if (title.length < 3 || (!continuation && title === ctx.text.trim()) || !saidIn(title, ctx.text)
            || (!continuation && /^rename\s+(?:(?:task|ticket)\s+)?#?\s*\d+\b/i.test(title))) {
          const question = `What should I call #${picked.id} instead?`;
          return RENAME_REQUEST.test(ctx.text) ? clarify(question, { kind: "task_rename", ticketId: picked.id }) : reply(question);
        }
        change.title = title;
        break;
      }
      case "due": {
        const due = continuation?.due ?? requestedDeadline(act.due, ctx.text, ctx.text, ctx.today);
        if (!due.date && !due.time) {
          const question = `When should #${picked.id} ${picked.title} be due?`;
          const dates = datesIn(ctx.text, ctx.today);
          return DUE_REQUEST.test(ctx.text) ? clarify(question, { kind: "task_deadline", ticketId: picked.id, date: dates.length === 1 ? dates[0] : undefined }) : reply(question);
        }
        if (due.date) change.dueDate = due.date;
        if (due.time) {
          change.dueTime = due.time;
          if (!due.date && !picked.dueDate) change.dueDate = ctx.today;
        }
        break;
      }
      case "assign": {
        if (continuation?.assignment) {
          person = continuation.assignment.recipient;
          change.assignee = person.employeeId;
          break;
        }
        if (isSelf(act.person)) { change.assignee = ctx.actor.employeeId; break; }
        // "move priyas grading to lucas" names two people: the one after "to" gets it.
        const named = await this.namedIn(ctx);
        const receiver = /\b(?:to|for)\s+([\p{L}'-]+)\W*(?:instead|please|pls)?\W*$/iu.exec(ctx.text)?.[1]?.toLowerCase();
        const target = named.find((p) => firstName(p.fullName).toLowerCase() === receiver);
        const who = target && target.employeeId !== ctx.actor.employeeId ? { person: target } : await this.person(act.person, ctx);
        if ("ask" in who) return reply(who.ask);
        person = who.person;
        if (!await this.groundedAssignee(ctx, person)) return reply(`Who should take #${picked.id}?`);
        change.assignee = person.employeeId;
        break;
      }
      default: return AGENT;
    }
    if (person && picked.assigneeEmployeeId === person.employeeId) return reply(`${taskLabel(picked, ctx.today)} is now ${person.name}'s.`);
    const result = await this.deps.registry.execute("update_ticket", change, this.toolContext(ctx, `change${index}`));
    if (!result.ok) {
      const above = person && !continuation?.assignment && picked.assigneeEmployeeId === ctx.actor.employeeId && result.errorType === "permission_denied"
        ? await this.deps.messenger.find(ctx.actor, "the manager") : undefined;
      // Staff can't move a task themselves, so the person who can is asked. Their yes moves it.
      if (person && above?.status === "found") {
        if (!this.mayMessage(ctx)) return MESSAGING_RESTRICTED;
        const asked = await this.deps.messenger.ask(ctx.actor, above.person, `Can ${person.name} take #${picked.id} ${picked.title} instead of me?`, { taskId: picked.id, toEmployeeId: person.employeeId });
        return { ...reply(asked.reply, asked.outbound), absorbs: true } as ActionResult;
      }
      return reply(result.errorType === "permission_denied"
        ? `You can't change #${picked.id} ${picked.title}. A lead or manager can, and I can ask them for you.` : plainError(result.message));
    }
    const ticket = (result.output as { ticket: Ticket }).ticket;
    const by = firstName(ctx.actor.displayName);
    const notify = person ? { to: person.employeeId, text: `${by} gave you a task: ${taskLabel(ticket, ctx.today)}.` }
      : act.change === "done" ? { to: await this.creatorOf(ticket, ctx), text: `${by} finished #${ticket.id} ${ticket.title}.` } : undefined;
    const told = notify?.to && notify.to !== ctx.actor.employeeId && this.mayMessage(ctx)
      ? this.deps.messenger.deliver(ctx.actor.companyId, { toEmployeeId: notify.to, fromName: by, kind: "answered", text: notify.text }) : undefined;
    // Moving the task is also the answer to "can Maya take it?".
    const settled: (Outbound | undefined)[] = [];
    if (person && this.mayMessage(ctx)) for (const r of this.deps.messenger.waitingFor(ctx.actor).filter((r) => r.handoff?.taskId === ticket.id)) {
      const same = r.handoff!.toEmployeeId === person.employeeId;
      settled.push((await this.deps.messenger.answer(ctx.actor, r, same ? "yes" : "other", same ? "yes" : `${person.name} has it now`)).outbound);
    }
    const done: Record<string, string> = {
      done: `Nice, #${ticket.id} ${ticket.title} is done.`,
      start: `Marked #${ticket.id} ${ticket.title} as started.`,
      reopen: `Reopened #${ticket.id} ${ticket.title}.`,
      rename: `Renamed it: ${taskLabel(ticket, ctx.today)}.`,
      due: `Updated: ${taskLabel(ticket, ctx.today)}.`,
      assign: `${taskLabel(ticket, ctx.today)} is now ${person ? `${person.name}'s` : "yours"}.`,
    };
    const updated = reply(done[act.change], told?.outbound, ...settled);
    return can(ctx.actor, "tasks.edit_team") && ticket.status !== "done" &&
      (ctx.taskFocus?.ticketId === ticket.id || act.change === "assign")
      ? { ...updated, clarification: taskFocus(ticket) } : updated;
  }

  // ── Schedule ──

  private asksWhoWorks(ctx: ActionContext): boolean {
    const t = ctx.text;
    return WHO_WORKS.test(t) && !SCHEDULE_CHANGE.test(t) && !/\b(?:ask|tell|manager|boss|off|ok|okay|cool|fine|if|working on)\b/i.test(t) &&
      (datesIn(t, ctx.today).length > 0 || ctx.topic === "schedule" || /\bwhat days|\bwhen\b.*\bi\b|\bmy (?:shifts?|schedule|hours)\b/i.test(t));
  }

  /** A spontaneous group reply must answer a clear shift question from an existing draft. */
  async groupSchedule(ctx: ActionContext, query: GroupShiftQuestion): Promise<string | undefined> {
    if (/^is\s/i.test(ctx.text) && (await this.namedIn(ctx)).length !== 1) return;
    const answer = await this.readSchedule(ctx, query);
    return answer.handled ? answer.reply : undefined;
  }

  /** Reads the saved draft for one person or day. Making or changing a schedule stays with the agent and solver. */
  private async readSchedule(ctx: ActionContext, group?: GroupShiftQuestion): Promise<ActionResult> {
    const result = await this.deps.registry.execute("get_schedule", {}, this.toolContext(ctx, "schedule"));
    if (!result.ok) return !group && (result.errorType === "not_found" || /no schedule/i.test(result.message)) ? reply("There's no schedule saved yet.") : AGENT;
    const draft = result.output as ScheduleDraft;
    const { assignments, weekStart, periodEnd } = draft.result;
    if (!assignments.length) return AGENT;

    const named = group && !/^is\s/i.test(ctx.text) ? [] : await this.namedIn(ctx);
    const everyone = /\bwho(?:['’]?s)?\b/i.test(ctx.text) && !/\b(?:i|me|my)\b/i.test(ctx.text);
    let id = everyone && !named.length ? undefined : ctx.actor.employeeId;
    let subject = "You're";
    if (named.length === 1 && named[0].employeeId !== ctx.actor.employeeId) {
      id = named[0].employeeId;
      subject = `${named[0].name} is`;
    } else if (named.length > 1) return AGENT;

    const days = datesIn(ctx.text, ctx.today);
    const day = days.length === 1 && !/\bweek\b/i.test(ctx.text) ? days[0] : undefined;
    if (group && ((!group.mine && !day) || (!id && !everyone))) return AGENT;
    const span = weekStart ? `${shortDate(weekStart)}${periodEnd ? ` to ${shortDate(periodEnd)}` : ""}` : "";
    if (day && ((weekStart && day < weekStart) || (periodEnd && day > periodEnd))) {
      if (group) return AGENT;
      return reply(`The latest schedule only covers ${span}, so I can't tell for ${shortDate(day)} yet.`);
    }
    const at = group?.at;
    const shifts = assignments.filter((a) => (!day || a.date === day) && (!id || a.employeeIds.includes(id)) &&
      (!at || (at.startOnly ? a.start === at.time : a.start <= at.time && at.time < a.end)));
    const note = `This is from draft #${draft.id}, which ${draft.result.draftStatus === "incomplete" ? "still has gaps and " : ""}can still change.`;
    if (!shifts.length) {
      if (group && draft.result.draftStatus === "incomplete") return AGENT;
      if (at && day) return reply(`No one ${at.startOnly ? "starts" : "is on shift"} at ${shortTime(at.time)} on ${shortDate(day)}. ${note}`);
      return reply(id ? `${subject} not on the schedule${day ? ` for ${shortDate(day)}` : ` for ${span}`}. ${note}` : `No one is on the schedule for ${day ? shortDate(day) : span}. ${note}`);
    }
    const lines = shifts.slice(0, 14).map((a) => {
      const others = a.employeeNames.filter((_, i) => a.employeeIds[i] !== id).map(firstName);
      const who = id ? (!group && others.length ? `, with ${others.join(", ")}` : "") : `: ${others.join(", ")}`;
      return `${shortDate(a.date)} ${shortTime(a.start)}–${shortTime(a.end)}${who}`;
    });
    if (shifts.length > lines.length) lines.push(`…and ${shifts.length - lines.length} more.`);
    return reply(`${id ? `${subject} on:` : "On the schedule:"}\n${lines.join("\n")}\n${note}`);
  }

  private async creatorOf(ticket: Ticket, ctx: ActionContext): Promise<string | undefined> {
    return this.deps.messenger.employeeOf(ctx.actor.companyId, ticket.createdBy);
  }

  /** The task they mean: its number, then its name, then the one just talked about, then the only one. */
  private pickTask(act: Act, pool: Ticket[], ctx: ActionContext): Ticket | Ticket[] | "none" {
    if (!pool.length) return "none";
    const number = /#\s*(\d+)|\b(?:task|ticket|number)\s+(\d+)\b/i.exec(ctx.text);
    const byNumber = number && pool.find((t) => t.id === Number(number[1] ?? number[2]));
    if (number) return byNumber ?? "none";
    // For a rename, the new name must not be mistaken for the task it is replacing.
    const wanted = stems(act.task);
    if (wanted.size && !(act.change === "rename" && act.task.trim().toLowerCase() === act.text.trim().toLowerCase())) {
      const scored = pool.map((t) => ({ t, hits: [...stems(t.title)].filter((s) => wanted.has(s)).length, exact: t.title.toLowerCase() === act.task.trim().toLowerCase() }));
      const exact = scored.filter((s) => s.exact);
      const best = Math.max(...scored.map((s) => s.hits));
      const top = exact.length ? exact : best > 0 ? scored.filter((s) => s.hits === best) : [];
      const own = top.filter((s) => s.t.assigneeEmployeeId === ctx.actor.employeeId);
      if (top.length === 1) return top[0].t;
      if (own.length === 1) return own[0].t;
      if (top.length) return top.map((s) => s.t);
      if (saidIn(act.task, ctx.text)) return "none";
    }
    for (const text of [...ctx.replies].reverse().slice(0, 3)) {
      const ids = [...new Set([...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1])))];
      if (ids.length === 1) return pool.find((t) => t.id === ids[0]) ?? "none";
      if (ids.length > 1) break;
    }
    const own = pool.filter((t) => t.assigneeEmployeeId === ctx.actor.employeeId);
    return own.length === 1 ? own[0] : own.length ? own : pool.length === 1 ? pool[0] : pool;
  }

}

/** "if I can take Friday off" → "Can I take Friday off?", so the other person reads a question. */
function asQuestion(words: string): string {
  const todo = /^to\s+(.+)$/is.exec(words.trim());
  if (todo) return `Can you ${todo[1].replace(/[.?!\s]+$/, "")}?`;
  const m = /^(?:if|whether)\s+(i|he|she|they|we|you|it|there|[\p{Lu}][\p{L}'-]*)\s+(can|could|should|would|will|is|are|was|has|have|may|am)\s+(.+)$/isu.exec(words.trim());
  if (!m) return words;
  const verb = m[2].toLowerCase();
  const who = m[1].toLowerCase() === "i" ? "I" : /^\p{Lu}/u.test(m[1]) ? m[1] : m[1].toLowerCase();
  return `${verb[0].toUpperCase()}${verb.slice(1)} ${who} ${m[3].replace(/[.?!\s]+$/, "")}?`;
}

function forRole(assignee: string, actor: Actor): boolean {
  const role = /\(([^)]*)\)/.exec(actor.displayName)?.[1]?.toLowerCase() ?? "";
  const a = assignee.toLowerCase();
  return role === a || role.split("/").includes(a) || (actor.role === "manager" && /\b(?:manager|owner)\b/.test(a));
}

function dueText(t: Ticket, today: string): string {
  if (!t.dueDate) return "";
  const day = t.dueDate === today ? "today" : shortDate(t.dueDate);
  return `, ${t.dueDate < today ? "was due" : "due"} ${day}${t.dueTime ? ` ${shortTime(t.dueTime)}` : ""}`;
}

export const taskLabel = (t: Ticket, today = "") => `#${t.id} ${t.title}${dueText(t, today)}`;

/** Tool errors end with a note for the model ("Ask the user …"): people get the first sentence. */
function plainError(message: string): string {
  if (/is in the past/i.test(message)) return "That date has already passed. When should it be due?";
  return "I couldn't save that just now. Please try again in a minute.";
}
