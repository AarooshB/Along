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
import type { Actor, IdentityService } from "../contracts";
import type { WorkBriefings } from "./briefing";
import { stems } from "../tools/common";
import { dateInTimezone, timeInTimezone } from "../util/dates";
import { moveTime, parseReminder, reminderEdit, type ReminderCommand, type ReminderEdit } from "./parse";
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
    identities: IdentityService;
    briefings: WorkBriefings;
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

  /** Run reads before the synchronous receipt transaction. Only consume the exact rows we checked. */
  async prepareReply(actor: Actor, channel: Channel, target: OutboxTarget, handle: string) {
    if (!this.opts.replyOnly) return;
    const checkedAt = this.opts.clock().toISOString();
    const items = this.opts.outbox.dueForReply(actor.companyId, channel, target);
    if (!items.length) return;
    const rows = await Promise.all(items.map(async item => {
      try {
        const text = item.repeat?.check ? await this.privateResult(item, handle) : item.text;
        return { item, text };
      } catch { return; } // Temporary read failure. Keep this check due for the next DM.
    }));
    return () => rows.flatMap(row => row && this.opts.outbox.consumeForReply(row.item, checkedAt, !!row.text)
      ? [{ text: row.text!, private: !!row.item.repeat?.check }] : []);
  }

  /** No saved role or provider address grants access to a later briefing. */
  private async privateResult(item: OutboxItem, handle: string): Promise<string | undefined> {
    const repeat = item.repeat;
    if (!repeat?.check || item.conversationId || !item.employeeId || item.createdByEmployeeId !== item.employeeId) return;
    const resolve = async () => {
      const actor = await this.opts.identities.resolvePhone?.(handle);
      return actor && actor.companyId === item.companyId && actor.userId === item.createdByUserId &&
        actor.employeeId === item.employeeId ? actor : undefined;
    };
    const actor = await resolve();
    if (!actor) return;
    const text = await this.opts.briefings.render(actor, repeat.check, repeat.timezone, repeat.since ? new Date(repeat.since) : undefined);
    const current = await resolve();
    if (current && actor.role === current.role && actor.level === current.level) return text;
  }

  /** Direct personal checks and explicit recurring checks. Ordinary reminders keep their original routing. */
  async briefing(msg: ReminderText): Promise<string | undefined> {
    const { briefings, clock } = this.opts;
    const request = msg.text.trim().replace(/^(?:please |can you |could you )+/i, "").replace(/[?.!]+$/, "");
    // "Show me my daily briefing" is one read. Only a schedule opts someone into future DMs.
    const text = request.replace(/^(?:(?:send|give|show) me )?(?:my |a )?daily (?:(?:work|task) )?(?:briefing|digest)\b/i,
      phrase => phrase === request ? "my day" : "my tasks every day");
    const repeat = /\b(?:every|each|daily|weekdays|weekly)\b/i.test(text);
    const explicit = /\bremind(?:er)?\b/i.test(text);
    const instant = !repeat && briefings.now(text);
    if (!instant && (!repeat || !/\b(?:tasks?|ticket|my day|mentions?|uploads|files|documents)\b/i.test(text))) return;
    // In a group we only recognize the request and redirect it to a DM.
    const timezone = msg.chatType === "dm" ? await this.opts.timezoneOf(msg.actor.companyId) : "UTC";
    const instruction = explicit ? request : "remind me " + text;
    const reminder = /\b(?:task|ticket)\s*#\s*\d+\b/i.test(text)
      ? instruction.replace(/\s+until (?:(?:it['’]s|it is) )?(?:done|complete|completed)$/i, "") : instruction;
    const command = instant ? undefined : parseReminder(reminder, clock(), timezone);
    const what = command?.kind === "set" ? command.what : text;
    if (!briefings.matches(what)) {
      if (!explicit && repeat && briefings.matches(text.split(/\s+(?:every|each|daily|weekdays|weekly)\b/i)[0])) {
        return "Please specify one schedule, like “my tasks every weekday at 9am”.";
      }
      return;
    }
    if (msg.chatType !== "dm") return "DM me to check work privately.";
    if (!instant && (command?.kind !== "set" || !command.repeat || command.rest || !/^(me|myself)$/i.test(command.who))) {
      return "I can schedule one private check for you at a time. Try “my tasks every weekday at 9am”.";
    }
    try {
      const check = await briefings.resolve(msg.actor, what);
      if ("reply" in check) return check.reply;
      if (instant) return await briefings.render(msg.actor, check, timezone) ?? "I can't run that check with your current permissions.";
      if (command?.kind !== "set" || !command.repeat) return;
      if (this.opts.replyOnly && msg.channel !== "imessage") return "This channel isn't set up for private checks.";
      const pattern = command.repeat;
      const duplicate = this.mine(msg).find(r => r.repeat?.check && r.repeat.timezone === timezone &&
        r.repeat.time === pattern.time && r.repeat.days.join() === pattern.days.join() &&
        JSON.stringify(r.repeat.check) === JSON.stringify(check));
      if (duplicate) return `That's already scheduled. (Reminder ${duplicate.seriesId})`;
      command.repeat.check = check;
      if (check.kind === "uploads") command.repeat.since = clock().toISOString();
      return (await this.schedule(msg, command, timezone))?.reply;
    } catch {
      return "I couldn't run that check just now. Please try again.";
    }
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

    return this.schedule(msg, command, timezone);
  }

  private async schedule(msg: ReminderText, command: Extract<ReminderCommand, { kind: "set" }>, timezone: string) {
    const { actor } = msg;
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
    if (command.repeat?.check) {
      const timing = this.opts.replyOnly ? " You'll get the update on your next private message after it's due." : "";
      const stop = command.repeat.check.kind === "task" ? " I'll stop when it's done or no longer assigned to you." : "";
      return { reply: `Private check for “${command.what}” ${when}.${timing}${stop} (Reminder ${ids[0]})` };
    }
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
      .filter((r) => r.repeat?.check
        ? msg.chatType === "dm" && r.createdByUserId === msg.actor.userId && r.employeeId === msg.actor.employeeId
        : msg.chatType === "dm" || r.conversationId === msg.conversationId);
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

  private cancel(msg: ReminderText, command: Extract<ReminderCommand, { kind: "cancel" }>, timezone: string): { reply: string } | undefined {
    // People cancel what they set or what is coming to them. A lead or manager can cancel anyone's.
    const { actor } = msg;
    const mine = this.mine(msg);
    const pool = command.id && can(actor, "tasks.edit_team") ? this.visible(msg) : mine;
    if (command.id) {
      const one = pool.find((r) => (r.seriesId ?? r.id) === command.id);
      if (!one || !this.opts.outbox.cancel(actor.companyId, one.id)) return { reply: `I don't see a reminder ${command.id} of yours coming up.` };
      return { reply: `Cancelled: ${this.describe(one, actor, timezone)}` };
    }
    let hits = mine;
    if (command.taskId) {
      hits = mine.filter(r => r.repeat?.check?.kind === "task" && r.repeat.check.ticketId === command.taskId);
      if (!hits.length) return { reply: "I couldn't find a private reminder of yours for that task." };
    } else if (!mine.length) {
      return msg.chatType === "group" ? { reply: "You haven't set any reminders for this group." } : undefined;
    } else if (command.words) {
      const wanted = stems(command.words);
      hits = mine.filter((r) => {
        const has = new Set(stems(r.text.replace(/^Reminder(?: from [^:]+)?: /, "")));
        return wanted.size > 0 && [...wanted].every((w) => has.has(w));
      });
    }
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
    const items = this.opts.outbox.claim(channel, limit, legacyWhatsapp);
    // Resolve a bounded poll batch concurrently. One slow check must not add a timeout per item.
    const results = await Promise.all(items.map(async (item): Promise<DueMessage | undefined> => {
      const handle = item.employeeId ? this.opts.identities.phoneFor?.(item.companyId, { employeeId: item.employeeId }) : undefined;
      const toPhone = channel !== "telegram" && handle ? normalizePhone(handle) : null;
      const toTelegramUserId = channel === "telegram" && handle ? telegramUserId(handle) : undefined;
      const receipt = { attempt: item.attempts, deliveryId: item.deliveryId };
      if (item.kind === "manager_review" && !(await this.opts.messenger.managers(item.companyId))
          .some((manager) => manager.employeeId === item.employeeId)) {
        this.settle(item.id, "failed", receipt);
        return;
      }
      if (!toPhone && !toTelegramUserId && !item.conversationId) { this.settle(item.id, "failed", receipt); return; }
      const address = toPhone ? { toPhone } : toTelegramUserId ? { toTelegramUserId } : { toConversation: item.conversationId };
      try {
        const text = item.repeat?.check ? handle && await this.privateResult(item, handle) : await this.wording(item);
        if (!text) { this.settle(item.id, "failed", receipt); return; }
        return { id: item.id, channel, ...receipt, text, ...address };
      } catch {
        this.settle(item.id, "retry", receipt);
      }
    }));
    return results.filter((item): item is DueMessage => !!item);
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
