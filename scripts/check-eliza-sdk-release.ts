#!/usr/bin/env nub

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import {
  expectedElizaPackageVersion,
  isOfficialElizaPackage,
} from "./eliza-sdk-version-policy";
import { findDoolittleWorkspaceVersionMismatch } from "./workspace-version-policy";
import { readWorkspaces, type WorkspaceManifest } from "./workspaces";

interface Manifest extends WorkspaceManifest {
  elizaSdk?: {
    channel: string;
    commit: string;
    version: string;
    packageVersions?: Record<string, string>;
  };
  overrides?: Record<string, string>;
  gitHead?: string;
  main?: string;
}

const sections = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;
type Edges<T> = Partial<Record<(typeof sections)[number], Record<string, T>>>;
interface Lock {
  overrides: Record<string, string>;
  importers: Record<string, Edges<{ specifier: string; version: string }>>;
  packages: Record<string, { resolution?: { integrity?: string } }>;
  snapshots: Record<string, Edges<string>>;
}

function installedPackage(owner: string, name: string, optional: boolean) {
  // Several official SDKs do not export package.json. Resolve relative to the
  // importer, including a worktree overlay or a nested installation.
  let manifest: string | undefined;
  try {
    manifest = findPackageJSON(name, owner);
  } catch (error) {
    if (
      optional &&
      (error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND"
    )
      return;
    throw error;
  }
  if (!manifest)
    throw new Error(`Cannot resolve installed ${name} from ${owner}`);
  const path = realpathSync(manifest);
  if (
    !path.replaceAll("\\", "/").endsWith(`/node_modules/${name}/package.json`)
  )
    throw new Error(`${name} resolves outside a registry install: ${path}`);
  return path;
}

export function checkElizaSdkRelease(root: string) {
  const path = resolve(root, "package.json");
  const manifest: Manifest = JSON.parse(readFileSync(path, "utf8"));
  const sdk = manifest.elizaSdk;
  if (!manifest.version) throw new Error("Missing Doolittle product version.");
  if (
    !sdk ||
    !["beta", "stable"].includes(sdk.channel) ||
    !/^[a-f0-9]{40}$/u.test(sdk.commit)
  )
    throw new Error(
      "Declare elizaSdk.channel, an exact version and the full upstream commit.",
    );
  const { commit } = sdk;
  const baseline = expectedElizaPackageVersion("baseline", sdk.version);
  const expected = (name: string) =>
    expectedElizaPackageVersion(name, baseline, sdk.packageVersions);
  const lock: Lock = parse(readFileSync(join(root, "nub.lock"), "utf8"));
  const errors = new Set<string>();
  const checked = new Set<string>();
  const registry = new Set<string>();

  function checkPin(name: string) {
    const pin = expected(name);
    if (manifest.overrides?.[name] !== pin || lock.overrides[name] !== pin)
      errors.add(`Root and locked overrides must pin ${name} to ${pin}`);
    return pin;
  }

  for (const name of Object.keys(sdk.packageVersions ?? {})) {
    if (!isOfficialElizaPackage(name))
      errors.add(`Invalid SDK exception: ${name}`);
    checkPin(name);
  }

  // Nub verifies archive bytes during installation. Require a SHA-512 receipt
  // for every SDK package and reject URL, directory and git substitutions.
  for (const [id, entry] of Object.entries(lock.packages)) {
    const at = id.lastIndexOf("@");
    const name = id.slice(0, at);
    if (!isOfficialElizaPackage(name)) continue;
    const resolution = entry.resolution;
    if (
      id !== `${name}@${checkPin(name)}` ||
      !resolution ||
      Object.keys(resolution).length !== 1 ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(resolution.integrity ?? "")
    )
      errors.add(
        `${id} requires the pinned registry version and SHA-512 integrity`,
      );
    registry.add(name);
  }

  function checkEdge(owner: string, name: string, version: string | undefined) {
    const pin = checkPin(name);
    // Peer contexts are part of snapshot identity, following the exact version.
    if (
      version?.split("(", 1)[0] !== pin ||
      !registry.has(name) ||
      !Object.hasOwn(lock.snapshots, `${name}@${version}`)
    )
      errors.add(
        `${owner} must resolve ${name}@${pin} through a locked registry snapshot`,
      );
  }

  for (const [id, snapshot] of Object.entries(lock.snapshots)) {
    for (const section of sections)
      for (const [name, version] of Object.entries(snapshot[section] ?? {}))
        if (isOfficialElizaPackage(name)) checkEdge(id, name, version);
  }

  // Resolve each edge from its actual consumer. Hoisting can hide a second
  // copy underneath an SDK package even when all workspace imports look right.
  function checkInstalled(
    owner: string,
    name: string,
    version: string,
    optional = false,
  ) {
    const file = installedPackage(owner, name, optional);
    if (!file || checked.has(file)) return;
    checked.add(file);
    const pin = expected(name);
    const installed: Manifest = JSON.parse(readFileSync(file, "utf8"));
    if (installed.name !== name || installed.version !== pin)
      errors.add(`${file} must contain ${name}@${pin}`);
    if (pin === baseline && installed.gitHead !== commit)
      errors.add(`${name}@${pin} gitHead differs from elizaSdk.commit`);
    if (installed.main && !existsSync(resolve(dirname(file), installed.main)))
      errors.add(
        `${name}@${pin} missing installed entry point ${installed.main}`,
      );
    const snapshot = lock.snapshots[`${name}@${version}`];
    if (!snapshot) return;
    for (const section of ["dependencies", "optionalDependencies"] as const)
      for (const [child, childVersion] of Object.entries(
        snapshot[section] ?? {},
      ))
        if (isOfficialElizaPackage(child))
          checkInstalled(
            file,
            child,
            childVersion,
            section === "optionalDependencies",
          );
  }

  for (const workspace of [
    { directory: ".", path, manifest },
    ...readWorkspaces(root),
  ]) {
    const { directory, path: owner } = workspace;
    const pkg: Manifest = workspace.manifest;
    const mismatch = findDoolittleWorkspaceVersionMismatch(
      pkg,
      manifest.version,
    );
    if (mismatch)
      errors.add(
        `${directory} version=${mismatch.actual}; expected ${mismatch.expected}`,
      );
    if (isOfficialElizaPackage(pkg.name))
      errors.add(`${directory} claims reserved SDK namespace ${pkg.name}`);

    for (const section of [
      ...sections,
      "peerDependencies",
      "overrides",
    ] as const) {
      for (const [key, version] of Object.entries(pkg[section] ?? {})) {
        const scoped = section === "overrides" && key.includes(">");
        if (scoped && version === "-") continue;
        const name = scoped ? key.slice(key.lastIndexOf(">") + 1) : key;
        if (!isOfficialElizaPackage(name)) continue;
        const pin = checkPin(name);
        if (version !== pin)
          errors.add(`${directory} ${section}.${key} must pin ${pin}`);
        if (section === "overrides" || section === "peerDependencies") continue;
        const edge = lock.importers[directory]?.[section]?.[name];
        if (edge?.specifier !== pin)
          errors.add(
            `${directory} lockfile specifier for ${name} must be ${pin}`,
          );
        checkEdge(directory, name, edge?.version);
        if (edge) checkInstalled(owner, name, edge.version);
      }
    }
  }

  if (!checked.size) errors.add("No installed SDK dependencies verified.");
  if (errors.size)
    throw new Error(
      `ElizaOS SDK release skew detected:\n- ${[...errors].join("\n- ")}`,
    );
  return `ElizaOS SDK verified: ${registry.size} locked registry packages, ${checked.size} verified installs, ${sdk.channel}@${baseline} plus explicit package versions.`;
}

if (import.meta.main) console.log(checkElizaSdkRelease(process.cwd()));
