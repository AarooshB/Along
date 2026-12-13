import { renderToolOutcome } from "./outcomes";
import type { ToolRegistry } from "./toolRegistry";
import type { ToolContext, ToolExecutionResult } from "./types";

interface ToolApprovalCommand {
  action: "approve" | "cancel";
  /** Absent for a bare "approve" / "cancel" (acts on the only pending action). */
  token?: string;
}

export function parseToolApprovalCommand(text: string): ToolApprovalCommand | undefined {
  const t = text.trim();
  const match = /^(approve|cancel)\s+([a-f\d]{32})$/i.exec(t);
  if (match) return { action: match[1].toLowerCase() === "approve" ? "approve" : "cancel", token: match[2].toUpperCase() };
  // Typing a 32-character code on a phone is a chore (live 2026-12-13): a bare word works for the one pending action.
  if (/^(?:approve(?:d)?|approve (?:it|that)|yes,? (?:approve|send it)|ok(?:ay)?,? approve)[.!]*$/i.test(t)) return { action: "approve" };
  if (/^(?:cancel(?: (?:it|that))?|don['’]?t send(?: it)?|do not send(?: it)?)[.!]*$/i.test(t)) return { action: "cancel" };
  return undefined;
}

export interface ToolApprovalResolution {
  state: "completed" | "failed" | "cancelled" | "missing";
  reply: string;
  toolResult?: ToolExecutionResult;
}

/** Called by interaction adapters on the authenticated user's own command. */
export async function resolveToolApproval(
  registry: ToolRegistry, command: ToolApprovalCommand, ctx: ToolContext,
): Promise<ToolApprovalResolution> {
  const missing = { state: "missing", reply: "There’s no pending action for that approval code in this conversation." } as const;
  if (!command.token) {
    const { pending, result } = await registry.resolveOnly(command.action, ctx);
    if (pending === 0) return { state: "missing", reply: "There’s nothing waiting for approval right now." };
    if (pending > 1) return { state: "missing", reply: `You have ${pending} actions waiting. Reply with the code from the one you mean, like APPROVE <code>.` };
    if (command.action === "cancel") return { state: "cancelled", reply: "Okay, canceled. Nothing was sent." };
    if (!result) return missing;
    return { state: result.ok ? "completed" : "failed", reply: renderToolOutcome(result), toolResult: result };
  }
  if (command.action === "cancel") {
    return registry.cancel(command.token!, ctx)
      ? { state: "cancelled", reply: "I canceled that pending action." }
      : missing;
  }
  const result = await registry.confirm(command.token!, ctx);
  if (!result) return missing;
  return { state: result.ok ? "completed" : "failed", reply: renderToolOutcome(result), toolResult: result };
}
