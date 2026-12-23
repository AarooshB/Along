import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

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

    -- Staff texts that carry scheduling content (availability, time off, preferences),
    -- kept per company so a manager can build a schedule from them later.
    CREATE TABLE IF NOT EXISTS staff_texts (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id      TEXT NOT NULL,
      channel         TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_id      TEXT NOT NULL,
      employee_id     TEXT NOT NULL,
      speaker         TEXT NOT NULL,
      text            TEXT NOT NULL,
      sent_at         TEXT NOT NULL,
      received_at     TEXT NOT NULL,
      chat_type       TEXT NOT NULL CHECK (chat_type IN ('dm', 'group')),
      UNIQUE (company_id, channel, message_id)
    );
    CREATE INDEX IF NOT EXISTS staff_texts_company ON staff_texts (company_id, sent_at);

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

    -- Personal assistants in group chats (see docs/group-bots.md). Everyone who texts a group
    -- becomes a member, and each member has their own assistant (bot) in that group.
    CREATE TABLE IF NOT EXISTS group_members (
      company_id      TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      user_id         TEXT NOT NULL,
      employee_id     TEXT,
      display_name    TEXT NOT NULL,
      role            TEXT NOT NULL,
      bot_enabled     INTEGER NOT NULL DEFAULT 1,
      joined_at       TEXT NOT NULL,
      PRIMARY KEY (company_id, conversation_id, user_id)
    );

    -- One request to cover a shift, negotiated by the assistants in a group.
    CREATE TABLE IF NOT EXISTS coverage_requests (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id            TEXT NOT NULL,
      conversation_id       TEXT NOT NULL,
      source_message_id     TEXT NOT NULL,
      requester_user_id     TEXT NOT NULL,
      requester_employee_id TEXT NOT NULL,
      draft_id              INTEGER NOT NULL,
      shift_id              TEXT NOT NULL,
      date                  TEXT NOT NULL,
      start                 TEXT NOT NULL,
      end                   TEXT NOT NULL,
      label                 TEXT,
      status                TEXT NOT NULL CHECK (status IN ('asking', 'awaiting_person', 'awaiting_manager',
                              'applied', 'rejected', 'declined_all', 'cancelled', 'expired')),
      candidate_employee_id TEXT,
      candidates_json       TEXT NOT NULL DEFAULT '[]',
      bot_message_count     INTEGER NOT NULL DEFAULT 0,
      version               INTEGER NOT NULL DEFAULT 1,
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL,
      UNIQUE (company_id, conversation_id, source_message_id)
    );
    CREATE INDEX IF NOT EXISTS coverage_conv ON coverage_requests (company_id, conversation_id, status);

    -- What an assistant is waiting on from a person in a group ("Priya, can you cover…? YES or NO").
    -- user_id is NULL for an approval any of the company's managers may give.
    CREATE TABLE IF NOT EXISTS group_prompts (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id      TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      coverage_id     INTEGER,
      user_id         TEXT,
      kind            TEXT NOT NULL CHECK (kind IN ('confirm', 'approve', 'choose_shift', 'choose_prompt')),
      options_json    TEXT NOT NULL DEFAULT '{}',
      status          TEXT NOT NULL CHECK (status IN ('open', 'answered', 'cancelled', 'expired')),
      expires_local   TEXT NOT NULL,
      created_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS group_prompts_open ON group_prompts (company_id, conversation_id, status);

    -- The typed messages the assistants exchanged (protocol log and audit trail).
    CREATE TABLE IF NOT EXISTS bot_messages (
      seq               INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id        TEXT NOT NULL,
      conversation_id   TEXT NOT NULL,
      coverage_id       INTEGER,
      source_message_id TEXT NOT NULL,
      from_bot          TEXT NOT NULL,
      to_bot            TEXT,
      kind              TEXT NOT NULL,
      payload_json      TEXT NOT NULL,
      text              TEXT NOT NULL,
      created_at        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_messages_conv ON bot_messages (company_id, conversation_id, seq);

    -- A group text the assistants answered, so a redelivery returns the same lines.
    CREATE TABLE IF NOT EXISTS group_turns (
      company_id      TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_id      TEXT NOT NULL,
      lines_json      TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      PRIMARY KEY (company_id, conversation_id, message_id)
    );

    -- Approved changes laid over a saved draft (drafts themselves never change).
    CREATE TABLE IF NOT EXISTS schedule_overrides (
      company_id       TEXT NOT NULL,
      coverage_id      INTEGER NOT NULL,
      draft_id         INTEGER NOT NULL,
      shift_id         TEXT NOT NULL,
      from_employee_id TEXT NOT NULL,
      to_employee_id   TEXT NOT NULL,
      created_at       TEXT NOT NULL,
      PRIMARY KEY (company_id, coverage_id)
    );
    CREATE INDEX IF NOT EXISTS schedule_overrides_draft ON schedule_overrides (company_id, draft_id);
  `);

  // Databases created by an early build of long-term memory lack the sender role.
  if (!columns(db, "channel_messages").has("sender_role")) db.exec("ALTER TABLE channel_messages ADD COLUMN sender_role TEXT");

  const draftColumns = columns(db, "schedule_drafts");
  if (!draftColumns.has("idempotency_key")) db.exec("ALTER TABLE schedule_drafts ADD COLUMN idempotency_key TEXT");
  if (!draftColumns.has("request_hash")) db.exec("ALTER TABLE schedule_drafts ADD COLUMN request_hash TEXT");
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS drafts_idempotency ON schedule_drafts (company_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `);
}
