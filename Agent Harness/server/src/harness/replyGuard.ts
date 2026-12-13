import type { ToolResultSummary } from "./types";
import { renderToolOutcome } from "./outcomes";

/**
 * Deterministic check that the final reply doesn't claim an action succeeded
 * when the tool results say otherwise. Small models sometimes write "Done! I've
 * created the task" after create_ticket returned an error, or without calling
 * any tool at all.
 *
 * Replace a contradicted success claim with the observed outcome.
 */

const FAILURE_LANGUAGE =
  /\b(couldn'?t|could not|can'?t|cannot|unable|fail(ed|s|ure)?|error|not able|wasn'?t|was not|didn'?t|did not|isn'?t|not (allowed|permitted|found|saved|created)|no employee|permission|only (a )?managers?|requires? a manager|need|which|who|what|clarify|confirm|please provide)\b|\?/i;

const SUCCESS_CLAIM =
  /\b(i(?:'ve| have)?(?: just)? (created|added|saved|assigned|updated|generated|scheduled|made|set up|recorded|sent|emailed|submitted|deleted)|(has|have) been (created|saved|added|assigned|updated|generated|scheduled|recorded|sent|submitted|deleted)|(task|ticket|schedule|profile|file|email|document|spreadsheet|form)( #?\d+)? (is|was) (created|saved|added|updated|generated|sent|submitted|deleted))\b|^\s*(sent|submitted|deleted)[.!]\s*$/i;

export interface ReplyGuardResult {
  reply: string;
  /** Present when the reply was corrected. */
  reason?: string;
}

export function guardReply(
  reply: string,
  toolResults: ToolResultSummary[],
  isMutating: (tool: string) => boolean,
): ReplyGuardResult {
  const mutating = toolResults.filter((r) => isMutating(r.tool));
  const succeeded = new Set(mutating.filter((r) => r.ok).map((r) => r.tool));
  const unresolved = mutating.filter((r) => r.status === "uncertain" || r.status === "partial" || r.status === "awaiting_approval");
  if (unresolved.length) return { reply: [...new Set(unresolved.map(renderToolOutcome))].join("\n"), reason: "rendered unresolved changes" };
  // A failure counts if that tool never succeeded AND no other state change succeeded after it
  // (e.g. a wrong update_ticket followed by the right create_ticket is a recovered turn).
  const failedOnly = mutating.filter(
    (r, i) => !r.ok && !succeeded.has(r.tool) && !mutating.slice(i + 1).some((later) => later.ok),
  );
  const claimsSuccess = SUCCESS_CLAIM.test(reply);

  // Case 1: a state-changing tool failed and never succeeded, but the reply claims success
  // or doesn't admit the failure.
  if (failedOnly.length > 0 && (claimsSuccess || !FAILURE_LANGUAGE.test(reply))) {
    const first = failedOnly[0];
    // Loop-guard refusals (call_limit) are instructions to the model, never user-facing text.
    const detail = first.errorType === "call_limit" ? "" : truncate(first.error ?? "", 200);
    return { reply: `${first.tool.replaceAll("_", " ")} did not complete. ${detail}`.trim(), reason: `unacknowledged ${first.tool} failure` };
  }

  // Case 2: the reply claims a change but no state-changing tool succeeded this turn.
  if (succeeded.size === 0 && claimsSuccess && !FAILURE_LANGUAGE.test(reply)) {
    return {
      reply: "I couldn’t verify that any action was completed.",
      reason: "success claimed without a successful state-changing tool call",
    };
  }
  return { reply };
}

function truncate(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
