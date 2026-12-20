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
import type { PendingRelayStore } from "./pendingRelays";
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
});

export type ImessageInbound = z.input<typeof imessageInboundSchema>;

export type ImessageRoute =
  | "unknown_sender"
  | "staff_text_ack"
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
  /** Messages held for a recipient, delivered on their next text. Optional. */
  pendingRelays?: PendingRelayStore;
  clock: () => Date;
  /** Word that addresses the assistant in a group chat ("Along, who's on Friday?"). */
  wakeWord?: string;
  defaultTimezone?: string;
  log?: (line: string) => void;
}

export const UNKNOWN_SENDER_REPLY =
  "Hi! This number isn't linked to a team account yet, so I can't help from here. Ask your manager to add your number.";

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

  constructor(private readonly opts: ImessageGatewayOptions) {
    const word = (opts.wakeWord ?? "along").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.wake = new RegExp(`^\\s*(?:hey\\s+|hi\\s+|ok\\s+)?@?${word}\\b[\\s,:;!.-]*`, "i");
  }

  async handle(raw: ImessageInbound): Promise<ImessageOutcome> {
    const msg = imessageInboundSchema.parse(raw);
    const outcome = await this.route(msg);
    // Deliver any messages held for this person — in their own DM, on this reply, once each.
    if (outcome.reply && outcome.sender.known && msg.chatType === "dm" && outcome.sender.actor.employeeId && this.opts.pendingRelays) {
      const held = this.opts.pendingRelays.takeFor(outcome.sender.actor.companyId, outcome.sender.actor.employeeId);
      if (held.length) {
        const lines = held.map((h) => `${h.fromName} asked: ${h.text}`).join("\n");
        outcome.reply = `${lines}\n\n${outcome.reply}`;
      }
    }
    if (outcome.sender.known && this.opts.memory) {
      try {
        this.opts.memory.recordExchange({
          actor: outcome.sender.actor,
          channel: "imessage",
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

  private async route(msg: z.infer<typeof imessageInboundSchema>): Promise<ImessageOutcome> {
    const handle = normalizePhone(msg.sender) ?? msg.sender;
    const sentAt = msg.sentAt ? new Date(msg.sentAt).toISOString() : this.opts.clock().toISOString();
    const actor = this.opts.identities.resolvePhone ? await this.opts.identities.resolvePhone(handle) : null;

    if (!actor) {
      this.log(`imessage ${msg.chatType} from unknown ${maskPhone(handle)}: ${msg.chatType === "dm" ? "refused" : "ignored"}`);
      return {
        reply: msg.chatType === "dm" ? UNKNOWN_SENDER_REPLY : null,
        route: "unknown_sender",
        sender: { known: false, handle },
      };
    }
    const sender = { known: true as const, handle, actor };

    const wakeWord = this.wake.test(msg.text);
    const addressed = msg.chatType === "dm" || wakeWord || GROUP_TASK_HINT.test(msg.text);
    const text = msg.chatType === "group" ? msg.text.replace(this.wake, "").trim() || msg.text : msg.text;
    const managerDm = actor.role === "manager" && msg.chatType === "dm";

    let staffText: ImessageOutcome["staffText"];
    let reading: StaffTextReading | undefined;
    if (!managerDm) {
      const captured = await this.captureStaffText(actor, msg, text, sentAt);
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
      const turn = await this.agentTurn(actor, msg, text);
      return { reply: `${ack}\n\n${turn.reply}`, route: "agent", sender, staffText, turn, attachments: turnAttachments(turn), outbound: turnRelays(turn) };
    }

    const turn = await this.agentTurn(actor, msg, text);
    return { reply: turn.reply, route: "agent", sender, staffText, turn, attachments: turnAttachments(turn), outbound: turnRelays(turn) };
  }

  private async agentTurn(actor: Actor, msg: z.infer<typeof imessageInboundSchema>, text: string) {
    return this.opts.harness.handleMessage({
      sessionId: `imessage:${msg.conversationId}`,
      actor,
      text,
      messageId: `imessage:${msg.messageId}`,
    });
  }

  private async captureStaffText(actor: Actor, msg: z.infer<typeof imessageInboundSchema>, text: string, sentAt: string) {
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
    if (!reading.schedulingRelated && !correction) return undefined;

    const { duplicate } = this.opts.staffTexts.record(actor.companyId, {
      channel: "imessage",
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
