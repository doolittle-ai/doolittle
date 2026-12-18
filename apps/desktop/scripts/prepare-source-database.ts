import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_PGLITE_SEED_BYTES,
  validateDesktopPgliteSeedReceipt,
  verifyDesktopPgliteSeed,
} from "@doolittle/agent/runtime/bootstrap/runtime/desktop-database-seed";
import { readRegularFileSync } from "@doolittle/storage";
import { buildDatabaseSeed } from "./build-database-seed";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const anchor = resolve(root, "package.json");
const output = resolve(root, "apps/cli/dist");
const receiptPath = resolve(output, "desktop-seed.json");

function currentSeed() {
  try {
    const receipt = validateDesktopPgliteSeedReceipt(
      JSON.parse(readRegularFileSync(receiptPath, 4096).toString("utf8"))
        .pgliteSeed,
    );
    if (!receipt) return false;
    verifyDesktopPgliteSeed(
      anchor,
      receipt,
      readRegularFileSync(resolve(output, receipt.file), MAX_PGLITE_SEED_BYTES),
    );
    return true;
  } catch {
    return false;
  }
}

// Never reuse an archive across SQL package changes. Linked worktrees with
// external SDK overlays fall back to the SDK's normal first open.
if (!currentSeed()) {
  mkdirSync(output, { recursive: true });
  const staging = mkdtempSync(resolve(output, ".desktop-seed-"));
  try {
    const pgliteSeed = await buildDatabaseSeed(staging, anchor);
    const receipt = resolve(staging, "desktop-seed.json");
    writeFileSync(receipt, JSON.stringify({ pgliteSeed }));
    renameSync(
      resolve(staging, pgliteSeed.file),
      resolve(output, pgliteSeed.file),
    );
    renameSync(receipt, receiptPath);
  } catch (error) {
    console.warn(
      "Desktop will use normal SDK database initialization.",
      error instanceof Error ? error.message : "",
    );
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
