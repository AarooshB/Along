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

const PROMISED_MESSAGE =
  /\b(?:I['’]ll|I will) (?:ask|tell|text|message|let|check with|notify|pass (?:it|this|that) (?:on|along) to) ((?!I\b|I['’])[A-Z][a-z]+|(?:the|your) manager)\b/;

/** Tool errors are written for the model. A person gets only the sentences that make sense to them. */
export function errorForPeople(message: string): string {
  return message.replace(/^Invalid arguments for "[^"]+": /, "").split(/(?<=[.?!])\s+/)
    .filter((s) => !/\bthe user\b|\bask (?:for|whether)\b|^(?:Use|Set|Omit|Call|Give|Pass|Provide|Confirm)\b|\b(?:weekStart|periodEnd|availabilityLimits|[a-z]+_[a-z_]+)\b/.test(s)).join(" ").trim();
}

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
  // Private reads can require the same explicit approval as a change. Never
  // replace the approval instructions with a model's claim that it read the data.
  const unresolved = toolResults.filter((r) => r.status === "awaiting_approval" ||
    (isMutating(r.tool) && (r.status === "uncertain" || r.status === "partial")));
  if (unresolved.length) return { reply: [...new Set(unresolved.map(renderToolOutcome))].join("\n"), reason: "rendered unresolved changes" };
  // A successful directory lookup may still mean "no phone on file". A
  // deferred message is also distinct from one accepted for instant delivery.
  const relays = toolResults.filter((r) => r.resultKind === "relay");
  if (relays.length && toolResults.every((r) => r.tool === "message_person")) {
    return { reply: [...new Set(relays.map(renderToolOutcome))].join("\n"), reason: "reported actual relay outcome" };
  }
  // A failure counts if that tool never succeeded AND no other state change succeeded after it
  // (e.g. a wrong update_ticket followed by the right create_ticket is a recovered turn).
  const failedOnly = mutating.filter(
    (r, i) => !r.ok && !succeeded.has(r.tool) && !mutating.slice(i + 1).some((later) => later.ok),
  );
  // "I'll ask Alex" is a promise only message_person can keep (live 2026-12-27: promised with no tool call).
  const promise = PROMISED_MESSAGE.exec(reply);
  if (promise && !relays.some((r) => (r.output as { delivered?: boolean }).delivered)) {
    const who = /manager/i.test(promise[1]) ? "your manager" : promise[1];
    return { reply: `I haven't passed anything on to ${who}. If you want me to, tell me what to say.`, reason: "message promised without sending one" };
  }

  const claimsSuccess = SUCCESS_CLAIM.test(reply);

  // Case 1: a state-changing tool failed and never succeeded, but the reply claims success
  // or doesn't admit the failure.
  if (failedOnly.length > 0 && (claimsSuccess || !FAILURE_LANGUAGE.test(reply))) {
    const first = failedOnly[0];
    // Loop-guard refusals (call_limit) are instructions to the model, never user-facing text.
    const detail = first.errorType === "call_limit" ? "" : truncate(errorForPeople(first.error ?? ""), 200);
    if (first.tool === "message_person") {
      const explanation = first.errorType === "permission_denied"
        ? "Staff messages aren't available for that request." : detail || "Please check the recipient and wording.";
      return { reply: `I didn't send a message. ${explanation}`, reason: "unacknowledged relay failure" };
    }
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
