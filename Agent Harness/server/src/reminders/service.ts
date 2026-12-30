/**
 * Reminders over text: "remind me at 4 to …", "remind maya tomorrow at 9 to …", "Along, remind us friday at 3 …"
 * in a group, "my reminders", "cancel reminder 3". A reply-only line delivers due items on next contact.
 */
import { can } from "../access/levels";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { normalizePhone, telegramUserId } from "../channels/phone";
import { createHash } from "node:crypto";
import { firstName, renderRelay, type PeopleMessenger, type Person } from "../channels/messenger";
import type { Channel, ClaimReceipt, OutboxItem, OutboxStore, OutboxTarget, SendReport } from "../channels/outbox";
import type { HeldRelay } from "../channels/pendingRelays";
import type { Actor } from "../contracts";
import { stems } from "../tools/common";
import { dateInTimezone, timeInTimezone } from "../util/dates";
import { moveTime, parseReminder, reminderEdit, type ReminderEdit } from "./parse";
import { repeatLabel } from "./repeat";

export interface ReminderText {
  channel: Channel;
  actor: Actor;
  text: string;
  messageId: string;
  conversationId: string;
  chatType: "dm" | "group";
  previous?: number;
  allowMessages?: boolean;
}

export interface DueMessage extends ClaimReceipt {
  channel: Channel;
  id: number;
  text: string;
  toPhone?: string;
  toTelegramUserId?: string;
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
    replyOnly: boolean;
  }) {}

  /** The authenticated listener polls this queue. It is the only sender for instant relay turns. */
  enqueueRelay(actor: Actor, channel: Channel, messageKey: string, relay: HeldRelay): void {
    const text = renderRelay(relay);
    const key = createHash("sha256").update(JSON.stringify([messageKey, relay.toEmployeeId, relay.kind, text])).digest("hex");
    this.opts.outbox.add({
      channel, companyId: actor.companyId, employeeId: relay.toEmployeeId, toName: relay.toName ?? "your teammate",
      text, kind: ({ asked: "question", answered: "answer", said: "relay", manager_review: "manager_review" } as const)[relay.kind],
      requestId: relay.requestId, sendAt: this.opts.clock(), createdByUserId: actor.userId, createdByEmployeeId: actor.employeeId,
      createdByName: firstName(actor.displayName), sourceKey: "relay:" + key,
    });
  }

  dueOnReply(companyId: string, channel: Channel, target: OutboxTarget) {
    return this.opts.replyOnly ? this.opts.outbox.takeDue(companyId, channel, target) : [];
  }

  consumeFocus(msg: Pick<ReminderText, "actor" | "channel" | "conversationId">) {
    return this.opts.outbox.consumeFocus(msg);
  }

  /** The reply when the text is about a reminder, plus any other request in the same text. */
  async handle(msg: ReminderText): Promise<{ reply: string; rest?: string } | undefined> {
    const { actor } = msg;
    if (this.opts.replyOnly && msg.channel !== "imessage") return undefined;
    const edit = reminderEdit(msg.text, msg.previous);
    if (edit && "reply" in edit) return edit;
    if (!edit && !/\bremind(?:er|ers)?\b/i.test(msg.text)) return undefined;
    const timezone = await this.opts.timezoneOf(actor.companyId);
    if (edit) return this.edit(msg, edit, timezone);
    const command = parseReminder(msg.text, this.opts.clock(), timezone);
    if (!command) return undefined;
    if (command.kind === "problem") return { reply: command.reply };
    if (command.kind === "list") return this.list(msg, timezone);
    if (command.kind === "cancel") return this.cancel(msg, command, timezone);

    const targets = await this.targets(msg, command.who);
    if (!targets) return undefined;
    if (typeof targets === "string") return { reply: targets };
    if (msg.allowMessages === false && targets.some((t) => !actor.employeeId || t.employeeId !== actor.employeeId)) {
      return { reply: "Your messaging permissions only allow reminders for yourself here." };
    }
    if (command.repeat && !can(actor, "people.broadcast") && targets.some((t) => t.employeeId !== actor.employeeId)) {
      return { reply: "You can repeat your own reminders. A lead or manager can set recurring reminders for others." };
    }
    const from = firstName(actor.displayName);
    const reachable = targets.filter((t) => {
      if (t.conversationId) return true;
      const handle = t.employeeId && this.opts.messenger.readyHandle(actor.companyId, t.employeeId);
      return handle && (msg.channel === "telegram" ? telegramUserId(handle) : normalizePhone(handle));
    });
    const missed = targets.filter((t) => !reachable.includes(t)).map((t) => t.name);
    const missing = msg.channel === "telegram"
      ? `I can't DM ${missed.join(", ")}. Each teammate needs a linked account and must DM me /start to receive reminders.`
      : `I don't have a number for ${missed.join(", ")}.`;
    if (!reachable.length) return { reply: missing + " I couldn't set that reminder." };
    const ids = reachable.map((t) => this.opts.outbox.add({
      channel: msg.channel,
      companyId: actor.companyId, ...(t.conversationId ? { conversationId: t.conversationId } : { employeeId: t.employeeId }), toName: t.name,
      text: `Reminder${t.employeeId === actor.employeeId ? "" : ` from ${from}`}: ${command.what}`, sendAt: command.at,
      createdByUserId: actor.userId, ...(actor.employeeId ? { createdByEmployeeId: actor.employeeId } : {}), createdByName: from,
      repeat: command.repeat,
      sourceKey: "reminder:" + createHash("sha256").update(JSON.stringify([msg.channel, msg.conversationId, msg.messageId,
        t.conversationId ?? t.employeeId, command.what, command.date, command.time, command.repeat])).digest("hex"),
    }).id);
    if (!command.rest && ids.length === 1 && msg.chatType === "dm" && reachable[0].employeeId === actor.employeeId) {
      this.opts.outbox.focus(msg, ids[0]);
    }
    const who = reachable.map((t) => (t.employeeId === actor.employeeId ? "you" : t.name)).join(", ");
    const when = command.repeat
      ? `${repeatLabel(command.repeat)} at ${shortTime(command.time)} (${timezone}), starting ${shortDate(command.date)}`
      : `${shortDate(command.date)} at ${shortTime(command.time)}`;
    const promise = this.opts.replyOnly
      ? `I can only reply on this line. I'll remind ${who} to ${command.what} on the next message ${who === "you" ? "from you" : msg.chatType === "group" && TEAM.test(command.who) ? "in this group" : "from each recipient"} at or after ${when}`
      : `Okay, I'll remind ${who} ${when}: "${command.what}"`;
    return {
      reply: `${promise}.` +
        (missed.length ? " " + missing : "") + (ids.length === 1 ? ` (Reminder ${ids[0]})` : ""),
      ...(command.rest ? { rest: command.rest } : {}),
    };
  }

  private edit(msg: ReminderText, edit: ReminderEdit, timezone: string) {
    const row = this.visible(msg).find((r) => (r.seriesId ?? r.id) === edit.id && r.createdByUserId === msg.actor.userId);
    if (!row) return { reply: "I can't find that upcoming reminder of yours. Try “my reminders”." };
    if (msg.allowMessages === false && row.employeeId !== msg.actor.employeeId) return { reply: "I can't change a reminder for others here." };
    if (row.repeat) return { reply: "For a repeating reminder, cancel it by number and set a new one. I left it unchanged." };
    const now = this.opts.clock();
    const at = edit.when ? moveTime(edit.when, new Date(row.sendAt), now, timezone) : new Date(row.sendAt);
    if (!at || at <= now || (edit.name && (edit.name.length > 500 || /\b(?:and|then) (?:remind|tell|ask|cancel|send|change)\b/i.test(edit.name)))) {
      return { reply: `I left reminder ${row.id} unchanged. Try “move reminder ${row.id} to Friday at 4pm” or “rename reminder ${row.id} to order milk”.` };
    }
    const text = edit.name ? row.text.replace(/^(Reminder(?: from [^:]+)?: )[\s\S]*$/, (_m, prefix) => prefix + edit.name) : row.text;
    const sendAt = at.toISOString();
    if (!this.opts.outbox.editReminder(row, text, sendAt)) return { reply: "That reminder changed or delivery started. I couldn't edit it." };
    if (msg.chatType === "dm" && row.employeeId === msg.actor.employeeId) this.opts.outbox.focus(msg, row.id);
    return { reply: `Updated reminder ${this.describe({ ...row, text, sendAt }, msg.actor, timezone)}` };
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
    if (found.status === "ambiguous" && msg.chatType === "group") return "Which teammate should I remind? Please include their full name.";
    if (found.status === "ambiguous") return `Which one do you mean: ${found.names.join(" or ")}?`;
    return `I don't see ${who} on the team, so I can't set that reminder.`;
  }

  private visible(msg: ReminderText): OutboxItem[] {
    return this.opts.outbox.upcoming(msg.actor.companyId, msg.channel)
      .filter((r) => msg.chatType === "dm" || r.conversationId === msg.conversationId);
  }

  private mine(msg: ReminderText): OutboxItem[] {
    const { actor } = msg;
    return this.visible(msg).filter((r) => r.createdByUserId === actor.userId || (!!actor.employeeId && r.employeeId === actor.employeeId));
  }

  private describe(r: OutboxItem, actor: Actor, timezone: string): string {
    const at = new Date(r.sendAt);
    const to = r.employeeId && r.employeeId === actor.employeeId ? "" : ` (to ${r.toName})`;
    const every = r.repeat ? ` · ${repeatLabel(r.repeat)}` : "";
    return `${r.seriesId ?? r.id}. ${shortDate(dateInTimezone(at, timezone))} at ${shortTime(timeInTimezone(at, timezone))}${every}: ${r.text.replace(/^Reminder(?: from [^:]+)?: /, "")}${to}`;
  }

  private list(msg: ReminderText, timezone: string): { reply: string } | undefined {
    const { actor } = msg;
    const mine = msg.chatType === "group" ? this.visible(msg) : this.mine(msg);
    if (!mine.length && msg.chatType === "group") return { reply: "No reminders are scheduled for this group." };
    // With none waiting, "my reminders" still means the task list, as it does on iMessage.
    return mine.length ? { reply: `Coming up:\n${mine.map((r) => this.describe(r, actor, timezone)).join("\n")}` } : undefined;
  }

  private cancel(msg: ReminderText, command: { id?: number; all?: boolean; words?: string }, timezone: string): { reply: string } | undefined {
    // People cancel what they set or what is coming to them. A lead or manager can cancel anyone's.
    const { actor } = msg;
    const mine = this.mine(msg);
    const pool = command.id && can(actor, "tasks.edit_team") ? this.visible(msg) : mine;
    if (command.id) {
      const one = pool.find((r) => (r.seriesId ?? r.id) === command.id);
      if (!one || !this.opts.outbox.cancel(actor.companyId, one.id)) return { reply: `I don't see a reminder ${command.id} of yours coming up.` };
      return { reply: `Cancelled: ${this.describe(one, actor, timezone)}` };
    }
    if (!mine.length) return msg.chatType === "group" ? { reply: "You haven't set any reminders for this group." } : undefined;
    const wanted = command.words ? stems(command.words) : undefined;
    const hits = wanted ? mine.filter((r) => {
      const has = new Set(stems(r.text.replace(/^Reminder(?: from [^:]+)?: /, "")));
      return wanted.size > 0 && [...wanted].every((w) => has.has(w));
    }) : mine;
    if (!hits.length || (hits.length > 1 && !command.all)) {
      return { reply: `Which one? Reply "cancel reminder" with its number.\n${(hits.length ? hits : mine).map((r) => this.describe(r, actor, timezone)).join("\n")}` };
    }
    const cancelled = hits.filter((r) => this.opts.outbox.cancel(actor.companyId, r.id));
    if (cancelled.length !== hits.length) return { reply: `Cancelled ${cancelled.length} of ${hits.length} reminders. The others changed or delivery started.` };
    return { reply: hits.length === 1 ? `Cancelled: ${this.describe(hits[0], actor, timezone)}` : `Cancelled ${hits.length} reminders.` };
  }

  /** What the channel should send now. Someone who no longer has a number is settled as failed. */
  async due(channel: Channel, limit?: number, legacyWhatsapp = false): Promise<DueMessage[]> {
    if (this.opts.replyOnly) return [];
    const out: DueMessage[] = [];
    for (const item of this.opts.outbox.claim(channel, limit, legacyWhatsapp)) {
      const handle = item.employeeId ? this.opts.phoneFor(item.companyId, item.employeeId) : undefined;
      const toPhone = channel !== "telegram" && handle ? normalizePhone(handle) : null;
      const toTelegramUserId = channel === "telegram" && handle ? telegramUserId(handle) : undefined;
      const receipt = { attempt: item.attempts, deliveryId: item.deliveryId };
      if (item.kind === "manager_review" && !(await this.opts.messenger.managers(item.companyId))
          .some((manager) => manager.employeeId === item.employeeId)) {
        this.settle(item.id, "failed", receipt);
        continue;
      }
      if (!toPhone && !toTelegramUserId && !item.conversationId) { this.settle(item.id, "failed", receipt); continue; }
      const address = toPhone ? { toPhone } : toTelegramUserId ? { toTelegramUserId } : { toConversation: item.conversationId };
      out.push({ id: item.id, channel, ...receipt, text: await this.wording(item), ...address });
    }
    return out;
  }

  /** The text as sent. One that is late says when it was meant for. */
  async wording(item: OutboxItem): Promise<string> {
    const at = new Date(item.sendAt);
    if (item.kind !== "reminder" || this.opts.clock().getTime() - at.getTime() < LATE_MS) return item.text;
    const timezone = await this.opts.timezoneOf(item.companyId);
    return `${item.text}\n(This was for ${shortDate(dateInTimezone(at, timezone))} at ${shortTime(timeInTimezone(at, timezone))}. Sorry it's late.)`;
  }

  /** Records what happened. If a reminder for someone else couldn't be sent, the person who set it hears about it. */
  settle(id: number, result: SendReport, receipt?: ClaimReceipt): OutboxItem | undefined {
    const item = this.opts.outbox.report(id, result, receipt);
    if (!item) return;
    if (item.kind === "question" && item.requestId) {
      if (item.status === "sent") this.opts.messenger.requests.markSeen(item.companyId, [item.requestId]);
      if (item.status === "failed") this.opts.messenger.requests.withdrawUnsent(item.companyId, item.requestId);
    }
    if ((item.status === "failed" || item.status === "uncertain") && item.kind !== "notice" &&
        item.createdByEmployeeId && item.createdByEmployeeId !== item.employeeId) {
      const kind = item.kind === "reminder" ? "reminder" : "message";
      this.opts.outbox.add({
        channel: item.channel, kind: "notice",
        companyId: item.companyId, employeeId: item.createdByEmployeeId, toName: item.createdByName, sendAt: this.opts.clock(),
        text: item.status === "uncertain" ? `I couldn't verify delivery of your ${kind} to ${item.toName}. I won't repeat it automatically.`
          : `I couldn't send your ${kind} to ${item.toName}: "${item.text.replace(/^Reminder(?: from [^:]+)?: /, "")}"`,
        createdByUserId: item.createdByUserId, createdByEmployeeId: item.createdByEmployeeId, createdByName: item.createdByName, sourceKey: `failed|${item.id}`,
      });
    }
    return item;
  }
}
