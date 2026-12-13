// node --expose-gc --import tsx scripts/benchmark-run-journal.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunControllerStore } from "../packages/agent/src/services/run-controller/store";
import { seedRunHistory } from "../tests/support/benchmark-history";

function reopen(
  dir: string,
  runId: string,
  events: number,
  streaming: boolean,
) {
  global.gc?.();
  const heap = process.memoryUsage().heapUsed;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const store = new RunControllerStore(dir);
  const openMs = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  try {
    global.gc?.();
    const retainedHeap = process.memoryUsage().heapUsed - heap;
    const replay = performance.now();
    const tail = store.listEvents(runId, events - 5);
    const tailMs = performance.now() - replay;
    assert.deepEqual(
      tail.map((event) => event.id),
      [events - 4, events - 3, events - 2, events - 1, events],
    );
    assert.equal(tail.at(-1)?.terminal, true);
    assert.equal(store.getByRunId(runId)?.status, "complete");
    const history = performance.now();
    let updates = 0;
    for (const receipt of store.listReceipts(50)) {
      // Keep this harness usable on the pre-index baseline.
      const activity =
        typeof store.recentActivity === "function"
          ? store.recentActivity(receipt.runId)
          : store
              .listEvents(receipt.runId)
              .reverse()
              .filter((event) => event.type === "agent.run");
      for (const event of activity) {
        assert.equal(event.type, "agent.run");
        updates++;
      }
    }
    const inventoryMs = performance.now() - history;
    assert.equal(
      updates,
      streaming
        ? 0
        : Math.floor((events - 2) / 2) *
            Math.min(50, store.listReceipts(50).length),
    );
    return {
      inventoryMs,
      openMs,
      cpuMs: (user + system) / 1000,
      retainedHeap,
      tailMs,
    };
  } finally {
    store.dispose();
  }
}

if (!global.gc)
  throw new Error("Run Node with --expose-gc for retained heap measurements.");
// Small dev-profile mix, extended tool use, and a long token stream.
for (const [count, events, streaming] of [
  [11, 27, false],
  [128, 400, false],
  [128, 1400, true],
] as const) {
  const dir = mkdtempSync(join(tmpdir(), "doolittle-journal-bench-"));
  try {
    const start = performance.now();
    const id = seedRunHistory(dir, count, events, streaming);
    const populateMs = performance.now() - start;
    reopen(dir, id, events, streaming);
    const samples = Array.from({ length: 7 }, () =>
      reopen(dir, id, events, streaming),
    );
    const median = (key: keyof (typeof samples)[number]) =>
      samples.map((sample) => sample[key]).sort((a, b) => a - b)[3];
    console.log({
      count,
      events,
      streaming,
      populateMs,
      dbBytes: statSync(join(dir, "state.db")).size,
      openMs: median("openMs"),
      cpuMs: median("cpuMs"),
      retainedHeap: median("retainedHeap"),
      tailMs: median("tailMs"),
      inventoryMs: median("inventoryMs"),
    });
    if (process.argv.includes("--check") && count >= 128) {
      assert.ok(
        median("retainedHeap") < 4 * 1024 * 1024,
        "Sealed histories should stay on disk.",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
