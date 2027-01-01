import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrateStaffTexts } from "../channels/staffTexts";
import { migrateBookings } from "../bookings";
import { migrateTranscriptSearch } from "../memory/transcriptSearch";
import { migrateTaskAlerts } from "../reminders/taskAlerts";

export type DB = Database.Database;

/**
 * Open (or create) the local SQLite database and apply the schema. Use ":memory:" in tests.
 *
 * Every business table carries company_id; every query in the local services
 * filters on it (company isolation is enforced in SQL, not in prompts).
 */
export function openDatabase(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  if (path !== ":memory:") db.pragma("journal_mode = WAL");
  db.transaction(() => migrate(db)).immediate();
  return db;
}

function columns(db: DB, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
}

function migrate(db: DB): void {
  // v0 (single-company MVP) tables had no company_id. They held only test data, so
  // instead of guessing an owner we move them aside and start clean.
  for (const table of ["tickets", "schedule_drafts"]) {
    const cols = columns(db, table);
    if (cols.size > 0 && !cols.has("company_id")) {
      db.exec(`ALTER TABLE ${table} RENAME TO ${table}_legacy_v0`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS company_profiles (
      company_id   TEXT PRIMARY KEY,
      profile_json TEXT NOT NULL,
      version      INTEGER NOT NULL DEFAULT 1,
      updated_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      user_id      TEXT PRIMARY KEY,
      company_id   TEXT NOT NULL,
      role         TEXT NOT NULL CHECK (role IN ('manager', 'employee')),
      display_name TEXT NOT NULL,
      employee_id  TEXT
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id           TEXT NOT NULL,
      title                TEXT NOT NULL,
      description          TEXT NOT NULL DEFAULT '',
      assignee             TEXT NOT NULL,
      assignee_employee_id TEXT,
      due_date             TEXT,
      due_time             TEXT,
      status               TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'done')),
      created_by           TEXT NOT NULL DEFAULT '',
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tickets_company ON tickets (company_id, id);
    CREATE INDEX IF NOT EXISTS tickets_by_status ON tickets (company_id, status, id);
    CREATE INDEX IF NOT EXISTS tickets_active_assignments ON tickets
      (company_id, assignee_employee_id, due_date IS NULL, due_date, COALESCE(due_time, '99:99'), id DESC) WHERE status <> 'done';
    CREATE INDEX IF NOT EXISTS tickets_deadlines ON tickets
      (company_id, status, due_date, COALESCE(due_time, '99:99'), id DESC) WHERE due_date IS NOT NULL;

    CREATE TABLE IF NOT EXISTS schedule_drafts (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id   TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'draft',
      week_start   TEXT,
      created_at   TEXT NOT NULL,
      request_json TEXT NOT NULL,
      result_json  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS drafts_company ON schedule_drafts (company_id, id);

    -- Short-term conversation context. Keyed by (company, user, session) so a
    -- session id reused under another company/identity starts empty.
    CREATE TABLE IF NOT EXISTS conversation_messages (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id   TEXT NOT NULL,
      user_id      TEXT NOT NULL,
      session_id   TEXT NOT NULL,
      message_json TEXT NOT NULL,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conv_key ON conversation_messages (company_id, user_id, session_id, id);

    -- Idempotency for inbound messages (e.g. Photon redelivering the same iMessage).
    CREATE TABLE IF NOT EXISTS processed_messages (
      company_id  TEXT NOT NULL,
      user_id     TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (company_id, user_id, session_id, message_id)
    );

    -- Text-message channel (iMessage): which phone number belongs to which person.
    -- A phone maps to exactly ONE person, so the sender's number decides the company.
    CREATE TABLE IF NOT EXISTS phone_contacts (
      phone       TEXT PRIMARY KEY,
      company_id  TEXT NOT NULL,
      employee_id TEXT,
      user_id     TEXT
    );

    -- Messages one person asked the assistant to relay to another, held until the recipient next texts.
    CREATE TABLE IF NOT EXISTS pending_relays (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id      TEXT NOT NULL,
      to_employee_id  TEXT NOT NULL,
      from_name       TEXT NOT NULL,
      text            TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      delivered_at    TEXT
    );
    CREATE INDEX IF NOT EXISTS pending_relays_recipient ON pending_relays (company_id, to_employee_id, delivered_at);

    -- Questions between people and their answers (channels/requests.ts).
    CREATE TABLE IF NOT EXISTS person_requests (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id       TEXT NOT NULL,
      from_employee_id TEXT NOT NULL,
      from_name        TEXT NOT NULL,
      to_employee_id   TEXT NOT NULL,
      to_name          TEXT NOT NULL,
      kind             TEXT NOT NULL CHECK (kind IN ('question', 'time_off')),
      text             TEXT NOT NULL,
      dates            TEXT NOT NULL DEFAULT '[]',
      created_at       TEXT NOT NULL,
      seen_at          TEXT,
      answered_at      TEXT,
      decision         TEXT CHECK (decision IN ('yes', 'no', 'other')),
      answer           TEXT
    );
    CREATE INDEX IF NOT EXISTS person_requests_people ON person_requests (company_id, to_employee_id, from_employee_id);
    CREATE INDEX IF NOT EXISTS person_requests_from ON person_requests (company_id, from_employee_id, answered_at);
    CREATE INDEX IF NOT EXISTS person_requests_to ON person_requests (company_id, to_employee_id, answered_at);

    -- Messages the assistant sends on its own at a set time (channels/outbox.ts).
    CREATE TABLE IF NOT EXISTS outbox (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id             TEXT NOT NULL,
      to_employee_id         TEXT,
      to_conversation_id     TEXT,
      to_name                TEXT NOT NULL,
      text                   TEXT NOT NULL,
      send_at                TEXT NOT NULL,
      status                 TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'sending', 'sent', 'failed', 'uncertain', 'cancelled')),
      attempts               INTEGER NOT NULL DEFAULT 0,
      claimed_at             TEXT,
      retry_at               TEXT,
      settled_at             TEXT,
      created_by_user_id     TEXT NOT NULL,
      created_by_employee_id TEXT,
      created_by_name        TEXT NOT NULL,
      source_key             TEXT NOT NULL,
      created_at             TEXT NOT NULL,
      UNIQUE (company_id, source_key)
    );
    CREATE INDEX IF NOT EXISTS outbox_due ON outbox (status, send_at);

    -- Only the immediately following turn in a sender's own DM can edit "that reminder".
    CREATE TABLE IF NOT EXISTS reminder_focus (
      company_id TEXT NOT NULL, channel TEXT NOT NULL, conversation_id TEXT NOT NULL,
      user_id TEXT NOT NULL, reminder_id INTEGER NOT NULL, expires_at TEXT NOT NULL,
      PRIMARY KEY (company_id, channel, conversation_id, user_id)
    );

    -- Days off a manager approved. Merged into the roster, so every schedule run respects them.
    CREATE TABLE IF NOT EXISTS approved_time_off (
      company_id  TEXT NOT NULL,
      employee_id TEXT NOT NULL,
      date        TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (company_id, employee_id, date)
    );

    -- What was answered to each inbound text, so a redelivered text never acts twice.
    CREATE TABLE IF NOT EXISTS channel_outcomes (
      company_id   TEXT NOT NULL,
      message_key  TEXT NOT NULL,
      request_hash TEXT,
      outcome_json TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      PRIMARY KEY (company_id, message_key)
    );
    CREATE INDEX IF NOT EXISTS channel_outcomes_created ON channel_outcomes (created_at);

    -- Short-lived ownership is separate from the durable duplicate marker. A missing
    -- result alone cannot tell a competing listener whether the owner is still working.
    CREATE TABLE IF NOT EXISTS channel_active_turns (
      company_id   TEXT NOT NULL,
      scope_key    TEXT NOT NULL,
      message_key  TEXT NOT NULL,
      worker_id    TEXT NOT NULL,
      owner_pid    INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      PRIMARY KEY (company_id, scope_key),
      UNIQUE (company_id, message_key)
    );

    CREATE TABLE IF NOT EXISTS channel_groups (
      channel         TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      company_id      TEXT NOT NULL,
      PRIMARY KEY (channel, conversation_id)
    );
    CREATE TABLE IF NOT EXISTS group_tickets (
      company_id      TEXT NOT NULL,
      channel         TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      ticket_id       INTEGER NOT NULL,
      PRIMARY KEY (company_id, channel, conversation_id, ticket_id)
    );

    -- Long-term memory (see docs/memory.md). Layer 1: the raw transcript of every text
    -- conversation (iMessage DMs, group chats, playground chat), assistant replies included.
    CREATE TABLE IF NOT EXISTS channel_messages (
      seq             INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id      TEXT NOT NULL,
      channel         TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      chat_type       TEXT NOT NULL CHECK (chat_type IN ('dm', 'group')),
      message_id      TEXT NOT NULL,
      sender_kind     TEXT NOT NULL CHECK (sender_kind IN ('person', 'assistant')),
      sender_user_id  TEXT,
      sender_role     TEXT,
      employee_id     TEXT,
      sender_name     TEXT NOT NULL,
      text            TEXT NOT NULL,
      sent_at         TEXT NOT NULL,
      audience        TEXT NOT NULL,
      UNIQUE (company_id, channel, conversation_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS channel_messages_conv ON channel_messages (company_id, conversation_id, seq);

    -- Layer 2: consolidated memory records (dated facts with aliases and links).
    CREATE TABLE IF NOT EXISTS memory_records (
      company_id  TEXT NOT NULL,
      id          TEXT NOT NULL,
      record_json TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (company_id, id)
    );

    -- Layer 3: one digest per conversation per day (compaction of older messages).
    CREATE TABLE IF NOT EXISTS memory_digests (
      company_id      TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      date            TEXT NOT NULL,
      audience        TEXT NOT NULL,
      summary         TEXT NOT NULL,
      message_count   INTEGER NOT NULL,
      updated_at      TEXT NOT NULL,
      PRIMARY KEY (company_id, conversation_id, date)
    );

    -- How far the background consolidation has read each conversation.
    CREATE TABLE IF NOT EXISTS memory_cursors (
      company_id      TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      last_seq        INTEGER NOT NULL,
      PRIMARY KEY (company_id, conversation_id)
    );
  `);

  // Databases created by an early build of long-term memory lack the sender role.
  if (!columns(db, "channel_messages").has("sender_role")) db.exec("ALTER TABLE channel_messages ADD COLUMN sender_role TEXT");
  migrateStaffTexts(db);
  migrateBookings(db);
  migrateTranscriptSearch(db);
  if (!columns(db, "channel_outcomes").has("request_hash")) db.exec("ALTER TABLE channel_outcomes ADD COLUMN request_hash TEXT");

  const relayColumns = columns(db, "pending_relays");
  if (!relayColumns.has("kind")) db.exec("ALTER TABLE pending_relays ADD COLUMN kind TEXT NOT NULL DEFAULT 'said'");
  if (!relayColumns.has("request_id")) db.exec("ALTER TABLE pending_relays ADD COLUMN request_id INTEGER");

  // The original outbox was WhatsApp-only and contained just reminders. Keep old IDs usable
  // by the listener. New sends also have a UUID that survives retries and cannot collide on reset.
  const outbox = columns(db, "outbox");
  if (!outbox.has("channel")) db.exec("ALTER TABLE outbox ADD COLUMN channel TEXT NOT NULL DEFAULT 'whatsapp'");
  if (!outbox.has("kind")) db.exec("ALTER TABLE outbox ADD COLUMN kind TEXT NOT NULL DEFAULT 'reminder'");
  if (!outbox.has("delivery_id")) db.exec("ALTER TABLE outbox ADD COLUMN delivery_id TEXT");
  if (!outbox.has("request_id")) db.exec("ALTER TABLE outbox ADD COLUMN request_id INTEGER");
  if (!outbox.has("recurrence")) db.exec("ALTER TABLE outbox ADD COLUMN recurrence TEXT");
  if (!outbox.has("series_id")) db.exec("ALTER TABLE outbox ADD COLUMN series_id INTEGER");
  // Manager reviews previously carried the booking number only in their generated text.
  const reviewPrefix = "Booking request #";
  for (const [table, cols] of [["pending_relays", relayColumns], ["outbox", outbox]] as const) {
    if (cols.has("booking_review_id")) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN booking_review_id INTEGER`);
    db.prepare(`UPDATE ${table} SET booking_review_id = CAST(SUBSTR(text, ?) AS INTEGER)
      WHERE kind = 'manager_review' AND text GLOB ?`)
      .run(reviewPrefix.length + 1, reviewPrefix + "[1-9]* needs review. Text *");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS outbox_delivery ON outbox(delivery_id) WHERE delivery_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS outbox_by_channel ON outbox(channel, status, send_at);
    CREATE INDEX IF NOT EXISTS outbox_recipient ON outbox(company_id, channel, to_employee_id, status, send_at);
    CREATE UNIQUE INDEX IF NOT EXISTS outbox_one_active_repeat ON outbox(company_id, series_id)
      WHERE series_id IS NOT NULL AND status IN ('scheduled', 'sending');
  `);
  migrateTaskAlerts(db);

  // "Can Maya take #3 instead of me?": a yes moves that task.
  const requestColumns = columns(db, "person_requests");
  if (!requestColumns.has("task_id")) db.exec("ALTER TABLE person_requests ADD COLUMN task_id INTEGER");
  if (!requestColumns.has("task_to")) db.exec("ALTER TABLE person_requests ADD COLUMN task_to TEXT");

  const draftColumns = columns(db, "schedule_drafts");
  if (!draftColumns.has("idempotency_key")) db.exec("ALTER TABLE schedule_drafts ADD COLUMN idempotency_key TEXT");
  if (!draftColumns.has("request_hash")) db.exec("ALTER TABLE schedule_drafts ADD COLUMN request_hash TEXT");
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS drafts_idempotency ON schedule_drafts (company_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `);
}
