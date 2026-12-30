/**
 * Does what a text was understood to ask for. Every action re-checks the model's reading against the words
 * that were sent (grounding.ts), runs through the same tools and permissions as the agent, and replies from
 * the result, so a reply can't claim something that didn't happen.
 */
import { can } from "../access/levels";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { firstName, type PeopleMessenger, type Person } from "../channels/messenger";
import type { Outbound } from "../channels/relays";
import type { Actor, ScheduleDraft, Ticket } from "../contracts";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { groundedShare, stems, timesMentioned } from "../tools/common";
import { addDays, WEEKDAYS, weekdayOf } from "../util/dates";
import { resolveRelativeDate } from "../utility/dateTime";
import { datesIn, decisionIn, saidIn, wordsToPass } from "./grounding";
import { NOT_ON_TEAM } from "./interpret";
import type { Act, Topic } from "./types";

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
  topic?: Topic;
}

/** `handled: false` hands this part of the text to the agent. */
export type ActionResult = { handled: true; reply: string; outbound?: Outbound[] } | { handled: false; topic?: Topic };

const reply = (text: string, ...outbound: (Outbound | undefined)[]): ActionResult =>
  ({ handled: true, reply: text, outbound: outbound.filter((o): o is Outbound => !!o) });
const AGENT: ActionResult = { handled: false };
const isSelf = (who: string) => !who.trim() || /^(?:me|myself|i|self)$/i.test(who.trim());
const EVERYONE = /^(?:everyone|everybody|all|the team|team|staff|the staff|us|we)$/i;
/** Asked in `answer` when several questions are open; the next text only has to name one. */
const WHICH = "Which one is that for?";
/** "make a doc of our refund policy": the thing itself is wanted now. "remind me to make a doc" is a task. */
const MAKE_FILE = /^\W*(?:(?:hey|hi|ok|along|please|pls|can|could|would|you|i|need|want|to|just)\W+)*(?:make|create|write|draft|put together|generate|build|prepare|send|export|give)\b(?=.*\b(?:docs?|documents?|pdf|docx|word|spreadsheets?|excel|xlsx|csv|one.?pager|reports?|handouts?|flyers?|memo|checklists?|table)\b)(?!.*\b(?:tasks?\s+(?:to|for|called|named)|to-?do|remind)\b)/is;
/** "am I working friday", "who's on tomorrow": a question the saved schedule answers. */
const WHO_WORKS = /\b(?:(?:am|is|are|do|does|when|who(?:['’]?s)?|what (?:days?|times?|hours)|which days?)\b.{0,40}\b(?:work(?:s|ing)?|(?:on|in)(?=\W*$| shift| to(?:day|night|morrow)| tmrw| this| next| (?:mon|tue|wed|thu|fri|sat|sun))|scheduled|shifts?)|(?:my|whose) (?:shifts?|schedule|hours))\b/i;
/** Anything that asks for a new or different schedule, or who could step in, needs the solver or the agent. */
const SCHEDULE_CHANGE = /\b(?:make|create|generate|build|draft|redo|remake|plan|change|update|fix|swap|switch|cover|free|available|can|could|should|validate|check)\b/i;
/** Something at work is broken or has run out: someone has to deal with it, so it always becomes a ticket. */
const PROBLEM = /\b(?:is|are|'s|s|we're|were|got|keeps?|has|have|just)\s+(?:\w+\s+){0,2}(?:broken|broke|jammed|jamming|leaking|leaks?|clogged|flooded|not working|stopped working|ran out|out of (?!town|office|the|work|it|my|here|school))\b|\b(?:stopped working|isn['’]?t working|doesn['’]?t work|won['’]?t (?:turn on|start|open|close|print)|ran out of)\b/i;
const TO_EVERYONE = /^\W*(?:(?:hey|hi|ok|along|please|pls|can|could|would|you|u|also|and)\W+)*(?:tell|let|text|message|remind|inform|notify)\s+(?:the\s+)?(?:(?:whole|entire)\s+)?(?:team|staff|crew|everyone|everybody|all(?:\s+the)?\s+(?:tutors|staff|team))\b/i;
const MAKE_SCHEDULE = /\b(?:make|create|generate|build|draft|redo|remake|do|plan)\b(?:\W+[\w'’]+){0,4}\W+(?:schedule|roster|rota)\b/i;
/** "she's not able to do it" is a sentence about someone, not the name of a task. */
const NOT_A_TITLE = /^(?:an?\s+|the\s+|new\s+)*(?:task|to-?do|reminder|something)$|^(?:i|he|she|they|we|you|it|this|that)(?:['’]?(?:s|re|m|ll|ve|d))?\s+(?:is|are|was|not|can|can't|cant|could|wants?|needs?|has|have)\b/i;
/** "did alex say anything about …", "what did jordan ask me": looking back, never a new question for them. */
const LOOKING_BACK = /\b(?:did|has|have|what|any(?:thing)?)\b.{0,40}\b(?:say|said|ask(?:ed)?|answer(?:ed)?|repl(?:y|ied)|respond(?:ed)?|gotten back|get back|got back|mention(?:ed)?)\b/i;
const ABOUT_TASKS = /\b(?:tasks?|to-?dos?|(?:have|has|need|needs|left|still) to (?:do|finish)|my plate|my list)\b|\bworking on\W*$/i;
/** The person whose task list a reply showed ("You have 2 open tasks", "Maya has no open tasks"). */
const SHOWED_TASKS = /\b(You|The team|\p{Lu}[\p{L}'-]*) (?:have|has) (?:no|\d+)(?: open)? tasks?\b/u;

export class Actions {
  constructor(private readonly deps: { messenger: PeopleMessenger; registry: ToolRegistry }) {}

  async run(act: Act, ctx: ActionContext, index: number): Promise<ActionResult> {
    // "let the whole team know …" is for everyone, whichever single person the model picked.
    if (ctx.only && TO_EVERYONE.test(ctx.text)) return this.tellEveryone(act, ctx);
    // "am I working friday", "is maya on wednesday": the saved schedule knows, whatever the text was read as.
    if (ctx.only && ["other", "ask_person", "check_messages", "list_tasks"].includes(act.intent) && this.asksWhoWorks(ctx)) return this.readSchedule(ctx);
    switch (act.intent) {
      case "pass_message": return this.passMessage(act, ctx);
      case "ask_person": return this.askPerson(act, ctx);
      case "answer_request": return this.answerRequest(act, ctx);
      case "check_messages": return this.checkMessages(act, ctx);
      case "list_tasks": return this.listTasks(act, ctx);
      case "create_task": return this.createTask(act, ctx, index);
      case "change_task": return this.changeTask(act, ctx, index);
      default:
        if (!ctx.only) return AGENT;
        if (PROBLEM.test(ctx.text) && !/\?|^\W*(?:what|who|when|where|why|how|did|is|are|was)\b/i.test(ctx.text) && ctx.text.length <= 160) return this.reportProblem(ctx, index);
        if (/^\W*(?:what|whats|what's|show|list|anything|do i)\b/i.test(ctx.text) && ABOUT_TASKS.test(ctx.text)) return this.listTasks(act, ctx);
        return AGENT;
    }
  }

  // ── People ──

  private async person(who: string, ctx: ActionContext): Promise<{ person: Person } | { ask: string }> {
    const found = await this.deps.messenger.find(ctx.actor, who);
    if (found.status === "found") return { person: found.person };
    if (found.status === "ambiguous") return { ask: `Which one do you mean: ${found.names.join(" or ")}?` };
    if (found.status === "self") return { ask: "That would go to you. Who should I send it to?" };
    return { ask: who === NOT_ON_TEAM ? "I don't see that person on the team list. Who did you mean?" : `I don't see "${who}" on the team list. Who did you mean?` };
  }

  /** Teammates named in the text itself ("mayas tasks"), whoever the reading picked. */
  private async namedIn(ctx: ActionContext): Promise<Person[]> {
    const said = new Set(ctx.text.toLowerCase().replace(/[‘’]/g, "'").match(/[\p{L}]+(?:'[\p{L}]+)*/gu) ?? []);
    return (await this.deps.messenger.team(ctx.actor)).filter((p) => {
      const name = firstName(p.fullName).toLowerCase();
      return said.has(name) || said.has(`${name}s`) || said.has(`${name}'s`);
    });
  }

  /**
   * "so yes or no?" is read by the model as asking or telling the manager something new. A new message names
   * someone or is about the sender; a few words that do neither follow up on the last question they asked.
   */
  private async followsUp(act: Act, ctx: ActionContext): Promise<boolean> {
    const before = this.deps.messenger.askedBy(ctx.actor).at(-1);
    if (!before) return false;
    if (act.intent === "ask_person" && act.text && !saidIn(act.text, ctx.text) && saidIn(act.text, before.text)) return true;
    return ctx.text.trim().split(/\s+/).length <= 5 && !/\b(?:i|me|my|we|us|our|he|she|him|her|them|tell|ask|check|let|manager|boss)\b/i.test(ctx.text) &&
      /\?|\b(?:yes|no\w?|approved|or|so|and|well|news|update)\b/i.test(ctx.text) && !(await this.namedIn(ctx)).length;
  }

  private async passMessage(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (await this.followsUp(act, ctx)) return this.checkMessages({ ...act, person: "", text: "" }, { ...ctx, topic: undefined });
    if (!act.person) return reply("Who should I tell?");
    if (/\be-?mail\b/i.test(ctx.text) && !(await this.namedIn(ctx)).length) return { handled: false, topic: "email" };
    if (EVERYONE.test(act.person)) return this.tellEveryone(act, ctx);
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

  private async tellEveryone(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (!can(ctx.actor, "people.broadcast")) return reply("Only a lead or manager can message the whole team. I can pass it on to one person. Who should I tell?");
    const words = wordsToPass(ctx.text, ctx.only ? "" : act.text, ctx.only);
    const others = (await this.deps.messenger.team(ctx.actor)).filter((p) => p.employeeId !== ctx.actor.employeeId);
    const sent = others.map((p) => ({ p, ...this.deps.messenger.deliver(ctx.actor.companyId, {
      toEmployeeId: p.employeeId, fromName: firstName(ctx.actor.displayName), text: words, kind: "said",
    }) }));
    const reached = sent.filter((s) => s.reached).map((s) => s.p.name);
    const missed = sent.filter((s) => !s.reached).map((s) => s.p.name);
    if (!reached.length) return reply("I don't have a phone number for anyone else on the team yet, so I couldn't pass that on.");
    return reply(`I'll tell ${missed.length ? reached.join(", ") : "everyone"}: "${words}".${this.deps.messenger.promise("Each of them")}` +
      (missed.length ? ` I don't have a number for ${missed.join(", ")}.` : ""), ...sent.map((s) => s.outbound));
  }

  /** "The printer is jammed again": filed for the nearest manager in the sender's words. */
  private async reportProblem(ctx: ActionContext, index: number): Promise<ActionResult> {
    const above = await this.deps.messenger.find(ctx.actor, "the manager");
    const boss = above.status === "found" && ctx.actor.role !== "manager" ? above.person : undefined;
    const assignee = boss?.employeeId ?? ctx.actor.employeeId;
    if (!assignee) return AGENT;
    const plain = ctx.text.replace(/^\W*(?:(?:hey|hi|ok|along|btw|fyi|um|the|our)\W+)*/i, "").replace(/[\s.!]+$/, "");
    const title = `${plain[0]?.toUpperCase() ?? ""}${plain.slice(1)}`.slice(0, 120);
    const known = (await this.deps.registry.execute("create_ticket", { title, assignee }, this.toolContext(ctx, `problem${index}`)));
    if (!known.ok) return AGENT;
    const { ticket, deduplicated } = known.output as { ticket: Ticket; deduplicated: boolean };
    if (deduplicated) return reply(`${boss?.name ?? "You"} already ${boss ? "has" : "have"} that one: #${ticket.id} ${ticket.title}.`);
    const told = boss && this.deps.messenger.deliver(ctx.actor.companyId, {
      toEmployeeId: boss.employeeId, fromName: firstName(ctx.actor.displayName), kind: "answered",
      text: `${firstName(ctx.actor.displayName)} reported a problem: #${ticket.id} ${ticket.title}.`,
    });
    return reply(`Thanks for the heads up. I filed #${ticket.id} ${ticket.title}${boss ? ` for ${boss.name}` : ""}.`, told?.outbound);
  }

  private async askPerson(act: Act, ctx: ActionContext): Promise<ActionResult> {
    if (await this.followsUp(act, ctx)) return this.checkMessages({ ...act, person: "", text: "" }, { ...ctx, topic: undefined });
    if (LOOKING_BACK.test(ctx.text) && !/\b(?:ask|tell|check with)\s+(?:the\s+)?(?:manager|boss|\p{L}+)\s+(?:if|whether|what|when|why|how)\b/iu.test(ctx.text)) return this.checkMessages(act, ctx);
    const who = await this.person(act.person || "the manager", ctx);
    // The top of the company asking "the manager" is really talking to the assistant.
    if ("ask" in who) return isSelf(act.person) || /manager|boss|owner/i.test(act.person) ? AGENT : reply(who.ask);
    const sent = await this.deps.messenger.ask(ctx.actor, who.person, asQuestion(wordsToPass(ctx.text, act.text, ctx.only)));
    return reply(sent.reply, sent.outbound);
  }

  private async answerRequest(act: Act, ctx: ActionContext): Promise<ActionResult> {
    const waiting = this.deps.messenger.waitingFor(ctx.actor);
    let open = waiting;
    if (!open.length) return AGENT;
    // With several people waiting, a name counts only if the sender said it or their last reply was about one
    // person. A yes sent to the wrong person is worse than one more short question.
    const people = new Set(open.map((r) => r.fromEmployeeId));
    const lastNames = [...new Set(open.map((r) => r.fromName))].filter((name) => ctx.replies.at(-1)?.includes(name));
    const sure = people.size === 1 || lastNames.length === 1 || (await this.namedIn(ctx)).length > 0;
    if (sure && act.person && !isSelf(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "found") open = open.filter((r) => r.fromEmployeeId === found.person.employeeId);
      // A yes meant for someone with nothing open is a message, not an answer to someone else's question.
      if (!open.length) return found.status === "found" ? this.passMessage({ ...act, answer: "none" }, ctx) : AGENT;
    }
    // Two questions from the same person: the day or words in the answer may single one out.
    if (open.length > 1) {
      // "thursdays fine" is about Thursday.
      const dates = datesIn(ctx.text.replace(/\b(\w+day)['’]?s\b/gi, "$1"), ctx.today);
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
    // "check again" repeats the last look at a task list; "what does everyone still have to do" is one.
    const shown = /\bagain\b/i.test(ctx.text) && ctx.text.trim().split(/\s+/).length <= 4 ? SHOWED_TASKS.exec(ctx.replies.at(-1) ?? "") : null;
    if (shown) return this.listTasks({ ...act, person: shown[1] === "You" ? "me" : shown[1] === "The team" ? "everyone" : shown[1] }, ctx);
    if (ABOUT_TASKS.test(ctx.text) || (ctx.topic === "tasks" && isSelf(act.person))) return this.listTasks(act, ctx);
    let person: Person | undefined;
    if (!isSelf(act.person) && !EVERYONE.test(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "found") person = found.person;
    }
    // An old, settled question from them is only news to someone asking about it.
    const settled = /\b(?:ask(?:ed|ing)?|questions?|want(?:ed|s)?|said|say)\b/i.test(ctx.text);
    let lines = this.deps.messenger.status(ctx.actor, person, settled);
    // "what did maya say about weekends?" looks for something in old conversations unless a question covers it.
    const about = /\babout\s+(.{3,})/i.exec(ctx.text)?.[1];
    if (about) {
      const topic = stems(about);
      lines = lines.filter((line) => [...stems(line)].some((s) => topic.has(s)));
      if (!lines.length) return { handled: false, topic: "memory" };
    }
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
    const readAsSelf = isSelf(act.person) || firstName(act.person) === firstName(ctx.actor.displayName);
    if (readAsSelf && !/\b(?:i|my|mine)\b/i.test(ctx.text)) {
      const named = await this.namedIn(ctx);
      if (named.length === 1) act = { ...act, person: named[0].fullName };
      else if (/\b(?:everyone|everybody|the team|whole team)\b/i.test(ctx.text)) act = { ...act, person: "everyone" };
    }
    let tasks = (await this.tickets(ctx)).filter((t) => t.status !== "done");
    let owner = "You have";
    let whose = "";
    if (EVERYONE.test(act.person) && can(ctx.actor, "tasks.view_team")) {
      owner = "The team has";
      whose = "all";
    } else if (!isSelf(act.person) && !EVERYONE.test(act.person)) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "ambiguous") return reply(`Which one do you mean: ${found.names.join(" or ")}?`);
      if (found.status === "unknown") return reply("I don't see that person on the team list. Whose tasks did you mean?");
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
    } else if (/\bthis week\b/i.test(ctx.text) || (act.due && saidIn(act.due, ctx.text))) {
      const week = /\bthis week\b/i.test(ctx.text) ? addDays(ctx.today, 6 - WEEKDAYS.indexOf(weekdayOf(ctx.today))) : undefined;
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
    if (MAKE_FILE.test(ctx.text)) return { handled: false, topic: "files" };
    if (MAKE_SCHEDULE.test(ctx.text) && !/\b(?:tasks?|remind|to-?do)\b/i.test(ctx.text)) return { handled: false, topic: "schedule" };
    const mine = isSelf(act.person) || EVERYONE.test(act.person);
    let assignee = ctx.actor.employeeId ?? act.person;
    let name = "you";
    if (!mine) {
      const found = await this.deps.messenger.find(ctx.actor, act.person);
      if (found.status === "ambiguous") return reply(`Who is it for: ${found.names.join(" or ")}?`);
      if (found.status === "unknown") return reply("I don't see that person on the team list. Who should do it?");
      if (found.status === "found") {
        assignee = found.person.employeeId;
        name = found.person.name;
      }
    }
    if (!assignee) return reply("Who should do it?");
    const said = [...ctx.earlier.slice(-3), ctx.text].join("\n");
    const title = act.task.replace(/^["'“]+|["'”.]+$/g, "").trim();
    // A name is only a name if the sender said it: "maya wanted to set a task" doesn't have one yet.
    if (title.length < 3 || !stems(title).size && !saidIn(title, said) || NOT_A_TITLE.test(title) || groundedShare(title, said) < 0.75) {
      return reply(`Sure. What should I call ${name === "you" ? "the task" : `${name}'s task`}?`);
    }
    const due = this.due(act, said, ctx.today);
    // "It's due tomorrow" right after "add X" completes X. It isn't a second X.
    const same = (await this.tickets(ctx)).find((t) => t.status !== "done" && t.assigneeEmployeeId === assignee && t.title.toLowerCase() === title.toLowerCase());
    if (same && due.date && !same.dueDate) return this.changeTask({ ...act, change: "due", task: title }, { ...ctx, text: `${ctx.text} #${same.id}` }, index);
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

    if (/\b(?:delete|remove|get rid of|cancel|scrap)\b/i.test(ctx.text) && ["done", "none"].includes(act.change)) {
      return reply(`I can't delete tasks. I can mark #${picked.id} ${picked.title} as done, or give it to someone else. Which would you like?`);
    }
    const change: Record<string, unknown> = { ticketId: picked.id };
    let person: Person | undefined;
    switch (act.change) {
      case "done": change.status = "done"; break;
      case "start": change.status = "in_progress"; break;
      case "reopen": change.status = "open"; break;
      case "rename": {
        const title = act.text.replace(/^\W*(?:(?:actually|please|pls|no|ok)\W+)*(?:(?:re)?name|call|change)\b.*?\b(?:it|that|this|name|title|\d+)(?:\s+to)?\s+/i, "")
          .replace(/\s+(?:instead|please|pls)\W*$/i, "").replace(/^["'“]+|["'”.]+$/g, "").trim();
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
        // "move priyas grading to lucas" names two people: the one after "to" gets it.
        const named = await this.namedIn(ctx);
        const receiver = /\b(?:to|for)\s+([\p{L}'-]+)\W*(?:instead|please|pls)?\W*$/iu.exec(ctx.text)?.[1]?.toLowerCase();
        const target = named.find((p) => firstName(p.fullName).toLowerCase() === receiver);
        const who = target && target.employeeId !== ctx.actor.employeeId ? { person: target } : await this.person(act.person, ctx);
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

  // ── Schedule ──

  private asksWhoWorks(ctx: ActionContext): boolean {
    const t = ctx.text;
    return WHO_WORKS.test(t) && !SCHEDULE_CHANGE.test(t) && !/\b(?:ask|tell|manager|boss|off|ok|okay|cool|fine|if|working on)\b/i.test(t) &&
      (datesIn(t, ctx.today).length > 0 || ctx.topic === "schedule" || /\bwhat days|\bwhen\b.*\bi\b|\bmy (?:shifts?|schedule|hours)\b/i.test(t));
  }

  /** Reads the saved draft for one person or day. Making or changing a schedule stays with the agent and solver. */
  private async readSchedule(ctx: ActionContext): Promise<ActionResult> {
    const result = await this.deps.registry.execute("get_schedule", {}, this.toolContext(ctx, "schedule"));
    if (!result.ok) return result.errorType === "not_found" || /no schedule/i.test(result.message) ? reply("There's no schedule saved yet.") : AGENT;
    const draft = result.output as ScheduleDraft;
    const { assignments, weekStart, periodEnd } = draft.result;
    if (!assignments.length) return AGENT;

    const named = await this.namedIn(ctx);
    const everyone = /\bwho(?:['’]?s)?\b/i.test(ctx.text) && !/\b(?:i|me|my)\b/i.test(ctx.text);
    let id = everyone && !named.length ? undefined : ctx.actor.employeeId;
    let subject = "You're";
    if (named.length === 1 && named[0].employeeId !== ctx.actor.employeeId) {
      id = named[0].employeeId;
      subject = `${named[0].name} is`;
    } else if (named.length > 1) return AGENT;

    const days = datesIn(ctx.text, ctx.today);
    const day = days.length === 1 && !/\bweek\b/i.test(ctx.text) ? days[0] : undefined;
    const span = weekStart ? `${shortDate(weekStart)}${periodEnd ? ` to ${shortDate(periodEnd)}` : ""}` : "";
    if (day && ((weekStart && day < weekStart) || (periodEnd && day > periodEnd))) {
      return reply(`The latest schedule only covers ${span}, so I can't tell for ${shortDate(day)} yet.`);
    }
    const shifts = assignments.filter((a) => (!day || a.date === day) && (!id || a.employeeIds.includes(id)));
    const note = `This is from draft #${draft.id}, which ${draft.result.draftStatus === "incomplete" ? "still has gaps and " : ""}can still change.`;
    if (!shifts.length) {
      return reply(id ? `${subject} not on the schedule${day ? ` for ${shortDate(day)}` : ` for ${span}`}. ${note}` : `No one is on the schedule for ${day ? shortDate(day) : span}. ${note}`);
    }
    const lines = shifts.slice(0, 14).map((a) => {
      const others = a.employeeNames.filter((_, i) => a.employeeIds[i] !== id).map(firstName);
      const who = id ? (others.length ? `, with ${others.join(", ")}` : "") : `: ${others.join(", ")}`;
      return `${shortDate(a.date)} ${shortTime(a.start)}–${shortTime(a.end)}${who}`;
    });
    if (shifts.length > lines.length) lines.push(`…and ${shifts.length - lines.length} more.`);
    return reply(`${id ? `${subject} on:` : "On the schedule:"}\n${lines.join("\n")}\n${note}`);
  }

  private async creatorOf(ticket: Ticket, ctx: ActionContext): Promise<string | undefined> {
    return this.deps.messenger.employeeOf(ctx.actor.companyId, ticket.createdBy);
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

/** "if I can take Friday off" → "Can I take Friday off?", so the other person reads a question. */
function asQuestion(words: string): string {
  const todo = /^to\s+(.+)$/is.exec(words.trim());
  if (todo) return `Can you ${todo[1].replace(/[.?!\s]+$/, "")}?`;
  const m = /^(?:if|whether)\s+(i|he|she|they|we|you|it|there|[\p{Lu}][\p{L}'-]*)\s+(can|could|should|would|will|is|are|was|has|have|may|am)\s+(.+)$/isu.exec(words.trim());
  if (!m) return words;
  const verb = m[2].toLowerCase();
  const who = m[1].toLowerCase() === "i" ? "I" : /^\p{Lu}/u.test(m[1]) ? m[1] : m[1].toLowerCase();
  return `${verb[0].toUpperCase()}${verb.slice(1)} ${who} ${m[3].replace(/[.?!\s]+$/, "")}?`;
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
