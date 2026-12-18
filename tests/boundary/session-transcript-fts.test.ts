import { EventEmitter } from "node:events";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NodeSessionDatabase } from "../../packages/agent/src/services/session/database";
import { SessionMessageStore } from "../../packages/agent/src/services/session/messages";
import { searchLegacyMessages } from "../../packages/agent/src/services/session/messages/search";
import { migrateSessionDatabase } from "../../packages/agent/src/services/session/schema";
import { SessionService } from "../../packages/agent/src/services/session/service";
import { getSessionServiceState } from "../../packages/agent/src/services/session/service/state";
import type { StoredMessage } from "../../packages/agent/src/types";

function message(
  id: string,
  text: string,
  sessionId = "session",
  createdAt = `2026-01-01T00:00:${id.padStart(2, "0")}.000Z`,
): StoredMessage {
  return {
    id,
    sessionId,
    roomId: `${sessionId}:room`,
    entityId: "entity",
    role: "user",
    text,
    createdAt,
  };
}

function createLegacyV2Profile(db: NodeSessionDatabase): void {
  db.exec(`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      attachments_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE messages_fts USING fts5(
      session_id, room_id, entity_id, role, text, created_at
    );

    CREATE TABLE session_message_activity (
      session_id TEXT PRIMARY KEY,
      message_count INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE session_metadata (
      session_id TEXT PRIMARY KEY,
      title TEXT,
      continuity_key TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE session_lineage (
      session_id TEXT PRIMARY KEY,
      parent_session_id TEXT NOT NULL,
      forked_from_message_id TEXT NOT NULL,
      root_session_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE message_origins (
      message_id TEXT PRIMARY KEY,
      origin_message_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
    );

    CREATE TABLE run_message_boundaries (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      through_message_id TEXT,
      message_count INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE session_imports (
      session_id TEXT PRIMARY KEY,
      archive_version INTEGER NOT NULL,
      source_application TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      source_root_session_id TEXT,
      imported_at TEXT NOT NULL
    );

    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      instructions TEXT,
      color TEXT,
      icon TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      primary_path TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE session_projects (
      session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX idx_messages_session_created_at
      ON messages (session_id, created_at DESC);
    CREATE INDEX idx_messages_session_role_created_at
      ON messages (session_id, role, created_at DESC);
    CREATE INDEX idx_messages_room_created_at
      ON messages (room_id, created_at DESC);
    CREATE INDEX idx_messages_global_created_at ON messages (created_at DESC);
    CREATE INDEX idx_messages_legacy_profile_custom
      ON messages (entity_id, role);

    PRAGMA user_version = 2;
  `);
}

function insertLegacyMessage(
  db: NodeSessionDatabase,
  row: StoredMessage & { attachmentsJson?: string | null },
): number {
  const inserted = db
    .query(`
      INSERT INTO messages (
        id, session_id, room_id, entity_id, role, text,
        attachments_json, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
    `)
    .run(
      row.id,
      row.sessionId,
      row.roomId,
      row.entityId,
      row.role,
      row.text,
      row.attachmentsJson ?? null,
      row.createdAt,
    );
  const rowid = Number(inserted.lastInsertRowid);
  db.query(`
      INSERT INTO messages_fts (
        rowid, session_id, room_id, entity_id, role, text, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    `).run(
    rowid,
    row.sessionId,
    row.roomId,
    row.entityId,
    row.role,
    row.text,
    row.createdAt,
  );
  return rowid;
}

function transcriptRowIds(db: NodeSessionDatabase): number[] {
  return (
    db.query("SELECT rowid FROM messages ORDER BY rowid").all() as Array<{
      rowid: number;
    }>
  ).map((row) => row.rowid);
}

function populateLegacySearchProfile(db: NodeSessionDatabase): void {
  createLegacyV2Profile(db);
  insertLegacyMessage(db, {
    ...message(
      "1",
      "marigold alpha concise",
      "alpha",
      "2026-01-01T00:00:01.000Z",
    ),
    role: "user",
  });
  insertLegacyMessage(db, {
    ...message(
      "2",
      "marigold marigold alpha detailed rollback evidence",
      "alpha",
      "2026-01-01T00:00:02.000Z",
    ),
    role: "assistant",
    attachmentsJson:
      '[{"id":"a","name":"notes.txt","kind":"document","mimeType":"text/plain","sizeBytes":4,"sha256":"f"}]',
  });
  insertLegacyMessage(db, {
    ...message(
      "3",
      "unrelated obsolete row",
      "beta",
      "2026-01-01T00:00:03.000Z",
    ),
  });
  insertLegacyMessage(db, {
    ...message("4", "marigold beta proof", "beta", "2026-01-01T00:00:04.000Z"),
    role: "assistant",
  });
  // Deleting the newest legacy row leaves a rowid hole. Migration must preserve
  // the remaining explicit integer ids rather than compacting them.
  db.exec("DELETE FROM messages_fts WHERE rowid = 3");
  db.exec("DELETE FROM messages WHERE rowid = 3");
  db.exec(`
    INSERT INTO session_message_activity
      SELECT session_id, COUNT(*), MIN(created_at), MAX(created_at)
      FROM messages GROUP BY session_id;
    INSERT INTO projects (id, name, created_at, updated_at)
      VALUES ('project', 'Project', '2026-01-01', '2026-01-01');
    INSERT INTO session_projects VALUES ('alpha', 'project', '2026-01-01');
    INSERT INTO session_metadata VALUES ('alpha', 'Alpha title', 'alpha:root', '2026-01-01');
    INSERT INTO session_lineage VALUES ('alpha', 'parent', 'origin', 'root', '2026-01-01');
    INSERT INTO message_origins VALUES ('2', 'origin-2', 'source-session', '2026-01-01');
    INSERT INTO run_message_boundaries VALUES ('run', 'alpha', '2', 2, 'complete', '2026-01-01');
    INSERT INTO session_imports VALUES ('beta', 1, 'fixture', 'source-beta', 'root-beta', '2026-01-01');
  `);
}

it("keeps the external transcript index synchronized through writes, edits, deletes, and VACUUM", () => {
  const db = new NodeSessionDatabase(":memory:");
  try {
    migrateSessionDatabase(db);
    const store = new SessionMessageStore(db, new EventEmitter());
    const first = message("1", "writefox initial transcript");
    store.storeMessage(first);
    store.storeMessage(first);

    expect(searchLegacyMessages(db, "writefox", 10)).toHaveLength(1);
    expect(
      db
        .query("SELECT sql FROM sqlite_master WHERE name = 'messages_fts'")
        .get(),
    ).toMatchObject({
      sql: expect.stringContaining("content='messages'"),
    });
    expect(
      db
        .query(
          "SELECT name FROM sqlite_master WHERE name = 'messages_fts_content'",
        )
        .all(),
    ).toEqual([]);
    expect(db.query("PRAGMA table_info(messages)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "rowid", type: "INTEGER", pk: 1 }),
        expect.objectContaining({ name: "id", pk: 0 }),
      ]),
    );

    db.exec(`
      INSERT INTO messages (id, session_id, room_id, entity_id, role, text, created_at)
      VALUES ('2', 'session', 'session:room', 'entity', 'assistant', 'writefox direct insert', '2026-01-01T00:00:02.000Z')
    `);
    expect(searchLegacyMessages(db, "writefox", 10)).toHaveLength(2);

    db.exec("UPDATE messages SET text = 'writefox edited' WHERE id = '1'");
    expect(searchLegacyMessages(db, "initial", 10)).toEqual([]);
    expect(
      searchLegacyMessages(db, "edited", 10).map((row) => row.messageId),
    ).toEqual(["1"]);

    const rowIdsBeforeVacuum = transcriptRowIds(db);
    db.exec("VACUUM");
    expect(transcriptRowIds(db)).toEqual(rowIdsBeforeVacuum);
    expect(db.query("PRAGMA integrity_check").get()).toMatchObject({
      integrity_check: "ok",
    });
    expect(() =>
      db.exec(
        "INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')",
      ),
    ).not.toThrow();

    db.exec("DELETE FROM messages WHERE id = '2'");
    expect(
      searchLegacyMessages(db, "direct", 10).map((row) => row.messageId),
    ).toEqual([]);
    const highest = Math.max(...rowIdsBeforeVacuum);
    db.exec(
      "DELETE FROM messages WHERE rowid = (SELECT MAX(rowid) FROM messages)",
    );
    db.exec(`
      INSERT INTO messages (id, session_id, room_id, entity_id, role, text, created_at)
      VALUES ('3', 'session', 'session:room', 'entity', 'user', 'writefox after vacuum', '2026-01-01T00:00:03.000Z')
    `);
    expect(Math.max(...transcriptRowIds(db))).toBeGreaterThan(highest);
    expect(searchLegacyMessages(db, "vacuum", 10)).toHaveLength(1);
  } finally {
    db.close();
  }
});

it("migrates a version-zero transcript without a legacy FTS table or attachments column", () => {
  const db = new NodeSessionDatabase(":memory:");
  try {
    db.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, room_id TEXT NOT NULL,
        entity_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO messages VALUES
        ('v0', 'legacy', 'room', 'entity', 'user', 'zerofox oldest transcript', '2025-12-01T00:00:00.000Z');
      PRAGMA user_version = 0;
    `);

    migrateSessionDatabase(db);

    expect(db.query("PRAGMA user_version").get()).toMatchObject({
      user_version: 3,
    });
    expect(
      searchLegacyMessages(db, "zerofox", 5).map((row) => row.messageId),
    ).toEqual(["v0"]);
    expect(
      db.query("SELECT attachments_json FROM messages WHERE id = 'v0'").get(),
    ).toMatchObject({ attachments_json: null });
    expect(transcriptRowIds(db)).toEqual([1]);
  } finally {
    db.close();
  }
});

it("migrates a version-two profile transactionally while preserving rows, metadata, indexes, ranking, and order", () => {
  const db = new NodeSessionDatabase(":memory:");
  try {
    populateLegacySearchProfile(db);
    const before = searchLegacyMessages(db, "marigold", 10).map(
      ({ messageId, sessionId, role, text, projectId }) => ({
        messageId,
        sessionId,
        role,
        text,
        projectId,
      }),
    );
    const indexesBefore = (
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    migrateSessionDatabase(db);

    expect(db.query("PRAGMA user_version").get()).toMatchObject({
      user_version: 3,
    });
    expect(transcriptRowIds(db)).toEqual([1, 2, 4]);
    const after = searchLegacyMessages(db, "marigold", 10).map(
      ({ messageId, sessionId, role, text, projectId }) => ({
        messageId,
        sessionId,
        role,
        text,
        projectId,
      }),
    );
    expect(after).toEqual(before);
    expect(after).toHaveLength(3);
    expect(
      searchLegacyMessages(db, "marigold", 10, "project").map(
        (row) => row.sessionId,
      ),
    ).toEqual(expect.arrayContaining(["alpha"]));
    expect(
      searchLegacyMessages(db, "marigold", 10, "project").map(
        (row) => row.sessionId,
      ),
    ).not.toContain("beta");

    expect(
      db.query("SELECT attachments_json FROM messages WHERE id = '2'").get(),
    ).toMatchObject({ attachments_json: expect.stringContaining("notes.txt") });
    expect(db.query("SELECT * FROM session_metadata").all()).toEqual([
      expect.objectContaining({ session_id: "alpha", title: "Alpha title" }),
    ]);
    expect(db.query("SELECT * FROM session_lineage").all()).toHaveLength(1);
    expect(db.query("SELECT * FROM message_origins").all()).toEqual([
      expect.objectContaining({
        message_id: "2",
        origin_message_id: "origin-2",
      }),
    ]);
    expect(db.query("SELECT * FROM session_imports").all()).toHaveLength(1);
    expect(db.query("SELECT * FROM run_message_boundaries").all()).toEqual([
      expect.objectContaining({ run_id: "run", through_message_id: "2" }),
    ]);
    const indexesAfter = (
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    for (const name of indexesBefore) expect(indexesAfter).toContain(name);
    expect(indexesAfter).toEqual(
      expect.arrayContaining([
        "idx_messages_global_created_at",
        "idx_messages_legacy_profile_custom",
        "idx_messages_room_created_at",
        "idx_messages_session_created_at",
        "idx_messages_session_role_created_at",
      ]),
    );
    expect(() =>
      db.exec(
        "INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')",
      ),
    ).not.toThrow();

    db.exec(
      "UPDATE messages SET text = 'marigold migrated edit' WHERE id = '4'",
    );
    expect(
      searchLegacyMessages(db, "migrated", 10).map((row) => row.messageId),
    ).toEqual(["4"]);
    db.exec("DELETE FROM messages WHERE id = '4'");
    expect(searchLegacyMessages(db, "migrated", 10)).toEqual([]);
    expect(
      db
        .query(
          "SELECT message_count FROM session_message_activity WHERE session_id = 'beta'",
        )
        .all(),
    ).toEqual([]);
  } finally {
    db.close();
  }
});

it("rolls back a failed transcript migration without changing the old profile, then accepts a retry", () => {
  const db = new NodeSessionDatabase(":memory:");
  try {
    populateLegacySearchProfile(db);
    db.exec("CREATE TABLE messages_transcript_migration (conflict TEXT)");

    expect(() => migrateSessionDatabase(db)).toThrow();
    expect(db.query("PRAGMA user_version").get()).toMatchObject({
      user_version: 2,
    });
    expect(db.query("PRAGMA foreign_keys").get()).toMatchObject({
      foreign_keys: 1,
    });
    expect(db.query("PRAGMA table_info(messages)").all()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "rowid" })]),
    );
    expect(
      db
        .query("SELECT sql FROM sqlite_master WHERE name = 'messages_fts'")
        .get(),
    ).not.toMatchObject({ sql: expect.stringContaining("content='messages'") });
    expect(searchLegacyMessages(db, "marigold", 10)).toHaveLength(3);
    expect(transcriptRowIds(db)).toEqual([1, 2, 4]);

    db.exec("DROP TABLE messages_transcript_migration");
    migrateSessionDatabase(db);
    expect(db.query("PRAGMA user_version").get()).toMatchObject({
      user_version: 3,
    });
    expect(searchLegacyMessages(db, "marigold", 10)).toHaveLength(3);
  } finally {
    db.close();
  }
});

it("keeps forked, imported, replaced, and deleted transcripts searchable exactly once", () => {
  const directory = mkdtempSync(join(tmpdir(), "doolittle-fts-transfer-"));
  const sessions = new SessionService(directory);
  try {
    const first = message(
      "first",
      "copyotter first source",
      "source",
      "2026-01-01T00:00:01.000Z",
    );
    const second = message(
      "second",
      "copyotter second source",
      "source",
      "2026-01-01T00:00:02.000Z",
    );
    sessions.storeMessage(first);
    sessions.storeMessage(second);

    const fork = sessions.forkSession({
      sourceSessionId: "source",
      throughMessageId: first.id,
    });
    expect(fork.copiedMessageCount).toBe(1);
    const archive = sessions.exportSessionArchive(fork.sessionId);
    const imported = sessions.importSessionArchive({ archive });
    expect(imported.importedMessageCount).toBe(1);

    const copyHits = sessions.search("copyotter", 20);
    expect(copyHits.filter((hit) => hit.sessionId === "source")).toHaveLength(
      2,
    );
    expect(
      copyHits.filter((hit) => hit.sessionId === fork.sessionId),
    ).toHaveLength(1);
    expect(
      copyHits.filter((hit) => hit.sessionId === imported.sessionId),
    ).toHaveLength(1);
    const hitSessions = new Set(copyHits.map((hit) => hit.sessionId));
    expect(hitSessions).toEqual(
      new Set(["source", fork.sessionId, imported.sessionId]),
    );
    expect(
      sessions.messagesBySession(fork.sessionId, 10).map((row) => row.text),
    ).toEqual([first.text]);
    expect(
      sessions
        .messagesBySession(imported.sessionId, 10)
        .map((row) => row.originMessageId),
    ).toEqual([first.id]);

    sessions.replaceSessionMessages(fork.sessionId, [
      message(
        "replacement",
        "copyotter reconciled replacement",
        fork.sessionId,
        "2026-01-01T00:00:03.000Z",
      ),
    ]);
    expect(
      sessions
        .search("reconciled", 20)
        .filter((hit) => hit.sessionId === fork.sessionId),
    ).toHaveLength(1);
    expect(
      sessions
        .search("first", 20)
        .filter((hit) => hit.sessionId === fork.sessionId),
    ).toEqual([]);

    sessions.deleteLatestExchange("source");
    expect(
      sessions.search("second", 20).filter((hit) => hit.sessionId === "source"),
    ).toEqual([]);
    expect(
      sessions.search("first", 20).filter((hit) => hit.sessionId === "source"),
    ).toHaveLength(1);
  } finally {
    getSessionServiceState(sessions).db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reduces duplicate transcript storage after VACUUM, preserves rowids, and serves read-only searches", () => {
  const directory = mkdtempSync(join(tmpdir(), "doolittle-fts-benchmark-"));
  const legacyPath = join(directory, "legacy.db");
  const migratedPath = join(directory, "migrated.db");
  try {
    const seed = new NodeSessionDatabase(legacyPath, { timeout: 5_000 });
    createLegacyV2Profile(seed);
    for (let index = 0; index < 300; index += 1) {
      const text = `benchmark${index} marigold transcript ${"storage vocabulary sentence ".repeat(18)}${index % 19}`;
      insertLegacyMessage(seed, {
        ...message(
          `benchmark-${index}`,
          text,
          `benchmark-${index % 5}`,
          `2026-01-02T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
        ),
        role: index % 2 ? "assistant" : "user",
      });
    }
    seed.close();
    copyFileSync(legacyPath, migratedPath);

    const legacy = new NodeSessionDatabase(legacyPath, { timeout: 5_000 });
    legacy.exec("VACUUM");
    legacy.close();

    const migrated = new NodeSessionDatabase(migratedPath, { timeout: 5_000 });
    migrateSessionDatabase(migrated);
    const beforeVacuum = (
      migrated
        .query("SELECT rowid, id FROM messages ORDER BY rowid")
        .all() as Array<{
        rowid: number;
        id: string;
      }>
    ).map((row) => [row.rowid, row.id]);
    migrated.exec("VACUUM");
    const afterVacuum = (
      migrated
        .query("SELECT rowid, id FROM messages ORDER BY rowid")
        .all() as Array<{
        rowid: number;
        id: string;
      }>
    ).map((row) => [row.rowid, row.id]);
    expect(afterVacuum).toEqual(beforeVacuum);
    expect(searchLegacyMessages(migrated, "benchmark42", 5)).toHaveLength(1);
    expect(() =>
      migrated.exec(
        "INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')",
      ),
    ).not.toThrow();
    migrated.close();

    const legacySize = statSync(legacyPath).size;
    const migratedSize = statSync(migratedPath).size;
    expect(migratedSize).toBeLessThan(legacySize * 0.8);
    console.info(
      `session transcript storage benchmark: legacy=${legacySize}B external=${migratedSize}B ratio=${(migratedSize / legacySize).toFixed(3)}`,
    );

    const readOnly = new NodeSessionDatabase(migratedPath, {
      readOnly: true,
      timeout: 5_000,
    });
    try {
      expect(
        searchLegacyMessages(readOnly, "benchmark42", 5).map((row) => row.text),
      ).toHaveLength(1);
      expect(() =>
        readOnly
          .query(
            "INSERT INTO messages (id, session_id, room_id, entity_id, role, text, created_at) VALUES ('x', 'x', 'x', 'x', 'user', 'x', 'x')",
          )
          .run(),
      ).toThrow(/readonly/i);
    } finally {
      readOnly.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
