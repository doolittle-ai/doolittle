import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { readRegularFileSync } from "@doolittle/storage";

import { type CodexNativeRelease, codexNativeRelease } from "./model";

export {
  CODEX_NATIVE_PACKAGE,
  CODEX_NATIVE_REGISTRY,
  CODEX_NATIVE_VERSION,
  type CodexNativeRelease,
  codexNativeRelease,
} from "./model";

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
// The pinned Windows x64 tarball contains 540,421,759 uncompressed bytes.
const MAX_UNPACKED_BYTES = 544 * 1024 * 1024;
const MAX_ENTRIES = 512;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const RECEIPT = ".doolittle-codex-native.json";

export interface CodexNativeResolution {
  executable: string;
  source: "bundled" | "managed";
  release: CodexNativeRelease;
  installDirectory?: string;
}

export interface CodexNativeInstallerDependencies {
  fetchImplementation?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
}

function ordinaryDirectory(directory: string): boolean {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory()) {
    throw new Error("The pinned Codex native installation path is unsafe.");
  }
  return true;
}

function managedRoot(stateDir: string, create: boolean): string | undefined {
  if (!isAbsolute(stateDir))
    throw new Error("The pinned Codex native profile must be absolute.");
  const root = join(stateDir, "native", "codex");
  // Check every directory below the profile boundary before descending.
  for (const directory of [dirname(stateDir), stateDir, dirname(root), root]) {
    if (ordinaryDirectory(directory)) continue;
    if (!create) return undefined;
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!ordinaryDirectory(directory))
      throw new Error("The pinned Codex native installation is unavailable.");
  }
  return root;
}

function readMetadata(directory: string, name: string, singleLink = true) {
  return JSON.parse(
    readRegularFileSync(join(directory, name), 16 * 1024, {
      singleLink,
    }).toString("utf8"),
  ) as Record<string, unknown>;
}

function validatePackageTree(
  directory: string,
  release: CodexNativeRelease,
  source: CodexNativeResolution["source"] = "managed",
): string {
  const vendor = join(directory, "vendor");
  const target = join(vendor, release.targetTriple);
  const bin = join(target, "bin");
  if (![directory, vendor, target, bin].every(ordinaryDirectory))
    throw new Error("The pinned Codex native package layout is invalid.");
  // Package managers may hard-link the installed package to their cache.
  // Files unpacked in the writable profile must be private to that profile.
  const manifest = readMetadata(
    directory,
    "package.json",
    source === "managed",
  );
  if (
    manifest.name !== release.packageName ||
    manifest.version !== release.packageVersion ||
    !Array.isArray(manifest.os) ||
    manifest.os.length !== 1 ||
    manifest.os[0] !== release.platform ||
    !Array.isArray(manifest.cpu) ||
    manifest.cpu.length !== 1 ||
    manifest.cpu[0] !== release.arch
  )
    throw new Error("The pinned Codex native package identity is invalid.");

  for (const path of [bin, join(target, "codex-path")]) {
    if (!ordinaryDirectory(path)) continue;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (
        !entry.isFile() ||
        (source === "managed" && lstatSync(join(path, entry.name)).nlink !== 1)
      )
        throw new Error("The pinned Codex native helper is unsafe.");
    }
  }
  const executable = join(
    bin,
    release.platform === "win32" ? "codex.exe" : "codex",
  );
  const info = lstatSync(executable);
  if (
    !info.isFile() ||
    !info.size ||
    info.size > MAX_UNPACKED_BYTES ||
    (release.platform !== "win32" && (info.mode & 0o7100) !== 0o100)
  )
    throw new Error("The pinned Codex native executable is missing or unsafe.");
  return executable;
}

/** Only look beside the installed adapter. Never run a PATH candidate or a version probe. */
export function bundledCodexNativeExecutable(
  adapterPath: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CodexNativeResolution | undefined {
  const release = codexNativeRelease(platform, arch);
  const marker = `${sep}node_modules${sep}@agentclientprotocol${sep}codex-acp${sep}`;
  const index = adapterPath.lastIndexOf(marker);
  if (!release || index < 0) return undefined;
  const modules = join(adapterPath.slice(0, index), "node_modules");
  let directory: string;
  try {
    const launcher = createRequire(adapterPath).resolve(
      "@openai/codex/bin/codex.js",
    );
    directory = dirname(
      createRequire(launcher).resolve(
        `${release.platformPackageName}/package.json`,
      ),
    );
  } catch {
    return undefined;
  }
  const path = relative(modules, directory);
  if (path.startsWith("..") || isAbsolute(path)) return undefined;
  let current = modules;
  for (const component of path.split(sep)) {
    current = join(current, component);
    if (!ordinaryDirectory(current)) return undefined;
  }
  return {
    executable: validatePackageTree(directory, release, "bundled"),
    source: "bundled",
    release,
    installDirectory: directory,
  };
}

function readManagedInstallation(root: string, release: CodexNativeRelease) {
  const directory = join(root, release.packageVersion);
  if (!ordinaryDirectory(directory)) return undefined;
  const receipt = readMetadata(directory, RECEIPT);
  if (
    receipt.schema !== 2 ||
    receipt.packageName !== release.packageName ||
    receipt.packageVersion !== release.packageVersion ||
    receipt.platformPackageName !== release.platformPackageName ||
    receipt.targetTriple !== release.targetTriple ||
    receipt.integrity !== release.integrity ||
    typeof receipt.binarySha256 !== "string"
  )
    throw new Error("The pinned Codex native installation receipt is invalid.");
  return {
    executable: validatePackageTree(directory, release),
    source: "managed" as const,
    release,
    installDirectory: directory,
    binarySha256: receipt.binarySha256,
  };
}

// Check the executable once per file generation. A prompt following an ACP
// spawn should not re-read a 300+ MiB binary. Never buffer the whole file.
let verified: { key: string; digest: string } | undefined;
async function binaryDigest(path: string, signal: AbortSignal) {
  const identity = () => {
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size > MAX_UNPACKED_BYTES)
      throw new Error("The pinned Codex native executable is unsafe.");
    return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(
      ":",
    );
  };
  const key = identity();
  if (verified?.key === key) return verified.digest;
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path, {
    signal,
    highWaterMark: 256 * 1024,
  })) {
    size += chunk.length;
    if (size > MAX_UNPACKED_BYTES)
      throw new Error("The pinned Codex native executable is too large.");
    hash.update(chunk);
  }
  if (key !== identity())
    throw new Error(
      "The pinned Codex native executable changed while validating.",
    );
  const digest = hash.digest("hex");
  verified = { key, digest };
  return digest;
}

async function downloadPinnedArchive(
  release: CodexNativeRelease,
  destination: string,
  fetchImplementation: typeof fetch,
  signal: AbortSignal,
) {
  const response = await fetchImplementation(release.tarballUrl, {
    redirect: "error",
    credentials: "omit",
    signal,
  });
  if (
    signal.aborted ||
    response.status !== 200 ||
    !response.body ||
    response.redirected ||
    (response.url && response.url !== release.tarballUrl) ||
    Number(response.headers.get("content-length")) > MAX_ARCHIVE_BYTES
  ) {
    await response.body?.cancel();
    throw new Error("The pinned Codex native download was refused.");
  }
  const hash = createHash("sha512");
  let bytes = 0;
  await pipeline(
    Readable.fromWeb(response.body as ReadableStream<Uint8Array>, { signal }),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.byteLength;
        if (bytes > MAX_ARCHIVE_BYTES)
          return callback(
            new Error("The pinned Codex native archive is too large."),
          );
        hash.update(chunk);
        callback(null, chunk);
      },
    }),
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    { signal },
  );
  if (`sha512-${hash.digest("base64")}` !== release.integrity)
    throw new Error("The pinned Codex native archive integrity did not match.");
}

async function unpackPinnedArchive(
  release: CodexNativeRelease,
  archive: string,
  staged: string,
  signal: AbortSignal,
) {
  const { extract } = await import("tar");
  const paths = new Set<string>();
  let totalBytes = 0;
  const target = `package/vendor/${release.targetTriple}/`;
  await extract({
    input: createReadStream(archive, { signal }),
    cwd: staged,
    keep: true,
    maxDepth: 8,
    noMtime: true,
    preserveOwner: false,
    strict: true,
    filter: (path, entry) => {
      signal.throwIfAborted();
      const normalized = path.replace(/\/+$/u, "");
      const parts = normalized.split("/");
      if (
        parts[0] !== "package" ||
        parts.some(
          (part) => !/^[\w.+@-]+$/u.test(part) || part === "." || part === "..",
        ) ||
        paths.has(normalized.toLowerCase()) ||
        (entry.type !== "File" && entry.type !== "Directory") ||
        ((entry.mode ?? 0) & 0o7000) !== 0 ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        paths.size >= MAX_ENTRIES ||
        totalBytes + entry.size > MAX_UNPACKED_BYTES
      )
        throw new Error(
          "The pinned Codex native archive contains unsafe entries.",
        );
      paths.add(normalized.toLowerCase());
      totalBytes += entry.size;
      // Match the desktop distribution. ACP never requests the voice runtime.
      return (
        /^package\/(?:package\.json|README\.md|LICENSE(?:\.md)?)$/u.test(
          path,
        ) ||
        (path.startsWith(target) &&
          /^(?:(?:bin|codex-path)\/[^/]+|codex-package\.json)$/u.test(
            path.slice(target.length),
          ))
      );
    },
  });
}

// An OS-owned SQLite transaction serializes different desktop processes and
// worker isolates. Closing the handle or a process exit releases it, so a
// leftover file never becomes a stale lock that blocks a future install.
async function withInstallLock<T>(
  root: string,
  signal: AbortSignal,
  install: () => Promise<T>,
) {
  const path = join(root, ".install.sqlite");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1))
    throw new Error("The pinned Codex native lock is unsafe.");
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        await delay(125, undefined, { signal });
      }
    }
    // Previous crashes may have interrupted a private, unpublished stage.
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.install-[a-zA-Z0-9]{6}$/u.test(entry.name))
        await rm(join(root, entry.name), { recursive: true });
    }
    return await install();
  } finally {
    lock.close();
  }
}

async function installManagedCodex(
  root: string,
  release: CodexNativeRelease,
  fetchImplementation: typeof fetch,
  signal: AbortSignal,
) {
  return withInstallLock(root, signal, async () => {
    signal.throwIfAborted();
    const existing = readManagedInstallation(root, release);
    if (existing) return existing;
    const staged = mkdtempSync(join(root, ".install-"));
    try {
      const archive = join(staged, "codex.tgz");
      await downloadPinnedArchive(
        release,
        archive,
        fetchImplementation,
        signal,
      );
      signal.throwIfAborted();
      await unpackPinnedArchive(release, archive, staged, signal);
      const directory = join(staged, "package");
      const executable = validatePackageTree(directory, release);
      const binarySha256 = await binaryDigest(executable, signal);
      const receipt = { schema: 2, ...release, binarySha256 };
      writeFileSync(join(directory, RECEIPT), JSON.stringify(receipt), {
        flag: "wx",
        mode: 0o600,
      });
      signal.throwIfAborted();
      const published = join(root, release.packageVersion);
      renameSync(directory, published);
      const installed = readManagedInstallation(root, release);
      if (!installed)
        throw new Error("The pinned Codex native install did not activate.");
      return installed;
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  });
}

/** Resolve only the bundled optional package or the profile's pinned copy. */
export async function ensureCodexNativeCli(input: {
  stateDir: string;
  adapterPath: string;
  signal?: AbortSignal;
  allowDownload?: boolean;
  dependencies?: CodexNativeInstallerDependencies;
}): Promise<CodexNativeResolution> {
  input.signal?.throwIfAborted();
  const platform = input.dependencies?.platform ?? process.platform;
  const arch = input.dependencies?.arch ?? process.arch;
  const release = codexNativeRelease(platform, arch);
  if (!release)
    throw new Error(`Codex native CLI is unsupported on ${platform}/${arch}.`);
  const timeout = AbortSignal.timeout(INSTALL_TIMEOUT_MS);
  const signal = input.signal
    ? AbortSignal.any([input.signal, timeout])
    : timeout;
  try {
    const bundled = bundledCodexNativeExecutable(
      input.adapterPath,
      platform,
      arch,
    );
    if (bundled) return bundled;
    const root = managedRoot(input.stateDir, input.allowDownload === true);
    if (!root) throw new Error("Codex is unavailable offline.");
    let managed = readManagedInstallation(root, release);
    if (!managed) {
      if (!input.allowDownload)
        throw new Error("Codex is unavailable offline.");
      managed = await installManagedCodex(
        root,
        release,
        input.dependencies?.fetchImplementation ?? fetch,
        signal,
      );
    }
    if (
      (await binaryDigest(managed.executable, signal)) !== managed.binarySha256
    )
      throw new Error("The managed Codex executable has changed.");
    signal.throwIfAborted();
    return managed;
  } catch (error) {
    input.signal?.throwIfAborted();
    throw new Error(
      "Could not install or verify the pinned Codex native CLI.",
      { cause: error },
    );
  }
}
