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
import { appliesToApprovalQueue, parseToolApprovalCommand, resolveToolApproval } from "../harness/approvalCommands";
import type { ToolExecutionResult } from "../harness/types";
import { renderToolOutcome } from "../harness/outcomes";
import { extractManagerPreference, PHOTON_MANAGER_CHANNEL } from "../memory";
import { dateInTimezone } from "../util/dates";
import { due, firstName, friendlyTimes, humanize, join, taskSaved, tidyReceipts } from "./voice";
import { bareDue, bestMatches, taskCommand, type TaskCommand } from "./taskCapture";
import { confirmedReply, isAppointmentRequest } from "./actions";
import { answerSchedule, answerSkill, answerTasks, scheduleQuery, skillQuery, taskQuery } from "./reads";
import type { ManagerAttachment, ManagerStore, Proposal, TurnStatus } from "./store";
import { randomBytes } from "node:crypto";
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
  privateApproval?: boolean;
  status?: TurnStatus;
  toolResult?: ToolExecutionResult;
  /** Files the listener sends after the reply. */
  attachments?: ManagerAttachment[];
  /** A profile change waiting for CONFIRM <token>. */
  proposal?: Proposal;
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
  const ctx = directContext(turn);
  if (!command || !appliesToApprovalQueue(turn.rt.registry, command, ctx)) return undefined;
  const outcome = await resolveToolApproval(turn.rt.registry, command, ctx);
  return { reply: tidyReceipts(outcome.reply), status: outcome.state === "failed" ? "failed" : "completed", toolResult: outcome.toolResult, privateApproval: true };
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

const skillRead: Route = async ({ rt, actor, text }) => {
  const skill = skillQuery(text);
  if (!skill) return undefined;
  const reply = answerSkill(skill, await rt.services.employees.listEmployees(rt.serviceContext(actor)));
  return reply ? { reply } : undefined;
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
  // "for next week" / "friday" right after a task reply moves that task (live 2026-12-13).
  // The task from the last two replies ("make it wednesday instead" after a question in between).
  const lastTask = (turn.assistantTexts ?? []).slice(-2).reverse()
    .map((reply) => /#(\d+)\)?[.!]?\s*$/.exec(reply.trim())?.[1]).find(Boolean);
  const followUpDue = lastTask ? bareDue(text, today) : undefined;
  const command: TaskCommand | undefined = offered && YES.test(text.trim()) ? { kind: "add" as const, title: offered }
    : taskCommand(text, today) ??
      (followUpDue?.dueDate ? { kind: "move" as const, target: { id: Number(lastTask) }, dueDate: followUpDue.dueDate, ...(followUpDue.dueTime ? { dueTime: followUpDue.dueTime } : {}) } : undefined);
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
    // Someone else's task only when the name is a real teammate ("Jamie" → Jamie Fox); otherwise the model asks.
    const named = command.assignee?.toLowerCase();
    const owner = named
      ? roster.filter((e) => e.name.toLowerCase() === named || e.name.toLowerCase().split(/\s+/)[0] === named)
      : me ? [me] : [];
    if (owner.length !== 1) return undefined;
    const { kind: _kind, assignee: _assignee, ...fields } = command;
    const result = await rt.registry.execute("create_ticket", { ...fields, assignee: owner[0].name }, ctx);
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
  } else matches = bestMatches(target.words, command.kind === "check" ? all : open);

  if (command.kind === "check") {
    // Only answer from a matching task. "did I tell you about …" and the like go to the model.
    if (matches.length !== 1) return undefined;
    const [ticket] = matches;
    return { reply: ticket.status === "done"
      ? `Yep, you checked off “${ticket.title}” already.`
      : `Not yet. “${ticket.title}” is still on ${ticket.assigneeEmployeeId === actor.employeeId ? "your" : `${firstName(ticket.assignee)}’s`} list${due(ticket, today)} (#${ticket.id}).` };
  }
  if (command.kind === "drop" && !matches.length && "words" in target) {
    return { reply: `There’s nothing like “${target.words}” on your list, so there’s nothing to remove.` };
  }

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
  const change = command.kind === "done" || command.kind === "drop"
    ? { ticketId: ticket.id, status: "done" }
    : { ticketId: ticket.id, dueDate: command.dueDate, ...(command.dueTime ? { dueTime: command.dueTime } : {}) };
  const result = await rt.registry.execute("update_ticket", change, ctx);
  if (!result.ok) return failed(result);
  if (command.kind === "drop") return { reply: `Okay, took “${ticket.title}” off your list.`, toolResult: result };
  return { reply: taskSaved("update_ticket", result.output as Parameters<typeof taskSaved>[1], voice), toolResult: result };
};

const teamSchedule: Route = async (turn) => {
  const { rt, store, text, profile, priorUserTexts } = turn;
  const listedTeam = parseTeam(text);
  if (listedTeam) store.saveTeam(listedTeam);
  const team = listedTeam ?? store.team();
  // Days off or "I can cover" only make sense for a schedule (live 2026-12-13).
  const plansShifts = (t: string) => listedTeam ? (() => {
    const plan = planTeamSchedule(t, listedTeam, profile, rt.clock());
    return plan.off.size > 0 || plan.only.size > 0 || plan.managerCovers;
  })() : false;
  const wantsSchedule = listedTeam
    ? mentionsSchedule(text) || priorUserTexts.slice(-3).some(mentionsSchedule) || plansShifts(text)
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

// "our phone number is 310-555-0199, update that", "change our address to 9 Elm St": the change is built in code
// from the stored location and waits for CONFIRM, like every profile edit (live 2026-12-13: the model rewrote
// the whole profile and the save failed).
const CONTACT = /^(?:(?:hey|ok(?:ay)?|so|fyi|also|btw)[,\s]+)*(?:(?:our|the|my)\s+(?:business\s+|company\s+|new\s+|main\s+)*(phone(?: number)?|number|address)\s+(?:is(?: now)?|changed to|should be|will be)|(?:please\s+)?(?:update|change|set)\s+(?:our|the|my)\s+(?:business\s+|company\s+)?(phone(?: number)?|number|address)\s+to)\s+(.+?)(?:\s*[,.;]?\s*(?:(?:please\s+)?(?:update|change|save|fix) (?:that|it|this)|thanks?|thx)(?: please)?)?[.!]*$/i;

const contactUpdate: Route = async ({ rt, actor, profile, text }) => {
  const match = CONTACT.exec(text.trim());
  if (!match || !rt.registry.isAllowed("update_company_profile", actor, SESSION_ID)) return undefined;
  const field = /address/i.test(match[1] ?? match[2]) ? "address" : "phone";
  const value = match[3].trim();
  if (field === "phone" && (value.replace(/\D/g, "").length < 7 || !/^[+()\d\s.-]+(?:\s*(?:x|ext\.?)\s*\d+)?$/i.test(value))) return undefined;
  // "the address is wrong" is not an address: a street address has a number and a word.
  if (field === "address" && !(/\d/.test(value) && /[a-z]{2,}/i.test(value) && value.length >= 8)) return undefined;
  const [first, ...rest] = profile.locations ?? [];
  const location = first ? { ...first, [field]: value } : field === "address" ? { name: profile.businessName, address: value } : undefined;
  if (!location) return { reply: "I don’t have a location on file to attach that number to yet. What’s the address?" };
  const proposal: Proposal = {
    token: randomBytes(4).toString("hex").toUpperCase(), tool: "update_company_profile",
    args: { locations: [location, ...rest] }, now: rt.clock().toISOString(),
    conversation: { userMessage: text, priorUserMessages: [] },
  };
  const before = first?.[field];
  return {
    reply: `Change our ${field === "phone" ? "phone number" : "address"}${before ? ` from ${before}` : ""} to ${value}?\n` +
      `This changes what I tell everyone, so reply CONFIRM ${proposal.token} to save it (good for 15 minutes).`,
    proposal,
  };
};

// "what can you do?", "help": what's actually switched on, in plain words (live 2026-12-13: the model
// listed tool names and left out documents, sheets and email).
const CAPABILITIES = /^(?:(?:hey|so|ok(?:ay)?)[,\s]+)*(?:what (?:can|do) you do|what (?:are you|r u) (?:able to do|for|good at)|what can (?:i|we) (?:ask|text) you(?: to do)?|help|how do (?:i|you) (?:use|work)(?: (?:this|you))?|what are your (?:features|capabilities)|what all can you do)[?!. ]*$/i;

const capabilities: Route = async ({ rt, actor, text }) => {
  if (!CAPABILITIES.test(text.trim())) return undefined;
  const has = (tool: string) => rt.registry.isAllowed(tool, actor, SESSION_ID) && rt.registry.isAvailable(tool);
  return { reply: [
    "Here’s what I can do:",
    "• Tasks: “remind me to call the Lees Friday at 4”, “Jamie needs to order markers”, “done with the markers”",
    "• Schedules: “make next week’s schedule”, “who’s working Tuesday?”, “Maya is off Thursday”",
    "• Company info: hours, prices and policies (“what’s our cancellation policy?”)",
    ...(has("create_document") ? ["• Documents: “make a one-page PDF onboarding guide”. I’ll send the file here"] : []),
    ...(has("sheet_create") ? ["• Spreadsheets: “make a payments sheet…”, “add Sam, 120, unpaid”, “how much is unpaid?”"] : []),
    ...(has("email_draft") ? ["• Email: I draft it, and nothing sends until you reply APPROVE"] : []),
    ...(has("research") ? ["• Look things up online: “when is the next SAT date?”"] : []),
    "• Math and dates: “what’s 15% of 2,400?”, “how many weeks until June 1?”",
  ].join("\n") };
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

// "try again" / "didn't get it" right after a file went out: send the same file again (live 2026-12-13).
const RESEND = /^(?:(?:hm+|hmm|uh|um|ok|nope|no|sorry)[,.!\s]+)*(?:try (?:that |it )?again|again|resend(?: it)?|send (?:it |that )?again|i didn['’]?t (?:get|receive|see) (?:it|that|the (?:file|pdf|doc))|(?:it|that|the file) didn['’]?t (?:come through|send|arrive|work|go through)|nothing came through|didn['’]?t come through|not received)[.!?]*$/i;
const FILE_REPLY = /^(?:Here['’]s \S|Created .+ ✅|Created .+ and verified it opens|Saved .+\.(?:csv|xlsx|pdf|docx|md|txt)\b)/im;

const shareFile: Route = async ({ rt, actor, text, lastAssistantText }) => {
  const workspace = rt.business?.workspace;
  const resend = RESEND.test(text.trim()) && FILE_REPLY.test(lastAssistantText ?? "");
  if (!workspace || !(resend || asksForFile(text)) || !canReadArtifacts(rt, actor, SESSION_ID, "file_read")) return undefined;
  const file = resend ? workspace.list(actor)[0] : wantedFile(text, workspace.list(actor));
  if (!file) return { reply: "I don't have a file like that yet. Ask me to make one, like \"make a PDF report of my open tasks\"." };
  return { reply: `Here's ${file.name}.`, attachments: [{ id: file.id, name: file.name, mimeType: file.mimeType }] };
};

// "send it" / "go ahead and send" right after a draft: request approval for that draft (live 2026-12-13).
const SEND_DRAFT = /^(?:(?:ok(?:ay)?|yes|yeah|yep|sure|cool|great|perfect|looks good)[,!.\s]+)?(?:(?:go ahead and|please|pls|you can)\s+)?send (?:it|that|this|the (?:email|draft|e-?mail))(?:\s+(?:out|now|off|please|pls))*[.!]*$/i;
const DRAFT_REPLY = /\b(?:Drafted this email|Saved email draft|email draft)\b/i;

const sendDraft: Route = async (turn) => {
  const { rt, text, lastAssistantText } = turn;
  if (!rt.config.business?.enabled || !SEND_DRAFT.test(text.trim()) || !DRAFT_REPLY.test(lastAssistantText ?? "")) return undefined;
  if (!rt.registry.isAllowed("email_send", turn.actor, SESSION_ID)) return undefined;
  const drafts = await rt.registry.execute("email_drafts", {}, directContext(turn));
  const latest = drafts.ok ? (drafts.output as Array<{ id: string }>)[0] : undefined;
  if (!latest) return { reply: "I can’t find that draft anymore. Ask me to draft it again?" };
  const result = await rt.registry.execute("email_send", { draftId: latest.id }, {
    ...directContext(turn), idempotencyKey: `photon-send:${turn.id}`,
    conversation: { userMessage: text, priorUserMessages: turn.priorUserTexts.slice(-3), lastAssistantMessage: lastAssistantText },
  });
  return { reply: tidyReceipts(renderToolOutcome(result)), status: result.ok || result.status === "awaiting_approval" ? "completed" : "failed", toolResult: result };
};

/**
 * "what was the first thing I asked you today?" (live 2026-12-13, long conversation: the model named a recent
 * question instead). Answered from the stored, timestamped transcript.
 */
const RECALL = /^(?:so\s+|and\s+|hey\s+|wait\s+)?(?:what(?:['’]s| was| were| is)? (?:the )?(first|last|previous|latest) (?:thing|question|message|text|request)s? (?:i |that i )?(?:asked|said|sent|texted|told|wanted)(?: (?:you|for))?|what did i (?:ask|say|text|send)(?: you)? (first|last))(?: (today|yesterday|this morning))?\s*\??$/i;

async function conversationRecall(turn: Turn): Promise<RouteResult | undefined> {
  const match = RECALL.exec(turn.text.trim());
  const memory = turn.rt.memory;
  if (!match || !memory) return undefined;
  const which = (match[1] ?? match[2]).toLowerCase();
  const when = match[3]?.toLowerCase();
  const tz = turn.profile.timezone;
  const today = dateInTimezone(turn.rt.clock(), tz);
  const day = when === "yesterday" ? dateInTimezone(new Date(turn.rt.clock().getTime() - 86_400_000), tz) : today;
  const mine = memory.transcript.list(turn.actor.companyId, PHOTON_MANAGER_CHANNEL, { limit: 1000 })
    .filter((m) => m.senderKind === "person" && m.senderUserId === turn.actor.userId && m.text.trim() &&
      m.messageId !== sourceId(turn.messageId));
  const pool = which === "first" || when ? mine.filter((m) => dateInTimezone(new Date(m.sentAt), tz) === day) : mine;
  const label = when === "yesterday" ? "yesterday" : which === "first" ? "today" : "";
  if (!pool.length) {
    return { reply: when !== "yesterday" && (which === "first" || when) ? "This is your first text today." : `I don’t have any texts from you ${label || "before this"}.` };
  }
  const pick = which === "first" ? pool[0] : pool.at(-1)!;
  const quote = pick.text.trim().replace(/\s+/g, " ");
  const clipped = quote.length > 300 ? `${quote.slice(0, 299)}…` : quote;
  return { reply: `Your ${which === "first" ? "first" : "last"} text${label ? ` ${label}` : ""} was “${clipped}”` };
}

const EXACT_ROUTES: Route[] = [confirmation, businessApproval, sendDraft, shareFile, preference];
const LEGACY_ROUTES: Route[] = [conversationRecall, capabilities, contactUpdate, taskRead, skillRead, scheduleRead, taskWrite, teamSchedule, appointment, acknowledgement];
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
