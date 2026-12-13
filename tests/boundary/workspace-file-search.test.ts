import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { searchWorkspaceFiles } from "../../packages/agent/src/services/workspace-service/file-operations";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync) };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "doolittle-file-search-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "index.ts"), "needle\n");
  writeFileSync(join(root, "z.ts"), "NEEDLE é\r\nnext\nneedle\r");
  writeFileSync(join(root, "a.ts"), "needle\n");
  writeFileSync(join(root, ".env"), "needle");
  vi.mocked(readdirSync).mockClear();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("stops at the requested match count before reading later directories", () => {
  expect(
    searchWorkspaceFiles(root, { pattern: "needle", limit: 2 }).matches,
  ).toEqual([
    { path: "z.ts", line: 1, text: "NEEDLE é" },
    { path: "z.ts", line: 3, text: "needle\r" },
  ]);
  expect(
    searchWorkspaceFiles(root, {
      target: "files",
      pattern: "[.](ts|env)$",
      limit: 2,
    }).matches,
  ).toEqual([{ path: "z.ts" }, { path: "a.ts" }]);
  expect(vi.mocked(readdirSync).mock.calls.map(([path]) => path)).toEqual([
    root,
    root,
  ]);
});

it("preserves visibility, file ordering, trailing empty lines and fresh results", () => {
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "built.ts"), "needle");
  symlinkSync(join(root, "src"), join(root, "alias"), "junction");
  expect(
    searchWorkspaceFiles(root, { target: "files", pattern: "." }).matches,
  ).toEqual([{ path: "z.ts" }, { path: "a.ts" }, { path: "src/index.ts" }]);
  expect(
    searchWorkspaceFiles(root, { path: "src", pattern: "^$" }).matches,
  ).toEqual([{ path: "src/index.ts", line: 2, text: "" }]);
  writeFileSync(join(root, "src", "index.ts"), "literal [");
  expect(
    searchWorkspaceFiles(root, { path: "src/index.ts", pattern: "[" }).matches,
  ).toEqual([{ path: "src/index.ts", line: 1, text: "literal [" }]);
});

it("still respects the candidate budget even when none of the first files match", () => {
  for (let i = 0; i < 20; i++)
    writeFileSync(join(root, `before-${i}.ts`), "no");
  expect(
    searchWorkspaceFiles(root, { pattern: "^src/", target: "files", limit: 1 })
      .matches,
  ).toEqual([]);
  expect(
    searchWorkspaceFiles(root, { pattern: "^src/", target: "files", limit: 2 })
      .matches,
  ).toEqual([{ path: "src/index.ts" }]);
});
