import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type { AfterPackContext } from "electron-builder";

const unsupportedLinkErrors = new Set([
  "EACCES",
  "EBUSY",
  "EINVAL",
  "EMLINK",
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
  "EXDEV",
]);

// Compare even large WebAssembly and data files with bounded memory.
function sameContents(a: string, b: string, size: number, buffer: Buffer) {
  const left = buffer.subarray(0, buffer.length / 2);
  const right = buffer.subarray(left.length);
  const first = openSync(a, "r");
  try {
    const second = openSync(b, "r");
    try {
      for (let offset = 0; offset < size; offset += left.length) {
        const length = Math.min(left.length, size - offset);
        if (
          readSync(first, left, 0, length, offset) !== length ||
          readSync(second, right, 0, length, offset) !== length ||
          left.compare(right, 0, length, 0, length) !== 0
        ) {
          return false;
        }
      }
      return true;
    } finally {
      closeSync(second);
    }
  } finally {
    closeSync(first);
  }
}

// Never remove a working file until the replacement exists. Installers that
// expand links into independent copies still get the same ordinary files.
function linkCopy(source: string, target: string, temporary?: string) {
  let cleanup = false;
  try {
    linkSync(source, temporary ?? target);
    if (temporary) {
      cleanup = true;
      renameSync(temporary, target);
    }
    return true;
  } catch (error) {
    if (cleanup && temporary) unlinkSync(temporary);
    if (
      unsupportedLinkErrors.has((error as NodeJS.ErrnoException).code ?? "")
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Share immutable dependency bytes within a single staging tree. Symlinking
 * duplicate packages would change Node's cache keys and dependency lookup.
 * Keep separate paths, skip existing links and leave signed binaries alone.
 */
export function createRuntimeFileCopier(runtimeBin: string) {
  const temporary = join(runtimeBin, `.dedup-${randomUUID()}`);
  const candidates = new Map<string, string[]>();
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const stats = { linkedFiles: 0, sharedBytes: 0 };

  function share(source: string, target: string) {
    if (!/\.(?:[cm]?js|json|wasm|data)$/u.test(target)) return false;
    const start = target.lastIndexOf(`${sep}node_modules${sep}`);
    if (start < 0) return false;
    const metadata = lstatSync(source);
    const { mode, uid, gid, size, nlink } = metadata;
    if (!metadata.isFile() || !size || (mode & 0o7111) !== 0) return false;
    const inPlace = source === target;
    if (inPlace && nlink !== 1) return false;

    // Only staged outputs can be link sources, never the installed SDK.
    const key = `${size}:${mode}:${uid}:${gid}:${target.slice(start)}`;
    const matches = candidates.get(key) ?? [];
    const existing = matches.find((item) =>
      sameContents(item, source, size, buffer),
    );
    if (!existing) {
      matches.push(target);
      candidates.set(key, matches);
      return false;
    }
    if (!linkCopy(existing, target, inPlace ? temporary : undefined))
      return false;
    stats.linkedFiles++;
    stats.sharedBytes += size;
    return true;
  }

  function copy(source: string, target: string) {
    if (!share(source, target) && source !== target)
      copyFileSync(source, target);
  }
  return { copy, stats };
}

export function deduplicateRuntimeDependencies(runtimeBin: string) {
  const modules = resolve(runtimeBin, "node_modules");
  const { copy, stats } = createRuntimeFileCopier(runtimeBin);
  function visit(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) copy(path, path);
    }
  }

  if (lstatSync(modules).isDirectory()) visit(modules);
  return stats;
}

// electron-builder copies extraResources by value. Repeat before signing so
// unpacked apps benefit, without touching a signed bundle or installed app.
export function afterPack({
  packager,
  appOutDir,
}: {
  appOutDir: string;
  packager: Pick<AfterPackContext["packager"], "getResourcesDir">;
}) {
  deduplicateRuntimeDependencies(
    join(packager.getResourcesDir(appOutDir), "runtime", "bin"),
  );
}
