import { createHash, randomUUID } from "node:crypto";
import { lstatSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRegularFileSync, writeVerifiedFileSync } from "@doolittle/storage";

// Exact initdb output in the pinned desktop seed. Leave any edited config,
// other PostgreSQL version or external database under its owner's control.
const STOCK_CONFIG_SHA256 =
  "189a5669b8208da03c25a8b7a36f2b0758ffd5c76b054be86d4c4fc2d2eab08b";

export function tuneDesktopPglite(dataDir: string, database: string) {
  if (resolve(database) !== resolve(dataDir, "pglite")) return false;
  const file = join(database, "postgresql.conf");
  try {
    if (
      !lstatSync(database).isDirectory() ||
      lstatSync(join(database, "eliza-pglite.lock"), { throwIfNoEntry: false })
    )
      return false;
    const original = readRegularFileSync(file, 64 * 1024, { singleLink: true });
    if (
      createHash("sha256").update(original).digest("hex") !==
      STOCK_CONFIG_SHA256
    )
      return false;
    // PGlite runs a single backend. Keep WAL, durability, extension and
    // operator overrides (postgresql.auto.conf) exactly as provisioned.
    const tuned = original
      .toString()
      .replace(/^shared_buffers = 128MB/m, "shared_buffers = 16MB");
    const temporary = join(database, `.doolittle-${randomUUID()}.tmp`);
    try {
      writeVerifiedFileSync(temporary, Buffer.from(tuned));
      if (
        !readRegularFileSync(file, 64 * 1024, { singleLink: true }).equals(
          original,
        )
      )
        return false;
      renameSync(temporary, file);
      return true;
    } finally {
      rmSync(temporary, { force: true });
    }
  } catch {
    // The SDK owns database startup and recovery, including absent clusters.
    return false;
  }
}
