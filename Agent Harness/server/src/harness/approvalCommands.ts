import { renderToolOutcome, summarizeToolResult } from "./outcomes";
import type { ReviewedApproval } from "./permissions";
import type { ToolRegistry } from "./toolRegistry";
import type { ToolContext, ToolExecutionResult } from "./types";

type ToolApprovalCommand =
  | { action: "approve" | "cancel"; token?: string; number?: number }
  | { action: "list"; implicit?: true }
  | { action: "cancel_remaining" }
  | { action: "invalid" };

const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const approveOrCancel = (verb: string) => /^approve$/i.test(verb) ? "approve" : "cancel";

function approvalList(question: string): Extract<ToolApprovalCommand, { action: "list" }> | undefined {
  const subject = question.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, " ")
    .replace(/^(?:(?:can|could|would|may) (?:i|you) (?:please )?)?(?:(?:show|list|review|see|view|check|display) (?:me )?|tell me (?:if (?:i|we|you) have )?)/, "")
    .replace(/^(?:do (?:i|we|you) have|is there|are there) /, "");
  if (/^(?:(?:what are|which) )?(?:(?:any|my|the|all|current) )*(?:(?:pending |open |outstanding )?approvals|approval queue|pending proposals)(?: (?:still )?(?:pending|open|waiting))?(?: for me)?$/.test(subject) ||
      /^proposals (?:pending|waiting)$/.test(subject)) {
    return { action: "list" };
  }
  const status = /^(?:what(?:'s| is| are)?|which (?:items?|actions?|proposals?)(?: are)?|(?:any |the )?(?:items?|actions?|proposals?)(?: (?:that )?are)?|(?:is )?anything) (.+)$/.exec(subject)?.[1];
  const needsApproval = /^(?:still )?(?:(?:waiting (?:for|on)|sent for|awaiting|pending|needs?) (?:my )?approval|(?:waiting )?for me to approve)$/;
  if ((status && needsApproval.test(status)) ||
      /^(?:has anything been sent for (?:my )?approval|what am i being asked to approve|what (?:pending |open )?approvals do (?:i|we) have|do i (?:need|have) to approve anything|(?:anything|any (?:items|proposals|actions)) i (?:need|have) to approve)$/.test(subject)) {
    return { action: "list" };
  }
  // These questions can also be about work in general. Require an active or recent approval queue.
  if (/^(?:what(?:'s| is) (?:still )?pending|(?:which|what) (?:items?|actions?|proposals?) are (?:still )?pending|(?:any|my|the|all) (?:pending )?(?:actions|proposals)|pending actions)$/.test(subject)) {
    return { action: "list", implicit: true };
  }
  return undefined;
}

export function parseToolApprovalCommand(text: string): ToolApprovalCommand | undefined {
  const t = text.trim().replace(/^please[ ,]+/i, "").replace(/[.!]+$/, "").replace(/,? please$/i, "");
  const list = approvalList(t.replace(/\?$/, ""));
  if (list) return list;
  if (/^(?:cancel|reject|deny) (?:all (?:the )?|the )?remaining (?:proposals|approvals|actions)$/i.test(t)) return { action: "cancel_remaining" };

  const code = /^(approve|cancel|deny|reject)\s+([a-f\d]{32})$/i.exec(t);
  if (code) return { action: approveOrCancel(code[1]), token: code[2].toUpperCase() };
  const numbered = /^(approve|cancel|deny|reject) (?:the )?(?:(?:item|proposal|action|approval) )?#?\s*([1-9]\d{0,14})(?:st|nd|rd|th)?(?: (?:one|item|proposal|action|approval))?$/i.exec(t);
  if (numbered) return { action: approveOrCancel(numbered[1]), number: Number(numbered[2]) };
  const ordinal = /^(approve|cancel|deny|reject) (?:the )?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?: (?:one|item|proposal|action|approval))?$/i.exec(t);
  if (ordinal) return { action: approveOrCancel(ordinal[1]), number: ordinals.indexOf(ordinal[2].toLowerCase()) + 1 };

  // Keep direct single-action decisions. Other short answers may be about a person's question.
  if (/^(?:approve(?:d)?|approve (?:it|that|this)|yes,? (?:approve|send it)|ok(?:ay)?,? approve)$/i.test(t)) return { action: "approve" };
  if (/^(?:(?:cancel|deny|reject)(?: (?:it|that|this))?|don['’]?t send(?: it)?|do not send(?: it)?)$/i.test(t)) return { action: "cancel" };

  // Reserve malformed decisions so a model cannot interpret them as authorization to act.
  const decision = t.replace(/^["“']+/, "");
  if (/^(?:approve|cancel|deny|reject)\s+(?:(?:all|every|my|the|our|this|that|a|an|first|second|last|next|remaining|pending|upcoming|scheduled)\s+)*(?:reminders?|bookings?|appointments?|questions?|requests?)\b/i.test(decision)) return undefined;
  if (/^(?:(?:do not|don['’]t|should i)\s+)?(?:approve|cancel|deny|reject)(?:\?|\s+(?:(?:all|both|every|remaining|each)(?:\s*\??$|\s+(?:(?:my|the|pending|remaining)\s+)*(?:items?|proposals?|actions?|approvals?)\b)|(?:the )?(?:items?|proposals?|actions?|approvals?|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|next)\b|#?\s*\d|[a-f\d]{8,}\b|(?:it|that|this)(?:\?|\s+)))/i.test(decision) ||
      /^(?:approve|cancel|deny|reject)\s+(?:<[^>]*>|code\b)/i.test(decision) ||
      /^(?:APPROVE|CANCEL|DENY|REJECT)\s+[A-Za-z\d_-]{6,}\??$/.test(decision) ||
      /^(?:yes|ok(?:ay)?|sure),? (?:to )?(?:both|all)(?: of them)?\??$/i.test(t)) return { action: "invalid" };
  return undefined;
}

export function isBareApproval(command: ToolApprovalCommand): boolean {
  return (command.action === "approve" || command.action === "cancel") && command.token === undefined && command.number === undefined;
}

export function appliesToApprovalQueue(registry: ToolRegistry, command: ToolApprovalCommand, ctx: ToolContext): boolean {
  return command.action !== "list" || !command.implicit || registry.pendingApprovals(ctx) > 0 || registry.hasRecentApprovalReview(ctx);
}

export interface ToolApprovalResolution {
  state: "completed" | "failed" | "cancelled" | "missing" | "listed";
  reply: string;
  proposalIds?: string[];
  toolResult?: ToolExecutionResult;
}

const LIST = "Show my pending approvals";
const EMPTY = "There’s nothing waiting for approval right now.";

function formatItem(item: ReviewedApproval): string {
  const summary = item.summary ?? `Run ${item.tool.replaceAll("_", " ")}`;
  return item.number === undefined ? `• ${summary} (Use the original code.)` : `${item.number}. ${summary}`;
}

/** Called by interaction adapters on the authenticated user's own command. */
export async function resolveToolApproval(registry: ToolRegistry, command: ToolApprovalCommand, ctx: ToolContext): Promise<ToolApprovalResolution> {
  if (command.action === "list") {
    const items = registry.reviewApprovals(ctx);
    const first = items.find(item => item.number !== undefined)?.number;
    const choice = first !== undefined
      ? `\n\nReply “approve item ${first}” or “cancel item ${first}” using the number you want. Each proposal expires 15 minutes after it was made.`
      : "";
    return { state: "listed", reply: items.length ? ["Pending approvals", ...items.map(formatItem)].join("\n") + choice : EMPTY };
  }
  if (command.action === "cancel_remaining") {
    const items = registry.cancelReviewedApprovals(ctx);
    if (!items.length) {
      return { state: "missing", reply: `There are no remaining proposals from a review here. Say “${LIST}” to see what’s waiting.` };
    }
    return {
      state: "cancelled",
      reply: [`Canceled ${items.length} reviewed ${items.length === 1 ? "proposal" : "proposals"}.`, ...items.map(formatItem)].join("\n"),
      proposalIds: items.map(({ proposalId }) => proposalId),
    };
  }
  if (command.action === "invalid") {
    return { state: "missing", reply: `Say “${LIST}”, then approve or cancel one item by its number. You can also use the original approval code.` };
  }

  const { action, token, number } = command;
  const selection = token ? { token } : number === undefined ? undefined : { number };
  const { pending, claimed, summary, result, proposalId } = await registry.resolveApproval(action, ctx, selection);
  if (!claimed) {
    if (token) return { state: "missing", reply: "There’s no pending action for that approval code in this conversation." };
    if (number !== undefined) {
      return { state: "missing", reply: `Item ${number} isn’t pending in a review in this conversation. Say “${LIST}” to check.` };
    }
    if (pending > 1) return { state: "missing", reply: `You have ${pending} actions waiting. Reply with the code from the one you mean, like APPROVE <code>.` };
    return { state: "missing", reply: EMPTY };
  }
  const item = number === undefined ? undefined : `Item ${number}`;
  const label = summary && (summary.length <= 365 ? summary : summary.slice(0, 365) + "…");
  const proposalIds = proposalId ? [proposalId] : [];
  if (action === "cancel") {
    return { state: "cancelled", reply: [item ? `Canceled ${item.toLowerCase()}.` : "I canceled that pending action.", label].filter(Boolean).join("\n"), proposalIds };
  }
  if (!result) return { state: "missing", reply: EMPTY };
  const receipt = renderToolOutcome(result);
  const finished = summarizeToolResult("approval", result);
  return {
    state: finished.ok && finished.status === "succeeded" ? "completed" : "failed",
    reply: item ? [`${item}${label ? ` · ${label}` : ""}`, receipt].join("\n") : receipt,
    proposalIds,
    toolResult: result,
  };
}
