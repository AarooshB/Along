/**
 * message_person: relay a short message to another person in the same company, through the assistant.
 * Communicating is open to everyone (not role-gated); it changes no company data (effect: none). The tool
 * resolves the recipient to a phone and returns a relay directive — the channel delivers it into that
 * person's own thread. The assistant cannot send on its own; it only hands the directive to the channel.
 */
import { z } from "zod";
import { defineTool } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import type { EmployeeDirectory, IdentityService, ServiceContext } from "../contracts";

export const messagePersonSchema = z.strictObject({
  to: z.string().trim().min(1).max(80).describe('Who to reach: "manager", or a person\'s name (e.g. "Maya").'),
  message: z.string().trim().min(1).max(600).describe("What to pass on, in the sender's words."),
});

export interface MessagePersonResult {
  delivered: boolean;
  toName: string;
  toPhone?: string;
  text?: string;
  reason?: "unreachable";
}

const firstName = (displayName: string) =>
  displayName.replace(/\s*\(.*\)\s*$/, "").trim().split(/\s+/)[0] || displayName;

export function createMessagePersonTool(opts: { identities: IdentityService; employees: EmployeeDirectory }) {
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
      const toManager = /^manager$/i.test(input.to.trim());
      let toName = input.to.trim();
      let phone: string | undefined;

      if (toManager) {
        toName = "the manager";
        phone = opts.identities.phoneFor?.(ctx.actor.companyId, { role: "manager" });
      } else {
        const svc: ServiceContext = {
          companyId: ctx.actor.companyId,
          actor: { userId: ctx.actor.userId, role: ctx.actor.role as ServiceContext["actor"]["role"], employeeId: ctx.actor.employeeId },
        };
        const roster = await opts.employees.listEmployees(svc);
        const needle = input.to.trim().toLowerCase();
        const match = roster.find((e) => e.name.toLowerCase() === needle)
          ?? roster.find((e) => firstName(e.name).toLowerCase() === needle)
          ?? roster.find((e) => e.name.toLowerCase().includes(needle));
        if (!match) return { delivered: false, toName, reason: "unreachable" };
        toName = firstName(match.name);
        phone = opts.identities.phoneFor?.(ctx.actor.companyId, { employeeId: match.id });
      }

      if (!phone) return { delivered: false, toName, reason: "unreachable" };
      const sender = firstName(ctx.actor.displayName);
      const text = toManager ? `${sender} asks: ${input.message}` : `${sender} says: ${input.message}`;
      return { delivered: true, toName, toPhone: phone, text };
    },
    formatForModel: (out) =>
      out.delivered
        ? `Relayed to ${out.toName}. Tell the user you've passed it on.`
        : `Couldn't reach "${out.toName}" — no one in the company by that name with a number on file. Tell the user.`,
  });
}
