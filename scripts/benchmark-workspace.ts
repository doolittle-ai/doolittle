// From the repository root run "nub --expose-gc scripts/benchmark-workspace.ts".
// Compare revisions on the same host. Timings include filesystem and policy
// checks. Retention includes external V8 memory (e.g. large decoded strings).
// Values close to zero, including negative deltas, are GC noise. Add --check
// to enforce generous retention ceilings to detect accidentally retained sources.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { RepositoryService } from "../packages/agent/src/services/repository-service";
import {
  readWorkspaceLines,
  searchWorkspaceFiles,
} from "../packages/agent/src/services/workspace-service/file-operations";
import { searchWorkspace } from "../packages/agent/src/services/workspace-service/search";

function median(samples: number[]) {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
}

async function memory() {
  await setImmediate();
  global.gc?.();
  global.gc?.();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

async function benchmark(name: string, run: () => unknown, runs = 11) {
  const elapsed: number[] = [];
  const cpu: number[] = [];
  for (let i = 0; i < 3; i++) await run();
  for (let i = 0; i < runs; i++) {
    const startCPU = process.cpuUsage();
    const start = performance.now();
    await run();
    elapsed.push(performance.now() - start);
    const { user, system } = process.cpuUsage(startCPU);
    cpu.push((user + system) / 1000);
  }
  const results: unknown[] = [await run()];
  const heap = await memory();
  for (let i = 0; i < 4; i++) results.push(await run());
  const retained = Math.round(((await memory()) - heap) / (results.length - 1));
  const digest = createHash("sha256")
    .update(JSON.stringify(results[0]))
    .digest("hex")
    .slice(0, 12);
  console.log(
    JSON.stringify({
      name,
      runs,
      medianMs: +median(elapsed).toFixed(3),
      medianCpuMs: +median(cpu).toFixed(3),
      retainedDeltaBytes: global.gc ? retained : undefined,
      digest,
    }),
  );
  if (check && retained > 500_000) {
    throw new Error(`${name} retained more than 500 KB per short result.`);
  }
}

const check = process.argv.includes("--check");
if (check && !global.gc) throw new Error("--check requires --expose-gc");
const source = resolve("packages/agent/src");
const temp = mkdtempSync(join(tmpdir(), "doolittle-workspace-bench-"));
try {
  writeFileSync(
    join(temp, "large.log"),
    "line repeated in log\n".repeat(70_000),
  );
  await benchmark(
    "READ_FILE log",
    () => readWorkspaceLines(temp, "large.log", { offset: 1, limit: 5 }).lines,
  );
  await benchmark(
    "READ_FILE lockfile",
    () =>
      readWorkspaceLines(process.cwd(), "nub.lock", { offset: 5000, limit: 40 })
        .lines,
  );
  await benchmark(
    "SEARCH_FILES TypeScript",
    () =>
      searchWorkspaceFiles(source, { target: "files", pattern: "\\.ts$" })
        .matches,
  );
  await benchmark(
    "SEARCH_FILES imports",
    () => searchWorkspaceFiles(source, { pattern: "^import " }).matches,
  );
  await benchmark(
    "SEARCH_FILES absent path",
    () =>
      searchWorkspaceFiles(source, { target: "files", pattern: "^absent/" })
        .matches,
  );
  // Exercise the descriptor-verified fallback used for cancellable searches
  // when the shell cannot own the lifetime of rg. Keep the whole test offline.
  process.env.ELIZA_RUNTIME_MODE = "local-safe";
  const signal = new AbortController().signal;
  const payload = "line in generated source fixture\n".repeat(65_536);
  for (let i = 0; i < 8; i++) {
    writeFileSync(
      join(temp, `source-${i}.txt`),
      `${payload}needle at the very end\n`,
    );
  }
  await benchmark("Desktop search, 8 large sources", () =>
    searchWorkspace(temp, "needle", 25, { signal }),
  );
  // Replay output from a runner that cannot stop the Git subprocess early.
  // Isolate retention from process creation and keep real repositories untouched.
  mkdirSync(join(temp, ".git"));
  writeFileSync(join(temp, ".git", "HEAD"), "ref: refs/heads/main\n");
  const patch = Buffer.alloc(1_000_000, "x");
  patch[patch.length - 1] = 10;
  const repository = new RepositoryService(temp, async () => ({
    stdout: patch.toString("utf8"),
    stderr: "",
    exitCode: 0,
    durationMs: 0,
    sandbox: "none",
  }));
  const before = await memory();
  for (let i = 0; i < 64; i++) {
    const result = await repository.patch(`source-${i}.ts`);
    if (result.patch.length !== 240_000 || !result.truncated) {
      throw new Error("Bad diff preview");
    }
  }
  const retained = (await memory()) - before;
  if (global.gc)
    console.log(
      JSON.stringify({
        name: "64 Git patch previews",
        retainedBytes: retained,
      }),
    );
  repository.invalidateWorkspace();
  if (check && retained > 8_000_000) {
    throw new Error("Git previews retained more than 8 MB.");
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
