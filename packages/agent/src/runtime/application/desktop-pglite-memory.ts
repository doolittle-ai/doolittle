import { createHash, randomUUID } from "node:crypto";
import { lstatSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRegularFileSync, writeVerifiedFileSync } from "@doolittle/storage";

// Pinned initdb output in UTC. PGlite writes the same machine offset to
// both timezone settings. Normalize just that pair for comparison and
// retain the original settings on disk, including across time zone changes.
const STOCK_CONFIG_SHA256 =
  "68f94f73290366961439e2987622b6cbfa04decdffc5d6eb6110468d4b3ab4ec";

function stockConfig(text: string) {
  const zone = /^log_timezone = '(Etc\/GMT(?:0|[+-](?:[1-9]|1[0-4])))'$/m.exec(
    text,
  )?.[1];
  if (!zone || !text.includes(`\ntimezone = '${zone}'\n`)) return false;
  const normalized = text
    .replace(`log_timezone = '${zone}'`, "log_timezone = 'Etc/GMT0'")
    .replace(`\ntimezone = '${zone}'`, "\ntimezone = 'Etc/GMT0'");
  return (
    createHash("sha256").update(normalized).digest("hex") ===
    STOCK_CONFIG_SHA256
  );
}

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
    const text = original.toString();
    if (!stockConfig(text)) return false;
    // PGlite runs a single backend. Keep WAL, durability, extension and
    // operator overrides (postgresql.auto.conf) exactly as provisioned.
    const tuned = text.replace(
      /^shared_buffers = 128MB/m,
      "shared_buffers = 16MB",
    );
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
