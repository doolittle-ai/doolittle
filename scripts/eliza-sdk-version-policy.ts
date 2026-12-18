/** Parent-scoped override keys describe edges, not package names. */
export function isOfficialElizaPackage(name: string): boolean {
  return (
    !name.includes(">") && (name === "elizaos" || name.startsWith("@elizaos/"))
  );
}

/** Packages can advance independently; exceptions must remain exact and reviewable. */
export function expectedElizaPackageVersion(
  name: string,
  baseline: string,
  packageVersions: Readonly<Record<string, string>> = {},
): string {
  const version = Object.hasOwn(packageVersions, name)
    ? packageVersions[name]
    : baseline;
  if (
    typeof version !== "string" ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z-]+(?:\.[\da-z-]+)*)?$/iu.test(
      version,
    )
  ) {
    throw new Error(
      `ElizaOS ${name} requires an exact package version: ${version}`,
    );
  }
  return version;
}
