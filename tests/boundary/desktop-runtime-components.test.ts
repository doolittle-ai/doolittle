import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  runtimeComponents,
  skipOptionalImport,
  verifyRuntimeComponents,
  verifyRuntimeImports,
} from "../../apps/desktop/scripts/runtime-components";

const sdk = { name: "@electric-sql/pglite", version: "0.4.6" };
const smithers = [
  { ...sdk, version: "0.5.17" },
  { name: "@electric-sql/pglite-socket", version: "0.5.17" },
];
const renderer = { name: "@napi-rs/canvas", version: "0.1.100" };

it("keeps SQL, auth, vector and Drizzle imports and omits only optional SDK drivers", () => {
  const minimal = runtimeComponents({});
  for (const owner of [
    "@elizaos/plugin-sql",
    "@elizaos/auth",
    "drizzle-orm",
    "other",
  ]) {
    for (const id of [
      sdk.name,
      `${sdk.name}/vector`,
      `${sdk.name}/contrib/pg_trgm`,
    ]) {
      expect(
        skipOptionalImport(
          minimal,
          id,
          `/app/node_modules/${owner}/dist/index.js`,
        ),
      ).toBe(false);
    }
  }
  for (const owner of ["smthrs", "@smthrs/engine"]) {
    for (const { name } of smithers)
      expect(
        skipOptionalImport(
          minimal,
          name,
          `C:\\app\\node_modules\\${owner}\\dist\\index.js`,
        ),
      ).toBe(true);
  }
  expect(
    skipOptionalImport(
      minimal,
      renderer.name,
      "/app/node_modules/@elizaos/plugin-pdf/dist/index.js",
    ),
  ).toBe(true);
  expect(
    skipOptionalImport(
      minimal,
      renderer.name,
      "/app/node_modules/some-other-package/index.js",
    ),
  ).toBe(false);
  verifyRuntimeComponents(minimal, [sdk, sdk]);
  expect(() => verifyRuntimeComponents(minimal, [sdk, ...smithers])).toThrow();
  expect(() => verifyRuntimeComponents(minimal, [sdk, renderer])).toThrow();
});

it("installs the two optional components independently and checks the manifest", () => {
  const render = runtimeComponents({
    DOOLITTLE_DESKTOP_BUNDLE_PDF_CANVAS: "1",
  });
  const sql = runtimeComponents({ SMITHERS_DB_PROVIDER: "pglite" });
  verifyRuntimeComponents(render, [sdk, renderer]);
  verifyRuntimeComponents(sql, [sdk, ...smithers]);
  expect(
    skipOptionalImport(
      render,
      renderer.name,
      "/app/node_modules/@elizaos/plugin-pdf/dist/index.js",
    ),
  ).toBe(false);
  expect(
    skipOptionalImport(sql, sdk.name, "/app/node_modules/smthrs/src/create.js"),
  ).toBe(false);
  expect(() => verifyRuntimeComponents(sql, [sdk])).toThrow();
  expect(() => verifyRuntimeComponents(render, [sdk])).toThrow();
  expect(() => verifyRuntimeComponents(sql, smithers)).toThrow();
});

it("checks the staged SDK subpath and rejects checkout-only dependencies", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-import-"));
  try {
    const output = join(root, "build");
    const manifest = join(output, "runtime-manifest.json");
    for (const [directory, name] of [
      [output, "@elizaos/skills"],
      [root, "unstaged"],
    ]) {
      const pkg = join(directory, "node_modules", name);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({ name, exports: { "./*": "./*.js" } }),
      );
      writeFileSync(join(pkg, "index.js"), "");
    }
    verifyRuntimeImports(manifest, ["@elizaos/skills/index"]);
    expect(() =>
      verifyRuntimeImports(manifest, ["@elizaos/skills/missing"]),
    ).toThrow(/missing dynamic CommonJS/);
    expect(() => verifyRuntimeImports(manifest, ["unstaged/index"])).toThrow(
      /outside the packaged runtime/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
