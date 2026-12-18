import type { SessionDatabase } from "../database";

const transcriptSearchColumns = `
  session_id,
  room_id,
  entity_id,
  role,
  text,
  created_at
`;

/** Keep the FTS index in lockstep with messages inside each writer's transaction. */
export function installTranscriptSearchTriggers(db: SessionDatabase): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS index_messages_fts_on_insert
      AFTER INSERT ON messages
      BEGIN
        INSERT INTO messages_fts (
          rowid, session_id, room_id, entity_id, role, text, created_at
        ) VALUES (
          NEW.rowid, NEW.session_id, NEW.room_id, NEW.entity_id,
          NEW.role, NEW.text, NEW.created_at
        );
      END;

    CREATE TRIGGER IF NOT EXISTS index_messages_fts_on_delete
      AFTER DELETE ON messages
      BEGIN
        INSERT INTO messages_fts (
          messages_fts, rowid, session_id, room_id, entity_id, role, text, created_at
        ) VALUES (
          'delete', OLD.rowid, OLD.session_id, OLD.room_id, OLD.entity_id,
          OLD.role, OLD.text, OLD.created_at
        );
      END;

    CREATE TRIGGER IF NOT EXISTS index_messages_fts_on_update
      AFTER UPDATE ON messages
      BEGIN
        INSERT INTO messages_fts (
          messages_fts, rowid, session_id, room_id, entity_id, role, text, created_at
        ) VALUES (
          'delete', OLD.rowid, OLD.session_id, OLD.room_id, OLD.entity_id,
          OLD.role, OLD.text, OLD.created_at
        );
        INSERT INTO messages_fts (
          rowid, session_id, room_id, entity_id, role, text, created_at
        ) VALUES (
          NEW.rowid, NEW.session_id, NEW.room_id, NEW.entity_id,
          NEW.role, NEW.text, NEW.created_at
        );
      END;
  `);
}

export function installTranscriptSearchSchema(db: SessionDatabase): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      ${transcriptSearchColumns},
      content='messages',
      content_rowid='rowid'
    );
  `);
  installTranscriptSearchTriggers(db);
}

export function installMessageIndexes(db: SessionDatabase): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_session_created_at
      ON messages (session_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_messages_session_role_created_at
      ON messages (session_id, role, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_messages_room_created_at
      ON messages (room_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_messages_global_created_at
      ON messages (created_at DESC);
  `);
}

function tableColumns(
  db: SessionDatabase,
  table: string,
): Array<{ name: string; type: string; pk: number }> {
  return db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    type: string;
    pk: number;
  }>;
}

function hasStableMessageRowIds(db: SessionDatabase): boolean {
  return tableColumns(db, "messages").some(
    (column) =>
      column.name === "rowid" &&
      column.pk === 1 &&
      column.type.toUpperCase() === "INTEGER",
  );
}

function hasExternalTranscriptIndex(db: SessionDatabase): boolean {
  const row = db
    .query(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'",
    )
    .get() as { sql?: string } | null;
  return Boolean(
    row?.sql &&
      /content\s*=\s*'messages'/i.test(row.sql) &&
      /content_rowid\s*=\s*'rowid'/i.test(row.sql),
  );
}

function messageIndexDefinitions(db: SessionDatabase): string[] {
  return (
    db
      .query(`
        SELECT sql FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL
        ORDER BY name
      `)
      .all() as Array<{ sql: string }>
  ).map((row) => row.sql);
}

const maintainedMessageTriggers = new Set([
  "index_messages_fts_on_insert",
  "index_messages_fts_on_delete",
  "index_messages_fts_on_update",
  "project_session_activity_on_insert",
  "project_session_activity_on_delete",
  "project_session_activity_on_move",
  "transcript_checkpoint_on_insert",
  "transcript_checkpoint_on_update",
  "transcript_checkpoint_on_delete",
]);

function customMessageTriggerDefinitions(db: SessionDatabase): string[] {
  return (
    db
      .query(`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'trigger' AND tbl_name = 'messages' AND sql IS NOT NULL
        ORDER BY name
      `)
      .all() as Array<{ name: string; sql: string }>
  )
    .filter((row) => !maintainedMessageTriggers.has(row.name))
    .map((row) => row.sql);
}

function dropTranscriptWriteTriggers(db: SessionDatabase): void {
  db.exec(`
    DROP TRIGGER IF EXISTS index_messages_fts_on_insert;
    DROP TRIGGER IF EXISTS index_messages_fts_on_delete;
    DROP TRIGGER IF EXISTS index_messages_fts_on_update;
    DROP TRIGGER IF EXISTS project_session_activity_on_insert;
    DROP TRIGGER IF EXISTS project_session_activity_on_delete;
    DROP TRIGGER IF EXISTS project_session_activity_on_move;
    DROP TRIGGER IF EXISTS transcript_checkpoint_on_insert;
    DROP TRIGGER IF EXISTS transcript_checkpoint_on_update;
    DROP TRIGGER IF EXISTS transcript_checkpoint_on_delete;
  `);
}

function rebuildMessagesWithStableRowIds(db: SessionDatabase): void {
  const columns = tableColumns(db, "messages");
  if (!columns.length) return;
  const attachmentsExpression = columns.some(
    (column) => column.name === "attachments_json",
  )
    ? "attachments_json"
    : "NULL";

  db.exec(`
    CREATE TABLE messages_transcript_migration (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      attachments_json TEXT,
      created_at TEXT NOT NULL
    );

    INSERT INTO messages_transcript_migration (
      rowid, id, session_id, room_id, entity_id, role, text,
      attachments_json, created_at
    )
    SELECT rowid, id, session_id, room_id, entity_id, role, text,
      ${attachmentsExpression}, created_at
    FROM messages
    ORDER BY rowid;

    DROP TABLE messages;
    ALTER TABLE messages_transcript_migration RENAME TO messages;
  `);
}

/**
 * Convert the transcript index to FTS5 external content and give messages an
 * explicit integer rowid alias. VACUUM may renumber implicit rowids, but it
 * preserves INTEGER PRIMARY KEY values, so the FTS/content mapping survives it.
 */
export function migrateTranscriptSearchStorage(db: SessionDatabase): void {
  if (hasStableMessageRowIds(db) && hasExternalTranscriptIndex(db)) {
    installTranscriptSearchTriggers(db);
    return;
  }

  const indexes = messageIndexDefinitions(db);
  const customTriggers = customMessageTriggerDefinitions(db);
  dropTranscriptWriteTriggers(db);
  db.exec("DROP TABLE IF EXISTS messages_fts");
  rebuildMessagesWithStableRowIds(db);
  for (const sql of indexes) db.exec(sql);
  installMessageIndexes(db);
  installTranscriptSearchSchema(db);
  for (const sql of customTriggers) db.exec(sql);
  db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
}
