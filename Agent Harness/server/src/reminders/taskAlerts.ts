import { can } from "../access/levels";
import { contextOf, type PeopleMessenger } from "../channels/messenger";
import type { Channel, OutboxItem, OutboxStore } from "../channels/outbox";
import { normalizePhone, telegramUserId } from "../channels/phone";
import { receiptKey } from "../channels/receipts";
import type { Actor, CompanyProfileService, IdentityService, Ticket, TicketService } from "../contracts";
import type { ToolRegistry } from "../harness/toolRegistry";
import type { DB } from "../local/db";
import { canReadTicket } from "../tools/ticketTools";
import { addDays, dateInTimezone, isValidDate, isValidTimezone, timeInTimezone, TIME_RE, wallInstants } from "../util/dates";

type EventKind = "done" | "overdue";
type Command = { kind: "set"; event: EventKind; id: number; who?: string } |
  { kind: "list" | "help" } | { kind: "show" | "cancel"; id: number };

type AlertText = {
  actor: Actor; channel: Channel; handle: string; chatType: "dm" | "group";
  conversationId: string; messageId: string; sessionId: string; text: string;
};

type Scope = Pick<AlertText, "actor" | "channel" | "handle">;
type Watch = {
  id: number; company_id: string; channel: Channel; requester_user_id: string;
  requester_employee_id: string; requester_handle: string; session_id: string;
  ticket_id: number; assignee_employee_id: string; event_kind: EventKind;
  local_ticket: 0 | 1; created_at: string; done_at: string | null; deadline_changed_at: string;
  stopped_at: string | null; outbox_id: number | null; event_at: string | null; generation: number;
};

type Check = { kind: "stop" } | { kind: "wait"; ticket: Ticket; nextAt?: number } |
  { kind: "ready"; ticket: Ticket; at: string };

const PERSONAL_LIMIT = 10;
const CHANNEL_LIMIT = 400;
const POLL_BATCH = 12;
const CHECK_INTERVAL = 60_000;
const REPLY_BATCH = 3;
const HELP = 'Choose one task number and one condition. Try “Let me know when task #7 is done” or “Notify me if task #7 becomes overdue”. For a one-time overview, text “my work inbox”.';
const NOT_FOUND = "I couldn't find an assigned task with that number you can watch.";
const ACTIVE = "stopped_at IS NULL";
const OWNER = "company_id = ? AND channel = ? AND requester_user_id = ? AND requester_employee_id = ? AND requester_handle = ?";
const ID = "(?:(?:my )?(?:task|ticket) *#? *|# *)(\\d+)";
const PASSIVE = new RegExp(`^${ID} (?:(?:is|has been|(?:gets|is) marked(?: as)?|becomes|goes) )?(done|complete|completed|closed|overdue)$`, "i");
const PERSON = "([\\p{L}\\p{M}][\\p{L}\\p{M}.'’ -]{0,79})";
const ACTIVE_DONE = new RegExp(`^${PERSON} (?:completes|finishes|closes) ${ID}$`, "iu");
const MARKS_DONE = new RegExp(`^${PERSON} marks ${ID} (?:as )?(?:done|complete|completed|closed)$`, "iu");
const DIRECT = /^(?:let me know|(?:notify|alert|remind|tell) me|send me an? (?:task )?alert) (?:if|when|once|as soon as) (.+)$/i;
const WATCH_LIST = /^(?:what am i watching|which tasks are you watching for me)$/i;

function taskNumber(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parse(raw: string): Command | undefined {
  const normalized = raw.trim().replace(/\s+/g, " ").replace(/[?.!]+$/, "")
    .replace(/^(?:(?:hi|hey|hello)[, !]+)?(?:@?along[ ,:!]+)?(?:(?:can|could|would) you )?(?:please )?/i, "");
  const single = !/[\r\n]/.test(raw);
  if (single && (WATCH_LIST.test(normalized) ||
      /^(?:\/alerts|(?:(?:show(?: me)?|list) (?:my )?|my |what are my )(?:task )?alerts|what (?:task )?alerts do i have(?: (?:active|set up))?)$/i.test(normalized))) {
    return { kind: "list" };
  }
  const edit = /^(show(?: me)?|cancel|stop|remove) (?:my )?(?:task )?alert *#? *(\d+)$/i.exec(normalized);
  if (edit && single) {
    const id = taskNumber(edit[2]);
    return id ? { kind: /^show/i.test(edit[1]) ? "show" : "cancel", id } : { kind: "help" };
  }
  const trigger = DIRECT.exec(normalized);
  if (trigger && single) {
    const passive = PASSIVE.exec(trigger[1]);
    const done = !passive && (ACTIVE_DONE.exec(trigger[1]) ?? MARKS_DONE.exec(trigger[1]));
    const id = passive ? taskNumber(passive[1]) : done ? taskNumber(done[2]) : undefined;
    if (id) return { kind: "set", id, event: passive?.[2].toLowerCase() === "overdue" ? "overdue" : "done",
      ...(done ? { who: done[1] } : {}) };
  }
  // Recognize unsupported event requests to keep them away from task and relay writes.
  const eventRequest = /^(?:[>"“'‘]+ *)?(?:let me know\b|(?:notify|alert)\b|send (?:me )?an? (?:task )?alert\b|(?:remind|tell) (?:[\p{L}\p{M}.'’ -]{1,80}) (?:if|when|once|as soon as)\b)/iu;
  if ((eventRequest.test(normalized) && /\b(?:tasks?|tickets?|overdue|done|completed)\b/i.test(normalized)) ||
      /^(?:[>"“']+ *)?(?:(?:cancel|stop|remove|show|list|manage|set up)(?: me)? (?:my |a |the )?)?(?:task )?alerts?\b/i.test(normalized)) {
    return { kind: "help" };
  }
}

export function migrateTaskAlerts(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL, channel TEXT NOT NULL, requester_user_id TEXT NOT NULL,
      requester_employee_id TEXT NOT NULL, requester_handle TEXT NOT NULL, session_id TEXT NOT NULL,
      ticket_id INTEGER NOT NULL, assignee_employee_id TEXT NOT NULL,
      event_kind TEXT NOT NULL CHECK (event_kind IN ('done', 'overdue')),
      request_key TEXT NOT NULL, local_ticket INTEGER NOT NULL CHECK (local_ticket IN (0, 1)),
      created_at TEXT NOT NULL, deadline_changed_at TEXT NOT NULL, done_at TEXT,
      next_check_at INTEGER NOT NULL, stopped_at TEXT,
      outbox_id INTEGER UNIQUE, event_at TEXT, generation INTEGER NOT NULL DEFAULT 0,
      UNIQUE (company_id, request_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS task_alerts_one_active
      ON task_alerts(company_id, channel, requester_user_id, requester_employee_id, requester_handle, ticket_id, assignee_employee_id, event_kind)
      WHERE stopped_at IS NULL;
    CREATE INDEX IF NOT EXISTS task_alerts_for_poll ON task_alerts(channel, next_check_at, id)
      WHERE stopped_at IS NULL AND outbox_id IS NULL;
    CREATE INDEX IF NOT EXISTS task_alerts_for_ticket ON task_alerts(company_id, ticket_id)
      WHERE stopped_at IS NULL AND local_ticket = 1;

    -- Record local changes even while the listener is down. Temporary reassignment
    -- permanently invalidates the watch, including when a task is moved back.
    CREATE TRIGGER IF NOT EXISTS task_alerts_ticket_updated
    AFTER UPDATE OF assignee_employee_id, status, due_date, due_time ON tickets
    WHEN OLD.assignee_employee_id IS NOT NEW.assignee_employee_id OR OLD.status IS NOT NEW.status
      OR OLD.due_date IS NOT NEW.due_date OR OLD.due_time IS NOT NEW.due_time
    BEGIN
      UPDATE task_alerts SET
        stopped_at = CASE WHEN NEW.assignee_employee_id IS NOT assignee_employee_id
          OR (event_kind = 'overdue' AND NEW.status = 'done') THEN NEW.updated_at ELSE stopped_at END,
        done_at = CASE WHEN OLD.status IS NEW.status THEN done_at
          WHEN NEW.status = 'done' THEN NEW.updated_at ELSE NULL END,
        deadline_changed_at = CASE WHEN OLD.due_date IS NOT NEW.due_date OR OLD.due_time IS NOT NEW.due_time
          THEN NEW.updated_at ELSE deadline_changed_at END,
        next_check_at = 0
      WHERE company_id = NEW.company_id AND ticket_id = NEW.id AND stopped_at IS NULL AND local_ticket = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS task_alerts_ticket_deleted
    AFTER DELETE ON tickets
    BEGIN
      UPDATE task_alerts SET stopped_at = OLD.updated_at
      WHERE company_id = OLD.company_id AND ticket_id = OLD.id AND stopped_at IS NULL AND local_ticket = 1;
    END;
  `);
}

/** An overdue date without a time covers the full local calendar day. For a clock
 * change use the first repeated time, or the first real minute after a gap. */
function deadline(task: Ticket, timezone: string): number | undefined {
  if (!task.dueDate || !isValidDate(task.dueDate) || (task.dueTime && !TIME_RE.test(task.dueTime))) return;
  const day = task.dueTime ? task.dueDate : addDays(task.dueDate, 1);
  const time = task.dueTime ?? "00:00";
  if (!isValidDate(day)) return;
  const [first] = wallInstants(day, time, timezone);
  if (first !== undefined) return first;
  const wanted = day + "T" + time;
  const approximate = Date.parse(wanted + ":00Z") / 60_000;
  let low = approximate - 26 * 60, high = approximate + 26 * 60;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const at = new Date(mid * 60_000);
    if (dateInTimezone(at, timezone) + "T" + timeInTimezone(at, timezone) < wanted) low = mid + 1;
    else high = mid;
  }
  return low * 60_000;
}

const scopeKey = ({ actor, channel, handle }: Scope) => [actor.companyId, channel, actor.userId, actor.employeeId, handle];
const sameLink = (a: Actor, b: Actor) =>
  a.companyId === b.companyId && a.userId === b.userId && a.employeeId !== undefined && a.employeeId === b.employeeId;
const label = (w: Watch) => `Alert ${w.id} · Task #${w.ticket_id} becomes ${w.event_kind === "done" ? "complete" : "overdue"}`;
const wording = (w: Watch) => `Task alert ${w.id} · Task #${w.ticket_id} is ${w.event_kind === "done" ? "done" : "overdue"}.`;

export class TaskAlerts {
  constructor(private readonly opts: {
    db: DB; clock: () => Date; outbox: OutboxStore; replyOnly: boolean; localTickets: boolean;
    tickets: TicketService; companyProfile: CompanyProfileService; registry: ToolRegistry;
    identities: IdentityService; messenger: Pick<PeopleMessenger, "find" | "readyHandle">;
  }) {}

  async handle(msg: AlertText): Promise<string | null | undefined> {
    const command = parse(msg.text);
    if (!command) return;
    if (msg.chatType !== "dm") return null;
    if (command.kind === "help") return HELP;
    if (this.opts.replyOnly && msg.channel !== "imessage") return "Private task alerts are unavailable on this channel.";
    const { actor, channel, handle, sessionId } = msg;
    if (!actor.employeeId) return "Private task alerts need a linked staff account.";
    if (!(channel === "telegram" ? telegramUserId(handle) : normalizePhone(handle) === handle)) return "Private task alerts need a linked staff account.";
    try {
      const fresh = await this.opts.identities.resolvePhone?.(handle);
      if (!fresh || !sameLink(fresh, actor)) return "Private task alerts need a linked staff account.";
      if (command.kind === "cancel") {
        return this.cancel(msg, command.id) ? `Cancelled alert ${command.id}.`
          : "I couldn't find an active alert of yours to cancel. Try “my alerts”.";
      }
      if (!this.canRead(fresh, sessionId)) return "Your account can't read tasks here.";
      if (command.kind === "list" || command.kind === "show") {
        const mine = this.mine(msg).filter(w => w.assignee_employee_id === fresh.employeeId || can(fresh, "tasks.view_team"));
        if (command.kind === "show") {
          const watch = mine.find(w => w.id === command.id);
          return watch ? label(watch) : "I couldn't find that active alert of yours. Try “my alerts”.";
        }
        return mine.length ? ["Your private task alerts", ...mine.map(w => "• " + label(w))].join("\n")
          : "You have no active task alerts.";
      }
      if (command.kind !== "set") return HELP;
      if (channel === "telegram" && this.opts.messenger.readyHandle(actor.companyId, actor.employeeId) !== handle) {
        return "Send /start here before setting a task alert.";
      }
      const task = await this.read(fresh, command.id);
      if (!task?.assigneeEmployeeId || !this.visible(fresh, task)) return NOT_FOUND;
      let namedAssignee: string | undefined;
      if (command.who) {
        const match = await this.opts.messenger.find(fresh, command.who);
        namedAssignee = match.status === "self" ? fresh.employeeId : match.status === "found" ? match.person.employeeId : undefined;
      }
      const timezone = command.event === "overdue" && task.status !== "done" ? await this.timezone(fresh) : undefined;
      const current = await this.opts.identities.resolvePhone?.(handle);
      if (!current || !sameLink(current, fresh) || !this.canRead(current, sessionId) || !this.visible(current, task)) return NOT_FOUND;
      if (this.opts.localTickets && !this.taskStillCurrent(task)) return "The task changed while I was checking it. Please try again.";
      if (command.who && namedAssignee !== task.assigneeEmployeeId) {
        return "That name doesn't match the task's current assignee. Check the name or send just the task number.";
      }
      if (task.status === "done") return `Task #${task.id} is already done.`;
      let due: number | undefined;
      if (command.event === "overdue") {
        if (!timezone) return "I couldn't verify the company's time zone for that deadline.";
        due = deadline(task, timezone);
        if (due === undefined) return `Task #${task.id} needs a deadline for an overdue alert. You can watch for completion instead.`;
        if (due <= +this.opts.clock()) return `Task #${task.id} is already overdue.`;
      }
      return this.add(msg, task, command.event, due);
    } catch {
      return "I couldn't check that task alert just now. Please try again.";
    }
  }

  private canRead(actor: Actor, session: string) {
    return this.opts.registry.allowsWithoutApproval("list_tickets", actor, session);
  }

  private visible(actor: Actor, task: Ticket) {
    return !!task.assigneeEmployeeId && canReadTicket(actor, task) &&
      (task.assigneeEmployeeId === actor.employeeId || can(actor, "tasks.view_team"));
  }

  private async read(actor: Actor, id: number) {
    const task = await this.opts.tickets.getTicket({ ...contextOf(actor), signal: AbortSignal.timeout(2000) }, id);
    return task?.id === id && task.companyId === actor.companyId ? task : undefined;
  }

  private async timezone(actor: Actor) {
    const profile = await this.opts.companyProfile.getCompanyProfile({ ...contextOf(actor), signal: AbortSignal.timeout(2000) });
    const tz = profile?.timezone;
    return tz && isValidTimezone(tz) ? tz : undefined;
  }

  private mine(scope: Scope): Watch[] {
    return this.opts.db.prepare(`SELECT * FROM task_alerts WHERE ${OWNER} AND ${ACTIVE} ORDER BY id LIMIT ?`)
      .all(...scopeKey(scope), PERSONAL_LIMIT) as Watch[];
  }

  private add(msg: AlertText, task: Ticket, event: EventKind, due?: number): string {
    const { db, clock, replyOnly, localTickets } = this.opts;
    const named = `Task #${task.id} ${event === "done" ? "is done" : "becomes overdue"}`;
    return db.transaction(() => {
      const key = receiptKey(msg);
      const replay = db.prepare(`SELECT id, stopped_at FROM task_alerts WHERE request_key = ? AND ${OWNER}`)
        .get(key, ...scopeKey(msg)) as Pick<Watch, "id" | "stopped_at"> | undefined;
      if (replay?.stopped_at) return `Alert ${replay.id} is no longer active.`;
      const mine = this.mine(msg);
      const duplicate = replay ?? mine.find(w => w.ticket_id === task.id && w.event_kind === event &&
        w.assignee_employee_id === task.assigneeEmployeeId);
      if (duplicate) return `Alert ${duplicate.id} is already set for when ${named}.`;
      if (mine.length >= PERSONAL_LIMIT) return `You can have ${PERSONAL_LIMIT} active task alerts on this account. Cancel one from “my alerts” to add another.`;
      const { count } = db.prepare(`SELECT COUNT(*) AS count FROM task_alerts WHERE channel = ? AND ${ACTIVE}`)
        .get(msg.channel) as { count: number };
      if (count >= CHANNEL_LIMIT) return "This channel's task alerts are at capacity. Try again later.";
      if (localTickets && !this.taskStillCurrent(task)) return "The task changed while I was checking it. Please try again.";
      const now = clock();
      if (due !== undefined && due <= +now) return `Task #${task.id} is already overdue.`;
      const { id } = db.prepare(`INSERT INTO task_alerts (company_id, channel, requester_user_id, requester_employee_id,
        requester_handle, session_id, ticket_id, assignee_employee_id, event_kind, local_ticket, request_key,
        created_at, deadline_changed_at, next_check_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
        .get(...scopeKey(msg), msg.sessionId, task.id, task.assigneeEmployeeId, event, Number(localTickets), key,
          now.toISOString(), now.toISOString(), Math.min(+now + CHECK_INTERVAL, due ?? Infinity)) as { id: number };
      return `Alert ${id} is set for when ${named}.` +
        (replyOnly ? " I'll include it in your next private reply once the condition is met." : " I'll send you one private update.");
    }).immediate();
  }

  private taskStillCurrent(task: Ticket): boolean {
    return !!this.opts.db.prepare(`SELECT 1 FROM tickets WHERE company_id = ? AND id = ? AND status = ?
        AND assignee_employee_id IS ? AND due_date IS ? AND due_time IS ?`)
      .get(task.companyId, task.id, task.status, task.assigneeEmployeeId, task.dueDate, task.dueTime);
  }

  private cancel(scope: Scope, id: number): boolean {
    const { db, clock } = this.opts;
    const now = clock().toISOString();
    return db.transaction(() => {
      const row = db.prepare(`UPDATE task_alerts SET stopped_at = ? WHERE id = ? AND ${OWNER} AND ${ACTIVE}
        AND (outbox_id IS NULL OR EXISTS (SELECT 1 FROM outbox WHERE id = outbox_id AND status = 'scheduled')) RETURNING outbox_id`)
        .get(now, id, ...scopeKey(scope)) as Pick<Watch, "outbox_id"> | undefined;
      if (row?.outbox_id) this.cancelQueued(row.outbox_id, now);
      return !!row;
    }).immediate();
  }

  private cancelQueued(id: number, now: string) {
    this.opts.db.prepare("UPDATE outbox SET status = 'cancelled', settled_at = ? WHERE id = ? AND kind = 'task_alert' AND status = 'scheduled'")
      .run(now, id);
  }

  /** Resolve the originally linked DM account. Restored privileges cannot widen the saved assignee. */
  private async check(w: Watch, replySession?: string): Promise<Check> {
    const linked = async () => {
      const actor = await this.opts.identities.resolvePhone?.(w.requester_handle);
      if (!actor || actor.companyId !== w.company_id || actor.userId !== w.requester_user_id ||
          actor.employeeId !== w.requester_employee_id || !this.canRead(actor, w.session_id) ||
          (replySession && !this.canRead(actor, replySession)) ||
          (w.assignee_employee_id !== actor.employeeId && !can(actor, "tasks.view_team"))) return;
      return actor;
    };
    const actor = await linked();
    if (!actor) return { kind: "stop" };
    const ticket = await this.read(actor, w.ticket_id);
    if (!ticket || !this.visible(actor, ticket) || ticket.assigneeEmployeeId !== w.assignee_employee_id ||
        (w.event_kind === "overdue" && ticket.status === "done")) return { kind: "stop" };
    let at: number | undefined;
    if (w.event_kind === "done" && ticket.status === "done") at = Date.parse(w.done_at ?? ticket.updatedAt);
    if (w.event_kind === "overdue") {
      const timezone = await this.timezone(actor);
      if (!timezone) return { kind: "wait", ticket };
      const due = deadline(ticket, timezone);
      if (due === undefined) return { kind: "stop" };
      const changed = Date.parse(w.local_ticket ? w.deadline_changed_at : ticket.updatedAt);
      at = Math.max(due, Number.isFinite(changed) ? changed : due);
    }
    const current = await linked();
    if (!current || !this.visible(current, ticket)) return { kind: "stop" };
    if (at === undefined || at > +this.opts.clock()) return { kind: "wait", ticket, nextAt: at };
    if (!Number.isFinite(at) || at < Date.parse(w.created_at)) return { kind: "stop" };
    return { kind: "ready", ticket, at: new Date(at).toISOString() };
  }

  private stop(w: Watch): void {
    const { db, clock } = this.opts;
    const now = clock().toISOString();
    db.transaction(() => {
      const row = db.prepare(`UPDATE task_alerts SET stopped_at = ? WHERE id = ? AND ${ACTIVE} AND generation = ? RETURNING outbox_id`)
        .get(now, w.id, w.generation) as Pick<Watch, "outbox_id"> | undefined;
      if (row?.outbox_id) this.cancelQueued(row.outbox_id, now);
    }).immediate();
  }

  private current(w: Watch, ticket: Ticket): boolean {
    const live = this.opts.db.prepare(`SELECT 1 FROM task_alerts WHERE id = ? AND ${ACTIVE} AND generation = ?
        AND outbox_id IS ? AND deadline_changed_at = ? AND done_at IS ?`)
      .get(w.id, w.generation, w.outbox_id, w.deadline_changed_at, w.done_at);
    return !!live && (!w.local_ticket || this.taskStillCurrent(ticket));
  }

  /** Bounded fair batch. A competing poller reserves a different set of rows. */
  async enqueueDue(channel: Channel): Promise<void> {
    const { db, clock, outbox } = this.opts;
    const now = +clock();
    const watches = db.prepare(`UPDATE task_alerts SET next_check_at = ? WHERE id IN (
      SELECT id FROM task_alerts WHERE channel = ? AND ${ACTIVE} AND outbox_id IS NULL AND next_check_at <= ?
      ORDER BY next_check_at, id LIMIT ?) RETURNING *`)
      .all(now + CHECK_INTERVAL, channel, now, POLL_BATCH) as Watch[];
    await Promise.all(watches.map(async w => {
      let result: Check;
      try { result = await this.check(w); }
      catch { return; } // Keep a watch through a temporary provider or profile failure.
      if (result.kind === "stop") return this.stop(w);
      if (result.kind !== "ready") {
        if (result.nextAt !== undefined) db.prepare(`UPDATE task_alerts SET next_check_at = MIN(next_check_at, ?)
          WHERE id = ? AND ${ACTIVE} AND generation = ?`).run(result.nextAt, w.id, w.generation);
        return;
      }
      db.transaction(() => {
        if (!this.current(w, result.ticket)) return;
        const row = outbox.add({
          channel: w.channel, companyId: w.company_id, kind: "task_alert", employeeId: w.requester_employee_id,
          toName: "you", text: "", createdByUserId: w.requester_user_id, createdByEmployeeId: w.requester_employee_id,
          createdByName: "you", sendAt: new Date(result.at), sourceKey: `task-alert:${w.id}:${w.generation + 1}`,
        });
        db.prepare("UPDATE task_alerts SET outbox_id = ?, event_at = ?, generation = generation + 1 WHERE id = ?")
          .run(row.id, result.at, w.id);
      }).immediate();
    }));
  }

  /** Re-render every claim. A stale event cannot take its old consent timestamp along. */
  async claim(item: OutboxItem): Promise<{ text: string; address: { toPhone: string } | { toTelegramUserId: string } } | undefined> {
    const { db, outbox, clock } = this.opts;
    const w = db.prepare(`SELECT * FROM task_alerts WHERE outbox_id = ? AND ${ACTIVE}`).get(item.id) as Watch | undefined;
    const scopeMatches = w && w.company_id === item.companyId && w.channel === item.channel &&
      w.requester_user_id === item.createdByUserId && w.requester_employee_id === item.employeeId &&
      item.createdByEmployeeId === item.employeeId && !item.conversationId;
    if (scopeMatches) {
      const result = await this.check(w);
      const current = result.kind !== "stop" && this.current(w, result.ticket);
      if (current && result.kind === "ready" && w.event_at === result.at && item.sendAt === result.at &&
          db.prepare("SELECT 1 FROM outbox WHERE id = ? AND status = 'sending' AND attempts = ?").get(item.id, item.attempts)) {
        const phone = w.channel !== "telegram" && normalizePhone(w.requester_handle);
        const telegram = w.channel === "telegram" && telegramUserId(w.requester_handle);
        const address = phone ? { toPhone: phone } : telegram ? { toTelegramUserId: telegram } : undefined;
        if (address) return { text: wording(w), address };
      }
      if (result.kind !== "stop" && item.attempts === 1) {
        db.transaction(() => {
          if (!outbox.cancelClaim(item)) return;
          db.prepare(`UPDATE task_alerts SET outbox_id = NULL, event_at = NULL, next_check_at = ? WHERE id = ?
            AND outbox_id = ? AND ${ACTIVE}`)
            .run(result.kind === "wait" ? Math.min(+clock() + CHECK_INTERVAL, result.nextAt ?? Infinity) : +clock(), w.id, item.id);
        }).immediate();
        return;
      }
    }
    if (outbox.cancelClaim(item) && w) this.stop(w);
  }

  settled(item: OutboxItem) {
    this.opts.db.prepare(`UPDATE task_alerts SET stopped_at = ? WHERE outbox_id = ? AND ${ACTIVE}`)
      .run(this.opts.clock().toISOString(), item.id);
  }

  /** Reply-only Photon checks only this linked requester. Receipt commit consumes
   * the watch so retries replay the same reply and two DMs cannot deliver it twice. */
  async prepareReply(scope: Scope, sessionId: string): Promise<(() => { text: string; private: true }[]) | undefined> {
    if (!this.opts.replyOnly || scope.channel !== "imessage" || !scope.actor.employeeId) return;
    const { db, clock } = this.opts;
    const matches = await Promise.all(this.mine(scope).map(async w => {
      let result: Check;
      try { result = await this.check(w, sessionId); }
      catch { return; }
      if (result.kind === "stop") this.stop(w);
      if (result.kind === "ready") return { w, ticket: result.ticket };
    }));
    return () => {
      const results: { text: string; private: true }[] = [];
      for (const match of matches) {
        if (!match || !this.current(match.w, match.ticket)) continue;
        const now = clock().toISOString();
        const { w } = match;
        if (w.outbox_id) {
          const confirmed = db.prepare(`UPDATE outbox SET status = 'sent', settled_at = ?
            WHERE id = ? AND kind = 'task_alert' AND status = 'scheduled' AND attempts = 0`).run(now, w.outbox_id);
          if (!confirmed.changes) continue;
        }
        db.prepare("UPDATE task_alerts SET stopped_at = ? WHERE id = ?").run(now, w.id);
        results.push({ text: wording(w), private: true });
        if (results.length === REPLY_BATCH) break;
      }
      return results;
    };
  }
}
