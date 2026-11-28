import { renderToolOutcome } from "./outcomes";
import type { ToolRegistry } from "./toolRegistry";
import type { ToolContext, ToolExecutionResult } from "./types";

interface ToolApprovalCommand {
  action: "approve" | "cancel";
  token: string;
}

export function parseToolApprovalCommand(text: string): ToolApprovalCommand | undefined {
  const match = /^(approve|cancel)\s+([a-f\d]{32})$/i.exec(text.trim());
  if (!match) return undefined;
  return { action: match[1].toLowerCase() === "approve" ? "approve" : "cancel", token: match[2].toUpperCase() };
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
  if (command.action === "cancel") {
    return registry.cancel(command.token, ctx)
      ? { state: "cancelled", reply: "I canceled that pending action." }
      : missing;
  }
  const result = await registry.confirm(command.token, ctx);
  if (!result) return missing;
  return { state: result.ok ? "completed" : "failed", reply: renderToolOutcome(result), toolResult: result };
}
