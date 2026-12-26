import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RunControllerStore } from "../packages/agent/src/services/run-controller/store";

const source = readFileSync("scripts/seed-visual-audit.mjs", "utf8");
for (const length of [8, 65536]) {
  const store = new RunControllerStore();
  const delta = source
    .repeat(Math.ceil(length / source.length))
    .slice(0, length);
  const count = length === 8 ? 1500 : 32;
  const samples = [];
  for (let i = 0; i < 9; i++) {
    const cpu = process.cpuUsage();
    const start = performance.now();
    for (let sequence = 1; sequence <= count; sequence++) {
      store.appendEvent("run", "response.output_text.delta", {
        id: "run",
        part_id: "assistant-text",
        sequence,
        delta,
      });
    }
    const elapsed = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    const data = store.listEvents("run").at(-1)?.data as { delta: string };
    assert.ok(delta.startsWith(data.delta));
    assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 32768);
    if (i >= 2)
      samples.push({
        elapsed,
        cpu: (usage.user + usage.system) / 1000,
        chars: data.delta.length,
      });
  }
  console.log({
    length,
    count,
    ...samples.sort((a, b) => a.elapsed - b.elapsed)[3],
  });
  store.dispose();
}

// Retain only the bounded replay window after each large source is released.
if (global.gc) {
  const store = new RunControllerStore();
  global.gc();
  const before = process.memoryUsage().heapUsed;
  function append(sequence: number) {
    const delta =
      String(sequence) + source.repeat(Math.ceil(2_000_000 / source.length));
    store.appendEvent("run", "response.output_text.delta", { sequence, delta });
  }
  for (let i = 0; i < 12; i++) append(i);
  global.gc();
  const retained = process.memoryUsage().heapUsed - before;
  assert.equal(store.listEvents("run").length, 12);
  console.log({ retained });
  if (process.argv.includes("--check"))
    assert.ok(retained < 2_000_000, "Truncated deltas retained source strings");
  store.dispose();
}
