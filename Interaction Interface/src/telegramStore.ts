import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { NormalizedMessage } from "./messaging.ts";
import { OutboxReceipts } from "./outbox.ts";
import type { TelegramTarget } from "./telegramApi.ts";

export interface TelegramInbound extends TelegramTarget {
  userId: string;
  /** Recheck the operator's account mapping before replaying an unfinished turn. */
  account: string;
  message: NormalizedMessage;
  /** Save the Telegram reference for restart recovery, never a download URL or file bytes. */
  attachment?: { fileId: string; name: string; caption?: string } | { error: string };
}

export interface TelegramGroupChange {
  chatId: string;
  member: boolean;
  wasMember?: boolean;
  date: number;
}

export interface TelegramMembership {
  blocked?: { userId: string; account: string; date?: number };
  group?: TelegramGroupChange;
}

interface GroupState {
  member: number; generation: number | null; changed_at: number; joined_at: number; update_id: number; approved: number;
}

const DAY = 86_400_000;

/** One SQLite database per bot. Commit inbox entries and polling progress in the same transaction. */
export class TelegramStore {
  private readonly db: DatabaseSync;
  private readonly validFrom = new Map<string, number>();
  readonly receipts: OutboxReceipts;

  constructor(database: DatabaseSync) {
    this.db = database;
    this.receipts = new OutboxReceipts(database, "telegram");
    database.exec(`
      CREATE TABLE IF NOT EXISTS telegram_inbox (
        conversation TEXT NOT NULL, message_id TEXT NOT NULL, payload TEXT, received_at INTEGER NOT NULL,
        PRIMARY KEY (conversation, message_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_poll (
        id INTEGER PRIMARY KEY, next_id INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_dm (
        user_id TEXT PRIMARY KEY, account TEXT NOT NULL, active INTEGER NOT NULL, changed_at INTEGER NOT NULL DEFAULT 0,
        opt_in_message TEXT NOT NULL DEFAULT '', explicitly_paused INTEGER NOT NULL DEFAULT 0, resumed_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_bindings (
        fingerprint TEXT PRIMARY KEY, valid_from INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_staff_groups (
        bot TEXT NOT NULL, manager TEXT NOT NULL, chat TEXT NOT NULL,
        PRIMARY KEY(bot, manager, chat)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_memberships (
        chat_id TEXT PRIMARY KEY, member INTEGER NOT NULL, generation INTEGER,
        changed_at INTEGER NOT NULL, joined_at INTEGER NOT NULL, update_id INTEGER NOT NULL,
        approved INTEGER NOT NULL DEFAULT 1
      ) STRICT;
    `);
    if (!database.prepare("SELECT 1 FROM pragma_table_info('telegram_dm') WHERE name = 'changed_at'").get()) {
      database.exec("ALTER TABLE telegram_dm ADD COLUMN changed_at INTEGER NOT NULL DEFAULT 0");
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('telegram_dm') WHERE name = 'opt_in_message'").get()) {
      database.exec("ALTER TABLE telegram_dm ADD COLUMN opt_in_message TEXT NOT NULL DEFAULT ''");
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('telegram_dm') WHERE name = 'resumed_at'").get()) {
      database.exec("ALTER TABLE telegram_dm ADD COLUMN resumed_at INTEGER");
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('telegram_dm') WHERE name = 'explicitly_paused'").get()) {
      database.exec("ALTER TABLE telegram_dm ADD COLUMN explicitly_paused INTEGER NOT NULL DEFAULT 0");
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('telegram_memberships') WHERE name = 'approved'").get()) {
      database.exec("ALTER TABLE telegram_memberships ADD COLUMN approved INTEGER NOT NULL DEFAULT 1");
    }
    database.prepare("DELETE FROM telegram_inbox WHERE payload IS NULL AND received_at < ?").run(Date.now() - 7 * DAY);
  }

  /** A staff mapping can change while updates are still queued at Telegram. Remember
   * when each new binding took effect, including if a second restart precedes polling. */
  staffGroups(bot: string, manager: string) {
    return this.db.prepare("SELECT chat FROM telegram_staff_groups WHERE bot=? AND manager=?")
      .all(bot, manager).map(row => String(row.chat));
  }

  setStaffGroup(bot: string, manager: string, chat: string, enabled: boolean) {
    this.db.prepare(enabled ? "INSERT OR IGNORE INTO telegram_staff_groups VALUES (?, ?, ?)"
      : "DELETE FROM telegram_staff_groups WHERE bot=? AND manager=? AND chat=?").run(bot, manager, chat);
  }

  bindContacts(contacts: ReadonlyMap<string, string>, connectedAt = Date.now(),
    groups?: { botId: string; groupIds: ReadonlySet<string> }): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const known = new Map(this.db.prepare("SELECT * FROM telegram_bindings").all()
        .map(row => [String(row.fingerprint), Number(row.valid_from)]));
      const previous = new Map(this.db.prepare("SELECT user_id, account FROM telegram_dm").all()
        .map(row => [String(row.user_id), String(row.account)]));
      for (const [id, account] of previous) if (contacts.get(id) !== account) this.revoke(id);
      this.db.exec("DELETE FROM telegram_bindings");
      const add = this.db.prepare("INSERT INTO telegram_bindings VALUES (?, ?)");
      this.validFrom.clear();
      for (const [id, account] of contacts) {
        const key = createHash("sha256").update(JSON.stringify([id, account])).digest("hex");
        // Only a previously verified binding may recover texts from before startup.
        // A first run can have unrelated old commands queued alongside setup /id texts.
        const legacy = !known.size && previous.get(id) === account;
        const since = known.get(key) ?? (legacy ? 0 : connectedAt);
        add.run(key, since);
        if (since) this.validFrom.set(id, since);
      }
      if (groups) this.bindGroups(groups.botId, groups.groupIds, connectedAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private clearDestinations(bot: string, chatId: string) {
    const root = "telegram:" + bot + ":" + chatId;
    return this.db.prepare("DELETE FROM outbox_groups WHERE channel = 'telegram' AND (conversation_id = ? OR conversation_id GLOB ?)")
      .run(root, root + ":*").changes;
  }

  /** Removing a room from the operator's list ends the trust established by seeing
   * its messages. Reapproval starts a new room, even if no leave event was visible. */
  private bindGroups(bot: string, approved: ReadonlySet<string>, connectedAt: number) {
    // Older listeners only stored a destination after an approved message. Recover
    // those existing rooms on upgrade, never an unrelated chat or a new allowlist entry.
    const observed = new Set<string>();
    for (const row of this.db.prepare("SELECT conversation_id FROM outbox_groups WHERE channel = 'telegram' AND line = ?").iterate(bot)) {
      const room = /^telegram:(\d+):(-[1-9]\d*)(?::membership:\d+)?(?::topic:[1-9]\d*)?$/.exec(String(row.conversation_id));
      if (room?.[1] === bot) observed.add(room[2]);
    }
    const tracked = this.db.prepare("SELECT chat_id FROM telegram_memberships").all().map(row => String(row.chat_id));
    const save = this.db.prepare("INSERT OR REPLACE INTO telegram_memberships VALUES (?, ?, ?, ?, ?, -1, ?)");
    for (const id of new Set([...approved, ...tracked, ...observed])) {
      const prior = this.groupState(id);
      if (!approved.has(id)) {
        this.clearDestinations(bot, id);
        if (prior?.approved !== 0) save.run(id, 0, prior?.generation ?? null, connectedAt, 0, 0);
      } else if (!prior?.approved) {
        // Preserve ordinary downtime messages. The timestamp applies only on a
        // new grant, and is durable even if the process exits before its first poll.
        const since = !prior && observed.has(id) ? 0 : connectedAt;
        const generation = prior ? Math.max(connectedAt, (prior.generation ?? 0) + 1) : null;
        save.run(id, 1, generation, since, since, 1);
      }
    }
  }

  currentBinding(item: TelegramInbound, accepting = false): boolean {
    const at = Date.parse(item.message.timestamp);
    if (!Number.isFinite(at) || at < (this.validFrom.get(item.userId) ?? 0)) return false;
    if (item.message.chatType === "dm" && /^\/(?:start|stop)$/.test(item.message.text)) {
      // Avoid acknowledging an obsolete command as if it changed the current opt-in.
      const last = this.db.prepare("SELECT active, changed_at, opt_in_message FROM telegram_dm WHERE user_id = ?").get(item.userId);
      if (!last) return accepting;
      if (Number(last.changed_at) > at) return false;
      return accepting || (last.active === Number(item.message.text === "/start") &&
        (!last.opt_in_message || last.opt_in_message === item.message.messageId));
    }
    return true;
  }

  offset(): number | undefined {
    // Telegram can choose a new random starting ID after a week of inactivity.
    return this.db.prepare("SELECT next_id FROM telegram_poll WHERE id = 1 AND updated_at > ?")
      .get(Date.now() - 6 * DAY)?.next_id as number | undefined;
  }

  subscribed(userId: string, account: string): boolean {
    return this.subscription(userId, account) !== undefined;
  }

  /** A pending send must still belong to the original opt-in, even if /stop
   * and /start have identical second-resolution Telegram timestamps. */
  subscription(userId: string, account: string): string | undefined {
    return this.db.prepare("SELECT opt_in_message FROM telegram_dm WHERE user_id = ? AND account = ? AND active = 1")
      .get(userId, account)?.opt_in_message as string | undefined;
  }

  /** A new opt-in must not replay proactive deliveries that came due before it. */
  outboxConsent(userId: string, account: string, scheduledAt?: string): { version: string } | "paused" | "failed" {
    const row = this.db.prepare("SELECT active, opt_in_message, explicitly_paused, resumed_at FROM telegram_dm WHERE user_id = ? AND account = ?")
      .get(userId, account);
    if (row?.explicitly_paused === 1 || (scheduledAt !== undefined && row?.active === 1 &&
        typeof row.resumed_at === "number" && Date.parse(scheduledAt) <= row.resumed_at)) return "paused";
    return row?.active === 1 ? { version: String(row.opt_in_message) } : "failed";
  }

  /** A snapshot for the trusted harness, limited to the operator's current roster. */
  readyUsers(contacts: ReadonlyMap<string, string>): string[] {
    const ready: string[] = [];
    for (const row of this.db.prepare("SELECT user_id, account FROM telegram_dm WHERE active = 1 ORDER BY user_id").iterate()) {
      if (typeof row.user_id === "string" && contacts.get(row.user_id) === row.account) ready.push(row.user_id);
      if (ready.length >= 1000) break;
    }
    return ready;
  }

  /** A block revokes DM permission. Unblocking alone does not grant it again. */
  revoke(userId: string, date?: number): void {
    this.db.prepare(`UPDATE telegram_dm SET active = 0, explicitly_paused = 0, resumed_at = NULL, changed_at = COALESCE(?, changed_at)
      WHERE user_id = ? AND changed_at <= COALESCE(?, changed_at)`).run(date ?? null, userId, date ?? null);
  }

  private groupState(chat: string) {
    return this.db.prepare("SELECT * FROM telegram_memberships WHERE chat_id = ?").get(chat) as GroupState | undefined;
  }

  /** An actual departure ends authorization for every topic, including reminders
   * still on the server. Role changes within one membership leave the room intact. */
  private membership(bot: string, change: TelegramGroupChange, updateId: number) {
    const { chatId, member, wasMember, date } = change;
    const previous = this.groupState(chatId);
    if (previous && (!previous.approved || date < previous.changed_at || (date === previous.changed_at && updateId <= previous.update_id))) return;
    let generation = previous?.generation ?? null;
    const left = !member && previous?.member !== 0;
    const joined = member && (previous?.member === 0 || wasMember === false);
    // A leave may have expired at Telegram before we reconnected. A confirmed
    // re-entry with previously trusted rooms also closes that earlier membership.
    if (left || (joined && previous?.member !== 0 && previous?.joined_at !== date)) {
      const removed = this.clearDestinations(bot, chatId);
      if (left || removed) generation = updateId;
    }
    this.db.prepare("INSERT OR REPLACE INTO telegram_memberships VALUES (?, ?, ?, ?, ?, ?, 1)")
      .run(chatId, Number(member), generation, date, joined ? date : previous?.joined_at ?? 0, updateId);
  }

  inCurrentRoom(item?: TelegramInbound): TelegramInbound | undefined {
    if (!item || item.message.chatType !== "group") return item;
    const state = this.groupState(item.chatId);
    if (!state) return item;
    if (!state.approved || !state.member || Date.parse(item.message.timestamp) < state.joined_at) return;
    if (state.generation === null) return item;
    const conversationId = item.message.conversationId.replace(/(:topic:\d+)?$/, ":membership:" + state.generation + "$1");
    return { ...item, message: { ...item.message, conversationId } };
  }

  accept(bot: string, updateId: number, item?: TelegramInbound, change: TelegramMembership = {}): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let added = false;
      if (updateId >= (this.offset() ?? 0)) {
        const block = change.blocked;
        if (block && (block.date === undefined || block.date >= (this.validFrom.get(block.userId) ?? 0))) {
          // A block can arrive before the person's first DM. Retain its timestamp
          // so a delayed /start cannot grant consent again.
          this.db.prepare("INSERT OR IGNORE INTO telegram_dm (user_id, account, active, changed_at) VALUES (?, ?, 0, ?)")
            .run(block.userId, block.account, block.date ?? 0);
          this.revoke(block.userId, block.date);
        }
        if (change.group) this.membership(bot, change.group, updateId);
        if (item && this.currentBinding(item, true)) {
          const { conversationId, messageId, text, chatType } = item.message;
          added = !!this.db.prepare("INSERT OR IGNORE INTO telegram_inbox VALUES (?, ?, ?, ?)")
            .run(conversationId, messageId, JSON.stringify(item), Date.now()).changes;
          if (added && chatType === "group") this.receipts.rememberGroup(conversationId, bot);
          if (added && chatType === "dm") {
            // Texting first permits DMs. Preserve a /stop separately from a provider block or unlink.
            this.db.prepare(
              `INSERT INTO telegram_dm (user_id, account, active, changed_at, opt_in_message, explicitly_paused) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (user_id) DO UPDATE SET account=excluded.account, active=excluded.active,
               opt_in_message=excluded.opt_in_message, changed_at=excluded.changed_at, explicitly_paused=excluded.explicitly_paused,
               resumed_at=CASE WHEN telegram_dm.account <> excluded.account THEN NULL
                              WHEN telegram_dm.active = 0 AND excluded.active = 1 THEN excluded.changed_at
                              ELSE telegram_dm.resumed_at END
               WHERE ? AND excluded.changed_at >= telegram_dm.changed_at`
            ).run(item.userId, item.account, Number(text !== "/stop"), Date.parse(item.message.timestamp), messageId, Number(text === "/stop"),
              Number(text === "/start" || text === "/stop"));
          }
        }
        this.db.prepare("INSERT OR REPLACE INTO telegram_poll VALUES (1, ?, ?)").run(updateId + 1, Date.now());
      }
      this.db.exec("COMMIT");
      return added;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  unfinished(): TelegramInbound[] {
    return this.db.prepare("SELECT payload FROM telegram_inbox WHERE payload IS NOT NULL ORDER BY rowid").all()
      .map((row) => JSON.parse(String(row.payload)) as TelegramInbound);
  }

  finished(message: NormalizedMessage) {
    this.db.prepare("UPDATE telegram_inbox SET payload = NULL WHERE conversation = ? AND message_id = ?")
      .run(message.conversationId, message.messageId);
  }
}
