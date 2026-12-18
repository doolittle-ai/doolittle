import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  archiveClosedPgliteDataDirectory,
  DESKTOP_PGLITE_SEED_FILE,
  type DesktopPgliteSeedReceipt,
  desktopPgliteRuntimeDigest,
  MAX_PGLITE_SEED_BYTES,
} from "@doolittle/agent/runtime/bootstrap/runtime/desktop-database-seed";
import { readRegularFileSync } from "@doolittle/storage";

export async function buildDatabaseSeed(
  outputDir: string,
  dependencyAnchor: string,
): Promise<DesktopPgliteSeedReceipt> {
  // Generate a data-free schema snapshot with the actual copied SDK and PGlite
  // versions. A new process keeps live databases, accounts, and user settings
  // outside the artifact build.
  const seedDataDir = mkdtempSync(resolve(outputDir, ".pglite-build-"));
  const seedPath = resolve(outputDir, DESKTOP_PGLITE_SEED_FILE);
  try {
    const seed = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { createDatabaseAdapter, plugin } from "@elizaos/plugin-sql";
       if (!plugin.schema) throw new Error("Packaged SQL schema missing");
       const adapter = createDatabaseAdapter(
         { dataDir: process.argv[1] }, "00000000-0000-0000-0000-000000000000"
       );
       try {
         await adapter.initialize();
         await adapter.runPluginMigrations([{ name: plugin.name, schema: plugin.schema }]);
       } finally {
         await adapter.close();
       }`,
        seedDataDir,
      ],
      {
        cwd: dirname(dependencyAnchor),
        env: {
          LOG_LEVEL: "error",
          ELIZA_BENCH_DISABLE_DOTENV: "1",
          ...(process.platform === "win32"
            ? { SystemRoot: process.env.SystemRoot }
            : {}),
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    if (seed.status !== 0) {
      throw new Error(
        `Packaged PGlite seed generation failed. ${seed.stderr ?? ""}`,
        { cause: seed.error },
      );
    }
    await archiveClosedPgliteDataDirectory(seedDataDir, seedPath);
  } finally {
    rmSync(seedDataDir, { recursive: true, force: true });
  }
  return {
    file: DESKTOP_PGLITE_SEED_FILE,
    sha256: createHash("sha256")
      .update(readRegularFileSync(seedPath, MAX_PGLITE_SEED_BYTES))
      .digest("hex"),
    runtimeSha256: desktopPgliteRuntimeDigest(dependencyAnchor),
  };
}
