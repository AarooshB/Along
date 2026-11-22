import { extractWithRules } from "./rules";
import { toScheduleRequest } from "./request";
import { normalizeMessages, parseThread } from "./transcript";
import type {
  IntakeContext,
  IntakeMessage,
  IntakeMessageInput,
  IntakeMode,
  IntakeResult,
  ModelExtractor,
  RawCandidate,
} from "./types";
import { buildQuestions, resolvePerson, validateCandidates } from "./validate";

export * from "./types";
export { extractWithRules, extractDays, extractWindow, HEDGE_RE } from "./rules";
export { looksLikeThread, normalizeMessages, parseThread } from "./transcript";
export { buildQuestions, resolvePerson, statedTimes, validateCandidates } from "./validate";
export { toScheduleRequest } from "./request";

export interface IntakeInput {
  mode: IntakeMode;
  text?: string;
  messages?: IntakeMessageInput[];
}

function intakeMessages(input: IntakeInput, ctx: IntakeContext): IntakeMessage[] {
  if (input.mode === "manager_request") {
    const text = (input.text ?? "").trim();
    if (!text) throw new Error("manager_request intake needs text");
    // A manager may paste forwarded lines ("Priya: Sam can't work Saturday"): those keep their speaker so
    // thread authority rules apply. Unlabelled text is the manager's own.
    return parseThread(text, { acceptSpeaker: (name) => forwardedSpeaker(name, ctx) }).map((m) => ({
      ...m,
      speaker: m.speaker ?? ctx.actorName,
    }));
  }
  return input.messages?.length ? normalizeMessages(input.messages) : parseThread(input.text ?? "");
}

/** In a manager's message, "Word:" is a forwarded speaker only when it is a roster name or looks like one. */
function forwardedSpeaker(name: string, ctx: IntakeContext): boolean {
  const match = resolvePerson(ctx.roster, name);
  if (match.status === "matched" || match.status === "ambiguous") return true;
  if (match.status === "role") return false;
  return /^[A-Z][\p{Ll}'’\-]+(?: [A-Z][\p{Ll}'’.\-]*)?$/u.test(name.trim());
}

const PARSE_FAILURE_RE = /not before end|was not stated|no day was given|no time window|no day or time window/;

const candidateKey = (c: RawCandidate) =>
  [c.messageIndex, c.kind, c.employeeRef.trim().toLowerCase(), c.date ?? "", c.weekday ?? "", c.relativeDay ?? "", c.start ?? "", c.end ?? ""].join("|");

export async function runIntake(
  input: IntakeInput,
  ctx: IntakeContext,
  modelExtractor?: ModelExtractor,
): Promise<IntakeResult> {
  const messages = intakeMessages(input, ctx);
  const rules = extractWithRules(messages, ctx);
  const model: IntakeResult["model"] = { used: false, messagesSent: 0 };
  let modelCandidates: RawCandidate[] = [];

  // Messages whose rule reading failed a parse check (e.g. start >= end) also go to the model.
  const parseFailures = new Set(
    validateCandidates(rules.candidates, messages, ctx)
      .filter((c) => c.status === "rejected" && PARSE_FAILURE_RE.test(c.reason ?? ""))
      .map((c) => c.messageIndex),
  );
  const uncoveredMessages = messages.filter((m) => parseFailures.has(m.index) || rules.uncovered.some((u) => u.index === m.index));

  if (modelExtractor && uncoveredMessages.length > 0) {
    model.used = true;
    model.messagesSent = uncoveredMessages.length;
    try {
      const allowed = new Set(uncoveredMessages.map((m) => m.index));
      const ruleKeys = new Set(rules.candidates.map(candidateKey));
      modelCandidates = (await modelExtractor(uncoveredMessages, ctx))
        .filter((c) => allowed.has(c.messageIndex))
        .map((c): RawCandidate => ({ ...c, origin: "model" }))
        .filter((c) => !ruleKeys.has(candidateKey(c)));
    } catch (err) {
      model.error = err instanceof Error ? err.message : String(err);
    }
  }

  const candidates = [...rules.candidates, ...modelCandidates].sort((a, b) => a.messageIndex - b.messageIndex);
  const constraints = validateCandidates(candidates, messages, ctx);
  const withCandidates = new Set([...candidates.map((c) => c.messageIndex), ...rules.cancelledMessageIndexes]);
  const uncovered = new Set(uncoveredMessages.map((m) => m.index));

  return {
    mode: input.mode,
    messages,
    period: ctx.period,
    constraints,
    questions: buildQuestions(constraints),
    ignoredMessageIndexes: messages.filter((m) => !withCandidates.has(m.index) && !uncovered.has(m.index)).map((m) => m.index),
    request: toScheduleRequest(constraints, ctx.period),
    model,
  };
}
