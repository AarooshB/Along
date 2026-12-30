import type { DB } from "../local/db";

/**
 * Run inside the schema migration transaction. FTS5 indexes words, while the original row remains
 * the only source of text, identity and permissions. Triggers also cover imports and old app versions.
 */
export function migrateTranscriptSearch(db: DB): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS channel_messages_date ON channel_messages (company_id, conversation_id, sent_at);
    CREATE INDEX IF NOT EXISTS channel_messages_scope ON channel_messages (company_id, conversation_id, audience, channel, chat_type);
  `);
  const available = db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'").get();
  if (!available) {
    // A custom SQLite build can still read and write the transcript. Rebuild on the next FTS5 launch.
    db.exec(`DROP TRIGGER IF EXISTS message_search_insert;
             DROP TRIGGER IF EXISTS message_search_delete;
             DROP TRIGGER IF EXISTS message_search_update;`);
    return;
  }
  if (hasTranscriptSearch(db)) return;
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(
      text, sender_name, content='channel_messages', content_rowid='seq', tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS message_search_insert AFTER INSERT ON channel_messages BEGIN
      INSERT INTO message_search(rowid, text, sender_name) VALUES (new.seq, new.text, new.sender_name);
    END;
    CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON channel_messages BEGIN
      INSERT INTO message_search(message_search, rowid, text, sender_name) VALUES ('delete', old.seq, old.text, old.sender_name);
    END;
    CREATE TRIGGER IF NOT EXISTS message_search_update AFTER UPDATE OF text, sender_name, seq ON channel_messages BEGIN
      INSERT INTO message_search(message_search, rowid, text, sender_name) VALUES ('delete', old.seq, old.text, old.sender_name);
      INSERT INTO message_search(rowid, text, sender_name) VALUES (new.seq, new.text, new.sender_name);
    END;
    INSERT INTO message_search(message_search) VALUES ('rebuild');
  `);
}

export function hasTranscriptSearch(db: DB): boolean {
  // A partial restore can retain the insert trigger while losing the index or edit/delete
  // triggers. A healthy index needs all four objects. Otherwise the next migration rebuilds it.
  return !!db.prepare(`
    SELECT COUNT(*) FROM sqlite_schema
    WHERE (type = 'table' AND name = 'message_search') OR
          (type = 'trigger' AND tbl_name = 'channel_messages' AND
           name IN ('message_search_insert', 'message_search_update', 'message_search_delete'))
    HAVING COUNT(*) = 4
  `).get();
}
