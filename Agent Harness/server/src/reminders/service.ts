/**
 * Reminders over text: "remind me at 4 to …", "remind maya tomorrow at 9 to …", "Along, remind us friday at 3 …"
 * in a group, "my reminders", "cancel reminder 3". A reply-only line delivers due items on next contact.
 */
import { can } from "../access/levels";
import type { StaffBookings } from "../bookings";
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
import { reminderLookup, reminderTopicWords, type ReminderLookup } from "./lookup";
import { moveRecurringClock, moveTime, parseReminder, reminderEdit, type ReminderCommand, type ReminderEdit } from "./parse";
import { repeatLabel } from "./repeat";
import type { TaskAlerts } from "./taskAlerts";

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
  /** Original due time of a Telegram DM, regardless of claim or retry time. */
  scheduledAt?: string;
  recurring?: true;
}

const TEAM = /^(?:us|everyone|everybody|(?:the\s+)?(?:whole\s+)?(?:team|group|staff))$/i;
const LATE_MS = 15 * 60_000;
const REMINDER_PAGE = 8;
const REMINDER_SCAN = 100;
const NO_REMINDERS = "You have no reminders scheduled.";
const REMINDER_NOT_FOUND = "I couldn't find that active reminder. Text “my reminders” to see what's scheduled.";
const BRIEFING = /^(?:(?:send|give|show)(?: me)? |(?:schedule|set up) |(?:can|could|may) i (?:get|have) |i(?: want| need| would like|['’]d like) )?(?:my |a |the )?((?:(?:short|quick|brief|daily|weekday|workday|weekly|morning|afternoon|evening|work|task)\s+){0,4})(?:briefings?|digests?)\b/i;
const REPEAT_WORD = /\b(?:every|each|daily|weekdays|weekly)\b/i;
const BARE_INBOX_SUMMARY = /^(?:summari[sz]e|give me (?:a )?summary of|what(?:['’]s| is) in) (?:my |the )?inbox$/i;

function briefingSubject(request: string): { text: string; named: boolean } {
  const match = BRIEFING.exec(request);
  if (!match) return { text: request, named: false };
  const tail = request.slice(match[0].length).trim().replace(/\b(?:each|every) workday\b/gi, "every weekday");
  if (!tail) return { text: "my day", named: true };
  if (!/^(?:every|each|at|around|on|today|tomorrow|daily|weekly|weekdays|starting)\b/i.test(tail)) {
    return { text: request, named: false };
  }
  const cadence = /\b(?:weekday|workday)\b/i.test(match[1]) ? "every weekday " : /\bdaily\b/i.test(match[1]) ? "every day "
    : /\bweekly\b/i.test(match[1]) && /^on\b/i.test(tail) ? "weekly " : "";
  return { text: `my tasks ${REPEAT_WORD.test(tail) ? "" : cadence}${tail}`, named: true };
}

export class Reminders {
  constructor(private readonly opts: {
    outbox: OutboxStore;
    messenger: PeopleMessenger;
    identities: IdentityService;
    briefings: WorkBriefings;
    bookings?: StaffBookings;
    taskAlerts?: TaskAlerts;
    timezoneOf: (companyId: string) => Promise<string>;
    clock: () => Date;
    replyOnly: boolean;
  }) {}

  taskAlert(msg: Parameters<TaskAlerts["handle"]>[0]) {
    return this.opts.taskAlerts?.handle(msg);
  }

  /** The authenticated listener polls this queue. It is the only sender for instant relay turns. */
  enqueueRelay(actor: Actor, channel: Channel, messageKey: string, relay: HeldRelay): number {
    const text = renderRelay(relay);
    const key = createHash("sha256").update(JSON.stringify([messageKey, relay.toEmployeeId, relay.kind, text])).digest("hex");
    return this.opts.outbox.add({
      channel, companyId: actor.companyId, employeeId: relay.toEmployeeId, toName: relay.toName ?? "your teammate",
      text, kind: ({ asked: "question", answered: "answer", said: "relay", manager_review: "manager_review" } as const)[relay.kind],
      requestId: relay.requestId, bookingReviewId: relay.bookingReviewId, sendAt: this.opts.clock(),
      createdByUserId: actor.userId, createdByEmployeeId: actor.employeeId,
      createdByName: firstName(actor.displayName), sourceKey: "relay:" + key,
    }).id;
  }

  relayStatus(actor: Actor, channel: Channel, recipientId: string, id: number) {
    if (!actor.employeeId) return;
    return this.opts.outbox.relayStatus({ ...actor, employeeId: actor.employeeId }, channel, recipientId, id);
  }

  /** Run reads before the synchronous receipt transaction. Only consume the exact rows we checked. */
  async prepareReply(actor: Actor, channel: Channel, target: OutboxTarget, handle: string, sessionId: string) {
    if (!this.opts.replyOnly) return;
    const checkedAt = this.opts.clock().toISOString();
    const items = this.opts.outbox.dueForReply(actor.companyId, channel, target);
    const alerts = target.employeeId && !target.conversationId
      ? this.opts.taskAlerts?.prepareReply({ actor, channel, handle }, sessionId) : undefined;
    if (!items.length) return alerts;
    const rows = await Promise.all(items.map(async item => {
      try {
        const text = item.repeat?.check ? await this.privateResult(item, handle) : item.text;
        return { item, text };
      } catch { return; } // Temporary read failure. Keep this check due for the next DM.
    }));
    const consumeAlerts = await alerts;
    return () => [...rows.flatMap(row => row && this.opts.outbox.consumeForReply(row.item, checkedAt, !!row.text)
      ? [{ text: row.text!, private: !!row.item.repeat?.check }] : []), ...(consumeAlerts?.() ?? [])];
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
    const timezone = repeat.check.kind === "inbox" ? await this.opts.timezoneOf(actor.companyId) : repeat.timezone;
    const text = await this.opts.briefings.render(actor, repeat.check, timezone, repeat.since ? new Date(repeat.since) : undefined);
    const current = await resolve();
    if (current && actor.role === current.role && actor.level === current.level) return text;
  }

  /** Direct personal checks and explicit recurring checks. Ordinary reminders keep their original routing. */
  async briefing(msg: ReminderText & { handle: string }): Promise<string | undefined> {
    const { briefings, clock } = this.opts;
    const reminderRead = reminderLookup(msg.text, msg.previous) ?? (msg.chatType === "dm" && /^(?:our|group) reminders[?.!]*$/i.test(msg.text.trim())
      ? { kind: "other" } : undefined);
    if (reminderRead && (msg.chatType === "dm" || (reminderRead.kind !== "list" && (reminderRead.kind !== "topic" || reminderRead.explicit)))) {
      const reply = await this.readReminder(msg, reminderRead);
      if (reply !== undefined) return reply;
    }
    const request = msg.text.trim().replace(/^(?:please |can you |could you )+/i, "").replace(/[?.!]+$/, "");
    if (BARE_INBOX_SUMMARY.test(request)) {
      return msg.chatType === "dm"
        ? 'For assignments and follow-ups, text “my work inbox”. To search email, include a sender or topic.'
        : "DM me to check work privately.";
    }
    const lookup = briefings.lookup(request);
    if (lookup) {
      if (msg.chatType !== "dm") return "DM me to check work privately.";
      try { return await briefings.readLookup(msg.actor, lookup); }
      catch { return "I couldn't open that item just now. Please try again."; }
    }
    const quoted = request.replace(/^[>"“‘'«\x60]+\s*/, "");
    if (quoted !== request && (BRIEFING.test(quoted) || /\b(?:my (?:work )?inbox|my tasks)\b/i.test(quoted))) {
      return "I didn't schedule anything. Send the request directly if you'd like a private check.";
    }
    // An on-demand digest is one read. Only a schedule opts someone into future DMs.
    const subject = briefingSubject(request);
    const text = subject.text.replace(/^(?:(?:send|give|show) me )?(?:my |a )?daily (?:work )?inbox\b/i,
        phrase => phrase === request ? "my inbox" : "my inbox every day");
    const repeat = REPEAT_WORD.test(text);
    const explicit = /\bremind(?:er)?\b/i.test(text);
    const instant = !repeat && briefings.now(text);
    const example = /\binbox\b/i.test(text) ? "my inbox" : "my tasks";
    const scheduleHelp = `Please specify one schedule, like “${example} every weekday at 9am”.`;
    if (!instant && (!repeat || !/\b(?:tasks?|ticket|my day|briefings?|digests?|inbox|mentions?|uploads|files|documents)\b/i.test(text))) {
      return subject.named ? scheduleHelp : undefined;
    }
    // In a group we only recognize the request and redirect it to a DM.
    const timezone = msg.chatType === "dm" ? await this.opts.timezoneOf(msg.actor.companyId) : "UTC";
    const instruction = explicit ? request : "remind me " + text;
    const reminder = /\b(?:task|ticket)\s*#\s*\d+\b/i.test(text)
      ? instruction.replace(/\s+until (?:(?:it['’]s|it is) )?(?:done|complete|completed)$/i, "") : instruction;
    const command = instant ? undefined : parseReminder(reminder, clock(), timezone);
    // A time-first request can have the same bounded briefing subject at its end.
    if (command?.kind === "set") {
      const normalized = briefingSubject(command.what);
      if (normalized.named && normalized.text === "my day") command.what = "my tasks";
    }
    const what = command?.kind === "set" ? command.what : text;
    if (!briefings.matches(what)) {
      if (subject.named || (!explicit && repeat && briefings.matches(text.split(/\s+(?:every|each|daily|weekdays|weekly)\b/i)[0]))) return scheduleHelp;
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

  private async readReminder(msg: ReminderText & { handle: string }, request: ReminderLookup): Promise<string | undefined> {
    if (msg.chatType !== "dm") return "DM me to check a private reminder.";
    if (request.kind === "other") return "Reminders are private. Text “my reminders” to see yours.";
    if (request.kind === "relay") return "Send their name and what you'd like me to remind them about.";
    if (this.opts.replyOnly && msg.channel !== "imessage") return "Private reminders are unavailable on this channel.";
    const { actor, channel, handle } = msg;
    try {
      const timezone = await this.opts.timezoneOf(actor.companyId);
      const fresh = await this.opts.identities.resolvePhone?.(handle);
      if (!fresh?.employeeId || fresh.userId !== actor.userId || fresh.employeeId !== actor.employeeId || fresh.companyId !== actor.companyId) {
        return "Private reminders need your linked staff account.";
      }
      const scope = { companyId: fresh.companyId, userId: fresh.userId, employeeId: fresh.employeeId };
      const get = (opts: Parameters<OutboxStore["personalReminders"]>[2]) => this.opts.outbox.personalReminders(scope, channel, opts);
      const focus = (item: OutboxItem) => {
        if (item.createdByUserId === fresh.userId) this.opts.outbox.focus(msg, item.seriesId ?? item.id);
      };
      const describe = (item: OutboxItem) => this.describe(item, fresh, timezone, 180);
      if (request.kind === "list") {
        const rows = get({ limit: REMINDER_PAGE + 1, offset: (request.page - 1) * REMINDER_PAGE });
        if (!rows.length) return request.page === 1 ? NO_REMINDERS : "There are no reminders on that page.";
        if (request.page === 1 && rows.length === 1) focus(rows[0]);
        const more = rows.length > REMINDER_PAGE ? `\nMore? Text “my reminders page ${request.page + 1}”.` : "";
        return `Coming up:\n${rows.slice(0, REMINDER_PAGE).map(describe).join("\n")}${more}`;
      }
      if (request.kind === "topic") {
        const words = reminderTopicWords(request.topic);
        const recent = get({ limit: REMINDER_SCAN + 1, recent: true });
        const hits = words.length ? recent.slice(0, REMINDER_SCAN).filter(item => {
          const body = new Set(reminderTopicWords(reminderSubject(item)));
          return words.every(word => body.has(word));
        }) : [];
        if (hits.length === 1) { focus(hits[0]); return `Reminder ${describe(hits[0])}`; }
        if (hits.length > 1) return `That matches ${hits.length} reminders. Open one by number:\n${hits.slice(0, 3).map(describe).join("\n")}`;
        if (!request.explicit) return;
        return recent.length > REMINDER_SCAN ? "I couldn't find that topic in your 100 newest active reminders. Try the reminder number."
          : "I couldn't find an active reminder about that.";
      }
      if (request.kind === "id" || request.kind === "time" || request.kind === "latest") {
        const latest = request.kind === "latest";
        const rows = get({ limit: latest || request.id !== undefined ? 1 : 2, id: latest ? undefined : request.id, recent: latest });
        if (!rows.length) return latest ? NO_REMINDERS : REMINDER_NOT_FOUND;
        if (rows.length > 1) return "Which reminder? Text its number from “my reminders”.";
        const [item] = rows;
        focus(item);
        if (request.kind === "time") {
          const repeat = item.repeat ? ` (${repeatLabel(item.repeat)})` : "";
          return `Reminder ${item.seriesId ?? item.id} is scheduled for ${reminderTime(item, timezone)}${repeat}.`;
        }
        return `Reminder ${describe(item)}`;
      }
      return REMINDER_NOT_FOUND;
    } catch {
      return "I couldn't check your reminders just now. Please try again.";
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
    if (edit) return edit.cancel ? this.cancel(msg, { kind: "cancel", id: edit.id }, timezone) : this.edit(msg, edit, timezone);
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
    const now = this.opts.clock();
    const recurringMove = row.repeat?.check && edit.when ? moveRecurringClock(edit.when, row.repeat, now) : undefined;
    if (row.repeat && !recurringMove) return { reply: "You can change the time of a private check, for example “move reminder " +
      `${row.seriesId ?? row.id} to 8:30am”. To change the days or subject, cancel it and set a new one.` };
    const at = recurringMove?.at ?? (edit.when ? moveTime(edit.when, new Date(row.sendAt), now, timezone) : new Date(row.sendAt));
    if (!at || at <= now || (edit.name && (edit.name.length > 500 || /\b(?:and|then) (?:remind|tell|ask|cancel|send|change)\b/i.test(edit.name)))) {
      return { reply: `I left reminder ${row.id} unchanged. Try “move reminder ${row.id} to Friday at 4pm” or “rename reminder ${row.id} to order milk”.` };
    }
    const text = edit.name ? row.text.replace(/^(Reminder(?: from [^:]+)?: )[\s\S]*$/, (_m, prefix) => prefix + edit.name) : row.text;
    const sendAt = at.toISOString();
    const repeat = recurringMove?.repeat;
    if (!this.opts.outbox.editReminder(row, text, sendAt, repeat)) return { reply: "That reminder changed or delivery started. I couldn't edit it." };
    if (msg.chatType === "dm" && row.employeeId === msg.actor.employeeId) this.opts.outbox.focus(msg, row.seriesId ?? row.id);
    return { reply: `Updated reminder ${this.describe({ ...row, text, sendAt, repeat }, msg.actor, timezone)}` };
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

  private describe(r: OutboxItem, actor: Actor, timezone: string, maxSubject?: number): string {
    const to = r.employeeId && r.employeeId === actor.employeeId ? "" : ` (to ${r.toName})`;
    const every = r.repeat ? ` · ${repeatLabel(r.repeat)}` : "";
    const subject = reminderSubject(r);
    const plain = maxSubject === undefined ? subject : subject.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
    const preview = maxSubject !== undefined && plain.length > maxSubject ? plain.slice(0, maxSubject - 1) + "…" : plain;
    return `${r.seriesId ?? r.id}. ${reminderTime(r, timezone)}${every}: ${preview}${to}`;
  }

  private list(msg: ReminderText, timezone: string): { reply: string } | undefined {
    const { actor } = msg;
    const mine = msg.chatType === "group" ? this.visible(msg) : this.mine(msg);
    if (!mine.length && msg.chatType === "group") return { reply: "No reminders are scheduled for this group." };
    if (!mine.length) return { reply: "You have no reminders scheduled." };
    if (msg.chatType === "dm" && mine.length === 1 && mine[0].createdByUserId === actor.userId && mine[0].employeeId === actor.employeeId) {
      this.opts.outbox.focus(msg, mine[0].seriesId ?? mine[0].id);
    }
    return { reply: `Coming up:\n${mine.map((r) => this.describe(r, actor, timezone)).join("\n")}` };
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
    if (!legacyWhatsapp) await this.opts.taskAlerts?.enqueueDue(channel);
    const items = this.opts.outbox.claim(channel, limit, legacyWhatsapp);
    // Resolve a bounded poll batch concurrently. One slow check must not add a timeout per item.
    const results = await Promise.all(items.map(async (item): Promise<DueMessage | undefined> => {
      const receipt = { attempt: item.attempts, deliveryId: item.deliveryId };
      if (item.kind === "task_alert") {
        try {
          const alert = await this.opts.taskAlerts?.claim(item);
          if (!this.opts.taskAlerts) this.opts.outbox.cancelClaim(item);
          return alert ? { id: item.id, channel, ...receipt, text: alert.text, ...alert.address,
            ...(channel === "telegram" ? { scheduledAt: item.sendAt } : {}) } : undefined;
        } catch {
          this.settle(item.id, "retry", receipt);
          return;
        }
      }
      const handle = item.employeeId ? this.opts.identities.phoneFor?.(item.companyId, { employeeId: item.employeeId }) : undefined;
      const toPhone = channel !== "telegram" && handle ? normalizePhone(handle) : null;
      const toTelegramUserId = channel === "telegram" && handle ? telegramUserId(handle) : undefined;
      if (item.kind === "manager_review") {
        const isManager = (await this.opts.messenger.managers(item.companyId)).some((manager) => manager.employeeId === item.employeeId);
        if (!this.opts.bookings?.needsReview(item.companyId, item.bookingReviewId)) {
          this.opts.outbox.cancelClaim(item);
          return;
        }
        if (!isManager) { this.settle(item.id, "failed", receipt); return; }
      }
      if (!toPhone && !toTelegramUserId && !item.conversationId) { this.settle(item.id, "failed", receipt); return; }
      const address = toPhone ? { toPhone } : toTelegramUserId ? { toTelegramUserId } : { toConversation: item.conversationId };
      try {
        const text = item.repeat?.check ? handle && await this.privateResult(item, handle) : await this.wording(item);
        if (!text) { this.settle(item.id, "failed", receipt); return; }
        return {
          id: item.id, channel, ...receipt, text, ...address,
          ...(toTelegramUserId ? { scheduledAt: item.sendAt, ...(item.repeat ? { recurring: true as const } : {}) } : {}),
        };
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
    if (item.kind === "task_alert") this.opts.taskAlerts?.settled(item);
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

function reminderSubject(item: OutboxItem): string {
  return item.text.replace(/^Reminder(?: from [^:]+)?: /, "");
}

function reminderTime(item: OutboxItem, timezone: string): string {
  const at = new Date(item.sendAt);
  const zone = item.repeat?.timezone ?? timezone;
  return `${shortDate(dateInTimezone(at, zone))} at ${shortTime(timeInTimezone(at, zone))}`;
}
