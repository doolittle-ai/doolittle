#!/usr/bin/env nub
// nub --expose-gc scripts/benchmark-history-storage.ts [project] [--migrate-from old-project]
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { BotConversationLedger } from "../apps/desktop/src/main/bot-conversation-ledger";
import type { SessionDatabase } from "../packages/agent/src/services/session/database";
import type { SessionMessageStore } from "../packages/agent/src/services/session/messages/store";
import type { createSessionDatabase } from "../packages/agent/src/services/session/service/support";
import type { StoredMessage } from "../packages/agent/src/types/session";

const chats = 200;
const answerBytes = 16 * 1024;
const initialRuns = 10_000;
const runsPerOwner = 20;
const trials = 31;
const botId = "history-benchmark";
const timestamp = 1_760_000_000_000;

async function loadStores(project: string) {
  const load = (path: string) =>
    import(pathToFileURL(resolve(project, path)).href);
  const session = "packages/agent/src/services/session";
  const [ledger, database, messages] = await Promise.all([
    load("apps/desktop/src/main/bot-conversation-ledger.ts"),
    load(`${session}/service/support.ts`),
    load(`${session}/messages/store.ts`),
  ]);
  return {
    Ledger: ledger.BotConversationLedger as typeof BotConversationLedger,
    open: database.createSessionDatabase as typeof createSessionDatabase,
    Store: messages.SessionMessageStore as typeof SessionMessageStore,
  };
}

type Stores = Awaited<ReturnType<typeof loadStores>>;
function timed<T>(run: () => T) {
  const cpu = process.cpuUsage();
  const start = performance.now();
  const value = run();
  const wallMs = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  return { value, time: { wallMs, cpuMs: (user + system) / 1000 } };
}

function sample<T>(
  run: (i: number) => T,
  verify: (result: T, i: number) => void,
) {
  const times = Array.from({ length: trials }, (_, i) => {
    const { value, time } = timed(() => run(i));
    verify(value, i);
    return time;
  });
  const percentiles = (metric: "wallMs" | "cpuMs") => {
    const sorted = times.map((t) => t[metric]).sort((a, b) => a - b);
    return {
      median: sorted[Math.floor(trials / 2)],
      p95: sorted[Math.ceil(0.95 * trials) - 1],
    };
  };
  return { wallMs: percentiles("wallMs"), cpuMs: percentiles("cpuMs") };
}

function totalBytes(dir: string) {
  let bytes = 0;
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  }))
    if (entry.isFile())
      bytes += statSync(join(entry.parentPath, entry.name)).size;
  return bytes;
}

// Reproducible UUIDs keep input entropy and owner sizes identical across revisions.
const uuid = (i: number) =>
  `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const owner = (i: number) => uuid(initialRuns + trials + i);
function seedLedger(dir: string) {
  const createdAt = new Date(timestamp).toISOString();
  const conversations = Array.from(
    { length: initialRuns / runsPerOwner },
    (_, i) => ({ botId, sessionId: owner(i), createdAt, updatedAt: createdAt }),
  );
  const runs = Array.from({ length: initialRuns }, (_, i) => ({
    botId,
    sessionId: owner(Math.floor(i / runsPerOwner)),
    runId: uuid(i),
    createdAt,
  }));
  const json = JSON.stringify(
    { version: 1, conversations, runs, projects: [], resources: [] },
    null,
    2,
  );
  mkdirSync(join(dir, "bots"), { recursive: true });
  for (const file of [
    "conversation-owners.json",
    "conversation-owners.backup.json",
  ])
    writeFileSync(join(dir, "bots", file), `${json}\n`, { mode: 0o600 });
}

function closeLedger(ledger: BotConversationLedger) {
  // Older JSON ledgers have no open handles.
  if ("close" in ledger && typeof ledger.close === "function") ledger.close();
  else if ("dispose" in ledger && typeof ledger.dispose === "function")
    ledger.dispose();
}

function measureLedger({ Ledger }: Stores, dir: string) {
  seedLedger(dir);
  const initialBytes = totalBytes(dir);
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  const { value: ledger, time: openLegacy } = timed(() => new Ledger(dir));
  // The old registry updated the timestamp in a second durable write.
  const separateTouch = !Reflect.has(ledger, "close");
  let bind: ReturnType<typeof sample>;
  let retainedHeapBytes: number | undefined;
  try {
    global.gc?.();
    retainedHeapBytes = global.gc
      ? process.memoryUsage().heapUsed - before
      : undefined;
    assert.equal(ledger.list(botId).length, initialRuns / runsPerOwner);
    assert.equal(
      ledger.getRun(uuid(initialRuns - 1))?.sessionId,
      owner(initialRuns / runsPerOwner - 1),
    );
    bind = sample(
      (i) => {
        const run = ledger.bindRun(botId, owner(i), uuid(initialRuns + i), {
          touch: true,
        });
        if (separateTouch) ledger.touch(botId, owner(i));
        return run;
      },
      (run, i) => assert.equal(run.sessionId, owner(i)),
    );
  } finally {
    closeLedger(ledger);
  }
  const storedBytes = totalBytes(dir);
  const { value: reopened, time: reopen } = timed(() => new Ledger(dir));
  try {
    for (let i = 0; i < initialRuns + trials; i++) {
      const expected =
        i < initialRuns ? Math.floor(i / runsPerOwner) : i - initialRuns;
      assert.equal(reopened.getRun(uuid(i))?.sessionId, owner(expected));
    }
    assert.throws(() => reopened.bindRun(botId, owner(1), uuid(0)));
  } finally {
    closeLedger(reopened);
  }
  return {
    initialRuns,
    runsPerOwner,
    initialBytes,
    storedBytes,
    openLegacy,
    retainedHeapBytes,
    bind,
    reopen,
  };
}

function fixture() {
  // Use the same source for both checkouts, with exactly 16 KiB per code answer.
  const source = readFileSync(
    new URL(
      "../apps/desktop/src/renderer/chat/ChatMessage.tsx",
      import.meta.url,
    ),
    "utf8",
  ).replace(/\P{ASCII}/gu, " ");
  const text = source.repeat(Math.ceil((answerBytes + 800) / source.length));
  return Array.from({ length: chats }, (_, i) => {
    const sessionId = uuid(i);
    return Array.from(
      { length: 8 },
      (_, j): StoredMessage => ({
        id: uuid(chats + i * 8 + j),
        sessionId,
        roomId: sessionId,
        entityId: j % 2 ? "assistant" : "user",
        role: j % 2 ? "assistant" : "user",
        text:
          j % 2
            ? `reviewcode topic${i} ${text.slice(j * 100)}`.slice(
                0,
                answerBytes,
              )
            : `Review module ${i} for correctness.`,
        createdAt: new Date(timestamp + i * 60_000 + j * 1_000).toISOString(),
      }),
    );
  });
}

function databaseSize(db: SessionDatabase) {
  const row = db
    .query(`
    SELECT page_count * page_size AS dbBytes,
      (page_count - freelist_count) * page_size AS liveBytes
    FROM pragma_page_count, pragma_page_size, pragma_freelist_count
  `)
    .get() as { dbBytes: number; liveBytes: number };
  const { ftsBytes } = db
    .query(
      "SELECT coalesce(sum(pgsize),0) AS ftsBytes FROM dbstat WHERE name GLOB 'messages_fts*'",
    )
    .get() as { ftsBytes: number };
  return { ...row, ftsBytes };
}

function measureSessions(stores: Stores, dir: string, previous?: Stores) {
  const data = fixture();
  const seed = previous ?? stores;
  const db = seed.open(dir);
  let populate: ReturnType<typeof timed>["time"];
  let initial: ReturnType<typeof databaseSize>;
  try {
    const store = new seed.Store(db, new EventEmitter());
    populate = timed(() => {
      for (const messages of data)
        store.replaceSessionMessages(messages[0].sessionId, messages);
    }).time;
    initial = databaseSize(db);
  } finally {
    db.close();
  }
  global.gc?.();
  const { value: reopened, time: reopen } = timed(() => stores.open(dir));
  try {
    const store = new stores.Store(reopened, new EventEmitter());
    for (const messages of data)
      assert.equal(
        store.countBySessionRole(messages[0].sessionId),
        messages.length,
      );
    const search = sample(
      () => store.search("reviewcode", 20),
      (hits) => {
        assert.equal(hits.length, 20);
        for (const hit of hits)
          assert.equal(Buffer.byteLength(hit.text), answerBytes);
      },
    );
    const selectiveSearch = sample(
      (i) => store.search(`topic${i}`, 20),
      (hits, i) => {
        assert.equal(hits.length, 4);
        assert.deepEqual(
          hits.map((hit) => hit.text).sort(),
          data[i]
            .filter((msg) => msg.role === "assistant")
            .map((msg) => msg.text)
            .sort(),
        );
        for (const hit of hits) assert.equal(hit.sessionId, uuid(i));
      },
    );
    const final = databaseSize(reopened);
    if (values.check) {
      assert.ok(
        final.liveBytes <= 24 * 1024 * 1024,
        "Transcript storage exceeds 24 MiB",
      );
      assert.ok(
        final.ftsBytes <= 6 * 1024 * 1024,
        "Transcript index exceeds 6 MiB",
      );
    }
    return {
      chats,
      messages: chats * 8,
      answerBytes,
      populate,
      initial,
      migration: Boolean(previous),
      reopen,
      final,
      search,
      selectiveSearch,
    };
  } finally {
    reopened.close();
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "migrate-from": { type: "string" }, check: { type: "boolean" } },
});
assert.ok(
  positionals.length <= 1,
  "Specify at most one checkout to benchmark.",
);
const project = resolve(positionals[0] ?? process.cwd());
const previous = values["migrate-from"];
const stores = await loadStores(project);
const dir = mkdtempSync(join(tmpdir(), "doolittle-history-"));
try {
  const ledger = measureLedger(stores, join(dir, "ledger"));
  const sessions = measureSessions(stores, join(dir, "sessions"));
  const migration = previous
    ? measureSessions(stores, join(dir, "upgrade"), await loadStores(previous))
    : undefined;
  console.log(
    JSON.stringify({ project, trials, ledger, sessions, migration }, null, 2),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
