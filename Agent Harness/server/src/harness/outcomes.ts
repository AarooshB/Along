import type { ExecutionStatus, ToolExecutionResult, ToolResultSummary } from "./types";

type Outcome = Pick<ToolResultSummary, "tool" | "ok" | "status" | "approval" | "verification" | "error">;

export function summarizeToolResult(callId: string, result: ToolExecutionResult): ToolResultSummary {
  const { tool, status, verification, attempts, replayed, input, approval, reconciled } = result;
  const base = { callId, tool, status, verification, attempts, replayed, input, approval, ...(reconciled ? { reconciled } : {}) };
  return result.ok ? { ...base, ok: true, resultKind: result.resultKind, output: result.output }
    : { ...base, ok: false, errorType: result.errorType, error: result.message };
}

export function renderToolOutcome(result: ToolExecutionResult | Outcome): string {
  if (result.approval) {
    return `${result.approval.summary}\nWaiting for your approval. Reply APPROVE ${result.approval.token} or CANCEL ${result.approval.token} within 15 minutes.`;
  }
  const verified = result.verification?.evidence.summary;
  if (result.status === "uncertain") return verified ?? "The action may have applied. I couldn’t verify the outcome.";
  if (result.status === "partial") return verified ?? "The action only partially completed.";
  if (!result.ok) return verified ?? ("message" in result ? result.message : result.error) ?? "The action failed.";
  return verified ?? `Completed ${result.tool.replaceAll("_", " ")}.`;
}

export function turnStatus(results: ToolResultSummary[], failed = false): ExecutionStatus {
  const relevant = results.filter((result, i) => result.errorType !== "validation_error" ||
    !results.slice(i + 1).some((later) => later.tool === result.tool && later.ok));
  if (relevant.some((result) => result.status === "uncertain")) return "uncertain";
  const successes = relevant.some((result) => result.ok && result.status !== "partial");
  if (relevant.some((result) => result.status === "partial") ||
      (successes && (failed || relevant.some((result) => !result.ok && result.status !== "awaiting_approval")))) return "partial";
  if (relevant.some((result) => result.status === "awaiting_approval")) return "awaiting_approval";
  return failed || relevant.some((result) => !result.ok) ? "failed" : "succeeded";
}
