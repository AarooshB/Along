import type { ToolResultSummary } from "./types";

/**
 * Deterministic check that the final reply doesn't claim an action succeeded
 * when the tool results say otherwise. Small models sometimes write "Done! I've
 * created the task" after create_ticket returned an error, or without calling
 * any tool at all.
 *
 * The guard never rewrites the model's text; it appends a factual system note
 * so the user sees the truth, and records a `reply_guard` trace event.
 */

const FAILURE_LANGUAGE =
  /\b(couldn'?t|could not|can'?t|cannot|unable|fail(ed|s|ure)?|error|not able|wasn'?t|was not|didn'?t|did not|isn'?t|not (allowed|permitted|found|saved|created)|no employee|permission|only (a )?managers?|requires? a manager|need|which|who|what|clarify|confirm|please provide)\b|\?/i;

const SUCCESS_CLAIM =
  /\b(i(?:'ve| have)?(?: just)? (created|added|saved|assigned|updated|generated|scheduled|made|set up|recorded)|(has|have) been (created|saved|added|assigned|updated|generated|scheduled|recorded)|(task|ticket|schedule|profile)( #?\d+)? (is|was) (created|saved|added|updated|generated))\b/i;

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
    const note =
      `⚠️ System check: ${first.tool} did not complete (${first.errorType ?? "error"}: ${truncate(first.error ?? "", 200)}). ` +
      `Nothing was saved by that action.`;
    return { reply: `${reply}\n\n${note}`, reason: `unacknowledged ${first.tool} failure` };
  }

  // Case 2: the reply claims a change but no state-changing tool succeeded this turn.
  if (succeeded.size === 0 && claimsSuccess && !FAILURE_LANGUAGE.test(reply)) {
    return {
      reply: `${reply}\n\n⚠️ System check: no create/update action ran successfully in this request, so nothing was saved.`,
      reason: "success claimed without a successful state-changing tool call",
    };
  }
  return { reply };
}

function truncate(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
