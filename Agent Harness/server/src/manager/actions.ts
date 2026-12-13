import { randomBytes } from "node:crypto";
import type { Runtime } from "../bootstrap";
import type { CompanyProfile, CompanyProfilePatch, ScheduleDraft, ScheduleRequest, ScheduleResult, Ticket, Weekday } from "../contracts";
import type { ReplyGuardResult } from "../harness/replyGuard";
import { ToolInputError, ToolPermissionError, type ToolAuthorization } from "../harness/toolRegistry";
import type { ToolExecutionResult, ToolResultSummary } from "../harness/types";
import { assertPatchGrounded, type ProfileLookupResult } from "../tools/companyProfileTools";
import { assertDueDateGrounded, assertTitleGrounded, serviceCtx } from "../tools/common";
import { checkSchedulingReply } from "../tools/scheduleTool";
import { groundedIntakePeriod } from "../tools/scheduleFromMessagesTool";
import { prepareManagerSchedule } from "./scheduleIntent";
import { resolveAssignee } from "../tools/ticketTools";
import { addDays, dateInTimezone, nextMonday, WEEKDAYS, weekdayOf } from "../util/dates";
import { staffingOn, weekView } from "./reads";
import { hours, taskSaved } from "./voice";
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
// A plain statement to your assistant ("call parents tomorrow") is a request; a question isn't.
const QUESTION = /\?\s*$|^(?:what|what['’]?s|who|who['’]?s|when|where|why|how|which|is|are|was|were|does|did|do (?:i|we|you)|have (?:i|we|you)|has|should|could (?:i|we)|can (?:i|we)|any)\b/i;
const YES = /^(?:y|ya|yes|yeah|yea|yep|yup|sure|ok(?:ay)?|k|please|pls|do it|go for it|sounds good|perfect|great|correct|right|that works|👍)\b[\s\S]{0,40}$/i;
const ACK = /^(?:thanks?(?: you)?|thx|ty|tysm|thank u|appreciate it|cool|nice|awesome|got it|lol|haha|hey|hi|hello)\b[\s\S]{0,20}$/i;
export const NOT_REQUESTED = "The manager hasn’t asked for this change.";

const WEEKDAY_WORD = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/gi;
const WEEKDAY_BY_PREFIX: Record<string, Weekday> = {
  mon: "monday", tue: "tuesday", wed: "wednesday", thu: "thursday", fri: "friday", sat: "saturday", sun: "sunday",
};

/** The weekday named in the manager's most recent message that names one, if it names exactly one. */
function namedWeekday(messages: string[]): Weekday | undefined {
  for (const message of [...messages].reverse()) {
    if (/\b(?:today|tomorrow|tonight)\b|\d{1,2}[/-]\d{1,2}|\b\d{4}-\d{2}-\d{2}\b/i.test(message)) return undefined;
    const days = new Set([...message.matchAll(WEEKDAY_WORD)]
      .filter((match) => /^(?:mon|tues?|wed|thu|thur|thurs|fri|sat|sun)(?:day|nesday|rsday|urday)?s?$/i.test(match[0]))
      .map((match) => WEEKDAY_BY_PREFIX[match[1].toLowerCase()]));
    if (days.size === 1) return [...days][0];
    if (days.size > 1) return undefined;
  }
  return undefined;
}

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
    if (ticket.dueDate !== current?.dueDate) {
      assertDueDateGrounded(ticket.dueDate, grounded);
      // “move it to wednesday”: a small model often picks the wrong date for a named weekday. Use the named one.
      const named = namedWeekday([...recent, text]);
      if (ticket.dueDate && named && weekdayOf(ticket.dueDate) !== named) {
        const today = dateInTimezone(ctx.now, profile.timezone);
        let date = addDays(today, 1);
        while (weekdayOf(date) !== named) date = addDays(date, 1);
        args = { ...(args as object), dueDate: date };
      }
    }
    const assignee = (args as { assignee?: string }).assignee;
    if (assignee && SELF.test(assignee)) {
      // The manager's own conversation: "me", or no named person, is the manager's task list.
      const roster = await rt.services.employees.listEmployees(serviceCtx(ctx));
      const manager = roster.find((employee) => employee.id === ctx.actor.employeeId);
      if (!manager) throw new ToolInputError("Who should this task be assigned to?");
      args = { ...(args as object), assignee: manager.name };
    }
    // Applied now. The tool itself re-checks grounding, the due date and the assignee.
    return { input: args, conversation: grounded.conversation };
  };

  // A yes only answers the assistant's latest question, so it counts in the current text, never from history.
  const asks = (message: string, current: boolean) => {
    const m = message.trim();
    if (!m || HYPOTHETICAL.test(m) || DECLINED.test(m)) return false;
    if (YES.test(m) || ACK.test(m)) return current && YES.test(m);
    return TASK_VERB.test(m) || !QUESTION.test(m);
  };
  const assertRequested = (conversation: { priorUserMessages: string[] }) => {
    const recent = conversation.priorUserMessages.slice(-TASK_FOLLOW_UP_TURNS);
    const declined = DECLINED.test(text.trim()) || HYPOTHETICAL.test(text.trim());
    if (declined || (!asks(text, true) && !recent.some((message) => asks(message, false)))) {
      throw new ToolInputError(`${NOT_REQUESTED} Ask whether they want it before calling the tool.`);
    }
  };

  let selfId: string | undefined;
  const authorize: ToolAuthorization = async (tool, input, ctx) => {
    selfId = ctx.actor.employeeId;
    // Business tools use the registry's tenant policy, user-text grounding, and approval checks.
    if (!tool.mutating || tool.metadata?.business) return;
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
      assertPatchGrounded(input as CompanyProfilePatch, grounded, profile);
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

  const today = () => dateInTimezone(rt.clock(), profile.timezone);
  const choose = (reply: string, results: ToolResultSummary[]): ReplyGuardResult => {
    const tasks = results.filter((result) => result.ok && TASK_TOOLS.has(result.tool))
      .map((result) => taskSaved(result.tool, result.output as Parameters<typeof taskSaved>[1], { today: today(), selfId }));
    const saved = [...new Set(tasks)];
    if (multiple) {
      return { reply: [...saved, "Let’s do the profile changes one at a time. Which one first?"].join("\n"), reason: "multiple proposed changes" };
    }
    if (proposal) return { reply: [...saved, proposalText(proposal)].join("\n"), reason: "rendered the exact pending change" };
    if (saved.length) {
      const failed = results.filter((result) => !result.ok && TASK_TOOLS.has(result.tool)).map((result) => cleanToolError(result.error ?? ""));
      return { reply: [...saved, ...failed.filter(Boolean)].join("\n"), reason: "rendered the saved task changes" };
    }
    // The guard stopped a task the manager may not have meant: ask in plain words (never the guard's wording).
    const unasked = results.find((result) => !result.ok && TASK_TOOLS.has(result.tool) && result.error?.includes(NOT_REQUESTED));
    if (unasked) {
      const title = (unasked.input as { title?: string } | undefined)?.title;
      return {
        reply: unasked.tool === "create_ticket" && title ? `Want me to add “${title}” to your list?` : "Want me to make that change?",
        reason: "asked before an unrequested task change",
      };
    }
    const date = /\b(tomorrow|today)\b/i.exec(text)?.[1]?.toLowerCase();
    const draft = results.filter((result) => result.ok && result.tool === "get_schedule").at(-1)?.output as ScheduleDraft | undefined;
    if (date && draft) {
      const day = addDays(today(), date === "tomorrow" ? 1 : 0);
      return { reply: staffingOn(draft, day), reason: "rendered the requested day from the stored staffing draft" };
    }
    const schedule = checkSchedulingReply(reply, results, text);
    const made = results.filter((result) => SCHEDULE_TOOLS.has(result.tool) || result.tool === "get_schedule").at(-1);
    if (schedule.reason && made?.ok && made.tool === "generate_schedule") {
      // Show the saved week itself, the way “what’s the schedule?” does, instead of a solver report.
      const saved = made.output as ScheduleResult;
      if (saved.draftId != null && saved.weekStart) {
        const gaps = saved.unfilledShifts.length;
        return {
          reply: [
            weekView({ id: saved.draftId, weekStart: saved.weekStart, result: saved }),
            ...(saved.notes ?? []).map((note) => `Noted: ${note}`),
            gaps ? "Saved ✅ Want to cover the open spots yourself, or should I try again with changes?" : "Saved ✅ Tell me if anyone’s off and I’ll redo it.",
          ].join("\n"),
          reason: "rendered the saved staffing draft",
        };
      }
    }
    if (schedule.reason) return schedule;
    const profileResult = results.filter((r) => r.ok && r.tool === "get_company_profile").at(-1);
    const lookup = profileResult?.output as ProfileLookupResult | undefined;
    if (lookup?.status === "found" && lookup.topicLookup && results.length === 1) {
      const topic = lookup.topicLookup;
      // "hours on saturday" (even misspelled): just that day, from the stored hours (live 2026-12-13).
      const asked = /\b(?:hours?|open|close[ds]?|closing)\b/i.test(text) ? /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/i.exec(text)?.[1]?.toLowerCase() : undefined;
      const day = asked ? WEEKDAYS.find((d) => d.startsWith(asked)) : undefined;
      if (topic.status === "found" && day) {
        const entry = profile.operatingHours.find((h) => h.day === day);
        const name = day.charAt(0).toUpperCase() + day.slice(1);
        return {
          reply: entry?.open && entry.close ? `${name}: open ${hours(entry.open, entry.close)}.` : `We’re closed on ${name}s.`,
          reason: "rendered one day of the stored hours",
        };
      }
      return {
        reply: topic.status === "found"
          ? topic.matches.map((m) => `${m.title}: ${m.details}`).join("\n")
          : `I don’t have anything on file about ${topic.topic} yet. If you tell me, I can add it to the company profile.`,
        reason: "rendered a verified company lookup",
      };
    }
    if (MEMORY_ACKNOWLEDGEMENT.test(reply)) {
      return {
        reply: "I didn’t save that one. Text “remember that …” and I’ll keep it.",
        reason: "discarded an unverified memory acknowledgement",
      };
    }
    if (COMPLETION.test(reply)) {
      // Loop-guard refusals (call_limit) are written for the model; never show them to the manager.
      const failed = results.filter((result) => !result.ok && result.errorType !== "call_limit").at(-1);
      return {
        reply: failed?.error ? cleanToolError(failed.error) : "Hmm, I didn’t actually save anything there. What should I change?",
        reason: "discarded an unsupported completion claim",
      };
    }
    return { reply };
  };
  // The voice pass (voice.ts) runs on the final reply in app.ts, after every guard.
  const selectReply = choose;

  return { authorize, selectReply, proposal: () => multiple ? undefined : proposal };
}

export function proposalText(proposal: Proposal): string {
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
  return `${preview}\nThis changes what I tell everyone, so reply CONFIRM ${proposal.token} to save it (good for 15 minutes).`;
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

export function confirmedReply(result: ToolExecutionResult, originalText: string, today: string): string {
  if (!result.ok) {
    return result.errorType === "execution_error"
      ? "I couldn’t verify the outcome of that change. Check the current records before requesting it again."
      : cleanToolError(result.message);
  }
  const schedule = checkSchedulingReply("", [{ ...result, callId: "confirmed" }], originalText);
  if (schedule.reason) return schedule.reply;
  if (result.tool === "create_ticket" || result.tool === "update_ticket") {
    return taskSaved(result.tool, result.output as Parameters<typeof taskSaved>[1], { today });
  }
  if (result.tool === "update_company_profile") {
    const { updatedFields } = result.output as { updatedFields: string[] };
    return `Done, the company profile is updated (${updatedFields.map((key) => (labels[key] ?? key).toLowerCase()).join(", ")}).`;
  }
  return "I couldn’t verify an outcome for that request.";
}

function cleanToolError(error: string): string {
  return error.replace(/^Invalid arguments for "[^"]+": /, "");
}
