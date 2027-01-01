import { MANAGER_ROLE } from "../channels/classifyStaffText";
import type { CreateTicketInput, Employee, Ticket, UpdateTicketInput } from "../contracts";
import { ToolInputError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { assertTitleGrounded, stems, timesMentioned } from "../tools/common";
import { datesIn, saidIn } from "./grounding";
import { negatedTask, referencesExistingTask, safeCompletion } from "./staffIntent";

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
const INTRO = /^(?:(?:hey|hi|ok|okay|please|pls|along|also|can you|could you|would you|can u)[ ,!]+)*/;
const UNCLEAR = /\b(?:if|unless|maybe|might|possibly|when i|after i|once i|should|suppose|imagine|said|told|heard|actually|never ?mind|nvm|scratch that|cancel that|hold off|no (?:longer|need|(?:new )?(?:task|ticket))|not|never|don'?t|doesn'?t|didn'?t|isn'?t|aren'?t|shouldn'?t|haven'?t|won'?t|can'?t|cannot|instead|rather than)\b/;
const CHATTER = /\b(?:i|we|he|she|they|i'?m|we'?re|he'?s|she'?s|they'?re)(?: am| is| are)? (?:not working|won'?t work|doesn'?t work|isn'?t working)\b|\b(?:(?:i'?m|i am|we'?re|we are) broke|broke up|spill the (?:tea|beans)|out of (?:time|town|ideas|the office))\b/;
const CREATE = /^(?:(?:add|create|file|log|open|make|set|assign|give)\b.{0,90}\b(?:task|ticket|to-?do|reminder)\b|(?:remind|have|assign)\s+\S+|get (?!me\b)[\p{L}'-]+(?: [\p{L}'-]+)? to )/u;
const REASSIGN = /^(?:(?:re-?assign|assign|transfer|give|hand over|move)\b|(?:change|set)\b.{0,48}\bassignee\b)/;
const TASK_ID = /#\s*(\d+)|\b(?:task|ticket|number)\s+(\d+)\b/g;

/** The staff fallback model can propose a tool call even on an unclassified
 * message. It cannot grant itself write intent. Direct actions and the separate
 * manager channel have their own argument and permission checks. */
export function staffTicketRequest(ctx: ToolContext, problem = false): string | undefined {
  if (ctx.source !== "agent" || (!ctx.actor.group && !ctx.actor.directMessage && !ctx.sessionId.startsWith("imessage:"))) return;
  const text = normalize(ctx.conversation?.userMessage ?? "").replace(INTRO, "");
  // A broken appliance is an affirmative problem report. A refusal to log
  // that same problem still takes precedence.
  const instructions = problem ? text
    .replace(/^i (?:can'?t|cannot) (?:work|do) \w+[.,!] (?:also |and )?/, "")
    .replace(/\b(?:not working|isn'?t working|doesn'?t work|won'?t (?:start|turn on|work))\b/g, "fault") : text;
  if (!text || negatedTask(text) || UNCLEAR.test(instructions) || /^(?:>|["“]|(?:is|was|what|who|when|has|did|do|does|tell|ask|send|message|relay)\b)/.test(text)) {
    throw new ToolInputError("I left the tasks unchanged. What should I add or change?");
  }
  return text;
}

function startsWithName(text: string, raw: string) {
  const name = normalize(raw);
  return !!name && text.startsWith(name) && !/^[\p{L}\p{N}'_-]/u.test(text.slice(name.length));
}

/** A person in a task's body is not necessarily its owner. First resolve the
 * assignment phrase, then compare it to the directory's canonical identity. */
function recipient(text: string): string | undefined {
  const direct = /^(?:give|have|get|remind|assign|re-?assign)\s+(?!(?:an?|the|this|that|it|task|ticket|from|to)\b|#|\d)(.+)/.exec(text);
  const named = /\b(?:task|ticket|to-?do|reminder) (?:for|assigned to) (.+)/.exec(text);
  const transfer = REASSIGN.test(text) ? /\bto (.+)/.exec(text) : undefined;
  const trailing = /\b(?:give|assign) (?:it|this|that|the task) to (.+)/.exec(text);
  return (direct ?? named ?? transfer ?? trailing)?.[1]?.replace(/^@/, "");
}

function clarification(ctx: ToolContext, text: string): string | undefined {
  if (CREATE.test(text)) return;
  const previous = normalize(ctx.conversation?.priorUserMessages.at(-1) ?? "").replace(INTRO, "");
  if (CREATE.test(previous) && !UNCLEAR.test(previous) && !negatedTask(previous) && !referencesExistingTask(previous) &&
    /\b(?:who|assignee)\b.*\?/i.test(ctx.conversation?.lastAssistantMessage ?? "")) return previous;
}

type Owner = Pick<Ticket, "assignee" | "assigneeEmployeeId">;
export function assertStaffAssignee(text: string, owner: Owner, roster: Employee[], ctx: ToolContext,
  options: { update: boolean; problem: boolean }) {
  const { actor } = ctx;
  const self = !!actor.employeeId && owner.assigneeEmployeeId === actor.employeeId;
  const manager = MANAGER_ROLE.test(roster.find((e) => e.id === owner.assigneeEmployeeId)?.role ?? owner.assignee);
  const report = options.problem && !/\?/.test(text) && !CHATTER.test(text);
  const clarifying = !options.update && clarification(ctx, text);
  if (!options.update && referencesExistingTask(text)) {
    throw new ToolInputError("That sounds like an existing task. Which task should I update, and how?");
  }
  if (options.update ? !REASSIGN.test(text) : !CREATE.test(text) && !report && !clarifying) {
    throw new ToolInputError("Please say which task you want to assign, and to whom.");
  }
  const to = clarifying ? text.replace(/^for /, "").replace(/(?:,? (?:please|pls|thanks))?[.!]*$/, "") : recipient(text);
  if (to && /^(?:[\p{L}'-]+ ){1,2}(?:or |\/ )/u.test(to)) {
    throw new ToolInputError("Which person should do this task?");
  }
  if (!to) {
    if (!options.update && ((report && manager) || (self && /\bmy (?:task|to-?do)\b/.test(text)))) return;
  } else if (/^(?:me|myself)\b/.test(to)) {
    if (self) return;
  } else {
    const matches = (name: string) => clarifying ? normalize(name) === to : startsWithName(to, name);
    const exact = roster.filter((e) => matches(e.name));
    const people = exact.length ? exact : roster.filter((e) => e.name.split(/\s+/).some(matches));
    if (people.length) {
      if (people.length === 1 && people[0].id === owner.assigneeEmployeeId) return;
    } else {
      const role = to.replace(/^the /, "");
      if (manager && /^(?:manager|boss|owner)\b/.test(role)) {
        const managers = roster.filter((e) => MANAGER_ROLE.test(e.role ?? ""));
        if (!owner.assigneeEmployeeId || (managers.length === 1 && managers[0].id === owner.assigneeEmployeeId)) return;
      }
      if (!owner.assigneeEmployeeId && startsWithName(role, owner.assignee)) return;
    }
  }
  throw new ToolInputError("Who should be responsible for this task? Please give their name.");
}

/** A previous task in the transcript cannot supply this task's deadline, words
 * or phone number. A short answer to "who?" can refer to the preceding request. */
export function assertStaffDetails(text: string, input: CreateTicketInput | UpdateTicketInput, ctx: ToolContext,
  today: string | undefined, options: { current?: Ticket; problem?: boolean; relativeHours?: boolean }) {
  const { current, problem, relativeHours } = options;
  const source = current ? text : (clarification(ctx, text) ?? text);
  const title = input.title && input.title !== current?.title ? input.title : "";
  const description = "description" in input ? input.description ?? "" : "";
  if (title) assertTitleGrounded(title, { ...ctx, conversation: { userMessage: source, priorUserMessages: [] } });
  // Fault reports may need "fix" added to turn a statement into a task.
  const words = problem ? title.replace(/^(?:fix|repair|check|replace|restock|clean up|inspect)\s+/i, "") : title;
  // "Give Maya a task to call Jordan" cannot turn into "Call Maya".
  const body = /\b(?:task|ticket|to-?do|reminder)(?: (?:for|assigned to) @?[\p{L}'-]+(?: [\p{L}'-]+)?)?(?: to |: *)(.+)/u.exec(source)?.[1] ?? source;
  if (!saidIn(words, body) || !saidIn(description, source)) {
    throw new ToolInputError("I couldn't match those task details to the request. What should the task say?");
  }
  if (relativeHours) return; // already calculated from the request and verified company hours
  const date = input.dueDate, time = input.dueTime;
  if (((date === null && current?.dueDate) || (time === null && current?.dueTime)) &&
    !/\b(?:remove|clear|drop|delete|no)\b.{0,40}\b(?:due|time|deadline)\b/.test(source)) {
    throw new ToolInputError("Should I keep the existing deadline or remove it?");
  }
  if (date && date !== current?.dueDate && (!today || !datesIn(source, today).includes(date))) {
    throw new ToolInputError("Which date should that task be due?");
  }
  if (time && time !== current?.dueTime) {
    const clock = source.replace(TASK_ID, " ").match(/\b(?:noon|midnight|(?:at|by|due) \d{1,2}(?::\d\d)?(?: ?[ap]m)?|\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m))\b/g);
    if (!clock || !timesMentioned(clock.join(" ")).has(time)) throw new ToolInputError("What time should that task be due?");
  }
}

/** Match the target and each changed field independently. A status request
 * cannot silently move the ticket, change its deadline or rename it. */
export async function assertStaffUpdate(text: string, input: UpdateTicketInput, current: Ticket,
  visibleTickets: () => Promise<Ticket[]>) {
  const ids = new Set([...text.matchAll(TASK_ID)].map((m) => Number(m[1] ?? m[2])));
  const unclear = () => new ToolInputError("Which task do you mean? Please include its number and the change.");
  if (ids.size && (ids.size !== 1 || !ids.has(current.id) || /\d\s*(?:,|and|or|&|through|-)\s*\d/.test(text.replace(/\d{4}-\d\d-\d\d/g, "")))) throw unclear();
  const markOther = /^mark\b/.test(text) && !/\b(?:done|complete|completed|closed|resolved|finished)\b/.test(text);
  if (input.status === "done" && (markOther || !safeCompletion(text, current.title) || /\b(?:in progress|start|reopen)\b/.test(text))) throw unclear();
  if (input.status === "open" && !/\b(?:re-?open|mark .+ open|back to open|undo completion)\b/.test(text)) throw unclear();
  if (input.status === "in_progress" && !/\b(?:start(?:ed|ing)?|in progress|working on)\b/.test(text)) throw unclear();
  if (input.title !== undefined && input.title !== current.title && !/\b(?:rename|retitle|name|title|call it)\b/.test(text)) throw unclear();
  const deadline = (input.dueTime !== undefined && input.dueTime !== current.dueTime) ||
    (input.dueDate !== undefined && input.dueDate !== current.dueDate);
  if (deadline && !/\b(?:due|deadline|reschedule|move|push|extend|postpone)\b/.test(text)) throw unclear();
  if (ids.size) return;
  const visible = await visibleTickets();
  const said = stems(input.assignee ? text.replace(/\bto .+$/, "") : text);
  const matches = visible.filter((t) => {
    if ((input.status === "open") !== (t.status === "done")) return false;
    if (input.status === "done") return safeCompletion(text, t.title);
    const title = [...stems(t.title)];
    return title.length && title.every((word) => said.has(word));
  });
  if (matches.length !== 1 || matches[0].id !== current.id) throw unclear();
}
