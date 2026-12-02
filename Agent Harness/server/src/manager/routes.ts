/**
 * Code routes for the manager conversation, tried in order before the model.
 *
 *   1. confirmation   "APPROVE …" for a business action or "CONFIRM …" for a profile edit
 *      shareFile      "send it here", "send me the PDF": attaches the latest workspace file
 *   2. preference     "Remember that we prioritize weekend sessions"
 *   3. taskRead       "What tasks do I have?"                    (reads.ts)
 *   4. scheduleRead   "What's the schedule?" "Who's working Sat?" (reads.ts)
 *   5. taskWrite      "need to order markers", "done with the invoices", "move that to Wed" (taskCapture.ts)
 *   6. teamSchedule   "I got 3 employees A, B and C …"           (teamSchedule.ts)
 *   7. appointment    student bookings, which this Harness doesn't have
 *   8. acknowledgement "thanks", "ok", "yes" when nothing was asked
 *
 * A route returns a reply, or undefined to pass the text on. Everything else
 * (adding tasks, schedules with roster changes, policy questions) goes to the
 * model loop with the guards in actions.ts.
 */
import { canReadArtifacts } from "../adapters/http/businessArtifacts";
import type { Runtime } from "../bootstrap";
import type { ArtifactRef } from "../business/workspace";
import type { Actor, CompanyProfile, ScheduleResult, Ticket } from "../contracts";
import { parseToolApprovalCommand, resolveToolApproval } from "../harness/approvalCommands";
import type { ToolExecutionResult } from "../harness/types";
import { extractManagerPreference, PHOTON_MANAGER_CHANNEL } from "../memory";
import { dateInTimezone } from "../util/dates";
import { friendlyTimes, humanize, join, taskSaved } from "./voice";
import { bestMatches, taskCommand } from "./taskCapture";
import { confirmedReply, isAppointmentRequest } from "./actions";
import { answerSchedule, answerTasks, scheduleQuery, taskQuery } from "./reads";
import type { ManagerAttachment, ManagerStore, TurnStatus } from "./store";
import { asksForSchedule, mentionsSchedule, parseTeam, planTeamSchedule, teamScheduleReply, teamScheduleRequest } from "./teamSchedule";

export const SESSION_ID = PHOTON_MANAGER_CHANNEL;

export interface Turn {
  rt: Runtime;
  store: ManagerStore;
  actor: Actor;
  profile: CompanyProfile;
  /** Execution id of this turn (idempotency and receipts). */
  id: string;
  text: string;
  messageId: string;
  /** The manager's previous messages in this conversation, oldest first. */
  priorUserTexts: string[];
  /** The assistant's last reply, if any. */
  lastAssistantText?: string;
  /** The assistant's replies in this conversation, oldest first. */
  assistantTexts?: string[];
}

export interface RouteResult {
  reply: string;
  status?: TurnStatus;
  toolResult?: ToolExecutionResult;
  /** Files the listener sends after the reply. */
  attachments?: ManagerAttachment[];
}

type Route = (turn: Turn) => Promise<RouteResult | undefined>;

export function sourceId(messageId: string): string {
  return `photon:${messageId}`;
}

const directContext = (turn: Turn) => ({
  actor: turn.actor, sessionId: SESSION_ID, source: "direct" as const, now: turn.rt.clock(), turnId: turn.id,
});

const businessApproval: Route = async (turn) => {
  const command = parseToolApprovalCommand(turn.text);
  if (!command || !turn.rt.config.business?.enabled) return undefined;
  const outcome = await resolveToolApproval(turn.rt.registry, command, directContext(turn));
  return { reply: outcome.reply, status: outcome.state === "failed" ? "failed" : "completed", toolResult: outcome.toolResult };
};

const confirmation: Route = async (turn) => {
  const { rt, store, actor, id, text } = turn;
  const command = /^(confirm|cancel)\s+([a-f0-9]{8})$/i.exec(text);
  if (!command) return undefined;
  const action = command[1].toLowerCase() === "confirm" ? "confirm" : "cancel";
  const proposal = store.claim(id, command[2].toUpperCase(), action, rt.clock());
  if (!proposal || action === "cancel") {
    return { reply: proposal ? "Okay, I won’t make that change." : "That code expired, so nothing changed. Just tell me the change again and I’ll send a fresh one." };
  }
  const result = await rt.registry.execute(proposal.tool, proposal.args, {
    actor,
    sessionId: SESSION_ID,
    source: "agent",
    now: rt.clock(),
    conversation: proposal.conversation,
    turnId: id,
    idempotencyKey: `photon-manager:${id}`,
    confirmedProposal: true,
    proposalTime: new Date(proposal.now),
  });
  return {
    reply: confirmedReply(result, proposal.conversation.userMessage, dateInTimezone(rt.clock(), turn.profile.timezone)),
    status: result.ok ? "completed" : "failed",
    toolResult: result,
  };
};

const preference: Route = async ({ rt, actor, text, messageId }) => {
  if (!extractManagerPreference(text)) return undefined;
  const memory = rt.memory!;
  await memory.consolidate(actor.companyId);
  const saved = memory.findManagerPreference(actor, SESSION_ID, sourceId(messageId));
  return {
    reply: saved
      ? `Got it, I’ll remember that: ${saved.text}`
      : "Which preference should I change? Tell me what it’s about and what it should be now.",
  };
};

const taskRead: Route = async (turn) => {
  const query = taskQuery(turn.text);
  if (!query) return undefined;
  return { reply: await answerTasks(query, { registry: turn.rt.registry, actor: turn.actor, profile: turn.profile, ctx: directContext(turn) }) };
};

const scheduleRead: Route = async (turn) => {
  const query = isAppointmentRequest(turn.text) ? undefined : scheduleQuery(turn.text);
  if (!query) return undefined;
  return { reply: await answerSchedule(query, {
    registry: turn.rt.registry, actor: turn.actor, profile: turn.profile, ctx: directContext(turn),
    managerCovers: (draftId) => turn.store.covers(draftId),
  }) };
};

const YES = /^(?:y|ya|yes|yeah|yea|yep|yup|sure|ok(?:ay)?|k|please|pls|do it|go ahead|go for it|sounds good|perfect|yes please|please do|👍)\b[\s\S]{0,30}$/i;
const OFFER = /^Want me to add “(.+)” to your list\?$/;

const taskWrite: Route = async (turn) => {
  const { rt, actor, profile, text } = turn;
  const today = dateInTimezone(rt.clock(), profile.timezone);
  // “yes” to our own “Want me to add “X” to your list?” is done in code, so it can’t loop.
  const offered = OFFER.exec(turn.lastAssistantText?.trim() ?? "")?.[1];
  const command = offered && YES.test(text.trim()) ? { kind: "add" as const, title: offered } : taskCommand(text, today);
  if (!command) return undefined;
  const ctx = {
    ...directContext(turn),
    conversation: { userMessage: offered ? `${text}\n${offered}` : text, priorUserMessages: turn.priorUserTexts.slice(-3), lastAssistantMessage: turn.lastAssistantText },
    idempotencyKey: `photon-task:${turn.id}`,
  };
  const failed = (result: Extract<ToolExecutionResult, { ok: false }>): RouteResult => ({
    reply: result.errorType === "execution_error"
      ? "I couldn’t save that just now. Try again in a minute?"
      : `Heads up, that didn’t save. ${result.message.replace(/^Invalid arguments for "[^"]+": /, "").replace(/\s*(?:Ask|Do not)[^.]*\.?\s*$/i, "")}`,
    status: "failed",
    toolResult: result,
  });
  const voice = { today, selfId: actor.employeeId };

  if (command.kind === "add") {
    const roster = await rt.services.employees.listEmployees(rt.serviceContext(actor));
    const me = roster.find((employee) => employee.id === actor.employeeId);
    if (!me) return undefined;
    const { kind: _kind, ...fields } = command;
    const result = await rt.registry.execute("create_ticket", { ...fields, assignee: me.name }, ctx);
    if (!result.ok) return failed(result);
    return { reply: taskSaved("create_ticket", result.output as Parameters<typeof taskSaved>[1], voice), toolResult: result };
  }

  const listed = await rt.registry.execute("list_tickets", { limit: 100 }, directContext(turn));
  if (!listed.ok) return { reply: "I couldn’t pull up your tasks just now. Try again in a minute?", status: "failed", toolResult: listed };
  const all = (listed.output as { tickets: Ticket[] }).tickets;
  const open = all.filter((ticket) => ticket.status !== "done");
  const { target } = command;
  let matches: Ticket[];
  if ("id" in target) matches = all.filter((ticket) => ticket.id === target.id);
  else if ("last" in target) {
    const mentioned = (turn.assistantTexts ?? []).flatMap((reply) => [...reply.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])));
    const lastId = [...mentioned].reverse().find((id) => open.some((ticket) => ticket.id === id));
    matches = lastId ? open.filter((ticket) => ticket.id === lastId) : open.length === 1 ? open : [];
  } else matches = bestMatches(target.words, open);

  if (!matches.length) {
    if ("id" in target) return { reply: `I couldn’t find task #${target.id} on your list.` };
    if ("words" in target) {
      return { reply: command.kind === "done"
        ? `I don’t see anything like “${target.words}” on your list, so there’s nothing to check off.`
        : `I don’t see anything like “${target.words}” on your list. Want me to add it?` };
    }
    return { reply: "Which task do you mean? Text “what’s on my list” to see them." };
  }
  if (matches.length > 1) {
    return { reply: ["Which one?", ...matches.slice(0, 5).map((ticket) => `• ${ticket.title} #${ticket.id}`)].join("\n") };
  }
  const [ticket] = matches;
  const change = command.kind === "done"
    ? { ticketId: ticket.id, status: "done" }
    : { ticketId: ticket.id, dueDate: command.dueDate, ...(command.dueTime ? { dueTime: command.dueTime } : {}) };
  const result = await rt.registry.execute("update_ticket", change, ctx);
  if (!result.ok) return failed(result);
  return { reply: taskSaved("update_ticket", result.output as Parameters<typeof taskSaved>[1], voice), toolResult: result };
};

const teamSchedule: Route = async (turn) => {
  const { rt, store, text, profile, priorUserTexts } = turn;
  const listedTeam = parseTeam(text);
  if (listedTeam) store.saveTeam(listedTeam);
  const team = listedTeam ?? store.team();
  const wantsSchedule = listedTeam
    ? mentionsSchedule(text) || priorUserTexts.slice(-3).some(mentionsSchedule)
    : asksForSchedule(text);
  if (listedTeam && !wantsSchedule) {
    return { reply: `Got it, your team is ${join(listedTeam)}. Whenever you want a schedule, just tell me who’s off which days.` };
  }
  if (!team || !wantsSchedule || isAppointmentRequest(text)) return undefined;
  const plan = planTeamSchedule(text, team, profile, rt.clock());
  const result = await rt.registry.execute("generate_schedule", teamScheduleRequest(plan, profile), {
    ...directContext(turn), idempotencyKey: `photon-team:${turn.id}`,
  });
  if (!result.ok) {
    return { reply: "The scheduler isn’t responding right now, so nothing was saved. Try me again in a minute?", status: "failed", toolResult: result };
  }
  const output = result.output as ScheduleResult;
  if (plan.managerCovers && output.draftId != null) store.markCovered(output.draftId);
  return { reply: teamScheduleReply(plan, { id: output.draftId, result: output }), toolResult: result };
};

const appointment: Route = async ({ text }) => isAppointmentRequest(text)
  ? { reply: "I can’t see student bookings yet, just your tasks and the staff schedule. Want me to add a reminder to handle it instead?" }
  : undefined;

const THANKS = /^(?:thanks?(?: you)?|thx|ty|tysm|thank u|appreciate it)(?: so much| a lot)?[!. 🙏🙌]*$/i;
const OK = /^(?:ok(?:ay)?|k|kk|cool|great|perfect|nice|awesome|sounds good|got it|yes|yep|yeah|yup|sure|👍|👌)[!. ]*$/i;

// A bare "yes"/"ok" with nothing pending would otherwise send the model looking for something to do.
const acknowledgement: Route = async ({ text, lastAssistantText }) => {
  const t = text.trim();
  if (/\?\s*$/.test(lastAssistantText ?? "")) return undefined;
  if (THANKS.test(t)) return { reply: "Anytime!" };
  if (OK.test(t)) return { reply: "👍" };
  return undefined;
};

const SHARE_VERB = /\b(?:send|share|text|give|attach|forward)\b/i;
const FILE_NOUN = /\b(?:pdf|file|doc|docx|document|report|spreadsheet|sheet|xlsx|csv|chart|attachment|link)s?\b/i;
const POINTER = /\b(?:it|that|this|them)\b/i;
const DELIVERY = /\b(?:here|to me|to my (?:phone|iphone|messages)|over|me (?:it|that|this|them|the))\b/i;
// Creating, emailing or sending to someone else is a different request (business tools, approvals).
const NOT_A_SHARE = /\b(?:make|create|generate|write|draft|build|export|prepare|summari[sz]e|e-?mail|mail|inbox)\b|\bto\s+(?!(?:me|my)\b)[a-z]/i;

/** "send it here", "send me the PDF", "yeah send the link": deliver an existing file, never create one. */
export function asksForFile(text: string): boolean {
  if (!SHARE_VERB.test(text) || NOT_A_SHARE.test(text)) return false;
  return FILE_NOUN.test(text) || (POINTER.test(text) && DELIVERY.test(text));
}

function wantedFile(text: string, files: ArtifactRef[]): ArtifactRef | undefined {
  const t = text.toLowerCase();
  const match = (file: ArtifactRef) =>
    /\bpdf\b/.test(t) ? file.mimeType === "application/pdf"
      : /\b(?:spreadsheet|sheet|xlsx|csv)s?\b/.test(t) ? file.kind === "spreadsheet"
        : /\bcharts?\b/.test(t) ? file.kind === "chart"
          : /\b(?:doc|docx|document|report)s?\b/.test(t) ? file.kind === "document"
            : true;
  return files.find(match);
}

const shareFile: Route = async ({ rt, actor, text }) => {
  const workspace = rt.business?.workspace;
  if (!workspace || !asksForFile(text) || !canReadArtifacts(rt, actor, SESSION_ID, "file_read")) return undefined;
  const file = wantedFile(text, workspace.list(actor));
  if (!file) return { reply: "I don't have a file like that yet. Ask me to make one, like \"make a PDF report of my open tasks\"." };
  return { reply: `Here's ${file.name}.`, attachments: [{ id: file.id, name: file.name, mimeType: file.mimeType }] };
};

const EXACT_ROUTES: Route[] = [businessApproval, confirmation, shareFile, preference];
const LEGACY_ROUTES: Route[] = [taskRead, scheduleRead, taskWrite, teamSchedule, appointment, acknowledgement];
const EXPLICIT_TASK = /^(?:(?:please|hey|also)[,\s]+)*(?:(?:can|could|would|will) you\s+)?(?:remind me\b|(?:add|create|make|set|put)\s+(?:(?:a|an|another|new)\s+)*(?:task|ticket|reminder|to-?do)\b|(?:task|ticket|reminder|to-?do)\s*[:\-–])/i;

function requestsBusinessWorkflow({ rt, text }: Turn): boolean {
  if (!rt.config.business?.enabled || EXPLICIT_TASK.test(text.trim())) return false;
  return rt.registry.names().some((name) => {
    const tool = rt.registry.get(name);
    return tool?.metadata.business && tool.intent?.(text);
  });
}

/** The first code route that answers this turn, or undefined to use the model. */
export async function routeInCode(turn: Turn): Promise<RouteResult | undefined> {
  const routes = requestsBusinessWorkflow(turn) ? EXACT_ROUTES : [...EXACT_ROUTES, ...LEGACY_ROUTES];
  for (const route of routes) {
    const result = await route(turn);
    if (result) return route === businessApproval ? result : { ...result, reply: humanize(friendlyTimes(result.reply)) };
  }
  return undefined;
}
