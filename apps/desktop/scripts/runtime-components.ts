import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RuntimeDependencyInventoryEntry } from "./runtime-requirements";

/** Select independent SDK capabilities when assembling a desktop installation.
 * These switches never change the primary SDK SQL adapter or its extensions. */
export function runtimeComponents(env: NodeJS.ProcessEnv = process.env) {
  return {
    pdfRasterizer: env.DOOLITTLE_DESKTOP_BUNDLE_PDF_CANVAS === "1",
    smithersPglite:
      env.DOOLITTLE_DESKTOP_BUNDLE_SMITHERS_PGLITE === "1" ||
      env.SMITHERS_DB_PROVIDER?.trim().toLowerCase() === "pglite",
  };
}

export type RuntimeComponents = ReturnType<typeof runtimeComponents>;

export function skipOptionalImport(
  components: RuntimeComponents,
  id: string,
  parent: string,
) {
  const file = parent.replaceAll("\\", "/");
  if (id === "@napi-rs/canvas" && !components.pdfRasterizer) {
    // Doolittle calls PdfService.convertPdfToTextWithOptions. Only the
    // independent page rasterizer in extractCompleteDocument needs Skia.
    return file.includes("/node_modules/@elizaos/plugin-pdf/");
  }
  if (
    !components.smithersPglite &&
    (id === "@electric-sql/pglite" || id === "@electric-sql/pglite-socket")
  ) {
    // Smithers defaults to SQLite. Its optional PGlite 0.5 driver is
    // incompatible with the 0.4 driver used by ElizaOS SQL, auth and Drizzle.
    return /\/node_modules\/(?:smthrs|@smthrs\/engine)\//u.test(file);
  }
  return false;
}

export function verifyRuntimeComponents(
  components: RuntimeComponents,
  packages: readonly RuntimeDependencyInventoryEntry[],
) {
  const versions = new Set(
    packages
      .filter(({ name }) => name === "@electric-sql/pglite")
      .map(({ version }) => version),
  );
  const names = new Set(packages.map(({ name }) => name));
  if (
    typeof components?.pdfRasterizer !== "boolean" ||
    typeof components?.smithersPglite !== "boolean" ||
    names.has("@napi-rs/canvas") !== components.pdfRasterizer ||
    names.has("@electric-sql/pglite-socket") !== components.smithersPglite ||
    versions.size !== (components.smithersPglite ? 2 : 1) ||
    ![...versions].some((version) => version.startsWith("0.4.")) ||
    names.has("@electron-internal/extract-zip")
  ) {
    throw new Error(
      "The desktop runtime dependency graph does not match its selected components.",
    );
  }
}

/** Hard links save disk blocks but Node still instantiates a module for every
 * path. Resolve from each real consumer to catch stale nested installs. */
export function verifySharedSdkDatabase(manifestPath: string) {
  const anchor = pathToFileURL(manifestPath);
  const database = "@electric-sql/pglite";
  const root = findPackageJSON(database, anchor);
  if (
    !root ||
    realpathSync(root) !==
      resolve(dirname(manifestPath), "node_modules", database, "package.json")
  ) {
    throw new Error(
      "The desktop runtime must contain its pinned SDK database.",
    );
  }
  for (const consumer of [
    "@elizaos/plugin-sql",
    "@elizaos/auth",
    "drizzle-orm",
  ]) {
    const owner = findPackageJSON(consumer, anchor);
    if (!owner || findPackageJSON(database, pathToFileURL(owner)) !== root) {
      throw new Error(
        `Unexpected private PGlite copy for ${consumer}. Reinstall from the frozen lock in a clean checkout.`,
      );
    }
  }
}
