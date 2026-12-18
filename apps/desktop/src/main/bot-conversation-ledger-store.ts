import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from "node:sqlite";
import { readRegularFileSync } from "@doolittle/storage";
import type {
  BoundConversation,
  BoundProject,
  BoundResource,
  BoundRun,
} from "./bot-conversation-ledger";

export interface LegacyConversationLedgerSnapshot {
  conversations: BoundConversation[];
  runs: BoundRun[];
  projects: BoundProject[];
  resources: BoundResource[];
}

type SqlRow = Record<string, unknown>;

const FORMAT_VERSION = "1";
const BUSY_TIMEOUT_MS = 5_000;

const TABLE_COLUMNS = {
  metadata: ["key", "value"],
  conversations: [
    "session_id",
    "bot_id",
    "project_id",
    "workspace_path",
    "project_context",
    "created_at",
    "updated_at",
  ],
  runs: ["run_id", "session_id", "bot_id", "project_id", "created_at"],
  projects: ["project_id", "bot_id", "created_at"],
  resources: ["resource_id", "project_id", "bot_id", "created_at"],
} as const;

const CREATE_SCHEMA = `
CREATE TABLE metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE conversations (
  session_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  project_id TEXT,
  workspace_path TEXT,
  project_context TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  project_id TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE resources (
  resource_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
`;

// The remaining point lookups use the primary keys. Maintaining secondary
// indexes on every historical run adds write cost without serving a reader.
const INVENTORY_INDEX = `CREATE INDEX IF NOT EXISTS idx_conversations_bot_updated
  ON conversations(bot_id, updated_at DESC, session_id)`;

function unsafe(message: string): Error {
  return new Error(`Unsafe conversation ownership database: ${message}`);
}

function assertOwnedByThisUser(stat: { uid?: number }, label: string): void {
  if (
    process.platform !== "win32" &&
    process.getuid &&
    stat.uid !== undefined &&
    stat.uid !== process.getuid()
  ) {
    throw unsafe(`${label} is owned by another user`);
  }
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw unsafe("state directory is not a real directory");
  assertOwnedByThisUser(info, "state directory");
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    chmodSync(path, 0o700);
}

function assertSafeSidecar(path: string): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
    throw unsafe("SQLite sidecar is not a private regular file");
  assertOwnedByThisUser(info, "SQLite sidecar");
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    chmodSync(path, 0o600);
}

function preparePrivateDatabaseFile(path: string, existing: boolean) {
  secureOpenSidecars(path);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!file || file.size === 0))
    throw unsafe("database is missing or empty; repair is required");
  if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1))
    throw unsafe("database is not a private regular file");
  const flags =
    constants.O_RDWR |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    (file ? 0 : constants.O_CREAT | constants.O_EXCL);
  const fd = openSync(path, flags, 0o600);
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (file && (file.dev !== info.dev || file.ino !== info.ino)) ||
      (!constants.O_NOFOLLOW && lstatSync(path).isSymbolicLink())
    ) {
      throw unsafe("database is not a private regular file");
    }
    assertOwnedByThisUser(info, "database");
    if (process.platform !== "win32" && info.mode & 0o077)
      fchmodSync(fd, 0o600);
    return { dev: info.dev, ino: info.ino };
  } finally {
    closeSync(fd);
  }
}

function secureOpenSidecars(path: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"])
    assertSafeSidecar(`${path}${suffix}`);
}

function nullableString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function decodeConversation(row: SqlRow): BoundConversation {
  const context = nullableString(row.project_context);
  return {
    sessionId: String(row.session_id),
    botId: String(row.bot_id),
    ...(row.project_id === null || row.project_id === undefined
      ? {}
      : { projectId: String(row.project_id) }),
    ...(row.workspace_path === null || row.workspace_path === undefined
      ? {}
      : { workspacePath: String(row.workspace_path) }),
    ...(context === undefined
      ? {}
      : {
          projectContext: JSON.parse(context) as NonNullable<
            BoundConversation["projectContext"]
          >,
        }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function decodeRun(row: SqlRow): BoundRun {
  return {
    runId: String(row.run_id),
    sessionId: String(row.session_id),
    botId: String(row.bot_id),
    ...(row.project_id === null || row.project_id === undefined
      ? {}
      : { projectId: String(row.project_id) }),
    createdAt: String(row.created_at),
  };
}

function decodeProject(row: SqlRow): BoundProject {
  return {
    projectId: String(row.project_id),
    botId: String(row.bot_id),
    createdAt: String(row.created_at),
  };
}

function decodeResource(row: SqlRow): BoundResource {
  return {
    resourceId: String(row.resource_id),
    projectId: String(row.project_id),
    botId: String(row.bot_id),
    createdAt: String(row.created_at),
  };
}

function conversationValues(record: BoundConversation): SQLInputValue[] {
  return [
    record.sessionId,
    record.botId,
    record.projectId ?? null,
    record.workspacePath ?? null,
    record.projectContext ? JSON.stringify(record.projectContext) : null,
    record.createdAt,
    record.updatedAt,
  ];
}

/** Private SQLite authority for durable ownership; all writes are row-scoped transactions. */
export class ConversationLedgerStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly file: { dev: number; ino: number };

  constructor(
    readonly path: string,
    loadLegacySnapshot: () => LegacyConversationLedgerSnapshot | null,
  ) {
    ensurePrivateDirectory(dirname(path));
    // Pin the authority outside SQLite. Once the migration succeeds, losing
    // or swapping the database must never reactivate stale JSON ownership.
    const marker = `${path}.identity`;
    assertSafeSidecar(marker);
    const identity = lstatSync(marker, { throwIfNoEntry: false })
      ? readRegularFileSync(marker, 64, { singleLink: true }).toString("utf8")
      : undefined;
    this.file = preparePrivateDatabaseFile(path, identity !== undefined);
    const db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    this.db = db;
    try {
      db.exec("PRAGMA trusted_schema = OFF");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = FULL");
      secureOpenSidecars(path);
      if (identity === undefined) {
        if (!this.isSchemaEmpty()) throw unsafe("missing database identity");
        this.initialize(loadLegacySnapshot(), marker);
      } else {
        this.validateSchema(identity);
      }
      db.exec(INVENTORY_INDEX);
    } catch (error) {
      try {
        db.close();
      } catch {
        // Preserve the recovery failure that closed the ledger.
      }
      throw error;
    }
  }

  private isSchemaEmpty(): boolean {
    return (
      this.db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1",
        )
        .all().length === 0
    );
  }

  private initialize(
    snapshot: LegacyConversationLedgerSnapshot | null,
    marker: string,
  ): void {
    this.transaction(() => {
      this.db.exec(CREATE_SCHEMA);
      this.db
        .prepare("INSERT INTO metadata(key, value) VALUES (?, ?)")
        .run("format_version", FORMAT_VERSION);
      const identity = randomUUID();
      this.db
        .prepare("INSERT INTO metadata(key, value) VALUES ('identity', ?)")
        .run(identity);
      if (snapshot) this.importSnapshot(snapshot);
      // Publish before COMMIT so an interrupted write cannot leave a writable
      // authority that can later be silently replaced by a legacy import.
      writeFileSync(marker, identity, { flag: "wx", mode: 0o600, flush: true });
    });
  }

  private importSnapshot(snapshot: LegacyConversationLedgerSnapshot) {
    for (const record of snapshot.conversations)
      this.insertConversation(record);
    for (const record of snapshot.runs) this.insertRun(record);
    for (const record of snapshot.projects) this.insertProject(record);
    for (const record of snapshot.resources) this.insertResource(record);
  }

  private validateSchema(identity: string): void {
    if (
      identity.length !== 36 ||
      this.db.prepare("SELECT value FROM metadata WHERE key = 'identity'").get()
        ?.value !== identity
    )
      throw unsafe("database identity mismatch; repair is required");

    const format = this.db
      .prepare("SELECT value FROM metadata WHERE key = 'format_version'")
      .get();
    if (!format || String(format.value) !== FORMAT_VERSION)
      throw new Error("Conversation ownership database format is unsupported.");
    for (const [table, expected] of Object.entries(TABLE_COLUMNS)) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (
        columns.length !== expected.length ||
        columns.some(
          (col, index) =>
            col.name !== expected[index] ||
            col.type !== "TEXT" ||
            col.pk !== Number(index === 0),
        )
      ) {
        throw new Error(
          `Conversation ownership database schema is invalid for ${table}.`,
        );
      }
    }
  }

  close(): void {
    this.statements.clear();
    if (this.db.isOpen) this.db.close();
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  transaction<T>(operation: () => T): T {
    const info = lstatSync(this.path);
    if (
      info.dev !== this.file.dev ||
      info.ino !== this.file.ino ||
      info.nlink !== 1
    )
      throw unsafe("database replaced while open; repair is required");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back after the original failure.
      }
      throw error;
    }
  }

  getConversation(sessionId: string): BoundConversation | null {
    const row = this.statement(
      `SELECT session_id, bot_id, project_id, workspace_path, project_context,
                created_at, updated_at
         FROM conversations WHERE session_id = ?`,
    ).get(sessionId);
    return row ? decodeConversation(row) : null;
  }

  listConversations(botId: string): BoundConversation[] {
    return this.statement(
      `SELECT session_id, bot_id, project_id, workspace_path, project_context,
                created_at, updated_at
         FROM conversations WHERE bot_id = ?
         ORDER BY updated_at DESC, session_id ASC`,
    )
      .all(botId)
      .map((row) => decodeConversation(row));
  }

  insertConversation(record: BoundConversation): void {
    this.statement(
      `INSERT INTO conversations(
          session_id, bot_id, project_id, workspace_path, project_context,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(...conversationValues(record));
  }

  bindWorkspace(sessionId: string, workspacePath: string): void {
    const result = this.statement(
      "UPDATE conversations SET workspace_path = ? WHERE session_id = ? AND workspace_path IS NULL",
    ).run(workspacePath, sessionId);
    if (result.changes !== 1)
      throw new Error("Conversation workspace cannot be reassigned.");
  }

  touchConversation(sessionId: string, time: string): void {
    const result = this.statement(
      "UPDATE conversations SET updated_at = ? WHERE session_id = ?",
    ).run(time, sessionId);
    if (result.changes !== 1)
      throw new Error("Conversation ownership record is missing.");
  }

  getRun(runId: string): BoundRun | null {
    const row = this.statement(
      `SELECT run_id, session_id, bot_id, project_id, created_at
         FROM runs WHERE run_id = ?`,
    ).get(runId);
    return row ? decodeRun(row) : null;
  }

  insertRun(record: BoundRun): void {
    this.statement(
      `INSERT INTO runs(run_id, session_id, bot_id, project_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
    ).run(
      record.runId,
      record.sessionId,
      record.botId,
      record.projectId ?? null,
      record.createdAt,
    );
  }

  getProject(projectId: string): BoundProject | null {
    const row = this.statement(
      `SELECT project_id, bot_id, created_at
         FROM projects WHERE project_id = ?`,
    ).get(projectId);
    return row ? decodeProject(row) : null;
  }

  insertProject(record: BoundProject): void {
    this.statement(
      "INSERT INTO projects(project_id, bot_id, created_at) VALUES (?, ?, ?)",
    ).run(record.projectId, record.botId, record.createdAt);
  }

  getResource(resourceId: string): BoundResource | null {
    const row = this.statement(
      `SELECT resource_id, project_id, bot_id, created_at
         FROM resources WHERE resource_id = ?`,
    ).get(resourceId);
    return row ? decodeResource(row) : null;
  }

  insertResource(record: BoundResource): void {
    this.statement(
      `INSERT INTO resources(resource_id, project_id, bot_id, created_at)
         VALUES (?, ?, ?, ?)`,
    ).run(record.resourceId, record.projectId, record.botId, record.createdAt);
  }
}
