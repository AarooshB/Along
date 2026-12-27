/**
 * Does what a text was understood to ask for. Every action re-checks the model's reading against the words
 * that were sent (grounding.ts), runs through the same tools and permissions as the agent, and replies from
 * the result, so a reply can't claim something that didn't happen.
 */
import { can } from "../access/levels";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { firstName, type PeopleMessenger, type Person } from "../channels/messenger";
import type { Outbound } from "../channels/relays";
import type { Actor, Ticket } from "../contracts";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { groundedShare, stems, timesMentioned } from "../tools/common";
import { addDays, WEEKDAYS, weekdayOf } from "../util/dates";
import { resolveRelativeDate } from "../utility/dateTime";
import { datesIn, decisionIn, saidIn, wordsToPass } from "./grounding";
import type { Act } from "./types";

export interface ActionContext {
  actor: Actor;
  /** The text as sent. */
  text: string;
  /** The sender's earlier texts in this conversation, oldest first. */
  earlier: string[];
  /** The assistant's recent replies, oldest first. */
  replies: string[];
  now: Date;
  today: string;
  sessionId: string;
  messageKey: string;
  /** True when the text holds a single request. */
  only: boolean;
}

/** `handled: false` hands this part of the text to the agent. */
export type ActionResult = { handled: true; reply: string; outbound?: Outbound[] } | { handled: false };

const reply = (text: string, ...outbound: (Outbound | undefined)[]): ActionResult =>
  ({ handled: true, reply: text, outbound: outbound.filter((o): o is Outbound => !!o) });
const AGENT: ActionResult = { handled: false };
const isSelf = (who: string) => !who.trim() || /^(?:me|myself|i|self)$/i.test(who.trim());
const EVERYONE = /^(?:everyone|everybody|all|the team|team|staff|the staff|us|we)$/i;
/** Asked in `answer` when several questions are open; the next text only has to name one. */
const WHICH = "Which one is that for?";

export class Actions {
  constructor(private readonly deps: { messenger: PeopleMessenger; registry: ToolRegistry }) {}

  async run(act: Act, ctx: ActionContext, index: number): Promise<ActionResult> {
    switch (act.intent) {
      case "pass_message": return this.passMessage(act, ctx);
      case "ask_person": return this.askPerson(act, ctx);
      case "answer_request": return this.answerRequest(act, ctx);
      case "check_messages": return this.checkMessages(act, ctx);
      case "list_tasks": return this.listTasks(act, ctx);
      case "create_task": return this.createTask(act, ctx, index);
      case "change_task": return this.changeTask(act, ctx, index);
      default: return AGENT;
    }
  }

  // ── People ──

  private async person(who: string, ctx: ActionContext): Promise<{ person: Person } | { ask: string }> {
    const found = await this.deps.messenger.find(ctx.actor, who);
    if (found.status === "found") return { person: found.person };
    if (found.status === "ambiguous") return { ask: `Which one do you mean: ${found.names.join(" or ")}?` };
    if (found.status === "self") return { ask: "That would go to you. Who should I send it to?" };
    return { ask: `I don't see "${who}" on the team list. Who did you mean?` };
  }

  private async passMessage(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (!act.person) return reply("Who should I tell?");
    const who = await this.person(act.person, ctx);
    if ("ask" in who) return reply(who.ask);
    const words = wordsToPass(ctx.text, act.text, ctx.only);
    // "tell maya yes" answers Maya's open question, if she has one the sender has seen.
    const open = this.deps.messenger.waitingFor(ctx.actor).filter((r) => r.fromEmployeeId === who.person.employeeId);
    if (open.length && decisionIn(words, act.answer) !== "other") return this.answerRequest({ ...act, person: who.person.fullName }, ctx);
    if (!stems(words).size && words.split(/\s+/).length < 2 && /^(?:that|this|it|him|her|them)$/i.test(words)) {
      return reply(`What should I tell ${who.person.name}?`);
    }
    const sent = await this.deps.messenger.say(ctx.actor, who.person, words);
    return reply(sent.reply, sent.outbound);
  }

  private async askPerson(act: Act, ctx: ActionContext): Promise<ActionResult> {
    const who = await this.person(act.person || "the manager", ctx);
    // The top of the company asking "the manager" is really talking to the assistant.
    if ("ask" in who) return isSelf(act.person) || /manager|boss|owner/i.test(act.person) ? AGENT : reply(who.ask);
    const sent = await this.deps.messenger.ask(ctx.actor, who.person, wordsToPass(ctx.text, act.text, ctx.only));
    return reply(sent.reply, sent.outbound);
  }

  private async answerRequest(act: Act, ctx: ActionContext): Promise<ActionResult> {
    let open = this.deps.messenger.waitingFor(ctx.actor);
    if (!open.length) return AGENT;
    if (act.person && !isSelf(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "found") open = open.filter((r) => r.fromEmployeeId === found.person.employeeId);
      // A yes meant for someone with nothing open is a message, not an answer to someone else's question.
      if (!open.length) return found.status === "found" ? this.passMessage({ ...act, answer: "none" }, ctx) : AGENT;
    }
    // Two questions from the same person: the day or words in the answer may single one out.
    if (open.length > 1) {
      const dates = datesIn(ctx.text, ctx.today);
      const narrowed = open.filter((r) => r.dates.some((d) => dates.includes(d)));
      if (narrowed.length === 1) open = narrowed;
    }
    if (open.length > 1) {
      return reply(`${WHICH} ${open.map((r) => `${r.fromName} ("${r.text}")`).join(" or ")}?`);
    }
    let words = wordsToPass(ctx.text, act.text, ctx.only);
    let decision = decisionIn(words, act.answer);
    // "yes" → "Which one is that for?" → "maya's": the decision was in the previous text.
    if (decision === "other" && ctx.replies.at(-1)?.includes(WHICH) && ctx.earlier.length) {
      const previous = ctx.earlier.at(-1)!;
      decision = decisionIn(previous, act.answer);
      if (decision !== "other") words = previous;
    }
    const done = await this.deps.messenger.answer(ctx.actor, open[0], decision, words);
    return reply(done.reply, done.outbound);
  }

  private async checkMessages(act: Act, ctx: ActionContext): Promise<ActionResult> {
    let person: Person | undefined;
    if (!isSelf(act.person) && !EVERYONE.test(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "found") person = found.person;
    }
    const lines = this.deps.messenger.status(ctx.actor, person);
    return reply(lines.join("\n") || (person ? `Nothing new from ${person.name}.` : "Nothing new for you right now."));
  }

  // ── Tasks ──

  private toolContext(ctx: ActionContext, step: string): ToolContext {
    // "direct": the arguments were already checked against the sender's words here. Roles, access levels,
    // assignee lookup, past-date checks and verification still run inside the tool.
    return { sessionId: ctx.sessionId, now: ctx.now, actor: ctx.actor, source: "direct", idempotencyKey: `${ctx.messageKey}:${step}` };
  }

  private async tickets(ctx: ActionContext): Promise<Ticket[]> {
    const result = await this.deps.registry.execute("list_tickets", { limit: 100 }, this.toolContext(ctx, "list"));
    if (!result.ok) throw new Error(result.message);
    return (result.output as { tickets: Ticket[] }).tickets;
  }

  /** Open tasks the sender may see, for the interpreter ("which task do they mean?"). */
  async openTasks(ctx: Pick<ActionContext, "actor" | "now" | "sessionId" | "messageKey">): Promise<Ticket[]> {
    return (await this.tickets(ctx as ActionContext).catch(() => [])).filter((t) => t.status !== "done");
  }

  private async listTasks(act: Act, ctx: ActionContext): Promise<ActionResult> {
    let tasks = (await this.tickets(ctx)).filter((t) => t.status !== "done");
    let owner = "You have";
    let whose = "";
    if (EVERYONE.test(act.person) && can(ctx.actor, "tasks.view_team")) {
      owner = "The team has";
      whose = "all";
    } else if (!isSelf(act.person) && !EVERYONE.test(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "ambiguous") return reply(`Which one do you mean: ${found.names.join(" or ")}?`);
      if (found.status === "unknown") return reply(`I don't see "${act.person}" on the team list. Whose tasks did you mean?`);
      if (found.status === "found") {
        if (!can(ctx.actor, "tasks.view_team")) {
          return reply(`I can only show you your own tasks. ${found.person.name}'s are visible to ${found.person.name}, leads and managers.`);
        }
        tasks = tasks.filter((t) => t.assigneeEmployeeId === found.person.employeeId);
        owner = `${found.person.name} has`;
        whose = "one";
      }
    }
    if (!whose) tasks = tasks.filter((t) => t.assigneeEmployeeId === ctx.actor.employeeId || (!t.assigneeEmployeeId && forRole(t.assignee, ctx.actor)));

    let when = "";
    if (/\b(?:overdue|late|past due)\b/i.test(ctx.text)) {
      tasks = tasks.filter((t) => t.dueDate && t.dueDate < ctx.today);
      when = " overdue";
    } else if (act.due && saidIn(act.due, ctx.text)) {
      const week = /\bthis week\b/i.test(act.due) ? addDays(ctx.today, 6 - WEEKDAYS.indexOf(weekdayOf(ctx.today))) : undefined;
      const day = week ?? resolveRelativeDate(act.due, ctx.today)?.date;
      if (day) {
        tasks = tasks.filter((t) => t.dueDate && (week ? t.dueDate <= day : t.dueDate === day));
        when = week ? " due this week" : ` due ${shortDate(day)}`;
      }
    }
    if (!tasks.length) return reply(`${owner} no${when ? "" : " open"} tasks${when}.`);
    tasks.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.id - b.id);
    const shown = tasks.slice(0, 15).map((t) => `#${t.id} ${t.title}${whose === "all" ? ` (${firstName(t.assignee)})` : ""}${dueText(t, ctx.today)}${t.status === "in_progress" ? ", started" : ""}`);
    if (tasks.length > shown.length) shown.push(`…and ${tasks.length - shown.length} more.`);
    return reply(`${owner} ${tasks.length}${when ? "" : " open"} task${tasks.length === 1 ? "" : "s"}${when}:\n${shown.join("\n")}`);
  }

  private async createTask(act: Act, ctx: ActionContext, index: number): Promise<ActionResult> {
    const mine = isSelf(act.person) || EVERYONE.test(act.person);
    let assignee = ctx.actor.employeeId ?? act.person;
    let name = "you";
    if (!mine) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "ambiguous") return reply(`Who is it for: ${found.names.join(" or ")}?`);
      if (found.status === "unknown") return reply(`I don't see "${act.person}" on the team list. Who should do it?`);
      if (found.status === "found") {
        assignee = found.person.employeeId;
        name = found.person.name;
      }
    }
    if (!assignee) return reply("Who should do it?");
    const said = [...ctx.earlier.slice(-3), ctx.text].join("\n");
    const title = act.task.replace(/^["'“]+|["'”.]+$/g, "").trim();
    // A name is only a name if the sender said it: "maya wanted to set a task" doesn't have one yet.
    if (title.length < 3 || !stems(title).size && !saidIn(title, said) || /^(?:an?\s+|the\s+|new\s+)*(?:task|to-?do|reminder|something)$/i.test(title) || groundedShare(title, said) < 0.75) {
      return reply(`Sure. What should I call ${name === "you" ? "the task" : `${name}'s task`}?`);
    }
    const due = this.due(act, said, ctx.today);
    const result = await this.deps.registry.execute("create_ticket", {
      title, assignee, ...(due.date ? { dueDate: due.date } : {}), ...(due.time ? { dueTime: due.time } : {}),
    }, this.toolContext(ctx, `create${index}`));
    if (!result.ok) {
      if (result.errorType === "permission_denied") {
        return reply(`Only a lead or manager can give ${name} a task. Want me to send ${name} a message about it instead?`);
      }
      return reply(plainError(result.message));
    }
    const { ticket, deduplicated } = result.output as { ticket: Ticket; deduplicated: boolean };
    if (deduplicated) return reply(`That one's already on the list: ${label(ticket, ctx.today)}.`);
    const note = act.due && !due.date ? " I didn't catch when it's due. When should it be done?" : "";
    const told = name !== "you" && ticket.assigneeEmployeeId
      ? this.deps.messenger.deliver(ctx.actor.companyId, {
          toEmployeeId: ticket.assigneeEmployeeId, fromName: firstName(ctx.actor.displayName), kind: "answered",
          text: `${firstName(ctx.actor.displayName)} gave you a task: ${label(ticket, ctx.today)}.`,
        })
      : undefined;
    return reply(`Added ${name === "you" ? "" : `for ${name}: `}${label(ticket, ctx.today)}.${note}`, told?.outbound);
  }

  private async changeTask(act: Act, ctx: ActionContext, index: number): Promise<ActionResult> {
    const all = await this.tickets(ctx);
    const pool = act.change === "reopen" ? all.filter((t) => t.status === "done") : all.filter((t) => t.status !== "done");
    const picked = this.pickTask(act, pool, ctx);
    if (picked === "none") return reply("I don't see a matching open task. Which one do you mean?");
    if (Array.isArray(picked)) return reply(`Which one: ${picked.slice(0, 5).map((t) => `#${t.id} ${t.title}`).join(", ")}?`);

    const change: Record<string, unknown> = { ticketId: picked.id };
    let person: Person | undefined;
    switch (act.change) {
      case "done": change.status = "done"; break;
      case "start": change.status = "in_progress"; break;
      case "reopen": change.status = "open"; break;
      case "rename": {
        const title = act.text.replace(/^["'“]+|["'”.]+$/g, "").trim();
        if (title.length < 3 || !saidIn(title, ctx.text)) return reply(`What should I call #${picked.id} instead?`);
        change.title = title;
        break;
      }
      case "due": {
        const due = this.due(act, ctx.text, ctx.today);
        if (!due.date && !due.time) return reply(`When should #${picked.id} ${picked.title} be due?`);
        if (due.date) change.dueDate = due.date;
        if (due.time) change.dueTime = due.time;
        break;
      }
      case "assign": {
        if (isSelf(act.person)) { change.assignee = ctx.actor.employeeId; break; }
        const who = await this.person(act.person, ctx);
        if ("ask" in who) return reply(who.ask);
        person = who.person;
        change.assignee = person.employeeId;
        break;
      }
      default: return AGENT;
    }
    const result = await this.deps.registry.execute("update_ticket", change, this.toolContext(ctx, `change${index}`));
    if (!result.ok) {
      return reply(result.errorType === "permission_denied"
        ? `You can't change #${picked.id} ${picked.title}. A lead or manager can, and I can ask them for you.` : plainError(result.message));
    }
    const ticket = (result.output as { ticket: Ticket }).ticket;
    const by = firstName(ctx.actor.displayName);
    const notify = person ? { to: person.employeeId, text: `${by} gave you a task: ${label(ticket, ctx.today)}.` }
      : act.change === "done" ? { to: await this.creatorOf(ticket, ctx), text: `${by} finished #${ticket.id} ${ticket.title}.` } : undefined;
    const told = notify?.to && notify.to !== ctx.actor.employeeId
      ? this.deps.messenger.deliver(ctx.actor.companyId, { toEmployeeId: notify.to, fromName: by, kind: "answered", text: notify.text }) : undefined;
    const done: Record<string, string> = {
      done: `Nice, #${ticket.id} ${ticket.title} is done.`,
      start: `Marked #${ticket.id} ${ticket.title} as started.`,
      reopen: `Reopened #${ticket.id} ${ticket.title}.`,
      rename: `Renamed it: ${label(ticket, ctx.today)}.`,
      due: `Updated: ${label(ticket, ctx.today)}.`,
      assign: `${label(ticket, ctx.today)} is now ${person ? `${person.name}'s` : "yours"}.`,
    };
    return reply(done[act.change], told?.outbound);
  }

  private async creatorOf(ticket: Ticket, ctx: ActionContext): Promise<string | undefined> {
    return (await this.deps.messenger.managers(ctx.actor.companyId)).find((m) => m.userId === ticket.createdBy)?.employeeId;
  }

  /** The task they mean: its number, then its name, then the one just talked about, then the only one. */
  private pickTask(act: Act, pool: Ticket[], ctx: ActionContext): Ticket | Ticket[] | "none" {
    if (!pool.length) return "none";
    const number = /#\s*(\d+)|\b(?:task|ticket|number)\s+(\d+)\b/i.exec(ctx.text);
    const byNumber = number && pool.find((t) => t.id === Number(number[1] ?? number[2]));
    if (byNumber) return byNumber;
    // For a rename, the new name must not be mistaken for the task it is replacing.
    const wanted = stems(act.task);
    if (wanted.size && !(act.change === "rename" && act.task.trim().toLowerCase() === act.text.trim().toLowerCase())) {
      const scored = pool.map((t) => ({ t, hits: [...stems(t.title)].filter((s) => wanted.has(s)).length, exact: t.title.toLowerCase() === act.task.trim().toLowerCase() }));
      const exact = scored.filter((s) => s.exact);
      const best = Math.max(...scored.map((s) => s.hits));
      const top = exact.length ? exact : best > 0 ? scored.filter((s) => s.hits === best) : [];
      const own = top.filter((s) => s.t.assigneeEmployeeId === ctx.actor.employeeId);
      if (top.length === 1) return top[0].t;
      if (own.length === 1) return own[0].t;
      if (top.length) return top.map((s) => s.t);
      if (saidIn(act.task, ctx.text)) return "none";
    }
    for (const text of [...ctx.replies].reverse().slice(0, 3)) {
      const ids = [...new Set([...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1])))];
      if (ids.length === 1) return pool.find((t) => t.id === ids[0]) ?? "none";
      if (ids.length > 1) break;
    }
    const own = pool.filter((t) => t.assigneeEmployeeId === ctx.actor.employeeId);
    return own.length === 1 ? own[0] : own.length ? own : pool.length === 1 ? pool[0] : pool;
  }

  private due(act: Act, said: string, today: string): { date?: string; time?: string } {
    if (!act.due || !saidIn(act.due, said)) return {};
    const date = resolveRelativeDate(act.due, today)?.date ?? datesIn(act.due, today)[0];
    const clock = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b\d{1,2}:\d{2}\b|\bnoon\b|\bmidnight\b/i.exec(act.due)?.[0];
    const times = clock ? [...timesMentioned(clock)] : [];
    // "5pm" with no day means today. A bare "5:30" is left out when it could be morning or evening.
    return { ...(date ? { date } : times.length === 1 ? { date: today } : {}), ...(times.length === 1 ? { time: times[0] } : {}) };
  }
}

function forRole(assignee: string, actor: Actor): boolean {
  const role = /\(([^)]*)\)/.exec(actor.displayName)?.[1]?.toLowerCase() ?? "";
  const a = assignee.toLowerCase();
  return role === a || role.split("/").includes(a) || (actor.role === "manager" && /\b(?:manager|owner)\b/.test(a));
}

function dueText(t: Ticket, today: string): string {
  if (!t.dueDate) return "";
  const day = t.dueDate === today ? "today" : shortDate(t.dueDate);
  return `, ${t.dueDate < today ? "was due" : "due"} ${day}${t.dueTime ? ` ${shortTime(t.dueTime)}` : ""}`;
}

const label = (t: Ticket, today: string) => `#${t.id} ${t.title}${dueText(t, today)}`;

/** Tool errors end with a note for the model ("Ask the user …"): people get the first sentence. */
function plainError(message: string): string {
  if (/is in the past/i.test(message)) return "That date has already passed. When should it be due?";
  return "I couldn't save that just now. Please try again in a minute.";
}
