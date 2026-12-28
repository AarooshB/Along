/**
 * Reminders over text: "remind me at 4 to …", "remind maya tomorrow at 9 to …", "Along, remind us friday at 3 …"
 * in a group, "my reminders", "cancel reminder 3". Only on a channel that can text first (see OutboxStore).
 */
import { can } from "../access/levels";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { firstName, type PeopleMessenger, type Person } from "../channels/messenger";
import type { OutboxItem, OutboxStore, SendReport } from "../channels/outbox";
import type { Actor } from "../contracts";
import { stems } from "../tools/common";
import { dateInTimezone, timeInTimezone } from "../util/dates";
import { parseReminder } from "./parse";

export interface ReminderText {
  actor: Actor;
  text: string;
  messageId: string;
  conversationId: string;
  chatType: "dm" | "group";
}

export interface DueMessage {
  id: number;
  text: string;
  toPhone?: string;
  toConversation?: string;
}

const TEAM = /^(?:us|everyone|everybody|(?:the\s+)?(?:whole\s+)?(?:team|group|staff))$/i;
const LATE_MS = 15 * 60_000;

export class Reminders {
  constructor(private readonly opts: {
    outbox: OutboxStore;
    messenger: PeopleMessenger;
    phoneFor: (companyId: string, employeeId: string) => string | undefined;
    timezoneOf: (companyId: string) => Promise<string>;
    clock: () => Date;
  }) {}

  /** The reply when the text is about a reminder, plus any other request in the same text. */
  async handle(msg: ReminderText): Promise<{ reply: string; rest?: string } | undefined> {
    const { actor } = msg;
    const timezone = await this.opts.timezoneOf(actor.companyId);
    const command = parseReminder(msg.text, this.opts.clock(), timezone);
    if (!command) return undefined;
    if (command.kind === "problem") return { reply: command.reply };
    if (command.kind === "list") return this.list(actor, timezone);
    if (command.kind === "cancel") return this.cancel(actor, command, timezone);

    const targets = await this.targets(msg, command.who);
    if (!targets) return undefined;
    if (typeof targets === "string") return { reply: targets };
    const from = firstName(actor.displayName);
    const reachable = targets.filter((t) => t.conversationId || this.opts.phoneFor(actor.companyId, t.employeeId!));
    const missed = targets.filter((t) => !reachable.includes(t)).map((t) => t.name);
    if (!reachable.length) return { reply: `I don't have a phone number for ${missed.join(", ")}, so I can't set that reminder.` };
    const ids = reachable.map((t) => this.opts.outbox.add({
      companyId: actor.companyId, ...(t.conversationId ? { conversationId: t.conversationId } : { employeeId: t.employeeId }), toName: t.name,
      text: `Reminder${t.employeeId === actor.employeeId ? "" : ` from ${from}`}: ${command.what}`, sendAt: command.at,
      createdByUserId: actor.userId, ...(actor.employeeId ? { createdByEmployeeId: actor.employeeId } : {}), createdByName: from,
      sourceKey: `${msg.conversationId}|${msg.messageId}|${t.conversationId ?? t.employeeId}`,
    }).id);
    const who = reachable.map((t) => (t.employeeId === actor.employeeId ? "you" : t.name)).join(", ");
    return {
      reply: `Okay, I'll remind ${who} ${shortDate(command.date)} at ${shortTime(command.time)}: "${command.what}".` +
        (missed.length ? ` I don't have a number for ${missed.join(", ")}.` : "") + (ids.length === 1 ? ` (Reminder ${ids[0]})` : ""),
      ...(command.rest ? { rest: command.rest } : {}),
    };
  }

  private async targets(msg: ReminderText, who: string): Promise<{ name: string; employeeId?: string; conversationId?: string }[] | string | undefined> {
    const { actor } = msg;
    const self = () => (actor.employeeId ? [{ name: firstName(actor.displayName), employeeId: actor.employeeId }]
      : "I can't set reminders for you yet, because you're not on the team list.");
    if (/^(?:me|myself)$/i.test(who)) return self();
    if (TEAM.test(who)) {
      if (msg.chatType === "group") return [{ name: "this group", conversationId: msg.conversationId }];
      if (!can(actor, "people.broadcast")) return "Only a lead or manager can remind the whole team. I can remind one person. Who should it be?";
      return this.opts.messenger.team(actor);
    }
    const found = await this.opts.messenger.find(actor, who);
    if (found.status === "self") return self();
    if (found.status === "found") return [found.person satisfies Person];
    if (found.status === "ambiguous") return `Which one do you mean: ${found.names.join(" or ")}?`;
    return `I don't see ${who} on the team, so I can't set that reminder.`;
  }

  private mine(actor: Actor): OutboxItem[] {
    return this.opts.outbox.upcoming(actor.companyId).filter((r) => r.createdByUserId === actor.userId || (!!actor.employeeId && r.employeeId === actor.employeeId));
  }

  private describe(r: OutboxItem, actor: Actor, timezone: string): string {
    const at = new Date(r.sendAt);
    const to = r.employeeId && r.employeeId === actor.employeeId ? "" : ` (to ${r.toName})`;
    return `${r.id}. ${shortDate(dateInTimezone(at, timezone))} at ${shortTime(timeInTimezone(at, timezone))}: ${r.text.replace(/^Reminder(?: from [^:]+)?: /, "")}${to}`;
  }

  private list(actor: Actor, timezone: string): { reply: string } | undefined {
    const mine = this.mine(actor);
    // With none waiting, "my reminders" still means the task list, as it does on iMessage.
    return mine.length ? { reply: `Coming up:\n${mine.map((r) => this.describe(r, actor, timezone)).join("\n")}` } : undefined;
  }

  private cancel(actor: Actor, command: { id?: number; all?: boolean; words?: string }, timezone: string): { reply: string } | undefined {
    // People cancel what they set or what is coming to them. A lead or manager can cancel anyone's.
    const mine = this.mine(actor);
    const pool = command.id && can(actor, "tasks.edit_team") ? this.opts.outbox.upcoming(actor.companyId) : mine;
    if (command.id) {
      const one = pool.find((r) => r.id === command.id);
      if (!one || !this.opts.outbox.cancel(actor.companyId, one.id)) return { reply: `I don't see a reminder ${command.id} of yours coming up.` };
      return { reply: `Cancelled: ${this.describe(one, actor, timezone)}` };
    }
    if (!mine.length) return undefined;
    const wanted = command.words ? stems(command.words) : undefined;
    const hits = wanted ? mine.filter((r) => { const has = new Set(stems(r.text)); return [...wanted].some((w) => has.has(w)); }) : mine;
    if (!hits.length || (hits.length > 1 && !command.all)) {
      return { reply: `Which one? Reply "cancel reminder" with its number.\n${(hits.length ? hits : mine).map((r) => this.describe(r, actor, timezone)).join("\n")}` };
    }
    for (const r of hits) this.opts.outbox.cancel(actor.companyId, r.id);
    return { reply: hits.length === 1 ? `Cancelled: ${this.describe(hits[0], actor, timezone)}` : `Cancelled ${hits.length} reminders.` };
  }

  /** What the channel should send now. Someone who no longer has a number is settled as failed. */
  async due(): Promise<DueMessage[]> {
    const out: DueMessage[] = [];
    for (const item of this.opts.outbox.claim()) {
      const toPhone = item.employeeId ? this.opts.phoneFor(item.companyId, item.employeeId) : undefined;
      if (!toPhone && !item.conversationId) { this.settle(item.id, "failed"); continue; }
      out.push({ id: item.id, text: await this.wording(item), ...(toPhone ? { toPhone } : { toConversation: item.conversationId }) });
    }
    return out;
  }

  /** The text as sent. One that is late says when it was meant for. */
  async wording(item: OutboxItem): Promise<string> {
    const at = new Date(item.sendAt);
    if (this.opts.clock().getTime() - at.getTime() < LATE_MS) return item.text;
    const timezone = await this.opts.timezoneOf(item.companyId);
    return `${item.text}\n(This was for ${shortDate(dateInTimezone(at, timezone))} at ${shortTime(timeInTimezone(at, timezone))}. Sorry it's late.)`;
  }

  /** Records what happened. If a reminder for someone else couldn't be sent, the person who set it hears about it. */
  settle(id: number, result: SendReport): OutboxItem | undefined {
    const item = this.opts.outbox.report(id, result);
    if (item?.status === "failed" && item.createdByEmployeeId && item.createdByEmployeeId !== item.employeeId) {
      this.opts.outbox.add({
        companyId: item.companyId, employeeId: item.createdByEmployeeId, toName: item.createdByName, sendAt: this.opts.clock(),
        text: `I couldn't send your reminder to ${item.toName}: "${item.text.replace(/^Reminder(?: from [^:]+)?: /, "")}"`,
        createdByUserId: item.createdByUserId, createdByEmployeeId: item.createdByEmployeeId, createdByName: item.createdByName, sourceKey: `failed|${item.id}`,
      });
    }
    return item;
  }
}
