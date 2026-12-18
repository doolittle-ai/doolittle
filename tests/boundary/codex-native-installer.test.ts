import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { create } from "tar";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CODEX_NATIVE_PACKAGE,
  CODEX_NATIVE_VERSION,
  codexNativeRelease,
  ensureCodexNativeCli,
} from "../../packages/agent/src/runtime/native/coding-delegation/codex-native";

import * as models from "../../packages/agent/src/runtime/native/coding-delegation/model";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixtureRoot() {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "doolittle-codex-native-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function packageArchive(
  root: string,
  options: { hostileLink?: boolean; wrongVersion?: boolean } = {},
) {
  const release = codexNativeRelease();
  if (!release) throw new Error("unsupported test platform");
  const source = join(root, "archive-source");
  const packageDir = join(source, "package");
  const executable = join(
    packageDir,
    "vendor",
    release.targetTriple,
    "bin",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: CODEX_NATIVE_PACKAGE,
      version: options.wrongVersion ? "0.0.0-invalid" : release.packageVersion,
      os: [release.platform],
      cpu: [release.arch],
    }),
  );
  writeFileSync(executable, "fixture native executable\n");
  chmodSync(executable, 0o755);
  if (options.hostileLink) {
    symlinkSync(root, join(packageDir, "hostile-link"), "junction");
  }
  const resources = join(
    dirname(dirname(executable)),
    "codex-resources",
    "voice",
  );
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, "demo"), "unused");
  const archive = join(root, "fixture.tgz");
  await create(
    {
      cwd: source,
      file: archive,
      gzip: true,
      portable: true,
      strict: true,
    },
    ["package"],
  );
  const bytes = readFileSync(archive);
  return {
    archive,
    bytes,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    release,
  };
}

function responseFetch(bytes: Uint8Array) {
  return vi.fn(
    async () => new Response(new Uint8Array(bytes), { status: 200 }),
  ) as unknown as typeof fetch;
}

describe("pinned Codex native release metadata", () => {
  it("matches the exact platform package integrities recorded in nub.lock", () => {
    const lock = readFileSync("nub.lock", "utf8");
    for (const platform of ["darwin", "linux", "win32"] as const) {
      for (const arch of ["arm64", "x64"] as const) {
        const release = codexNativeRelease(platform, arch);
        expect(release).toBeDefined();
        const key = `@openai/codex-${platform}-${arch}@${CODEX_NATIVE_VERSION}-${platform}-${arch}':`;
        const at = lock.indexOf(key);
        expect(at, key).toBeGreaterThanOrEqual(0);
        expect(lock.slice(at, at + 320)).toContain(
          `integrity: ${release?.integrity}`,
        );
        expect(release?.tarballUrl).toBe(
          `https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_NATIVE_VERSION}-${platform}-${arch}.tgz`,
        );
      }
    }
  });
});

function input(root: string, fetchImplementation: typeof fetch) {
  return {
    stateDir: join(root, "profile", "plugin-acp"),
    adapterPath: join(root, "missing-adapter.js"),
    dependencies: { fetchImplementation },
    allowDownload: true,
  };
}

it("admits only an integrity-matching archive and serializes concurrent installers", async () => {
  const root = fixtureRoot();
  const fixture = await packageArchive(root);
  // Replace release metadata only inside the test; no runtime digest override.
  vi.spyOn(models, "codexNativeRelease").mockReturnValue({
    ...fixture.release,
    integrity: fixture.integrity,
  });
  const download = responseFetch(fixture.bytes);
  const params = input(root, download);
  const cache = join(params.stateDir, "native", "codex");
  const stale = join(cache, ".install-o7CY92");
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(cache, ".install.sqlite"), "");
  const [first, second] = await Promise.all([
    ensureCodexNativeCli(params),
    ensureCodexNativeCli(params),
  ]);
  expect(first.executable).toBe(second.executable);
  expect(first.source).toBe("managed");
  expect(readFileSync(first.executable, "utf8")).toBe(
    "fixture native executable\n",
  );
  expect(existsSync(stale)).toBe(false);
  expect(
    existsSync(join(dirname(dirname(first.executable)), "codex-resources")),
  ).toBe(false);
  expect(download).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledWith(
    fixture.release.tarballUrl,
    expect.objectContaining({
      redirect: "error",
      credentials: "omit",
      signal: expect.any(AbortSignal),
    }),
  );
  await expect(
    ensureCodexNativeCli({ ...params, allowDownload: false }),
  ).resolves.toMatchObject({ executable: first.executable });
  const linkedManifest = join(root, "linked-managed-manifest");
  linkSync(
    join(cache, fixture.release.packageVersion, "package.json"),
    linkedManifest,
  );
  await expect(ensureCodexNativeCli(params)).rejects.toThrow(
    "pinned Codex native",
  );
  rmSync(linkedManifest);
  writeFileSync(first.executable, "changed\n");
  await expect(ensureCodexNativeCli(params)).rejects.toThrow(
    "pinned Codex native",
  );
  expect(download).toHaveBeenCalledTimes(1);
});

it.each(["integrity", "link", "version"] as const)(
  "rejects an invalid archive %s before publishing",
  async (kind) => {
    const root = fixtureRoot();
    const fixture = await packageArchive(root, {
      hostileLink: kind === "link",
      wrongVersion: kind === "version",
    });
    if (kind !== "integrity")
      vi.spyOn(models, "codexNativeRelease").mockReturnValue({
        ...fixture.release,
        integrity: fixture.integrity,
      });
    const params = input(root, responseFetch(fixture.bytes));
    await expect(ensureCodexNativeCli(params)).rejects.toThrow(
      "pinned Codex native",
    );
    expect(readdirSync(join(params.stateDir, "native", "codex"))).toEqual([
      ".install.sqlite",
    ]);
  },
);

it("leaves PATH and CODEX_PATH untouched and never probes a local executable", async () => {
  const root = fixtureRoot();
  const marker = join(root, "ran");
  const candidate = join(
    root,
    process.platform === "win32" ? "codex.cmd" : "codex",
  );
  writeFileSync(
    candidate,
    process.platform === "win32"
      ? `@echo ran > "${marker}"`
      : `#!/bin/sh\necho ran > "${marker}"\necho codex-cli ${CODEX_NATIVE_VERSION}\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", root);
  vi.stubEnv("CODEX_PATH", candidate);
  const download = responseFetch(new Uint8Array());
  const params = input(root, download);
  await expect(
    ensureCodexNativeCli({ ...params, allowDownload: false }),
  ).rejects.toThrow("pinned Codex native");
  expect(existsSync(params.stateDir)).toBe(false);
  expect(download).not.toHaveBeenCalled();
  await expect(ensureCodexNativeCli(params)).rejects.toThrow(
    "pinned Codex native",
  );
  expect(download).toHaveBeenCalledTimes(1);
  expect(existsSync(marker)).toBe(false);
});

it("stops active downloads on cancellation and leaves no published or partial package", async () => {
  const root = fixtureRoot();
  const controller = new AbortController();
  let began!: () => void;
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const params = input(
    root,
    vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              began();
            },
          }),
        ),
    ) as unknown as typeof fetch,
  );
  const pending = ensureCodexNativeCli({
    ...params,
    signal: controller.signal,
  });
  await started;
  controller.abort(new Error("operator cancelled"));
  await expect(pending).rejects.toThrow("operator cancelled");
  await expect(
    ensureCodexNativeCli({ ...params, signal: controller.signal }),
  ).rejects.toThrow("operator cancelled");
  expect(params.dependencies.fetchImplementation).toHaveBeenCalledTimes(1);
  expect(readdirSync(join(params.stateDir, "native", "codex"))).toEqual([
    ".install.sqlite",
  ]);
});

it.each([302, 200])(
  "refuses redirected or oversized responses (%s)",
  async (status) => {
    const root = fixtureRoot();
    const cancel = vi.fn();
    const params = input(
      root,
      vi.fn(
        async () =>
          new Response(new ReadableStream({ cancel }), {
            status,
            headers:
              status === 200
                ? { "content-length": String(300 * 1024 * 1024) }
                : { location: "https://example.invalid" },
          }),
      ) as unknown as typeof fetch,
    );
    await expect(ensureCodexNativeCli(params)).rejects.toThrow(
      "pinned Codex native",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(readdirSync(join(params.stateDir, "native", "codex"))).toEqual([
      ".install.sqlite",
    ]);
  },
);

it("rejects linked profile ancestors before downloading", async () => {
  const root = fixtureRoot();
  const download = responseFetch(new Uint8Array());
  const params = input(root, download);
  mkdirSync(params.stateDir, { recursive: true });
  symlinkSync(root, join(params.stateDir, "native"), "junction");
  await expect(ensureCodexNativeCli(params)).rejects.toThrow(
    "pinned Codex native",
  );
  expect(download).not.toHaveBeenCalled();
});

it("reuses only a platform package installed within the adapter's own dependency tree", async () => {
  const root = fixtureRoot();
  const release = codexNativeRelease();
  if (!release) throw new Error("unsupported test platform");
  const modules = join(root, "node_modules");
  const adapter = join(
    modules,
    "@agentclientprotocol",
    "codex-acp",
    "dist",
    "index.js",
  );
  const launcher = join(modules, "@openai", "codex", "bin", "codex.js");
  const platformPackage = join(modules, release.platformPackageName);
  const executable = join(
    platformPackage,
    "vendor",
    release.targetTriple,
    "bin",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  for (const file of [adapter, launcher, executable]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "fixture\n", { mode: 0o755 });
  }
  writeFileSync(
    join(platformPackage, "package.json"),
    JSON.stringify({
      name: release.packageName,
      version: release.packageVersion,
      os: [release.platform],
      cpu: [release.arch],
    }),
  );
  const download = responseFetch(new Uint8Array());
  const params = { ...input(root, download), adapterPath: adapter };
  linkSync(
    join(platformPackage, "package.json"),
    join(root, "linked-bundled-manifest"),
  );
  linkSync(executable, join(root, "linked-bundled-binary"));
  await expect(ensureCodexNativeCli(params)).resolves.toMatchObject({
    source: "bundled",
    executable,
  });
  expect(download).not.toHaveBeenCalled();
  expect(existsSync(params.stateDir)).toBe(false);
});
