// Build the CLI first. Use the same isolated, offline worker as the integration suite.
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { runtimeHarness } from "../tests/support/runtime-harness";

const worker = await runtimeHarness();
try {
  const history = join(
    worker.root,
    "lead-data/gateway/snapshots/gateway-state-history.jsonl",
  );
  const size = () => statSync(history, { throwIfNoEntry: false })?.size ?? 0;
  for (const path of ["/gateway/state", "/transport/mismatches"]) {
    const samples: number[] = [];
    const initial = size();
    let responseBytes = 0;
    let platforms = 0;
    for (let i = 0; i < 11; i++) {
      const start = performance.now();
      const response = await fetch(worker.leadUrl + path, {
        redirect: "error",
      });
      assert.equal(response.status, 200, path);
      const body = await response.text();
      if (i) samples.push(performance.now() - start);
      responseBytes += Buffer.byteLength(body);
      const data = JSON.parse(body);
      platforms = (data.state?.platforms ?? data.details).length;
      assert.ok(platforms > 0);
    }
    samples.sort((a, b) => a - b);
    if (process.argv.includes("--check"))
      assert.equal(size(), initial, "Observation grew gateway history");
    console.log({
      path,
      platforms,
      medianMs: (samples[4] + samples[5]) / 2,
      requests: samples.length + 1,
      responseBytes,
      historyBytesAdded: size() - initial,
    });
  }
} finally {
  await worker.close();
}
