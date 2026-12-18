import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import ts from "typescript-legacy";
import { isOfficialElizaPackage } from "./eliza-sdk-version-policy";
import {
  readWorkspaces,
  type Workspace,
  type WorkspaceManifest,
} from "./workspaces";

const builtins = new Set(
  builtinModules.flatMap((name) => [name, `node:${name}`]),
);
const ignored = new Set([
  "node_modules",
  "dist",
  "build",
  "release",
  ".git",
  ".generated",
]);
function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (ignored.has(entry.name)) return [];
    if (
      entry.isDirectory() &&
      /^(?:\.release-staging-[\w-]+|release\.backup-\d+-\d+)$/u.test(entry.name)
    )
      return [];
    const path = resolve(directory, entry.name);
    return entry.isDirectory()
      ? sourceFiles(path)
      : /\.[cm]?[jt]sx?$/u.test(entry.name)
        ? [path]
        : [];
  });
}
export function workspaceDependencies(
  manifest: WorkspaceManifest,
): Record<string, string> {
  return {
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  };
}
export function workspaceCycles(workspaces: Workspace[]): string[] {
  const byName = new Map(
    workspaces.map((workspace) => [workspace.manifest.name, workspace]),
  );
  const visited = new Set<string>();
  const active: string[] = [];
  const cycles: string[] = [];
  function visit(name: string) {
    const position = active.indexOf(name);
    if (position >= 0) {
      cycles.push([...active.slice(position), name].join(" -> "));
      return;
    }
    if (visited.has(name)) return;
    const workspace = byName.get(name);
    if (!workspace) return;
    active.push(name);
    for (const dependency of Object.keys(
      workspaceDependencies(workspace.manifest),
    ))
      if (byName.has(dependency)) visit(dependency);
    active.pop();
    visited.add(name);
  }
  for (const name of byName.keys()) visit(name);
  return cycles;
}
function packageName(specifier: string): string {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}
function exported(manifest: WorkspaceManifest, specifier: string): boolean {
  const subpath = specifier.slice(manifest.name.length);
  const key = subpath ? `.${subpath}` : ".";
  if (typeof manifest.exports === "string") return key === ".";
  return Object.keys(manifest.exports ?? {}).some((pattern) => {
    const star = pattern.indexOf("*");
    return star < 0
      ? pattern === key
      : key.startsWith(pattern.slice(0, star)) &&
          key.endsWith(pattern.slice(star + 1));
  });
}

/** Parse each file once. A runtime reference takes precedence over type-only use. */
export function moduleReferences(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const modules = new Map<string, "type" | "runtime">();
  function add(specifier: string, typeOnly: boolean) {
    if (!typeOnly || !modules.has(specifier))
      modules.set(specifier, typeOnly ? "type" : "runtime");
  }
  function visit(node: ts.Node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      add(
        node.moduleSpecifier.text,
        clause?.isTypeOnly === true ||
          (!!bindings &&
            ts.isNamedImports(bindings) &&
            !clause?.name &&
            bindings.elements.length > 0 &&
            bindings.elements.every((element) => element.isTypeOnly)),
      );
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const bindings = node.exportClause;
      add(
        node.moduleSpecifier.text,
        node.isTypeOnly ||
          (!!bindings &&
            ts.isNamedExports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((element) => element.isTypeOnly)),
      );
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      add(node.argument.literal.text, true);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      add(node.arguments[0].text, false);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return modules;
}

export function importedModules(file: string, text: string): string[] {
  return [...moduleReferences(file, text).keys()];
}

/** Resolve ESM and wildcard exports using the importing workspace's install. */
function resolvesSdkExport(file: string, specifier: string, typeOnly: boolean) {
  const result = ts.resolveModuleName(
    specifier,
    file,
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowJs: true,
      noDtsResolution: !typeOnly,
    },
    ts.sys,
    undefined,
    undefined,
    ts.ModuleKind.ESNext,
  );
  return result.resolvedModule !== undefined;
}

export function typesShadowPackage(name: string): string {
  if (name.startsWith("@")) {
    const [scope, rest] = name.slice(1).split("/");
    return rest ? `@types/${scope}__${rest}` : `@types/${scope}`;
  }
  return `@types/${name}`;
}

export function checkMonorepo(root: string): string[] {
  const workspaces = readWorkspaces(root);
  const byName = new Map(
    workspaces.map((workspace) => [workspace.manifest.name, workspace]),
  );
  const failures: string[] = [];
  if (byName.size !== workspaces.length)
    failures.push("Workspace names must be unique.");
  const rootManifest = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  ) as WorkspaceManifest;
  const ordered = [...workspaces].sort(
    (a, b) => b.directory.length - a.directory.length,
  );
  const owner = (file: string) =>
    ordered.find((workspace) => {
      const path = relative(resolve(root, workspace.directory), file);
      return (
        !isAbsolute(path) &&
        path !== ".." &&
        !path.startsWith("../") &&
        !path.startsWith("..\\")
      );
    });
  for (const workspace of workspaces) {
    const { manifest, directory } = workspace;
    if (isOfficialElizaPackage(manifest.name))
      failures.push(`${directory}: reserved SDK namespace ${manifest.name}.`);
    if (!/^(?:apps|packages)\//u.test(directory))
      failures.push(
        `${directory}: workspace belongs under apps/ or packages/.`,
      );
    if (manifest.type !== "module")
      failures.push(`${directory}: declare type=module.`);
    for (const [name, version] of Object.entries(
      workspaceDependencies(manifest),
    )) {
      const dependency = byName.get(name);
      if (!dependency) continue;
      if (
        directory.startsWith("packages/") &&
        dependency.directory.startsWith("apps/")
      )
        failures.push(
          `${directory}: shared packages cannot depend on applications (${name}).`,
        );
      if (
        !version.startsWith("workspace:") &&
        !(manifest.private !== true && version === dependency.manifest.version)
      )
        failures.push(
          `${directory}: use workspace: for local dependency ${name}; published providers may pin its release version.`,
        );
    }
    function validateExports(value: unknown) {
      if (
        typeof value === "string" &&
        !value.includes("*") &&
        (!value.startsWith("./") ||
          !existsSync(resolve(root, directory, value)))
      )
        failures.push(
          `${directory}: missing or invalid export target ${value}.`,
        );
      else if (value && typeof value === "object")
        for (const nested of Object.values(value)) validateExports(nested);
    }
    validateExports(manifest.exports);
  }
  failures.push(
    ...workspaceCycles(workspaces).map(
      (cycle) => `Workspace dependency cycle: ${cycle}`,
    ),
  );
  const files = [
    ...sourceFiles(resolve(root, "apps")),
    ...sourceFiles(resolve(root, "packages")),
    ...sourceFiles(resolve(root, "scripts")),
    ...sourceFiles(resolve(root, "tests")),
  ];
  for (const file of files) {
    const workspace = owner(file);
    const manifest = workspace?.manifest ?? rootManifest;
    const dependencies = workspaceDependencies(manifest);
    const label = relative(root, file);
    const text = readFileSync(file, "utf8");
    for (const [specifier, usage] of moduleReferences(file, text)) {
      if (specifier.startsWith(".")) {
        const target = owner(resolve(dirname(file), specifier));
        if (workspace && target && target !== workspace)
          failures.push(
            `${label}: use ${target.manifest.name} exports instead of crossing workspace source paths (${specifier}).`,
          );
        continue;
      }
      if (builtins.has(specifier)) continue;
      if (/^(?:@\/|@plugins\/|@characters\/)/u.test(specifier)) {
        failures.push(
          `${label}: repo-wide aliases cannot bypass workspace ownership (${specifier}).`,
        );
        continue;
      }
      const name = packageName(specifier);
      const typeOnly = usage === "type";
      if (
        name !== manifest.name &&
        !Object.hasOwn(dependencies, name) &&
        !(typeOnly && Object.hasOwn(dependencies, typesShadowPackage(name)))
      )
        failures.push(`${label}: undeclared dependency ${name}.`);
      if (
        isOfficialElizaPackage(name) &&
        !resolvesSdkExport(file, specifier, typeOnly)
      )
        failures.push(`${label}: missing SDK ${usage} export ${specifier}.`);
      const target = byName.get(name);
      if (target && !exported(target.manifest, specifier))
        failures.push(
          `${label}: ${specifier} is not a declared package export.`,
        );
    }
  }
  return [...new Set(failures)];
}
if (import.meta.main) {
  const failures = checkMonorepo(process.cwd());
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else
    console.log(
      "Monorepo ownership, exports, dependency declarations and acyclic graph passed.",
    );
}
