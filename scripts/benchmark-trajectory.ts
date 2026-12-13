import assert from "node:assert/strict";
import { normalizeTrajectoryEventRecord } from "../packages/agent/src/services/trajectory/event-journal";

// Measure normalization only, without any disk or network I/O.
for (const [workload, iterations, metadata] of [
  [
    "tool progress",
    30,
    {
      run: {
        source: "desktop",
        status: "acting",
        localMutations: Array.from({ length: 32 }, (_, index) => ({
          action: "write",
          resolvedPath: `src/module-${index}.ts`,
          success: true,
          createdAt: "2026-01-01T00:00:00Z",
        })),
      },
    },
  ],
  [
    "encoded output",
    1,
    {
      stdout:
        "MY_API_KEY=fixture-only\ndata:image/png;base64," +
        "iVBORw0KGgoAAAAN".repeat(750),
    },
  ],
] as const) {
  const sample = () => {
    const usage = process.cpuUsage();
    const start = performance.now();
    let record: ReturnType<typeof normalizeTrajectoryEventRecord> | undefined;
    for (let j = 0; j < iterations; j++) {
      record = normalizeTrajectoryEventRecord({
        category: "tool",
        event: "run.action-completed",
        text: "Completed write",
        metadata,
      });
    }
    const elapsed = performance.now() - start;
    const { user, system } = process.cpuUsage(usage);
    assert.equal(record?.text, "Completed write");
    assert(!JSON.stringify(record).includes("fixture-only"));
    return {
      wall: elapsed / iterations,
      cpu: (user + system) / 1000 / iterations,
    };
  };
  sample();
  const samples = Array.from({ length: 7 }, sample);
  console.log({
    workload,
    medianMs: samples.map((x) => x.wall).sort((a, b) => a - b)[3],
    medianCpuMs: samples.map((x) => x.cpu).sort((a, b) => a - b)[3],
  });
}
