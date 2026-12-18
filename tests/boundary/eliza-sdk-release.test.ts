import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkElizaSdkRelease } from "../../scripts/check-eliza-sdk-release";
import { overlayWorktreeNodeModules } from "../../scripts/overlay-worktree-node-modules";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "doolittle-sdk-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const core = "@elizaos/core";
const skills = "@elizaos/skills";
const pin = "2.0.5";
const exception = "2.0.11-beta.7";
const commit = "a".repeat(40);

function fixture(root = join(directory, "main")) {
  const manifest = {
    name: "doolittle",
    version: "0.1.5",
    workspaces: ["apps/*"],
    elizaSdk: {
      channel: "stable",
      version: pin,
      commit,
      packageVersions: { [skills]: exception },
    },
    overrides: {
      [core]: pin,
      [skills]: exception,
      [`${core}>@elizaos/unused`]: "-",
    },
  };
  const cli = {
    name: "@doolittle/cli",
    version: manifest.version,
    dependencies: { [core]: pin, [skills]: exception },
  };
  const installed = {
    name: core,
    version: pin,
    gitHead: commit,
    main: "index.js",
  };
  const resolution = {
    integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
  };
  const edge = { specifier: pin, version: `${pin}(peer@1.0.0)` };
  const snapshot = { dependencies: { [skills]: exception } };
  const lock = {
    overrides: { ...manifest.overrides },
    importers: {
      ".": {},
      "apps/cli": {
        dependencies: {
          [core]: edge,
          [skills]: { specifier: exception, version: exception },
        },
      },
    },
    packages: {
      [`${core}@${pin}`]: { resolution },
      [`${skills}@${exception}`]: { resolution: { ...resolution } },
    },
    snapshots: {
      [`${core}@${edge.version}`]: snapshot,
      [`${skills}@${exception}`]: {},
    },
  };
  function write(path: string, data: unknown) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  }
  function save() {
    write("package.json", manifest);
    write("apps/cli/package.json", cli);
    write("nub.lock", lock);
  }
  save();
  write(`node_modules/${core}/package.json`, installed);
  write(`node_modules/${core}/index.js`, "entry");
  write(`node_modules/${skills}/package.json`, {
    name: skills,
    version: exception,
    gitHead: "b".repeat(40),
  });
  return {
    root,
    manifest,
    cli,
    installed,
    resolution,
    edge,
    snapshot,
    write,
    save,
  };
}

it("accepts exact SDK exceptions, peer contexts and shared worktree installations", () => {
  const { root } = fixture();
  expect(checkElizaSdkRelease(root)).toContain("2 locked registry packages");
  const worktree = fixture(join(directory, "worktree")).root;
  rmSync(join(worktree, "node_modules"), { recursive: true });
  expect(overlayWorktreeNodeModules(root, worktree).warnings).toEqual([]);
  expect(checkElizaSdkRelease(worktree)).toContain("2 verified installs");
});

it.each(["workspace:2.0.5", "file:../local.tgz", "^2.0.5", "latest"])(
  "rejects direct SDK specifier %s even when the install matches",
  (version) => {
    const { root, cli, save } = fixture();
    cli.dependencies[core] = version;
    save();
    expect(() => checkElizaSdkRelease(root)).toThrow(
      "dependencies.@elizaos/core must pin",
    );
  },
);

it("rejects an incorrect root override for a reviewed exception", () => {
  const { root, manifest, save } = fixture();
  manifest.overrides[skills] = "latest";
  save();
  expect(() => checkElizaSdkRelease(root)).toThrow(
    "overrides must pin @elizaos/skills",
  );
});

it.each([{ integrity: "sha512-invalid" }, { tarball: "file:local.tgz" }])(
  "rejects invalid distribution provenance %o",
  (patch) => {
    const { root, resolution, save } = fixture();
    Object.assign(resolution, patch);
    save();
    expect(() => checkElizaSdkRelease(root)).toThrow("SHA-512 integrity");
  },
);

it("rejects linked dependencies and dangling peer snapshots in the lock graph", () => {
  const { root, edge, snapshot, save } = fixture();
  snapshot.dependencies[skills] = "link:../../packages/skills";
  edge.version = `${pin}(peer@2.0.0)`;
  save();
  expect(() => checkElizaSdkRelease(root)).toThrow(
    /must resolve @elizaos\/skills.*\n.*must resolve @elizaos\/core/u,
  );
});

it("checks the SDK actually loaded from a nested installation", () => {
  const { root, installed, write } = fixture();
  write(`apps/cli/node_modules/${core}/package.json`, {
    ...installed,
    gitHead: "b".repeat(40),
  });
  expect(() => checkElizaSdkRelease(root)).toThrow("gitHead differs");
});

it("checks transitive SDK copies even when the workspace loads the correct version", () => {
  const { root, write } = fixture();
  write(`node_modules/${core}/node_modules/${skills}/package.json`, {
    name: skills,
    version: "2.0.0",
  });
  expect(() => checkElizaSdkRelease(root)).toThrow(
    `must contain ${skills}@${exception}`,
  );
});

it("rejects a local SDK checkout even when its version and commit agree", () => {
  const { root } = fixture();
  const location = join(root, "node_modules", core);
  renameSync(location, join(root, "clone"));
  symlinkSync(join(root, "clone"), location, "dir");
  expect(() => checkElizaSdkRelease(root)).toThrow(
    "outside a registry install",
  );
});
