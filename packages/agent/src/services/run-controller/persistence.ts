import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { NodeSessionDatabase } from "../session/database";
import type { RunReceiptEnvelope, TaskRunEvent } from "./types";

// Older writers leave the two projection columns null. Use the original
// JSON in that case, without rewriting existing payloads during upgrade.
// SQLite's JSON parser has a lower nesting limit than JS. Leave unusual
// legacy payloads in the candidate set for parsing and filtering in JS.
const ACTIVITY_PREDICATE = `COALESCE(is_activity, CASE WHEN json_valid(payload)
    THEN json_extract(payload, '$.type') = 'agent.run' ELSE 1 END)`;

interface PersistedJournal {
  lastId: number;
  events: TaskRunEvent[];
}

interface PersistedRuns {
  receipts: RunReceiptEnvelope[];
  // Null marks a sealed journal. Only interrupted runs need recovery.
  journals: Map<string, PersistedJournal | null>;
}

export interface JournalChange {
  lastId: number;
  appended: Array<{ event: TaskRunEvent; payload: string }>;
  trimmed: number;
  replace?: boolean;
}

interface PersistenceChanges {
  receipts: ReadonlyMap<string, RunReceiptEnvelope | null>;
  journals: ReadonlyMap<string, JournalChange | null>;
}

/** Client-owned run history shares the existing session database. */
export class RunJournalPersistence {
  private readonly db: NodeSessionDatabase;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new NodeSessionDatabase(join(dataDir, "state.db"), {
      timeout: 5_000,
    });
  }

  initialize(
    restore: (persisted: PersistedRuns | null) => PersistenceChanges,
  ): void {
    this.transaction(() => {
      // The tables and the legacy import commit together. Existing empty
      // tables must never cause a second import from a stale legacy file.
      const migrated = this.db
        .query(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'run_receipts'",
        )
        .get();
      if (!migrated) {
        this.installTables();
      } else if (
        !this.db
          .query(
            "SELECT 1 FROM pragma_table_info('task_run_events') WHERE name = 'event_id'",
          )
          .get()
      ) {
        this.db.exec(`
          ALTER TABLE task_run_events ADD COLUMN event_id INTEGER;
          ALTER TABLE task_run_events ADD COLUMN is_activity INTEGER;
        `);
      }
      // No extra keys for token deltas. SQLite backfills both partial
      // indexes once on pre-index profiles in this same transaction.
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS task_run_terminals
        ON task_run_events (run_id) WHERE terminal = 1;
        CREATE INDEX IF NOT EXISTS task_run_activity
        ON task_run_events (run_id) WHERE ${ACTIVITY_PREDICATE};
      `);
      this.apply(restore(migrated ? this.read() : null));
    });
  }

  write(changes: PersistenceChanges): void {
    this.transaction(() => this.apply(changes));
  }

  close(): void {
    this.db.close();
  }

  readTerminal(runId: string): TaskRunEvent {
    const row = this.db
      .query(`
      SELECT payload FROM task_run_events
      WHERE run_id = ? AND terminal = 1 ORDER BY sequence LIMIT 1
    `)
      .get(runId) as { payload: string } | undefined;
    if (!row) throw new Error("Missing persisted run terminal.");
    const event = JSON.parse(row.payload) as TaskRunEvent;
    if (!event.terminal) throw new Error("Invalid persisted run terminal.");
    return event;
  }

  readEvents(runId: string, after = 0): TaskRunEvent[] {
    const rows =
      after > 0
        ? this.db
            .query(`
          SELECT payload FROM task_run_events WHERE run_id = ?
          AND CASE
            WHEN event_id IS NOT NULL THEN event_id > ?
            WHEN json_valid(payload) THEN json_extract(payload, '$.id') > ?
            ELSE 1 END
          ORDER BY sequence
        `)
            .all(runId, after, after)
        : this.db
            .query(
              "SELECT payload FROM task_run_events WHERE run_id = ? ORDER BY sequence",
            )
            .all(runId);
    return (rows as Array<{ payload: string }>).map(
      ({ payload }) => JSON.parse(payload) as TaskRunEvent,
    );
  }

  *recentActivity(runId: string): IterableIterator<TaskRunEvent> {
    const rows = this.db.iterate(
      `
      SELECT payload FROM task_run_events WHERE run_id = ? AND ${ACTIVITY_PREDICATE}
      ORDER BY sequence DESC
    `,
      runId,
    );
    for (const row of rows) {
      const event = JSON.parse(row.payload as string) as TaskRunEvent;
      if (event.type === "agent.run") yield event;
    }
  }

  private installTables(): void {
    this.db.exec(`
      CREATE TABLE run_receipts (
        sequence INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL
      );
      CREATE TABLE task_run_journals (
        run_id TEXT PRIMARY KEY,
        last_event_id INTEGER NOT NULL
      );
      CREATE TABLE task_run_events (
        sequence INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL,
        terminal INTEGER NOT NULL,
        payload TEXT NOT NULL,
        event_id INTEGER,
        is_activity INTEGER,
        FOREIGN KEY(run_id) REFERENCES task_run_journals(run_id) ON DELETE CASCADE
      );
      -- sequence aliases rowid, the implicit last column of each SQLite index.
      CREATE INDEX task_run_events_order ON task_run_events (run_id);
    `);
  }

  private read(): PersistedRuns {
    const receipts = this.db
      .query("SELECT payload FROM run_receipts ORDER BY sequence")
      .all() as Array<{ payload: string }>;
    const rows = this.db
      .query(`
      SELECT j.run_id, j.last_event_id, EXISTS (
        SELECT 1 FROM task_run_events e WHERE e.run_id = j.run_id AND e.terminal = 1
      ) AS sealed FROM task_run_journals j
    `)
      .all() as Array<{
      run_id: string;
      last_event_id: number;
      sealed: number;
    }>;
    const journals = new Map<string, PersistedJournal | null>();
    for (const row of rows) {
      journals.set(
        row.run_id,
        row.sealed
          ? null
          : {
              lastId: row.last_event_id,
              events: this.readEvents(row.run_id),
            },
      );
    }
    return {
      receipts: receipts.map(
        ({ payload }) => JSON.parse(payload) as RunReceiptEnvelope,
      ),
      journals,
    };
  }

  private apply({ receipts, journals }: PersistenceChanges): void {
    if (receipts.size) {
      const upsert = this.db.query(`
        INSERT INTO run_receipts (run_id, payload) VALUES (?, ?)
        ON CONFLICT(run_id) DO UPDATE SET payload = excluded.payload
      `);
      const remove = this.db.query("DELETE FROM run_receipts WHERE run_id = ?");
      for (const [runId, receipt] of receipts) {
        if (receipt) upsert.run(runId, JSON.stringify(receipt));
        else remove.run(runId);
      }
    }
    if (journals.size) {
      const upsert = this.db.query(`
        INSERT INTO task_run_journals (run_id, last_event_id) VALUES (?, ?)
        ON CONFLICT(run_id) DO UPDATE SET last_event_id = excluded.last_event_id
      `);
      const append = this.db.query(
        "INSERT INTO task_run_events (run_id, terminal, payload, event_id, is_activity) VALUES (?, ?, ?, ?, ?)",
      );
      const trim = this.db.query(`
        DELETE FROM task_run_events WHERE sequence IN (
          SELECT sequence FROM task_run_events
          WHERE run_id = ? AND terminal = 0 ORDER BY sequence LIMIT ?
        )
      `);
      const remove = this.db.query(
        "DELETE FROM task_run_journals WHERE run_id = ?",
      );
      for (const [runId, journal] of journals) {
        if (!journal) {
          remove.run(runId);
          continue;
        }
        if (journal.replace) remove.run(runId);
        upsert.run(runId, journal.lastId);
        if (journal.trimmed) trim.run(runId, journal.trimmed);
        for (const { event, payload } of journal.appended) {
          append.run(
            runId,
            Number(event.terminal),
            payload,
            event.id,
            Number(event.type === "agent.run"),
          );
        }
      }
    }
  }

  private transaction(write: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
