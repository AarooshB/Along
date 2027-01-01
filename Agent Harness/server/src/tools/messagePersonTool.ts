/**
 * message_person: relay a short message to another person in the same company, through the assistant.
 * Communicating is open to staff but changes the queue, so the execution ledger covers it.
 * The messenger decides how it reaches them (held for their next text, or sent right away) and keeps questions
 * open until they are answered. The model may shorten, never reword: wordsToPass() restores the sender's own.
 */
import { z } from "zod";
import type { PeopleMessenger, PersonLookup } from "../channels/messenger";
import { defineTool, ToolInputError, ToolPermissionError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { implicitLeaveRequest, isPermissionRequest, relayTextFor, wordsToPass } from "../understanding/grounding";

export const messagePersonSchema = z.strictObject({
  to: z.string().trim().min(1).max(80).describe('Who to reach: "manager", or a person\'s name (e.g. "Maya").'),
  message: z.string().trim().min(1).max(600).describe("What to pass on, copied from the sender's words. Do not rewrite it."),
});

export interface MessagePersonResult {
  delivered: boolean;
  toName: string;
  toPhone?: string;
  text?: string;
  reason?: "unreachable";
  /** What the sender can truthfully be told. */
  note?: string;
}

export function createMessagePersonTool(messenger: PeopleMessenger) {
  // The registry passes the same parsed input to the canonicalizer and executor.
  // Resolve once per call, including when the directory lives on another server.
  const recipients = new WeakMap<object, Promise<PersonLookup>>();
  async function prepare(input: z.infer<typeof messagePersonSchema>, ctx: ToolContext, preview = false) {
    if (ctx.actor.group) throw new ToolPermissionError("Send a private message to request a relay.");
    const found = await (recipients.get(input) ?? messenger.find(ctx.actor, input.to));
    if (found.status !== "found") {
      const note = found.status === "ambiguous" ? `Which one did you mean: ${found.names.join(" or ")}?`
        : found.status === "self" ? "That would go to you. Who should I tell?"
        : `I couldn't reach ${input.to}. Who should I tell?`;
      return { note };
    }
    const said = ctx.conversation?.userMessage;
    let source = said;
    if (ctx.source === "agent") {
      if (!said) throw new ToolInputError("Who should receive this message?");
      const manager = await messenger.find(ctx.actor, "the manager");
      const toManager = manager.status === "found" && manager.person.employeeId === found.person.employeeId;
      source = relayTextFor(said, found.person.name, {
        manager: toManager, fullName: found.person.fullName, priorReply: ctx.conversation?.lastAssistantMessage,
      })
        ?? (toManager && implicitLeaveRequest(said) ? said : undefined);
      if (!source) {
        throw new ToolInputError("Please name the person to tell and the words to pass on.");
      }
    }
    const words = source ? wordsToPass(source, preview ? "" : input.message, true) : input.message;
    if (words.length > 600) throw new ToolInputError("Please shorten the message to 600 characters or fewer.");
    const question = /\?\s*$/.test(words) || (!!source && (isPermissionRequest(source) || implicitLeaveRequest(source) ||
      /^\s*(?:(?:hey|please|can|could|you|u|pls|also)[\s,]+)*ask\b/i.test(source)));
    return { person: found.person, words, question };
  }

  return defineTool<z.infer<typeof messagePersonSchema>, MessagePersonResult>({
    name: "message_person",
    description:
      "Pass a message to another person in the company — the manager, or a coworker by name — delivered to " +
      "their own text thread. Use it when the user asks to tell, ask, or let someone know something. It only " +
      "relays words; it cannot change schedules, tasks or company settings.",
    inputSchema: messagePersonSchema,
    resultKind: "relay",
    mutating: true,
    metadata: { access: "internal_read", effect: "local_write", readRetries: 0, approval: "never" },
    // A repeated model call can use a surname, role or different punctuation.
    // The actual employee and the sender's original words identify the work.
    ledgerInput: async (input, ctx) => {
      if (ctx.source !== "agent" || !ctx.conversation || ctx.actor.group) return input;
      const lookup = messenger.find(ctx.actor, input.to);
      recipients.set(input, lookup);
      const found = await lookup;
      const to = found.status === "found" ? "employee:" + found.person.employeeId : "name:" + input.to.toLowerCase();
      return { to, message: ctx.conversation.userMessage };
    },
    async approvalSummary(input, ctx) {
      const plan = await prepare(input, ctx, true);
      if (!plan.person) throw new ToolInputError(plan.note);
      // Snapshot the exact words and employee, never a role or a reassignable
      // name. Resolve and re-check the recipient again at execution time.
      return {
        summary: `${plan.question ? "Ask" : "Tell"} ${plan.person.fullName} — ${JSON.stringify(plan.words)}`,
        input: { to: plan.person.employeeId, message: plan.words },
      };
    },
    examples: [{ label: "ask the manager if I can take Friday off", input: { to: "manager", message: "can I take Friday off?" } }],
    async execute(input, ctx: ToolContext): Promise<MessagePersonResult> {
      const plan = await prepare(input, ctx);
      if (!plan.person) return { delivered: false, toName: input.to, reason: "unreachable", note: plan.note };
      const { person, words, question } = plan;
      const sent = question ? await messenger.ask(ctx.actor, person, words) : await messenger.say(ctx.actor, person, words);
      if (!sent.reached) return { delivered: false, toName: person.name, reason: "unreachable", note: sent.reply };
      return { delivered: true, toName: person.name, note: sent.reply,
        ...(sent.outbound ? { toPhone: sent.outbound.toPhone, text: sent.outbound.text } : {}) };
    },
    formatForModel: (out) =>
      out.delivered
        ? `${out.note} Tell the user exactly that, in one short sentence.`
        : out.note ?? `Couldn't reach "${out.toName}" — no one in the company by that name with a number on file. Tell the user.`,
  });
}
