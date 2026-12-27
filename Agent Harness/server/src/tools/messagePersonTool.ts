/**
 * message_person: relay a short message to another person in the same company, through the assistant.
 * Communicating is open to everyone (not role-gated); it changes no company data (effect: none). The
 * messenger decides how it reaches them (held for their next text, or sent right away) and keeps questions
 * open until they are answered. The model may shorten, never reword: wordsToPass() restores the sender's own.
 */
import { z } from "zod";
import type { PeopleMessenger } from "../channels/messenger";
import { defineTool } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { isPermissionRequest, wordsToPass } from "../understanding/grounding";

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
  return defineTool<z.infer<typeof messagePersonSchema>, MessagePersonResult>({
    name: "message_person",
    description:
      "Pass a message to another person in the company — the manager, or a coworker by name — delivered to " +
      "their own text thread. Use it when the user asks to tell, ask, or let someone know something. It only " +
      "relays words; it cannot change schedules, tasks or company settings.",
    inputSchema: messagePersonSchema,
    resultKind: "relay",
    metadata: { access: "internal_read", effect: "none", approval: "never" },
    examples: [{ label: "ask the manager if I can take Friday off", input: { to: "manager", message: "can I take Friday off?" } }],
    async execute(input, ctx: ToolContext): Promise<MessagePersonResult> {
      const found = await messenger.find(ctx.actor, input.to);
      if (found.status !== "found") {
        return { delivered: false, toName: input.to, reason: "unreachable",
          ...(found.status === "ambiguous" ? { note: `Ask which one: ${found.names.join(" or ")}.` } : {}) };
      }
      const said = ctx.conversation?.userMessage;
      const words = said ? wordsToPass(said, input.message, false) : input.message;
      const question = /\?\s*$/.test(words) || (said !== undefined && isPermissionRequest(said));
      const sent = question ? await messenger.ask(ctx.actor, found.person, words) : await messenger.say(ctx.actor, found.person, words);
      if (!sent.reached) return { delivered: false, toName: found.person.name, reason: "unreachable", note: sent.reply };
      return { delivered: true, toName: found.person.name, note: sent.reply,
        ...(sent.outbound ? { toPhone: sent.outbound.toPhone, text: sent.outbound.text } : {}) };
    },
    formatForModel: (out) =>
      out.delivered
        ? `${out.note} Tell the user exactly that, in one short sentence.`
        : out.note ?? `Couldn't reach "${out.toName}" — no one in the company by that name with a number on file. Tell the user.`,
  });
}
