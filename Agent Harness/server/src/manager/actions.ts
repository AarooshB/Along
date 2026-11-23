import { randomBytes } from "node:crypto";
import type { Runtime } from "../bootstrap";
import type { CompanyProfile, CompanyProfilePatch, ScheduleDraft, ScheduleRequest, Ticket } from "../contracts";
import type { ReplyGuardResult } from "../harness/replyGuard";
import { ToolInputError, ToolPermissionError, type ToolAuthorization } from "../harness/toolRegistry";
import type { ToolExecutionResult, ToolResultSummary } from "../harness/types";
import { assertPatchGrounded, type ProfileLookupResult } from "../tools/companyProfileTools";
import { assertDueDateGrounded, assertTitleGrounded, serviceCtx } from "../tools/common";
import { checkSchedulingReply } from "../tools/scheduleTool";
import { groundedIntakePeriod } from "../tools/scheduleFromMessagesTool";
import { prepareManagerSchedule } from "../tools/managerScheduleIntent";
import { resolveAssignee } from "../tools/ticketTools";
import { addDays, dateInTimezone, nextMonday } from "../util/dates";
import { staffingOn } from "./reads";
import type { Proposal } from "./store";

const REQUEST_START = String.raw`(?:^|[.!?]\s*)(?:(?:please|actually|also|hey)[,\s]+)*(?:(?:(?:can|could|would|will) you|(?:i|we) (?:want|need) you to|let['’]s)\s+(?:please\s+)?)?`;
const CHANGE_VERB = String.raw`(?:add|apply|assign|change|close|create|draft|edit|file|generate|log|make|mark|open\s+(?:a|an|another|new)|put\s+(?:a|an|another)\s+(?:reminder|task|ticket)|record|reassign|regenerate|remove|rename|reopen|replace|save|set|update)\b`;
const DIRECT_CHANGE = new RegExp(REQUEST_START + CHANGE_VERB, "i");
const READ_THEN_CHANGE = new RegExp(REQUEST_START + String.raw`(?:find|list|check|look up|read|show|tell me)\b[^.!?]*\b(?:and(?: then)?|then)\s+(?:please\s+)?` + CHANGE_VERB, "i");
const DECLINED = /^(?:no(?: thanks)?|never mind|scratch that|skip it|forget it|don['’]t do it)[.!\s]*$/i;
const COMPLETION = /\b(?:i(?:['’]ve| have)?\s+(?:just\s+)?(?:added|applied|booked|cancelled|canceled|changed|closed|completed|created|deleted|filed|generated|logged|marked|moved|published|recorded|remembered|reopened|rescheduled|saved|scheduled|sent|set|updated)|(?:has|have|was|were|is) (?:been )?(?:successfully )?(?:booked|cancelled|canceled|closed|completed|created|marked (?:as )?(?:done|open|in progress)|moved|published|reopened|rescheduled|saved|scheduled|updated))\b|^(?:done|confirmed|booked|cancelled|canceled|rescheduled|saved)\b(?=\s*[.:,!–—]|\s*$)/i;
const MEMORY_ACKNOWLEDGEMENT = /\bi(?:['’]ll| will) remember (?:that|this (?:preference|detail))\b/i;
// Tasks are the manager's own to-do list: a grounded request is applied right away.
// Profile edits and staffing drafts change shared records, so they still wait for CONFIRM.
const TASK_TOOLS = new Set(["create_ticket", "update_ticket"]);
// Staffing drafts are only drafts (redo any time), so they are saved right away too.
const SCHEDULE_TOOLS = new Set(["generate_schedule", "schedule_from_messages"]);
const PROPOSABLE_TOOLS = new Set(["update_company_profile", ...SCHEDULE_TOOLS]);
const SELF = /^(?:me|myself|i|manager|the manager)$/i;
// Task requests are read leniently: a verb anywhere in the message, or a follow-up
// ("8:00", "yes please", "proceed") to a request in the manager's last few messages.
const TASK_VERB = /\b(?:add|assign|build|change|close|complete|create|delete|do|draft|file|finish|generate|log|make|mark|move|plan|push|put|redo|remind|remove|rename|reopen|schedule|set|update|proceed|go ahead|need|want)\b/i;
const HYPOTHETICAL = /^(?:what (?:happens|if|would)|should (?:i|we)|would (?:it|that)|is it (?:possible|ok))\b/i;
const TASK_FOLLOW_UP_TURNS = 3;

function requestsChange(text: string): boolean {
  return DIRECT_CHANGE.test(text) || READ_THEN_CHANGE.test(text);
}

export function isAppointmentRequest(text: string): boolean {
  if (/\b(?:polic(?:y|ies)|preferences?|prefer|priorit(?:y|ies|ize)|recall|remember)\b/i.test(text)) return false;
  if (/^(?:what|how much|is there|are there|do we charge)\b/i.test(text) &&
      /\b(?:fee|fees|charge|charges|cost|pricing|rate|rates|refunds?)\b/i.test(text) &&
      !/\b(?:and(?: then)?|then)\s+(?:book|cancel|change|move|reschedule)\b/i.test(text)) return false;
  return /\b(?:appointments?|bookings?|calendar|tutoring sessions?)\b/i.test(text) &&
    /\b(?:book|cancel|check|change|find|have|list|look\s*up|move|reschedule|schedule[ds]?|see|show|today|tomorrow|when|what|who)\b/i.test(text);
}

export function managerActions(rt: Runtime, profile: CompanyProfile, text: string) {
  let proposal: Proposal | undefined;
  let multiple = false;

  const authorizeTask = async (
    input: unknown, ctx: Parameters<ToolAuthorization>[2], conversation: NonNullable<Parameters<ToolAuthorization>[2]["conversation"]>,
  ) => {
    const recent = conversation.priorUserMessages.slice(-TASK_FOLLOW_UP_TURNS);
    assertRequested(conversation);
    // Ground the values in the manager's own recent words (never the assistant's).
    const grounded = { ...ctx, conversation: { userMessage: [...recent, text].join("\n"), priorUserMessages: [] } };
    const ticket = input as { assignee?: string; ticketId?: number; title?: string; dueDate?: string | null };
    let args: unknown = input;
    if (ticket.title) assertTitleGrounded(ticket.title, grounded);
    const current = ticket.ticketId === undefined ? null : await rt.services.tickets.getTicket(serviceCtx(ctx), ticket.ticketId);
    if (ticket.ticketId !== undefined && !current) throw new ToolInputError(`Ticket #${ticket.ticketId} does not exist for this company.`);
    if (ticket.dueDate !== current?.dueDate) assertDueDateGrounded(ticket.dueDate, grounded);
    if (ticket.assignee && SELF.test(ticket.assignee)) {
      // The manager's own conversation: "me", or no named person, is the manager's task list.
      const roster = await rt.services.employees.listEmployees(serviceCtx(ctx));
      const manager = roster.find((employee) => employee.id === ctx.actor.employeeId);
      if (!manager) throw new ToolInputError("Who should this task be assigned to?");
      args = { ...ticket, assignee: manager.name };
    }
    // Applied now. The tool itself re-checks grounding, the due date and the assignee.
    return { input: args, conversation: grounded.conversation };
  };

  const asks = (message: string) => TASK_VERB.test(message) && !HYPOTHETICAL.test(message.trim()) && !DECLINED.test(message.trim());
  const assertRequested = (conversation: { priorUserMessages: string[] }) => {
    const recent = conversation.priorUserMessages.slice(-TASK_FOLLOW_UP_TURNS);
    const declined = DECLINED.test(text.trim()) || HYPOTHETICAL.test(text.trim());
    if (declined || (!asks(text) && !recent.some(asks))) {
      throw new ToolInputError("The manager hasn’t asked for this change. Ask whether they want it before calling the tool.");
    }
  };

  let selfId: string | undefined;
  const authorize: ToolAuthorization = async (tool, input, ctx) => {
    selfId = ctx.actor.employeeId;
    if (!tool.mutating) return;
    if (!PROPOSABLE_TOOLS.has(tool.name) && !TASK_TOOLS.has(tool.name)) {
      throw new ToolPermissionError("This action is unavailable in the manager conversation.");
    }
    const conversation = ctx.conversation!;
    if (TASK_TOOLS.has(tool.name)) return authorizeTask(input, ctx, conversation);
    const scheduling = SCHEDULE_TOOLS.has(tool.name);
    if (scheduling) assertRequested(conversation);
    const previousRequest = conversation.priorUserMessages.at(-1) ?? "";
    const answeringClarification = /\?\s*$/.test(conversation.lastAssistantMessage ?? "") &&
      !/\?\s*$/.test(text) && !DECLINED.test(text) && requestsChange(previousRequest);
    if (!scheduling && !requestsChange(text) && !answeringClarification) {
      throw new ToolPermissionError("Only propose a change if the manager requested that change.");
    }

    // A clarification can borrow facts from the immediately preceding manager request.
    // Assistant wording and unrelated older turns are not evidence for new business values.
    const groundedConversation = scheduling ? conversation : {
      userMessage: answeringClarification ? `${previousRequest}\n${text}` : text,
      priorUserMessages: [],
    };
    const grounded = { ...ctx, conversation: groundedConversation };
    let args = input;
    let ticketTitle: string | undefined;
    if (scheduling) {
      const intent = tool.name === "schedule_from_messages"
        ? groundedIntakePeriod(input as ScheduleRequest, conversation.userMessage)
        : input as ScheduleRequest;
      const weekStart = intent.weekStart ?? nextMonday(dateInTimezone(ctx.now, profile.timezone));
      const periodEnd = intent.periodEnd ?? addDays(weekStart, 6);
      args = { ...intent, weekStart, periodEnd };
      if (tool.name === "generate_schedule") {
        const request = await prepareManagerSchedule(rt.intake, profile.timezone, input as ScheduleRequest, ctx);
        for (const entry of [...(request.unavailability ?? []), ...(request.availabilityLimits ?? [])]) {
          await resolveAssignee(rt.services.employees, serviceCtx(ctx), entry.employee);
        }
        args = request;
      }
    } else if (tool.name === "update_company_profile") {
      assertPatchGrounded(input as CompanyProfilePatch, grounded);
    }
    // Drafts are saved now with the checked arguments; only profile edits wait for CONFIRM.
    if (scheduling) return { input: args, verified: true };

    if (proposal && (proposal.tool !== tool.name || JSON.stringify(proposal.args) !== JSON.stringify(args))) {
      multiple = true;
    }
    proposal ??= {
      token: randomBytes(4).toString("hex").toUpperCase(), tool: tool.name, args,
      now: ctx.now.toISOString(), conversation: groundedConversation, ticketTitle,
    };
    throw new ToolPermissionError("This change needs the manager's separate confirmation. It has not been applied.");
  };

  // The manager runs the business alone for now: a new task with nobody named is theirs.
  authorize.prepareArgs = (toolName, args) => {
    if (toolName !== "create_ticket" || !args || typeof args !== "object" || Array.isArray(args)) return args;
    const assignee = (args as { assignee?: unknown }).assignee;
    return typeof assignee === "string" && assignee.trim() ? args : { ...args, assignee: "me" };
  };

  const selectReply = (reply: string, results: ToolResultSummary[]): ReplyGuardResult => {
    const tasks = results.filter((result) => result.ok && TASK_TOOLS.has(result.tool))
      .map((result) => taskReply(result.tool, result.output, selfId));
    const saved = [...new Set(tasks)];
    if (multiple) {
      return { reply: [...saved, "Please ask for one other change at a time so I can show you exactly what to confirm."].join("\n"), reason: "multiple proposed changes" };
    }
    if (proposal) return { reply: [...saved, proposalText(proposal)].join("\n"), reason: "rendered the exact pending change" };
    if (saved.length) {
      const failed = results.filter((result) => !result.ok && TASK_TOOLS.has(result.tool)).map((result) => cleanToolError(result.error ?? ""));
      return { reply: [...saved, ...failed.filter(Boolean)].join("\n"), reason: "rendered the saved task changes" };
    }
    const date = /\b(tomorrow|today)\b/i.exec(text)?.[1]?.toLowerCase();
    const draft = results.filter((result) => result.ok && result.tool === "get_schedule").at(-1)?.output as ScheduleDraft | undefined;
    if (date && draft) {
      const day = addDays(dateInTimezone(rt.clock(), profile.timezone), date === "tomorrow" ? 1 : 0);
      return { reply: staffingOn(draft, day), reason: "rendered the requested day from the stored staffing draft" };
    }
    const schedule = checkSchedulingReply(reply, results, text);
    if (schedule.reason) return schedule;
    const profileResult = results.filter((r) => r.ok && r.tool === "get_company_profile").at(-1);
    const lookup = profileResult?.output as ProfileLookupResult | undefined;
    if (lookup?.status === "found" && lookup.topicLookup && results.length === 1) {
      const topic = lookup.topicLookup;
      return {
        reply: topic.status === "found"
          ? topic.matches.map((m) => `${m.title}: ${m.details}`).join("\n")
          : `I don’t have information about ${topic.topic} on file.`,
        reason: "rendered a verified company lookup",
      };
    }
    if (MEMORY_ACKNOWLEDGEMENT.test(reply)) {
      return {
        reply: "I haven’t saved a preference from this message. Tell me what you’d like me to remember.",
        reason: "discarded an unverified memory acknowledgement",
      };
    }
    if (COMPLETION.test(reply)) {
      const failed = results.filter((result) => !result.ok).at(-1);
      return {
        reply: failed?.error ? cleanToolError(failed.error) : "I haven’t verified any completed change. What would you like me to check?",
        reason: "discarded an unsupported completion claim",
      };
    }
    return { reply };
  };

  return { authorize, selectReply, proposal: () => multiple ? undefined : proposal };
}

function proposalText(proposal: Proposal): string {
  const args = proposal.args as Record<string, unknown>;
  const preview = proposal.tool === "create_ticket" || proposal.tool === "update_ticket"
    ? [
        proposal.tool === "create_ticket" ? `Create the task “${args.title}”` : `Update task #${args.ticketId} “${proposal.ticketTitle}”`,
        ...Object.entries(args).filter(([key]) => key !== "title" && key !== "ticketId")
          .map(([key, value]) => `${labels[key] ?? key}: ${value === null ? "clear" : String(value)}`),
      ].join("\n")
    : proposal.tool === "generate_schedule" || proposal.tool === "schedule_from_messages"
    ? [
        `Save a staffing draft for ${args.weekStart} through ${args.periodEnd}.`,
        ...Object.entries(args).filter(([key, value]) => key !== "weekStart" && key !== "periodEnd" && value !== undefined)
          .map(([key, value]) => `${labels[key] ?? key}: ${JSON.stringify(value)}`),
        ...(proposal.tool === "schedule_from_messages" ? ["Use the staff messages you supplied for this request."] : []),
      ].join("\n")
    : `Update the company profile with these values:\n${Object.entries(args)
        .map(([key, value]) => `${labels[key] ?? key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n")}`;
  return `${preview}\nReply CONFIRM ${proposal.token} within 15 minutes to apply this change.`;
}

const labels: Record<string, string> = {
  assignee: "Assignee",
  description: "Description",
  dueDate: "Due date",
  dueTime: "Due time",
  status: "Status",
  unavailability: "Unavailable",
  availabilityLimits: "Availability limits",
  companyPolicies: "Policies",
  operatingHours: "Operating hours",
  businessName: "Business name",
  businessType: "Business type",
  relevantBusinessInformation: "Business details",
};

export function confirmedReply(result: ToolExecutionResult, originalText: string): string {
  if (!result.ok) {
    return result.errorType === "execution_error"
      ? "I couldn’t verify the outcome of that change. Check the current records before requesting it again."
      : cleanToolError(result.message);
  }
  const schedule = checkSchedulingReply("", [{ ...result, callId: "confirmed" }], originalText);
  if (schedule.reason) return schedule.reply;
  if (result.tool === "create_ticket" || result.tool === "update_ticket") return taskReply(result.tool, result.output);
  if (result.tool === "update_company_profile") {
    const { updatedFields } = result.output as { updatedFields: string[] };
    return `Updated the company profile. Saved ${updatedFields.map((key) => (labels[key] ?? key).toLowerCase()).join(", ")}.`;
  }
  return "I couldn’t verify an outcome for that request.";
}

function taskReply(tool: string, output: unknown, selfId?: string): string {
  const { ticket, deduplicated } = output as { ticket: Ticket; deduplicated?: boolean };
  if (deduplicated) return `Task #${ticket.id} “${ticket.title}” already exists.`;
  const action = tool === "create_ticket" ? "Added" : "Updated";
  const deadline = ticket.dueDate ? `, due ${ticket.dueDate}${ticket.dueTime ? ` at ${ticket.dueTime}` : ""}` : "";
  const who = selfId && ticket.assigneeEmployeeId === selfId ? "you" : ticket.assignee;
  return `${action} task #${ticket.id} “${ticket.title}” for ${who}${deadline}. Status: ${ticket.status.replace("_", " ")}.`;
}

function cleanToolError(error: string): string {
  return error.replace(/^Invalid arguments for "[^"]+": /, "");
}
