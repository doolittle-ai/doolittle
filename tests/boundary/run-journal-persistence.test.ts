import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { LoggerService } from "../../packages/agent/src/services/logger-service";
import { RunControllerStore } from "../../packages/agent/src/services/run-controller/store";
import { createRunStartTransition } from "../../packages/agent/src/services/run-controller/transitions";

it("contains a debounced write failure and retries pending events on a later flush", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "doolittle-journal-retry-"));
  const store = new RunControllerStore(dataDir, { persistenceDebounceMs: 10 });
  const db = new DatabaseSync(join(dataDir, "state.db"));
  const logged = vi
    .spyOn(LoggerService.prototype, "error")
    .mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    db.exec(`
      CREATE TRIGGER reject_events BEFORE INSERT ON task_run_events
        BEGIN SELECT RAISE(ABORT, 'Journal write failed'); END;
    `);
    const first = store.appendEvent("run", "response.created", {}).event;
    expect(() => vi.advanceTimersByTime(10)).not.toThrow();
    expect(logged).toHaveBeenCalledWith(
      "run-journal-background-flush-failed",
      expect.objectContaining({
        detail: expect.stringContaining("Journal write failed"),
      }),
    );
    expect(store.listEvents("run")).toEqual([first]);
    expect(db.prepare("SELECT payload FROM task_run_events").all()).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(logged).toHaveBeenCalledOnce();

    db.exec("DROP TRIGGER reject_events");
    const second = store.appendEvent("run", "agent.progress", {
      detail: "retry",
    }).event;
    vi.advanceTimersByTime(10);
    expect(
      db.prepare("SELECT payload FROM task_run_events ORDER BY sequence").all(),
    ).toEqual(
      [first, second].map((event) => ({ payload: JSON.stringify(event) })),
    );
    expect(logged).toHaveBeenCalledOnce();
  } finally {
    db.exec("DROP TRIGGER IF EXISTS reject_events");
    vi.useRealTimers();
    logged.mockRestore();
    db.close();
    store.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("flushes a normal debounce once without logging when no changes remain", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "doolittle-journal-debounce-"));
  const store = new RunControllerStore(dataDir, { persistenceDebounceMs: 10 });
  const db = new DatabaseSync(join(dataDir, "state.db"));
  const logged = vi
    .spyOn(LoggerService.prototype, "error")
    .mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    const event = store.appendEvent("run", "response.created", {}).event;
    vi.advanceTimersByTime(10);
    expect(db.prepare("SELECT payload FROM task_run_events").all()).toEqual([
      { payload: JSON.stringify(event) },
    ]);
    store.flushPersistence();
    vi.advanceTimersByTime(100);
    expect(
      db.prepare("SELECT count(*) AS count FROM task_run_events").get(),
    ).toEqual({ count: 1 });
    expect(logged).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    logged.mockRestore();
    db.close();
    store.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("keeps acceptance and terminal durability failures explicit and retryable", async () => {
  const dataDir = await mkdtemp(
    join(tmpdir(), "doolittle-journal-durability-"),
  );
  const store = new RunControllerStore(dataDir);
  const db = new DatabaseSync(join(dataDir, "state.db"));
  try {
    db.exec(`
      CREATE TRIGGER reject_receipts BEFORE INSERT ON run_receipts
        BEGIN SELECT RAISE(ABORT, 'Acceptance write failed'); END;
      CREATE TRIGGER reject_events BEFORE INSERT ON task_run_events
        BEGIN SELECT RAISE(ABORT, 'Terminal write failed'); END;
    `);
    const run = createRunStartTransition({
      runId: "run",
      sessionId: "session",
      roomId: "room",
      source: "desktop",
      message: "hello",
      runDepth: "standard",
      configuredMaxIterations: 45,
      progressMode: "verbose",
    }).run;
    expect(() => store.saveAccepted(run)).toThrow("Acceptance write failed");
    expect(store.get("session")).toBeUndefined();
    expect(store.getByRunId("run")).toBeUndefined();
    db.exec("DROP TRIGGER reject_receipts");
    store.saveAccepted(run);
    expect(() =>
      store.appendEvent("run", "response.completed", {}, true),
    ).toThrow("Terminal write failed");
    expect(store.getTerminalEvent("run")).toBeUndefined();
    db.exec("DROP TRIGGER reject_events");
    const terminal = store.appendEvent(
      "run",
      "response.completed",
      {},
      true,
    ).event;
    expect(store.getTerminalEvent("run")).toEqual(terminal);
    expect(db.prepare("SELECT terminal FROM task_run_events").all()).toEqual([
      { terminal: 1 },
    ]);
  } finally {
    db.exec(
      "DROP TRIGGER IF EXISTS reject_receipts; DROP TRIGGER IF EXISTS reject_events",
    );
    db.close();
    store.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("replays sealed activity without exposing shared state or admitting late writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "doolittle-run-history-"));
  let store = new RunControllerStore(dir);
  try {
    const first = store.appendEvent("run", "agent.run", {
      type: "started",
    }).event;
    store.appendEvent("run", "response.output_text.delta", {
      delta: "unrelated",
    });
    const second = store.appendEvent("run", "agent.run", {
      type: "action-started",
    }).event;
    const terminal = store.appendEvent(
      "run",
      "response.completed",
      { response: "done" },
      true,
    ).event;
    const check = () => {
      expect(store.hasRunId("run")).toBe(true);
      expect(store.hasJournal("run")).toBe(true);
      const activity = [...store.recentActivity("run")];
      expect(activity).toEqual([second, first]);
      (activity[0].data as { type: string }).type = "mutated";
      expect(store.listEvents("run", 2)).toEqual([second, terminal]);
      expect(store.listEvents("run", 4)).toEqual([]);
      expect(store.appendEvent("run", "agent.progress", {})).toEqual({
        event: terminal,
        appended: false,
      });
      expect(store.appendEvent("run", "response.failed", {}, true)).toEqual({
        event: terminal,
        appended: false,
      });
      const restored = store.getTerminalEvent("run");
      (restored?.data as { response: string }).response = "mutated";
      expect(store.getTerminalEvent("run")).toEqual(terminal);
    };
    check();
    store.appendEvent("other", "response.completed", {}, true);
    check();
    store.dispose();
    store = new RunControllerStore(dir);
    check();
  } finally {
    store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

it("indexes existing streams without losing valid JS payloads beyond SQLite's JSON depth", async () => {
  const dir = await mkdtemp(join(tmpdir(), "doolittle-run-deep-"));
  try {
    new RunControllerStore(dir).dispose();
    const db = new DatabaseSync(join(dir, "state.db"));
    const nested = JSON.parse(`${"[".repeat(1001)}1${"]".repeat(1001)}`);
    const payload = {
      runId: "legacy",
      createdAt: "2026-01-01T00:00:00.000Z",
      terminal: false,
      data: nested,
    };
    try {
      db.exec(`
        DROP INDEX IF EXISTS task_run_activity;
        DROP INDEX IF EXISTS task_run_terminals;
        ALTER TABLE task_run_events DROP COLUMN event_id;
        ALTER TABLE task_run_events DROP COLUMN is_activity;
        INSERT INTO task_run_journals VALUES ('legacy',3);
      `);
      const insert = db.prepare(
        "INSERT INTO task_run_events(run_id,terminal,payload) VALUES ('legacy',?,?)",
      );
      insert.run(
        0,
        JSON.stringify({ ...payload, id: 1, type: "agent.progress" }),
      );
      insert.run(0, JSON.stringify({ ...payload, id: 2, type: "agent.run" }));
      insert.run(
        1,
        JSON.stringify({
          ...payload,
          id: 3,
          type: "response.completed",
          terminal: true,
          data: {},
        }),
      );
    } finally {
      db.close();
    }
    const restored = new RunControllerStore(dir);
    try {
      expect(
        [...restored.recentActivity("legacy")].map((event) => event.id),
      ).toEqual([2]);
      const tail = restored.listEvents("legacy", 1);
      expect(tail.map((event) => event.id)).toEqual([2, 3]);
      expect(JSON.stringify(tail[0].data)).toBe(JSON.stringify(nested));
    } finally {
      restored.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps the longest complete delta prefix within the escaped JSON budget", () => {
  const store = new RunControllerStore();
  for (const token of ["a", "λ", "🙂", "\ud800", '\u0000\n\t\b\r\f"\\漢🙂']) {
    const delta = token.repeat(40000);
    const envelope = { id: "message", part_id: "assistant-text", sequence: 1 };
    const { event } = store.appendEvent("run", "response.output_text.delta", {
      ...envelope,
      delta,
    });
    const text = (event.data as { delta: string }).delta;
    expect(delta.startsWith(text)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(event.data))).toBeLessThanOrEqual(
      32768,
    );
    const next = String.fromCodePoint(delta.codePointAt(text.length) ?? 0);
    expect(
      Buffer.byteLength(JSON.stringify({ ...envelope, delta: text + next })),
    ).toBeGreaterThan(32768);
    if (token.includes("🙂")) expect(text.isWellFormed()).toBe(true);
  }
  store.dispose();
});

it("isolates streamed delta snapshots from later journal reads", () => {
  const store = new RunControllerStore();
  try {
    const { event } = store.appendEvent("run", "response.output_text.delta", {
      delta: "first",
    });
    (event.data as { delta: string }).delta = "edited";
    const [snapshot] = store.listEvents("run");
    expect(snapshot.data).toEqual({ delta: "first" });
    (snapshot.data as { delta: string }).delta = "edited again";
    expect(store.listEvents("run")[0].data).toEqual({ delta: "first" });
  } finally {
    store.dispose();
  }
});
