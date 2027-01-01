import { randomBytes } from "node:crypto";
import type { Actor } from "../contracts";
import type { DB } from "../local/db";
import { addDays, dateInTimezone, isValidTimezone, timeInTimezone } from "../util/dates";
import { type Command, dayOf, MAX_BOOKING_MINUTES, parseCommand, resolveSlot, type Slot, startOfDay } from "./commands";

export function migrateBookings(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL,
      message_key TEXT NOT NULL,
      customer TEXT NOT NULL,
      service TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','confirmed','cancelled')),
      starts_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
      created_by TEXT NOT NULL,
      created_employee_id TEXT,
      created_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      UNIQUE (company_id, message_key)
    );
    CREATE INDEX IF NOT EXISTS staff_bookings_time ON staff_bookings(company_id, status, starts_at);
    CREATE TABLE IF NOT EXISTS staff_booking_changes (
      company_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_employee_id TEXT,
      conversation_id TEXT NOT NULL,
      booking_id INTEGER NOT NULL,
      version INTEGER NOT NULL,
      timezone TEXT NOT NULL,
      code TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      starts_at INTEGER,
      ends_at INTEGER,
      PRIMARY KEY (company_id, actor_id, conversation_id, booking_id),
      UNIQUE (company_id, code),
      CHECK ((starts_at IS NULL AND ends_at IS NULL) OR
        (starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at))
    );
  `);
  // A current login-to-employee mapping can't establish who sent an old request.
  // Leave legacy entries unlinked and keep them available to company managers.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('staff_bookings') WHERE name = 'created_employee_id'").get()) {
    db.exec("ALTER TABLE staff_bookings ADD COLUMN created_employee_id TEXT");
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('staff_booking_changes') WHERE name = 'actor_employee_id'").get()) {
    db.exec("ALTER TABLE staff_booking_changes ADD COLUMN actor_employee_id TEXT");
  }
}

interface Input {
  actor: Actor;
  text: string;
  chatType: "dm" | "group";
  messageKey: string;
  conversationId: string;
}
interface Booking extends Slot {
  id: number;
  customer: string;
  service: string;
  created_by: string;
  created_employee_id: string | null;
  status: "pending" | "confirmed" | "cancelled";
  version: number;
}
/** Only the private record ID and state cross into messaging. No customer or slot data. */
export type BookingNotice = Pick<Booking, "id" | "created_employee_id" | "status"> & { action: "requested" | "confirmed" | "moved" | "cancelled" };
export type QueueBookingNotice = (notice: BookingNotice) => string;
interface Change {
  booking_id: number;
  version: number;
  timezone: string;
  expires_at: number;
  starts_at: number | null;
  ends_at: number | null;
}
const PAGE_SIZE = 8;
// The slot validator caps elapsed time, so earlier starts cannot reach the search window.
const MAX_DURATION_MS = MAX_BOOKING_MINUTES * 60_000;
const MISSING = "I couldn’t find a booking you can view with that ID.";
const BUSY = "That time overlaps a confirmed booking. Choose another time or check the day with “bookings tomorrow”.";
const STALE = "That change is unavailable or expired. Check the booking and request the change again.";
const PRIVATE = "For customer privacy, please text me directly about bookings.";

// Staff can change logins or gain an account after using a roster-only identity.
// Compare login IDs only when both sides lack a roster ID.
const CAN_VIEW = "(? = 'manager' OR created_employee_id = ? OR (created_employee_id IS NULL AND created_by = ?))";
function viewer(actor: Actor) {
  return [actor.role, actor.employeeId ?? null, actor.employeeId == null ? actor.userId : null];
}

function requester(row: Booking, actor: Actor) {
  return row.created_employee_id === null
    ? actor.employeeId == null && row.created_by === actor.userId
    : row.created_employee_id === actor.employeeId;
}

function range(slot: Slot, tz: string): string {
  const start = new Date(slot.starts_at);
  const end = new Date(slot.ends_at);
  const date = dateInTimezone(start, tz);
  const last = dateInTimezone(end, tz);
  const duration = (slot.ends_at - slot.starts_at) / 60_000;
  return `${date} ${timeInTimezone(start, tz)}–${date === last ? "" : last + " "}${timeInTimezone(end, tz)} (${duration} min)`;
}

function describe(row: Booking, tz: string): string {
  return `#${row.id} · ${row.status} · ${row.customer} · ${row.service} · ${range(row, tz)}`;
}

/** One shared, capacity-one staff book per company. No model, calendar or customer messaging. */
export class StaffBookings {
  private readonly db: DB;
  constructor(private readonly opts: {
    db: DB;
    clock: () => Date;
    timezoneOf: (companyId: string) => Promise<string>;
  }) {
    this.db = opts.db;
  }

  pendingCount(actor: Actor): number {
    if (actor.role !== "manager") return 0;
    const row = this.db.prepare("SELECT count(*) AS n FROM staff_bookings WHERE company_id = ? AND status = 'pending' AND starts_at > ?")
      .get(actor.companyId, this.opts.clock().getTime()) as { n: number };
    return row.n;
  }

  needsReview(companyId: string, id?: number): boolean {
    return id !== undefined && !!this.db.prepare(`SELECT 1 FROM staff_bookings
      WHERE company_id = ? AND id = ? AND status = 'pending' AND starts_at > ?`)
      .get(companyId, id, this.opts.clock().getTime());
  }

  /** Inbox previews carry just lookup IDs and appointment times. */
  inbox(actor: Actor, upcomingBefore: number, limit: number) {
    type Entry = { id: number; starts_at: number };
    const now = this.opts.clock().getTime();
    const pending = this.db.prepare(`SELECT id, starts_at FROM staff_bookings
      WHERE company_id = ? AND status = 'pending' AND starts_at > ? AND ${CAN_VIEW}
      ORDER BY starts_at, id LIMIT ?`).all(actor.companyId, now, ...viewer(actor), limit) as Entry[];
    const confirmed = actor.employeeId ? this.db.prepare(`SELECT id, starts_at FROM staff_bookings
      WHERE company_id = ? AND created_employee_id = ? AND status = 'confirmed' AND starts_at >= ? AND starts_at < ?
      ORDER BY starts_at, id LIMIT ?`).all(actor.companyId, actor.employeeId, now, upcomingBefore, limit) as Entry[] : [];
    return { pending, confirmed };
  }

  async handle(input: Input, prepare?: () => Promise<QueueBookingNotice>): Promise<{ reply: string } | undefined> {
    const cmd = parseCommand(input.text);
    if (!cmd) return undefined;
    if (input.chatType !== "dm") return { reply: PRIVATE };
    const { actor } = input;
    if (cmd.kind === "help") return { reply: cmd.reply };
    if (actor.role !== "manager" && !["book", "list", "lookup"].includes(cmd.kind)) {
      return { reply: "Only a manager can confirm, move or cancel bookings." };
    }
    const tz = await this.opts.timezoneOf(actor.companyId).catch(() => "");
    if (!tz || !isValidTimezone(tz)) return { reply: "Please check the company time zone before using bookings." };
    if (cmd.kind === "list") return { reply: this.list(actor, cmd, tz) };
    if (cmd.kind === "lookup") {
      const row = this.find(actor, cmd.id);
      return { reply: row ? `${describe(row, tz)} ${tz}` : MISSING };
    }
    // Resolve staff before taking the writer lock. The notification and record then
    // commit together. Previews, no-ops and duplicate requests never enqueue a notice.
    const notify = prepare && ((cmd.kind === "book" && actor.role !== "manager") || cmd.kind === "apply" || cmd.kind === "confirm")
      ? await prepare() : undefined;
    // Take the writer lock before checking availability. Two workers cannot both
    // read the same free slot and then reserve it. No I/O crosses this transaction.
    const reply = this.db.transaction(() => {
      const now = this.opts.clock().getTime();
      if (cmd.kind === "book") return this.book(input, cmd, tz, now, notify);
      if (cmd.kind === "apply") return this.apply(input, cmd.code, tz, now, notify);
      const row = this.find(actor, cmd.id);
      if (!row) return MISSING;
      if (row.status === "cancelled") return `Booking #${row.id} is already cancelled.`;
      if (row.starts_at <= now) return "This booking has already started or passed. Its record is unchanged.";
      if (cmd.kind === "confirm") {
        if (row.status === "confirmed") return `Booking #${row.id} is already confirmed.`;
        if (this.overlaps(actor, row, row.id)) return BUSY;
        return this.update(actor, row, "confirmed", row, tz, now, notify);
      }
      const next = cmd.kind === "move" ? resolveSlot(cmd.when, tz, now, row) : undefined;
      if (typeof next === "string") return next;
      if (next && next.starts_at === row.starts_at && next.ends_at === row.ends_at) return "That booking already has those times.";
      if (next && this.overlaps(actor, next, row.id)) return BUSY;
      return this.preview(input, row, next, tz, now);
    }).immediate();
    return { reply };
  }

  private find(actor: Actor, id: number): Booking | undefined {
    return this.db.prepare(`SELECT * FROM staff_bookings
      WHERE company_id = ? AND id = ? AND ${CAN_VIEW}`)
      .get(actor.companyId, id, ...viewer(actor)) as Booking | undefined;
  }

  private overlaps(actor: Actor, slot: Slot, except = 0): boolean {
    return !!this.db.prepare(`SELECT 1 FROM staff_bookings WHERE company_id = ? AND status = 'confirmed'
      AND starts_at > ? AND starts_at < ? AND ends_at > ? AND id <> ? LIMIT 1`)
      .get(actor.companyId, slot.starts_at - MAX_DURATION_MS, slot.ends_at, slot.starts_at, except);
  }

  private book(input: Input, cmd: Extract<Command, { kind: "book" }>, tz: string, now: number, notify?: QueueBookingNotice): string {
    const { actor, messageKey } = input;
    if (this.db.prepare("SELECT 1 FROM staff_bookings WHERE company_id = ? AND message_key = ?")
      .get(actor.companyId, messageKey)) return "I already processed this booking message. Check “upcoming bookings” for the current status.";
    const slot = resolveSlot(cmd.when, tz, now);
    if (typeof slot === "string") return slot;
    if (this.overlaps(actor, slot)) return BUSY;
    const existing = this.db.prepare(`SELECT id FROM staff_bookings WHERE company_id = ? AND status = 'pending'
      AND starts_at = ? AND ends_at = ? AND customer = ? COLLATE NOCASE AND service = ? COLLATE NOCASE
      AND ${CAN_VIEW} LIMIT 1`)
      .get(actor.companyId, slot.starts_at, slot.ends_at, cmd.customer, cmd.service, ...viewer(actor)) as { id: number } | undefined;
    if (existing) return `Request #${existing.id} is already pending. A manager can reserve it with “confirm booking #${existing.id}”.`;
    const pending = actor.role !== "manager" || cmd.requestOnly;
    const result = this.db.prepare(`INSERT INTO staff_bookings
      (company_id, message_key, customer, service, status, starts_at, ends_at, created_by, created_employee_id, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(actor.companyId, messageKey, cmd.customer, cmd.service, pending ? "pending" : "confirmed",
        slot.starts_at, slot.ends_at, actor.userId, actor.employeeId ?? null, now, actor.userId, now);
    const saved = this.find(actor, Number(result.lastInsertRowid))!;
    const summary = describe(saved, tz);
    const note = notify?.({ id: saved.id, created_employee_id: saved.created_employee_id, status: saved.status, action: "requested" }) ?? "";
    return pending
      ? `Request recorded. ${summary} ${tz}. A manager must confirm it. No time reserved or customer contacted.${note}`
      : `Booked internally. ${summary} ${tz}. No customer contacted.`;
  }

  private preview(input: Input, row: Booking, next: Slot | undefined, tz: string, now: number): string {
    const { actor, conversationId } = input;
    const code = randomBytes(4).toString("hex").toUpperCase();
    this.db.prepare("DELETE FROM staff_booking_changes WHERE company_id = ? AND expires_at <= ?").run(actor.companyId, now);
    this.db.prepare(`INSERT INTO staff_booking_changes
      (company_id, actor_id, actor_employee_id, conversation_id, booking_id, version, timezone, code, expires_at, starts_at, ends_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(company_id, actor_id, conversation_id, booking_id) DO UPDATE SET
        actor_employee_id = excluded.actor_employee_id,
        version = excluded.version, timezone = excluded.timezone, code = excluded.code, expires_at = excluded.expires_at,
        starts_at = excluded.starts_at, ends_at = excluded.ends_at`)
      .run(actor.companyId, actor.userId, actor.employeeId ?? null, conversationId, row.id, row.version, tz, code, now + 600_000,
        next?.starts_at ?? null, next?.ends_at ?? null);
    const question = next ? `Move to ${range(next, tz)}?` : "Cancel it?";
    return `${describe(row, tz)} ${tz}\n${question} Nothing changed yet. Reply CONFIRM CHANGE ${code} in this chat within 10 minutes.`;
  }

  private apply(input: Input, code: string, tz: string, now: number, notify?: QueueBookingNotice): string {
    const { actor, conversationId } = input;
    const change = this.db.prepare(`DELETE FROM staff_booking_changes
      WHERE company_id = ? AND actor_id = ? AND actor_employee_id IS ? AND conversation_id = ? AND code = ? RETURNING *`)
      .get(actor.companyId, actor.userId, actor.employeeId ?? null, conversationId, code) as Change | undefined;
    if (!change || change.expires_at <= now || change.timezone !== tz) return STALE;
    const row = this.find(actor, change.booking_id);
    if (!row || row.version !== change.version || row.starts_at <= now || row.status === "cancelled") return STALE;
    if (change.starts_at === null || change.ends_at === null) return this.update(actor, row, "cancelled", row, tz, now, notify);
    const next = { starts_at: change.starts_at, ends_at: change.ends_at };
    if (next.starts_at <= now) return STALE;
    if (this.overlaps(actor, next, row.id)) return BUSY;
    return this.update(actor, row, row.status, next, tz, now, notify);
  }

  private update(actor: Actor, row: Booking, status: Booking["status"], slot: Slot, tz: string, now: number, notify?: QueueBookingNotice): string {
    this.db.prepare(`UPDATE staff_bookings SET status = ?, starts_at = ?, ends_at = ?,
      updated_by = ?, updated_at = ?, version = version + 1 WHERE company_id = ? AND id = ?`)
      .run(status, slot.starts_at, slot.ends_at, actor.userId, now, actor.companyId, row.id);
    const result = describe({ ...row, starts_at: slot.starts_at, ends_at: slot.ends_at, status }, tz);
    const note = !requester(row, actor) && notify ? notify({
      id: row.id, created_employee_id: row.created_employee_id, status, action: status === row.status ? "moved" : status === "confirmed" ? "confirmed" : "cancelled",
    }) : "";
    return `Updated internally. ${result} ${tz}. No customer contacted.${note}`;
  }

  private list(actor: Actor, cmd: Extract<Command, { kind: "list" }>, tz: string): string {
    const now = this.opts.clock();
    const { scope, page } = cmd;
    const pending = scope === "pending";
    const date = !pending && scope !== "upcoming" ? dayOf(scope, dateInTimezone(now, tz)) : undefined;
    if (!date && !pending && scope !== "upcoming") return "Try “bookings tomorrow”, “bookings YYYY-MM-DD”, “pending bookings” or “upcoming bookings”.";
    const from = date ? startOfDay(date, tz) : now.getTime();
    const to = date ? startOfDay(addDays(date, 1), tz) : Number.MAX_SAFE_INTEGER;
    // Merge the two time-ordered index scans so pagination can stop after one page.
    // Only future requests can be reviewed. Day and upcoming views also show ongoing appointments.
    const window = `SELECT * FROM staff_bookings WHERE company_id = @company
      AND starts_at > @after AND starts_at < @to AND ends_at > @from`;
    const rows = this.db.prepare(`${window} AND status = 'pending' AND ${CAN_VIEW}
      ${pending ? "" : `UNION ALL ${window} AND status = 'confirmed'`}
      ORDER BY starts_at, id LIMIT ? OFFSET ?`)
      .all({ company: actor.companyId, from, to, after: pending ? from : from - MAX_DURATION_MS },
        ...viewer(actor), PAGE_SIZE + 1, (page - 1) * PAGE_SIZE) as Booking[];
    const label = date ? `bookings ${date}` : `${scope} bookings`;
    if (!rows.length) return `No ${label} to show${page > 1 ? " on this page" : ""} (${tz}).`;
    const lines = rows.slice(0, PAGE_SIZE).map((r) => actor.role === "manager" || requester(r, actor)
      ? describe(r, tz) : `Busy · ${range(r, tz)}`);
    if (rows.length > PAGE_SIZE) lines.push(`More? Text “${label} page ${page + 1}”.`);
    return `Internal ${label} (${tz})\n${lines.join("\n")}`;
  }
}
