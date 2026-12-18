import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { BotConversationLedger } from "../../apps/desktop/src/main/bot-conversation-ledger";

const roots: string[] = [];
const ledgers: BotConversationLedger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "doolittle-owners-"));
  roots.push(root);
  mkdirSync(join(root, "bots"));
  const path = join(root, "bots", "conversation-owners.sqlite");
  const json = join(root, "bots", "conversation-owners.json");
  function open() {
    const ledger = new BotConversationLedger(root);
    ledgers.push(ledger);
    return ledger;
  }
  function exec(sql: string) {
    const database = new DatabaseSync(path);
    try {
      database.exec(sql);
    } finally {
      database.close();
    }
  }
  return { root, path, json, open, exec };
}

const createdAt = "2026-11-20T00:00:00.000Z";
const ownership = {
  version: 1,
  conversations: [
    {
      sessionId: "chat",
      botId: "lead",
      projectId: "repo",
      createdAt,
      updatedAt: createdAt,
    },
  ],
  runs: [
    {
      runId: "first",
      sessionId: "chat",
      botId: "lead",
      projectId: "repo",
      createdAt,
    },
  ],
  projects: [{ botId: "lead", projectId: "repo", createdAt }],
  resources: [
    { botId: "lead", resourceId: "document", projectId: "repo", createdAt },
  ],
};

it("imports all ownership kinds once and ignores obsolete copies after restart", () => {
  const f = fixture();
  writeFileSync(f.json, JSON.stringify(ownership));
  const ledger = f.open();
  expect(ledger.get("chat")).toEqual(ownership.conversations[0]);
  expect(ledger.getRun("first")).toEqual(ownership.runs[0]);
  expect(ledger.getProject("repo")).toEqual(ownership.projects[0]);
  expect(ledger.getResource("document")).toEqual(ownership.resources[0]);
  const next = ledger.bindRun("lead", "chat", "second");
  ledger.close();
  ledger.close();
  expect(() => ledger.get("chat")).toThrow();
  if (process.platform !== "win32")
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
  writeFileSync(f.json, "invalid legacy bytes");
  expect(f.open().getRun("second")).toEqual(next);
});

it.each(["missing", "truncated", "replaced"] as const)(
  "never reuses old JSON when the migrated database is %s",
  (mode) => {
    const f = fixture();
    writeFileSync(f.json, JSON.stringify(ownership));
    const ledger = f.open();
    ledger.bind("other", "second");
    ledger.close();
    if (mode === "missing") rmSync(f.path);
    if (mode === "truncated") truncateSync(f.path);
    if (mode === "replaced") {
      const other = fixture();
      other.open().close();
      copyFileSync(other.path, f.path);
    }
    expect(f.open).toThrow(/missing|identity|repair/i);
    expect(JSON.parse(readFileSync(f.json, "utf8"))).toEqual(ownership);
  },
);

it("rolls back a failed run insert and retains the provisional owner for a retry", () => {
  const f = fixture();
  const ledger = f.open();
  ledger.bind("lead", "draft", undefined, undefined, undefined, {
    provisional: true,
  });
  ledger.bindLegacyWorkspace("lead", "draft", f.root);
  expect(ledger.list("lead")).toEqual([]);
  f.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
  );
  expect(() => ledger.bindRun("lead", "draft", "first")).toThrow(
    "write failed",
  );
  expect(ledger.isProvisional("draft")).toBe(true);
  const other = f.open();
  expect(other.get("draft")).toBeNull();
  expect(other.getRun("first")).toBeNull();
  f.exec("DROP TRIGGER fail");
  ledger.bindRun("lead", "draft", "first");
  expect(ledger.isProvisional("draft")).toBe(false);
  expect(other.get("draft")?.workspacePath).toBe(f.root);
  expect(other.getRun("first")?.sessionId).toBe("draft");
});

it("does not promote a draft over a different durable workspace grant", () => {
  const f = fixture();
  const first = f.open();
  first.bind("lead", "draft", undefined, f.root, undefined, {
    provisional: true,
  });
  const second = f.open();
  second.bind("lead", "draft", undefined, join(f.root, "other"));
  expect(() => first.bindRun("lead", "draft", "first")).toThrow(
    "different bot or project",
  );
  expect(second.getRun("first")).toBeNull();
});

it("rejects invalid legacy ownership links before accepting a migration", () => {
  const f = fixture();
  writeFileSync(
    f.json,
    JSON.stringify({
      ...ownership,
      runs: [{ ...ownership.runs[0], botId: "other" }],
    }),
  );
  expect(f.open).toThrow("ownership disagree");
  writeFileSync(f.json, JSON.stringify(ownership));
  expect(f.open().getRun("first")?.botId).toBe("lead");
});

it("validates durable owners and relationships before returning them", () => {
  const f = fixture();
  writeFileSync(f.json, JSON.stringify(ownership));
  const ledger = f.open();
  f.exec(
    "UPDATE runs SET bot_id = 'other'; UPDATE resources SET bot_id = 'other';",
  );
  expect(() => ledger.getRun("first")).toThrow("invalid");
  expect(() => ledger.getResource("document")).toThrow("invalid");
  f.exec("UPDATE conversations SET workspace_path = 'relative';");
  expect(() => ledger.get("chat")).toThrow("invalid");
  expect(() => ledger.list("lead")).toThrow("invalid");
});

it.each(["", "-wal", "-journal", "-shm"])(
  "rejects linked database or sidecar %s",
  (suffix) => {
    const f = fixture();
    const outside = join(f.root, "outside");
    writeFileSync(outside, "original");
    symlinkSync(outside, f.path + suffix);
    expect(f.open).toThrow();
    expect(readFileSync(outside, "utf8")).toBe("original");
  },
);

it("rejects a hardlinked database before opening it", () => {
  const f = fixture();
  const outside = join(f.root, "outside");
  writeFileSync(outside, "original");
  linkSync(outside, f.path);
  expect(f.open).toThrow("private regular file");
  expect(readFileSync(outside, "utf8")).toBe("original");
});

it("rejects malformed ownership keys before querying or changing a row", () => {
  const ledger = fixture().open();
  expect(() => ledger.bindLegacyWorkspace("lead", "../chat", tmpdir())).toThrow(
    "Conversation ID is invalid",
  );
  expect(() => ledger.touch("lead", "../chat")).toThrow(
    "Conversation ID is invalid",
  );
  expect(() => ledger.bindRun("lead", "../chat", "run")).toThrow(
    "Conversation ID is invalid",
  );
  expect(() => ledger.bindResource("lead", "../repo", "item")).toThrow(
    "Project ID is invalid",
  );
});

it("does not adopt a migrated SQLite database with a missing identity", () => {
  const f = fixture();
  f.open().close();
  rmSync(`${f.path}.identity`);
  expect(f.open).toThrow("missing database identity");
});

it("commits inventory activity with the live run while backfill preserves timestamps", () => {
  const f = fixture();
  writeFileSync(f.json, JSON.stringify(ownership));
  const ledger = f.open();
  ledger.bindRun("lead", "chat", "backfill");
  expect(ledger.get("chat")?.updatedAt).toBe(createdAt);
  f.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
  );
  expect(() => ledger.bindRun("lead", "chat", "live", { touch: true })).toThrow(
    "write failed",
  );
  expect(ledger.get("chat")?.updatedAt).toBe(createdAt);
  expect(ledger.getRun("live")).toBeNull();
  f.exec("DROP TRIGGER fail");
  const run = ledger.bindRun("lead", "chat", "live", { touch: true });
  const other = f.open();
  expect(other.getRun("live")).toEqual(run);
  expect(other.get("chat")?.updatedAt).toBe(run.createdAt);
  expect(ledger.bindRun("lead", "chat", "live", { touch: true })).toEqual(run);
});

it("recovers committed owners from a crash before the WAL was checkpointed", () => {
  const source = fixture();
  const writer = source.open();
  const owner = writer.bind("lead", "session", undefined, source.root);
  writer.bindRun("lead", "session", "run");
  // Capture a quiescent writer's files before close can checkpoint them.
  const copy = fixture();
  for (const suffix of ["", ".identity", "-wal"]) {
    copyFileSync(source.path + suffix, copy.path + suffix);
  }
  const recovered = copy.open();
  expect(recovered.get("session")).toEqual(owner);
  expect(recovered.getRun("run")).toMatchObject({
    botId: "lead",
    sessionId: "session",
  });
});
