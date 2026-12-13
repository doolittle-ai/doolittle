// node --expose-gc --import tsx scripts/benchmark-session-previews.ts [--check]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NodeSessionDatabase } from "../packages/agent/src/services/session/database";
import { listSessionSummaries } from "../packages/agent/src/services/session/read-summary/listing";
import { migrateSessionDatabase } from "../packages/agent/src/services/session/schema";

// Match the renderer's conversation page. Measure the JS heap retained while
// those summaries are live, excluding SQLite's own cache and all fixture writes.
const pageSize = 200;
const source = readFileSync(
  "apps/desktop/src/renderer/chat/ChatMessage.tsx",
  "utf8",
).repeat(8);

function measure(db: NodeSessionDatabase) {
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const page = listSessionSummaries(db, pageSize);
  const elapsedMs = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  global.gc?.();
  const retainedHeapBytes = process.memoryUsage().heapUsed - before;
  assert.equal(page.length, pageSize);
  for (const row of page) {
    assert.equal(row.messageCount, 8);
    assert.equal(row.preview.length, 6);
    assert.equal(row.preview[1], `[assistant] ${source.slice(100, 300)}`);
  }
  return { elapsedMs, cpuMs: (user + system) / 1000, retainedHeapBytes };
}

if (!global.gc)
  throw new Error("Run Node with --expose-gc to measure retained heap.");
for (const answerChars of [4096, 16384, 65536]) {
  const db = new NodeSessionDatabase(":memory:");
  try {
    migrateSessionDatabase(db);
    const insert = db.query(`
      INSERT INTO messages (id, session_id, room_id, entity_id, role, text, created_at)
      VALUES (?1, ?2, ?2, 'person', ?3, ?4, ?5)
    `);
    db.exec("BEGIN");
    for (let i = 0; i < pageSize; i++) {
      for (let j = 0; j < 8; j++) {
        insert.run(
          `message-${i}-${j}`,
          `session-${i}`,
          j % 2 ? "assistant" : "user",
          j % 2
            ? source.slice(j * 100, j * 100 + answerChars)
            : `Review module ${i} for correctness.`,
          new Date(1_760_000_000_000 + i * 60_000 + j * 1000).toISOString(),
        );
      }
    }
    db.exec("COMMIT");
    measure(db);
    const samples = Array.from({ length: 7 }, () => measure(db));
    const median = (key: keyof (typeof samples)[number]) =>
      samples.map((sample) => sample[key]).sort((a, b) => a - b)[3];
    console.log({
      pageSize,
      answerChars,
      elapsedMs: median("elapsedMs"),
      cpuMs: median("cpuMs"),
      retainedHeapBytes: median("retainedHeapBytes"),
    });
    if (process.argv.includes("--check")) {
      assert.ok(
        median("retainedHeapBytes") < 2 * 1024 * 1024,
        "Short previews retained full message bodies.",
      );
    }
  } finally {
    db.close();
  }
}
