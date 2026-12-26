import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import type { UUID } from "@elizaos/core";
import { createDatabaseAdapter, plugin } from "@elizaos/plugin-sql";
import { expect, it } from "vitest";
import { tuneDesktopPglite } from "../../packages/agent/src/runtime/application/desktop-pglite-memory";
import {
  archiveClosedPgliteDataDirectory,
  DESKTOP_PGLITE_SEED_FILE,
  seedPackagedDesktopPglite,
  seedPgliteDataDirectory,
  verifyDesktopPgliteSeed,
} from "../../packages/agent/src/runtime/bootstrap/runtime/desktop-database-seed";

it("recovers an abandoned seed and retains a saved agent on reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "doolittle-seed-test-"));
  const database = join(directory, "pglite");
  const agentId = "49426934-63c4-4c9b-8a79-850aa6fc9cb5" as UUID;
  const schema = [{ name: plugin.name, schema: plugin.schema ?? {} }];

  try {
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.status).toBe(0);
    await mkdtemp(join(directory, `.pglite-seed-v1-${exited.pid}-`));
    const activeStage = await mkdtemp(
      join(directory, `.pglite-seed-v1-${process.pid}-`),
    );
    const olderStage = await mkdtemp(join(directory, ".pglite-seed-"));
    const source = join(directory, "source");
    const seed = createDatabaseAdapter({ dataDir: source }, agentId);
    try {
      await seed.initialize();
      await seed.runPluginMigrations?.(schema);
    } finally {
      await seed.close();
    }
    const archivePath = join(directory, "seed.tar.gz");
    await archiveClosedPgliteDataDirectory(source, archivePath);
    const archive = await readFile(archivePath);
    expect(await seedPgliteDataDirectory(database, archive)).toBe(true);

    expect(tuneDesktopPglite(directory, source)).toBe(false);
    const config = join(database, "postgresql.conf");
    const original = await readFile(config, "utf8");
    const custom = original + "\nshared_buffers = 64MB\n";
    await writeFile(config, custom);
    expect(tuneDesktopPglite(directory, database)).toBe(false);
    expect(await readFile(config, "utf8")).toBe(custom);
    for (const zone of ["Etc/GMT0", "Etc/GMT+6", "Etc/GMT-5"]) {
      const stock = original.replace(
        /^(log_timezone|timezone) = '[^']+'$/gm,
        `$1 = '${zone}'`,
      );
      await writeFile(config, stock);
      expect(tuneDesktopPglite(directory, database)).toBe(true);
      expect(await readFile(config, "utf8")).toBe(
        stock.replace("shared_buffers = 128MB", "shared_buffers = 16MB"),
      );
    }
    const mismatched = original
      .replace(/^timezone = '[^']+'$/m, "timezone = 'Etc/GMT-5'")
      .replace(/^log_timezone = '[^']+'$/m, "log_timezone = 'Etc/GMT0'");
    await writeFile(config, mismatched);
    expect(tuneDesktopPglite(directory, database)).toBe(false);
    expect(await readFile(config, "utf8")).toBe(mismatched);
    await writeFile(config, original);
    expect(tuneDesktopPglite(directory, database)).toBe(true);
    expect(tuneDesktopPglite(directory, database)).toBe(false);
    const adapter = createDatabaseAdapter({ dataDir: database }, agentId);
    try {
      await adapter.initialize();
      await adapter.runPluginMigrations?.(schema);
      expect(await adapter.getAgents()).toEqual([]);
      await adapter.createAgents([
        { id: agentId, name: "Saved agent", bio: [] },
      ]);
    } finally {
      await adapter.close();
    }

    expect(await seedPgliteDataDirectory(database, archive)).toBe(false);
    // The pinned driver must read the cluster closed by the SDK without a
    // second migration or creation of a parallel empty database.
    const reader = new PGlite(database);
    try {
      expect((await reader.query("SHOW shared_buffers")).rows).toEqual([
        { shared_buffers: "16MB" },
      ]);
      const result = await reader.query(
        "SELECT name FROM agents WHERE id = $1",
        [agentId],
      );
      expect(result.rows).toEqual([{ name: "Saved agent" }]);
    } finally {
      await reader.close();
    }
    const reopened = createDatabaseAdapter({ dataDir: database }, agentId);
    try {
      await reopened.initialize();
      await reopened.runPluginMigrations?.(schema);
      expect(await reopened.getAgentsByIds([agentId])).toMatchObject([
        { id: agentId, name: "Saved agent" },
      ]);
    } finally {
      await reopened.close();
    }
    expect((await readdir(directory)).sort()).toEqual(
      [
        basename(activeStage),
        basename(olderStage),
        "pglite",
        "seed.tar.gz",
        "source",
      ].sort(),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

it.each(["link", "postmaster.pid", "postmaster.opts", "eliza-pglite.lock"])(
  "leaves the profile untouched if a seed contains a %s",
  async (entry) => {
    const directory = await mkdtemp(join(tmpdir(), "doolittle-seed-test-"));
    try {
      const source = join(directory, "source");
      await mkdir(join(source, "global"), { recursive: true });
      await writeFile(join(source, "global", "pg_control"), "test header");
      await writeFile(join(source, "PG_VERSION"), "17");
      if (entry === "link") {
        await symlink("../untouched", join(source, "outside"), "file");
      } else {
        await writeFile(join(source, entry), "stale");
      }
      const archivePath = join(directory, "seed.tar.gz");
      await archiveClosedPgliteDataDirectory(source, archivePath);
      await expect(
        seedPgliteDataDirectory(
          join(directory, "pglite"),
          await readFile(archivePath),
        ),
      ).rejects.toThrow("does not contain a closed database");
      expect((await readdir(directory)).sort()).toEqual([
        "seed.tar.gz",
        "source",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it("bounds decompression and discards failed staging directories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "doolittle-seed-test-"));
  const dataDir = join(directory, "pglite");
  try {
    const oversized = gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1));
    await expect(
      seedPgliteDataDirectory(dataDir, oversized),
    ).rejects.toMatchObject({ code: "ERR_BUFFER_TOO_LARGE" });
    await expect(
      seedPgliteDataDirectory(dataDir, oversized.subarray(0, 32)),
    ).rejects.toMatchObject({ code: "Z_BUF_ERROR" });
    await expect(
      seedPgliteDataDirectory(dataDir, gzipSync(oversized)),
    ).rejects.toThrow("does not contain a closed database");
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("falls back to standard initialization when there is no packaged seed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "doolittle-seed-test-"));
  try {
    expect(
      await seedPackagedDesktopPglite(directory, join(directory, "pglite")),
    ).toBe(false);
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("rejects tampered archive bytes before attempting to restore a seed", () => {
  const receipt = {
    file: DESKTOP_PGLITE_SEED_FILE,
    sha256: "a".repeat(64),
    runtimeSha256: "b".repeat(64),
  } satisfies Parameters<typeof verifyDesktopPgliteSeed>[1];
  expect(() =>
    verifyDesktopPgliteSeed(
      "runtime-manifest.json",
      receipt,
      new Uint8Array([0x1f, 0x8b]),
    ),
  ).toThrow("does not match its runtime receipt");
});

it("uses the SDK cause chain when deciding whether to preserve and restart", async () => {
  const { canRecoverDesktopDatabase } = await import(
    "../../packages/agent/src/runtime/bootstrap/runtime/desktop-recovery"
  );
  const { PGLITE_ERROR_CODES, createPgliteInitError } = await import(
    "@elizaos/plugin-sql/errors"
  );
  for (const code of Object.values(PGLITE_ERROR_CODES)) {
    const cause = createPgliteInitError(code, "inner error");
    expect(
      canRecoverDesktopDatabase(
        new Error("PGlite initialization failed", { cause }),
      ),
    ).toBe(code === PGLITE_ERROR_CODES.CORRUPT_DATA);
  }
});
