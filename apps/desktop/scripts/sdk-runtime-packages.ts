import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeFileTrace, resolve as resolveDependency } from "@vercel/nft";
import { transformSync } from "esbuild";
import {
  desktopBundleEntries,
  desktopDrizzleArchive,
  desktopMcpEntry,
  desktopPgliteEntry,
  desktopSqlEntries,
  splitServiceEntries,
} from "../../../packages/agent/src/runtime/application/eliza-services";
import {
  bundleCodexNativeRequested,
  CODEX_ACP_PACKAGE,
  codexRuntimeFiles,
  codexRuntimeLauncherFiles,
} from "./codex-runtime-files";
import { createRuntimeFileCopier } from "./deduplicate-runtime";
import { runtimeComponents, skipOptionalImport } from "./runtime-components";
import {
  type RuntimeDependencyLicenseSource,
  runtimePackageForSource,
  stableRuntimeDependencyInventory,
} from "./runtime-requirements";

// Keep module identity and import.meta.url intact across the SDK's process boundary.
export const SDK_RUNTIME_PACKAGES = [
  "@elizaos/core",
  "@elizaos/agent",
  "@elizaos/plugin-sql",
  "@elizaos/contracts",
  "@elizaos/host",
  "@elizaos/auth",
  "@elizaos/cloud-sdk",
  "@elizaos/plugin-assistant",
  "@elizaos/plugin-elizacloud",
  "@elizaos/plugin-agent-orchestrator",
  "@elizaos/plugin-mcp",
] as const;

export async function copySdkRuntimePackages(
  repoRoot: string,
  outputDir: string,
  bundleEntries: readonly string[],
  nativePackages: readonly string[],
  sdkImports: readonly string[],
) {
  const repoRequire = createRequire(resolve(repoRoot, "package.json"));
  const agentRequire = createRequire(
    resolve(repoRoot, "packages/agent/package.json"),
  );
  const sdkRoots = new Map<string, string>();
  function sdkPath(name: string): string {
    const directory = sdkRoots.get(name);
    if (directory) return resolve(directory, "package.json");
    const owner = runtimePackageForSource(
      repoRoot,
      relative(repoRoot, agentRequire.resolve(name)),
    );
    if (owner?.name !== name)
      throw new Error(`Cannot locate installed SDK package: ${name}`);
    sdkRoots.set(name, owner.directory);
    return resolve(owner.directory, "package.json");
  }
  for (const name of SDK_RUNTIME_PACKAGES) sdkPath(name);
  for (const specifier of sdkImports) {
    const owner = runtimePackageForSource(
      repoRoot,
      relative(repoRoot, agentRequire.resolve(specifier)),
    );
    if (!owner)
      throw new Error(`SDK import has no owning package: ${specifier}`);
    sdkRoots.set(owner.name, owner.directory);
  }
  const entries = SDK_RUNTIME_PACKAGES.filter(
    (name) => name !== "@elizaos/agent",
  ).map((name) => createRequire(sdkPath(name)).resolve(name));
  // The optional source build is loaded by canonical URL during activation.
  // Seed NFT explicitly so it includes the late message, route and task imports.
  for (const split of splitServiceEntries().values())
    entries.push(fileURLToPath(split));
  // Skill parsing loads synchronously on first catalog access.
  entries.push(agentRequire.resolve("@elizaos/skills/index"));
  // loadRegistry computes this path at runtime, outside the static graph.
  entries.push(agentRequire.resolve("@elizaos/core/catalog/generated.json"));
  for (const kind of ["core", "contracts"] as const) {
    const bundle = desktopBundleEntries(kind);
    if (!bundle) continue;
    // Node resolves the original URL before the startup hook supplies its facade.
    entries.push(fileURLToPath(bundle.manifest));
    // Both synchronous parsers are required on first use by the core build.
    if (kind === "core") {
      const coreRequire = createRequire(sdkPath("@elizaos/core"));
      entries.push(
        coreRequire.resolve("markdown-it"),
        coreRequire.resolve("yaml"),
      );
    }
    for (const [original, target] of bundle.entries)
      entries.push(fileURLToPath(original), fileURLToPath(target));
  }
  const orchestratorRequire = createRequire(
    sdkPath("@elizaos/plugin-agent-orchestrator"),
  );
  entries.push(...nativePackages.map((name) => repoRequire.resolve(name)));
  // Keep the published launcher. The host installs the native component
  // at first delegation unless an offline distribution includes it.
  const includesCodex = nativePackages.includes(CODEX_ACP_PACKAGE);
  const codex =
    includesCodex && bundleCodexNativeRequested()
      ? codexRuntimeFiles(repoRequire)
      : undefined;
  if (includesCodex)
    entries.push((codex ?? codexRuntimeLauncherFiles(repoRequire)).launcher);
  // This import lives inside the SDK-generated Bun worker, beyond static JS tracing.
  entries.push(orchestratorRequire.resolve("smthrs"));
  // The SDK also invokes this published CJS package through createRequire.
  entries.push(orchestratorRequire.resolve("git-workspace-service"));
  const engine = desktopPgliteEntry();
  if (engine) entries.push(fileURLToPath(engine.split));
  for (const { split } of desktopSqlEntries())
    entries.push(fileURLToPath(split));
  // MCP validates untrusted tool schemas in a worker that loads Ajv by path.
  const mcp = desktopMcpEntry();
  if (mcp) entries.push(fileURLToPath(mcp.split));
  const mcpRequire = createRequire(sdkPath("@elizaos/plugin-mcp"));
  entries.push(mcpRequire.resolve("ajv"), mcpRequire.resolve("ajv/dist/2020"));
  entries.push(...bundleEntries);
  const bundledFiles = new Set(bundleEntries);
  const components = runtimeComponents();
  const traced = await nodeFileTrace(entries, {
    base: repoRoot,
    processCwd: dirname(
      orchestratorRequire.resolve(
        "@elizaos/plugin-agent-orchestrator/package.json",
      ),
    ),
    conditions: ["node", "production"],
    exportsOnly: true,
    fileIOConcurrency: 64,
    analysis: {
      emitGlobs: false,
      computeFileReferences: true,
      evaluatePureExpressions: true,
    },
    ignore: [
      "**/*.d.ts",
      "**/*.map",
      "**/*.test.*",
      "**/__tests__/**",
      // Discord's optional helper falls back to a system ffmpeg/avconv binary.
      // Preserve the existing distribution policy by leaving it out of the app.
      "**/node_modules/ffmpeg-static/**",
      // Playwright probes the npm Electron installer. The desktop supplies
      // its own executable, including when running the managed Node child.
      "**/node_modules/electron/**",
      "**/.env",
      "**/.env.*",
      "**/.npmrc",
      "**/auth.json",
      "**/vault.json",
      "**/.git-credentials",
      "**/.doolittle/**",
      "**/.eliza/**",
      "**/.eliza-agent/**",
      "var/**",
      "cache/**",
    ],
    async resolve(id, parent, job, isCjs) {
      if (skipOptionalImport(components, id, parent)) return "node:fs";
      if (id.startsWith("bun:") || id.startsWith("cloudflare:"))
        return "node:fs";
      const sdk = SDK_RUNTIME_PACKAGES.find(
        (name) => id === name || id.startsWith(`${name}/`),
      );
      if (sdk) return resolveDependency(id, sdkPath(sdk), job, isCjs);
      // Analyze external imports against their original first-party owner.
      const owner =
        bundledFiles.has(parent) && !id.startsWith(".")
          ? resolve(repoRoot, "packages/agent/src/index.ts")
          : parent;
      return resolveDependency(id, owner, job, isCjs);
    },
    async readFile(path) {
      if (!existsSync(path)) return null;
      const source = readFileSync(path, "utf8");
      // Analyze TypeScript runtime packages; ship their original bytes for Bun.
      return /\.[cm]?tsx?$/u.test(path)
        ? transformSync(source, {
            loader: path.endsWith("tsx") ? "tsx" : "ts",
            format: "esm",
            target: "esnext",
          }).code
        : source;
    },
  });
  const drizzle = desktopDrizzleArchive();
  if (drizzle) traced.fileList.add(relative(repoRoot, fileURLToPath(drizzle)));
  const addAssets = (path: string) => {
    for (const entry of readdirSync(path)) {
      if (entry === "node_modules") continue;
      const asset = resolve(path, entry);
      if (lstatSync(asset).isDirectory()) addAssets(asset);
      else if (!asset.endsWith(".d.ts") && !asset.endsWith(".map"))
        traced.fileList.add(relative(repoRoot, asset));
    }
  };
  // The public skills resolver scans this package-owned asset directory.
  addAssets(
    resolve(
      dirname(agentRequire.resolve("@elizaos/skills/package.json")),
      "skills",
    ),
  );
  if (codex) {
    addAssets(codex.binaryDirectory);
    // Ship search helpers used by the stock launcher. Voice assets belong to
    // the standalone Codex CLI experience and aren't used by ACP.
    if (existsSync(codex.searchDirectory)) addAssets(codex.searchDirectory);
  }
  // Native wrappers can compute platform package names inside require(). Their
  // installed optional packages contain the addon and executable helper assets.
  for (const name of nativePackages) {
    const owner = runtimePackageForSource(
      repoRoot,
      relative(repoRoot, repoRequire.resolve(name)),
    );
    if (!owner) throw new Error(`Native package has no manifest: ${name}`);
    const manifest = JSON.parse(
      readFileSync(resolve(owner.directory, "package.json"), "utf8"),
    );
    const ownerRequire = createRequire(
      resolve(owner.directory, "package.json"),
    );
    for (const optional of Object.keys(manifest.optionalDependencies ?? {})) {
      let directory: string | undefined;
      try {
        directory = dirname(ownerRequire.resolve(`${optional}/package.json`));
      } catch {
        try {
          directory = runtimePackageForSource(
            repoRoot,
            relative(repoRoot, ownerRequire.resolve(optional)),
          )?.directory;
        } catch {
          continue;
        }
      }
      if (!directory) continue;
      addAssets(directory);
    }
  }
  const { files, licenseSources, shared } = copyRuntimeTrace(
    repoRoot,
    outputDir,
    traced.fileList,
    bundleEntries,
  );
  for (const [name, sourceDirectory] of sdkRoots) {
    const target = resolve(outputDir, relative(repoRoot, sourceDirectory));
    const destination = resolve(outputDir, "node_modules", name);
    if (!existsSync(resolve(target, "package.json")))
      throw new Error(`SDK trace omitted ${name}`);
    if (target === destination) continue;
    mkdirSync(dirname(destination), { recursive: true });
    rmSync(destination, { recursive: true, force: true });
    symlinkSync(relative(dirname(destination), target), destination, "dir");
    files.add(relative(outputDir, destination));
  }
  console.log(
    `Copied ${files.size} traced SDK runtime files without source rewrites, sharing ${shared.sharedBytes} bytes across ${shared.linkedFiles} duplicates (${traced.warnings.size} conservative trace diagnostics).`,
  );
  return {
    files: [...files].sort((a, b) => a.localeCompare(b)),
    packages: stableRuntimeDependencyInventory(licenseSources),
    licenseSources,
  };
}

/** Copy original bytes and preserve Node's nested dependency and symlink identity. */
export function copyRuntimeTrace(
  repoRoot: string,
  outputDir: string,
  trace: Iterable<string>,
  bundleEntries: readonly string[] = [],
) {
  const base = realpathSync(repoRoot);
  const outputRoot = resolve(base, relative(repoRoot, outputDir));
  const { copy, stats } = createRuntimeFileCopier(outputRoot);
  function packagedPath(source: string) {
    const path = relative(base, source);
    if (path.startsWith("..") || isAbsolute(path))
      throw new Error(`SDK runtime trace escaped its installation: ${source}`);
    return resolve(outputRoot, path);
  }
  const files = new Set<string>();
  const links: Array<{ source: string; destination: string }> = [];
  const packages = new Map<string, RuntimeDependencyLicenseSource>();
  for (const path of [...trace].sort()) {
    const source = resolve(base, path);
    if (lstatSync(source).isSymbolicLink()) {
      links.push({ source, destination: packagedPath(source) });
      continue;
    }
    const actual = realpathSync(source);
    const existingAsset = relative(outputRoot, actual);
    if (!existingAsset.startsWith("..") && !isAbsolute(existingAsset)) {
      if (!bundleEntries.includes(actual)) files.add(existingAsset);
      continue;
    }
    const destination = packagedPath(actual);
    const asset = relative(outputRoot, destination);
    if (files.has(asset)) continue;
    mkdirSync(dirname(destination), { recursive: true });
    copy(actual, destination);
    files.add(asset);
    const owner = runtimePackageForSource(base, relative(base, actual));
    if (owner) {
      packages.set(`${owner.name}@${owner.version}`, owner);
      // Explicitly seeded CJS entries may not make NFT read package.json.
      // Node still needs the original manifest to locate main/exports at boot.
      const manifest = resolve(owner.directory, "package.json");
      const packagedManifest = packagedPath(manifest);
      const manifestAsset = relative(outputRoot, packagedManifest);
      if (!files.has(manifestAsset)) {
        mkdirSync(dirname(packagedManifest), { recursive: true });
        copy(manifest, packagedManifest);
        files.add(manifestAsset);
      }
    }
  }
  for (const { source, destination } of links.sort(
    (a, b) => a.destination.length - b.destination.length,
  )) {
    const target = packagedPath(realpathSync(source));
    mkdirSync(dirname(target), { recursive: true });
    mkdirSync(dirname(destination), { recursive: true });
    rmSync(destination, { recursive: true, force: true });
    symlinkSync(
      relative(dirname(destination), target),
      destination,
      lstatSync(realpathSync(source)).isDirectory() ? "dir" : "file",
    );
    files.add(relative(outputRoot, destination));
  }
  return { files, licenseSources: [...packages.values()], shared: stats };
}
