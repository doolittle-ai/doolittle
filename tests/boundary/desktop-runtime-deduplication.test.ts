import { execFileSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  afterPack,
  deduplicateRuntimeDependencies,
} from "../../apps/desktop/scripts/deduplicate-runtime";
import { copyRuntimeTrace } from "../../apps/desktop/scripts/sdk-runtime-packages";

vi.mock(import("node:fs"), async (importOriginal) => {
  const fs = await importOriginal();
  return {
    ...fs,
    linkSync: vi.fn(fs.linkSync),
    renameSync: vi.fn(fs.renameSync),
  };
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "doolittle-shared-files-"));
  const bin = join(root, "resources", "runtime", "bin");
  const modules = join(bin, "node_modules");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  function put(path: string, contents: string) {
    const file = join(modules, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  }
  return { root, bin, modules, put };
}

it("links only staged copies even when a manifest appears more than once", () => {
  const { bin, root, put } = fixture();
  const manifest = '{"name":"dep","version":"1.0.0"}';
  const source = put("dep/index.js", "exports.id = 'dep'");
  put("dep/package.json", manifest);
  put("client/node_modules/dep/index.js", "exports.id = 'dep'");
  put("client/node_modules/dep/package.json", manifest);
  const output = join(root, "artifact");
  const { files, shared } = copyRuntimeTrace(bin, output, [
    "node_modules/dep/index.js",
    "node_modules/dep/package.json",
    "node_modules/client/node_modules/dep/index.js",
    "node_modules/client/node_modules/dep/package.json",
  ]);
  expect(files.size).toBe(4);
  expect(shared.linkedFiles).toBe(2);
  const staged = join(output, "node_modules/dep/index.js");
  expect(lstatSync(staged).nlink).toBe(2);
  expect(lstatSync(source).nlink).toBe(1);
  writeFileSync(source, "changed");
  expect(readFileSync(staged, "utf8")).toBe("exports.id = 'dep'");
});

it("stages independent files when the filesystem cannot create links", () => {
  const { bin, root, put } = fixture();
  const files = ["dep/index.js", "client/node_modules/dep/index.js"];
  for (const file of files) put(file, "identical");
  const output = join(root, "artifact");
  vi.mocked(linkSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
  });
  const { shared } = copyRuntimeTrace(
    bin,
    output,
    files.map((name) => join("node_modules", name)),
  );
  expect(shared.linkedFiles).toBe(0);
  for (const file of files) {
    const path = join(output, "node_modules", file);
    expect(lstatSync(path).nlink).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("identical");
  }
});

it("shares bytes while keeping distinct Node modules and their dependency scopes", () => {
  const { bin, put } = fixture();
  const source = "module.exports = { peer: require('peer') };\r\n";
  const outer = put("dep/index.js", source);
  const inner = put("client/node_modules/dep/index.js", source);
  put("peer/index.js", "module.exports = 'a';");
  put("client/node_modules/peer/index.js", "module.exports = 'b';");

  expect(deduplicateRuntimeDependencies(bin)).toEqual({
    linkedFiles: 1,
    sharedBytes: Buffer.byteLength(source),
  });
  expect(lstatSync(inner).ino).toBe(lstatSync(outer).ino);
  expect(readFileSync(inner, "utf8")).toBe(source);
  const load = createRequire(join(bin, "entry.cjs"));
  expect(load(outer)).not.toBe(load(inner));
  expect(load(outer).peer).toBe("a");
  expect(load(inner).peer).toBe("b");
  expect(deduplicateRuntimeDependencies(bin).linkedFiles).toBe(0);
});

it("preserves ESM import URLs and independent instances on disk", () => {
  const { bin, put } = fixture();
  const source =
    "export const id = Symbol(); export const url = import.meta.url;";
  put("dep/index.mjs", source);
  put("client/node_modules/dep/index.mjs", source);
  expect(deduplicateRuntimeDependencies(bin).linkedFiles).toBe(1);
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
       import * as a from "./node_modules/dep/index.mjs";
       import * as b from "./node_modules/client/node_modules/dep/index.mjs";
       assert.notEqual(a.id, b.id);
       assert.notEqual(a.url, b.url);`,
    ],
    { cwd: bin },
  );
});

it("compares the full payload and leaves links and executable files untouched", () => {
  const { bin, modules, put, root } = fixture();
  const prefix = "a".repeat(128 * 1024);
  put("bundle/table.data", `${prefix}x`);
  put("x/node_modules/bundle/table.data", `${prefix}y`);
  put("bundle/native.node", "same");
  put("x/node_modules/bundle/native.node", "same");
  const other = put("bundle/index.mjs", "same");
  put("x/node_modules/bundle/index.mjs", "same");
  linkSync(other, join(root, "external.mjs"));
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "data.json"), "{}");
  symlinkSync(outside, join(modules, "alias"), "junction");
  put("x/node_modules/alias/data.json", "{}");
  if (process.platform !== "win32") {
    put("bundle/main.cjs", "same");
    chmodSync(put("x/node_modules/bundle/main.cjs", "same"), 0o755);
    chmodSync(put("bundle/priv.js", "same"), 0o644);
    chmodSync(put("x/node_modules/bundle/priv.js", "same"), 0o600);
  }
  expect(deduplicateRuntimeDependencies(bin).linkedFiles).toBe(0);
  expect(lstatSync(join(outside, "data.json")).nlink).toBe(1);
});

it.each([
  { step: "linking", operation: linkSync },
  { step: "replacing", operation: renameSync },
])("preserves copies when $step is unsupported", ({ operation }) => {
  const { bin, modules, put } = fixture();
  const left = put("dep/a.js", "same");
  const right = put("x/node_modules/dep/a.js", "same");
  vi.mocked(operation).mockImplementationOnce(() => {
    throw Object.assign(new Error("unsupported"), { code: "EPERM" });
  });
  expect(deduplicateRuntimeDependencies(bin).linkedFiles).toBe(0);
  expect(readFileSync(left, "utf8")).toBe("same");
  expect(readFileSync(right, "utf8")).toBe("same");
  expect(readdirSync(modules).sort()).toEqual(["dep", "x"]);
  expect(readdirSync(bin)).toEqual(["node_modules"]);
});

it("runs after extraResources are copied into the target's resources directory", () => {
  const { put, root } = fixture();
  const data = "a".repeat(128 * 1024 + 1);
  const a = put("db/engine.wasm", data);
  const b = put("x/node_modules/db/engine.wasm", data);
  afterPack({
    appOutDir: root,
    packager: { getResourcesDir: (outDir) => join(outDir, "resources") },
  });
  expect(lstatSync(a).ino).toEqual(lstatSync(b).ino);
});
