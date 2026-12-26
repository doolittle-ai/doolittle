import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";

export const serviceCommit = "c094a549fee09f6e06911b8486b9789b536401aa";
export const serviceEntry = `doolittle-services-${serviceCommit.slice(0, 8)}.js`;

// A package manager may retain untracked siblings across an SDK upgrade.
// Never mix a source build with another revision of its dependencies.
export function splitServiceEntries() {
  const entries = new Map<string, string>();
  for (const [name, manifest] of [
    ["@elizaos/plugin-assistant", "../package.json"],
    ["@elizaos/plugin-assistant/text/template-rendering", "../../package.json"],
    ["@elizaos/plugin-agent-orchestrator", "../../package.json"],
  ] as const) {
    const url = import.meta.resolve(name);
    const split = new URL(serviceEntry, url);
    if (!existsSync(split)) continue;
    const pkg = JSON.parse(readFileSync(new URL(manifest, url), "utf8"));
    if (
      pkg.name === name.split("/").slice(0, 2).join("/") &&
      pkg.gitHead === serviceCommit
    )
      entries.set(url, split.href);
  }
  return entries;
}

export type DesktopBundle = "core" | "contracts";
export const bundleManifest = (kind: DesktopBundle) =>
  `doolittle-${kind}-${serviceCommit.slice(0, 8)}.json`;

/** Collect both sides of each mapping for the loader and package tracer. */
export function desktopBundleEntries(kind: DesktopBundle) {
  const specifier = `@elizaos/${kind}`;
  const root = import.meta.resolve(specifier);
  const manifest = new URL(bundleManifest(kind), root);
  if (!existsSync(manifest)) return undefined;
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", root), "utf8"),
  );
  if (pkg.name !== specifier || pkg.gitHead !== serviceCommit) return undefined;
  let files: Record<string, string>;
  try {
    files = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    return undefined;
  }
  const entries = new Map<string, string>();
  for (const entry of Object.values<{ import?: string }>(pkg.exports)) {
    if (!entry.import) continue;
    const name = files?.[entry.import.slice("./dist/".length)];
    if (
      typeof name !== "string" ||
      !name.startsWith(`doolittle-${kind}-`) ||
      !/^doolittle-[\w-]+\.js$/u.test(name) ||
      !existsSync(new URL(name, root))
    )
      return undefined;
    entries.set(
      new URL("../" + entry.import, root).href,
      new URL(name, root).href,
    );
  }
  return { manifest, entries };
}

// The SDK runs its isolated Keychain reader with process.execPath. In a
// packaged runtime that executable is Doolittle. Give only the reader Node
// mode, so user terminals and applications keep their own launch behavior.
export async function prepareDesktopKeychain() {
  const worker = import.meta.resolve("@elizaos/auth/vault/keychain-process");
  const adapter = `data:text/javascript,${encodeURIComponent(`
    import { spawnSync as spawn } from "node:child_process";
    export function spawnSync(executable, args, options) {
      if (executable !== process.execPath) return spawn(executable, args, options);
      return spawn(executable, args, {
        ...options,
        env: { ...(options?.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" },
      });
    }
  `)}`;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === worker && specifier === "node:child_process"
        ? { url: adapter, shortCircuit: true }
        : next(specifier, context);
    },
  });
  try {
    await import(worker);
  } finally {
    hook.deregister();
  }
}

// The host imports core before desktop activation. Populate Node's canonical
// ESM cache for all public subpaths, then remove the hook before plugin code.
export async function withDesktopCore(captureHost: () => Promise<unknown>) {
  const entries = new Map([
    ...(desktopBundleEntries("core")?.entries ?? []),
    ...(desktopBundleEntries("contracts")?.entries ?? []),
  ]);
  if (!entries.size) return captureHost();
  const hook = registerHooks({
    load(url, context, next) {
      const target = entries.get(url);
      return target
        ? {
            shortCircuit: true,
            format: "module",
            source: "export * from " + JSON.stringify(target),
          }
        : next(url, context);
    },
  });
  try {
    await captureHost();
    await Promise.all(Array.from(entries.keys(), (url) => import(url)));
  } finally {
    hook.deregister();
  }
}

// The MCP plugin registers with the deferred tools, after the initial SDK
// import hook has been removed. Preserve its canonical URL for marketplace
// calls and third-party consumers.
export function desktopMcpEntry() {
  const url = import.meta.resolve("@elizaos/plugin-mcp");
  const split = new URL(serviceEntry, url);
  if (!existsSync(split)) return;
  const pkg = JSON.parse(readFileSync(new URL("../package.json", url), "utf8"));
  if (pkg.name === "@elizaos/plugin-mcp" && pkg.gitHead === serviceCommit)
    return { url, split };
}

export async function withDesktopMcp<T>(load: () => Promise<T>): Promise<T> {
  const entry =
    process.env.DOOLITTLE_DESKTOP_RUNTIME === "1" && desktopMcpEntry();
  if (!entry) return load();
  const hook = registerHooks({
    load(url, context, next) {
      return next(url === entry.url ? entry.split.href : url, context);
    },
  });
  try {
    return await load();
  } finally {
    hook.deregister();
  }
}

export const drizzleArchive = {
  version: "0.45.4",
  name: "doolittle-drizzle-0.45.4.bin",
};

export function desktopDrizzleArchive() {
  let root: URL;
  try {
    root = new URL("./", import.meta.resolve("drizzle-orm"));
  } catch {
    // The SDK may resolve its own nested dependency without a shared pack.
    return;
  }
  const archive = new URL(drizzleArchive.name, root);
  if (!existsSync(archive)) return;
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  if (pkg.name === "drizzle-orm" && pkg.version === drizzleArchive.version)
    return archive;
}

export const migrationChunk = "chunk-E2KLIRAP.js";
export const vectorEntry = `doolittle-vectors-${serviceCommit.slice(0, 8)}.js`;
export function desktopSqlEntries() {
  const root = import.meta.resolve("@elizaos/plugin-sql");
  const candidates = [
    { url: new URL(root), split: new URL(vectorEntry, root) },
    {
      url: new URL(migrationChunk, root),
      split: new URL(`doolittle-${migrationChunk}`, root),
    },
  ].filter(({ url, split }) => existsSync(split) && existsSync(url));
  if (!candidates.length) return [];
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", root), "utf8"),
  );
  return pkg.name === "@elizaos/plugin-sql" && pkg.gitHead === serviceCommit
    ? candidates
    : [];
}

export const pgliteHelper = "chunk-SHISBDX7.js";
export function desktopPgliteEntry() {
  const root = import.meta.resolve("@electric-sql/pglite");
  const url = new URL(pgliteHelper, root);
  const split = new URL(`doolittle-${pgliteHelper}`, root);
  if (!existsSync(split) || !existsSync(url)) return;
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", root), "utf8"),
  );
  if (pkg.name === "@electric-sql/pglite" && pkg.version === "0.4.6")
    return { url, split };
}

// One read for the original Drizzle ESM sources. Keep each module's canonical
// URL, cycles and live bindings, including deep imports after deregistration.
// Without the optional pack, reuse only URLs already resolved unchanged by Node.
export function registerDesktopActivationHooks(reopening: boolean) {
  const seen = new Set<string>();
  const sources = new Map<string, Buffer>();
  const archive = desktopDrizzleArchive();
  if (archive) {
    try {
      const bytes = readFileSync(archive);
      let offset = bytes.indexOf(10) + 1;
      const files: Record<string, number> = JSON.parse(
        bytes.toString("utf8", 0, offset),
      );
      for (const [path, size] of Object.entries(files)) {
        if (
          !Number.isSafeInteger(size) ||
          size < 0 ||
          !/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.js$/u.test(path)
        )
          throw new Error("Invalid Drizzle entry");
        sources.set(
          new URL(path, archive).href,
          bytes.subarray(offset, offset + size),
        );
        offset += size;
      }
      if (offset !== bytes.length) sources.clear();
    } catch {
      sources.clear();
    }
  }
  // Use the canonical SDK URLs so subsequent imports, including those after
  // deregistration, share the same service constructors and module state.
  const entries = splitServiceEntries();
  for (const { url, split } of desktopSqlEntries())
    entries.set(url.href, split.href);
  // Fresh profiles overlap seed extraction with imports. Keep the driver’s
  // asynchronous loader on that path, and only specialize local reopens.
  if (reopening) {
    const engine = desktopPgliteEntry();
    if (engine) entries.set(engine.url.href, engine.split.href);
  }
  return registerHooks({
    load(url, context, next) {
      const source = sources.get(url);
      if (
        source !== undefined &&
        context.format === "module" &&
        !Object.keys(context.importAttributes ?? {}).length
      )
        return { source, format: "module", shortCircuit: true };
      return next(entries.get(url) ?? url, context);
    },
    resolve(specifier, context, next) {
      const parent = context.parentURL;
      if (
        !parent?.includes("/node_modules/drizzle-orm/") ||
        !parent.startsWith("file:") ||
        !/^\.{1,2}\/[A-Za-z0-9_./-]+\.js$/u.test(specifier) ||
        Object.keys(context.importAttributes ?? {}).length ||
        !context.conditions.includes("import")
      )
        return next(specifier, context);
      const url = new URL(specifier, parent).href;
      if (sources.has(url) || seen.has(url))
        return { url, format: "module", shortCircuit: true };
      const resolved = next(specifier, context);
      if (
        resolved.url === url &&
        resolved.format === "module" &&
        url.includes("/node_modules/drizzle-orm/")
      )
        seen.add(url);
      return resolved;
    },
  });
}
