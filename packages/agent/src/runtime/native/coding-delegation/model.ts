import { fileURLToPath } from "node:url";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"];

function commandToken(path: string): string {
  if (!/[\s"']/u.test(path)) return path;
  // Eliza's native ACP parser takes argv directly, without shell expansion.
  if (!path.includes('"')) return `"${path}"`;
  if (!path.includes("'")) return `'${path}'`;
  throw new Error("The bundled Codex ACP path contains unsupported quotes.");
}

export function bundledCodexAcpAdapterPath(): string {
  return fileURLToPath(import.meta.resolve("@agentclientprotocol/codex-acp"));
}

/** The lockfile owns the adapter; native Codex resolution is explicit and pinned. */
export function bundledCodexAcpCommand(): string {
  return [process.execPath, bundledCodexAcpAdapterPath()]
    .map(commandToken)
    .join(" ");
}

/** Configure the bundled adapter without opening a second approval layer. */
export function bundledCodexAcpEnv(input: {
  model?: string;
  reasoningEffort?: string;
  env?: Record<string, string>;
  approvalPreset?: string;
  codexPath?: string;
}): Record<string, string> {
  const { model, reasoningEffort, approvalPreset, env, codexPath } = input;
  if (model && !/^[a-zA-Z0-9._:/-]+$/u.test(model))
    throw new Error("CODING_MODEL_CONFIGURATION_INVALID");
  if (reasoningEffort && !EFFORTS.includes(reasoningEffort))
    throw new Error("CODING_MODEL_CONFIGURATION_INVALID");

  const readOnly =
    approvalPreset === "readonly" || approvalPreset === "verifier";
  return {
    ...env,
    // An empty override selects the adapter's package fallback. On-demand
    // resolution supplies the exact executable only after pinned validation.
    CODEX_PATH: codexPath ?? "",
    CODEX_CONFIG: JSON.stringify({
      // The bundled coding worker uses Doolittle's tool boundary. Keep
      // auto-discovered Codex surfaces and the system MCP keychain out.
      mcp_oauth_credentials_store: "file",
      features: {
        apps: false,
        plugins: false,
        skill_mcp_dependency_install: false,
      },
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { model_reasoning_effort: reasoningEffort } : {}),
    }),
    INITIAL_AGENT_MODE: readOnly ? "read-only" : "workspace-write",
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
}

export const CODEX_NATIVE_PACKAGE = "@openai/codex";
export const CODEX_NATIVE_VERSION = "0.171.0";
export const CODEX_NATIVE_REGISTRY = "https://registry.npmjs.org";

export type CodexNativePlatform = "darwin" | "linux" | "win32";
export type CodexNativeArch = "arm64" | "x64";

export interface CodexNativeRelease {
  platform: CodexNativePlatform;
  arch: CodexNativeArch;
  targetTriple: string;
  packageName: typeof CODEX_NATIVE_PACKAGE;
  packageVersion: string;
  platformPackageName: string;
  integrity: string;
  tarballUrl: string;
}

const RELEASES = {
  "darwin-arm64": {
    targetTriple: "aarch64-apple-darwin",
    integrity:
      "sha512-hIYTkRUpuYpkVfTq4cpby0PXqhAVcIgE7f6FoyY1lt2RyARj3GXS1Can/dIYUBItVhXzhb98HYHZNzCX74QRlQ==",
  },
  "darwin-x64": {
    targetTriple: "x86_64-apple-darwin",
    integrity:
      "sha512-pwN5uNEKx/mZjwBEf/6CKq6SJMfJS5kruV3sJQAk7ebIPvC58Ote3CicIxETDZtjLj35rNv3PLPd7mHCg6hGPw==",
  },
  "linux-arm64": {
    targetTriple: "aarch64-unknown-linux-musl",
    integrity:
      "sha512-9z17t4bbUJ9UCIb49O4PoA+ki+45q3rd8nZ8PeH6sYnlKkBld/Xpo/OS3h3Ti954+foshX4o7k5TCU8N7zzqQA==",
  },
  "linux-x64": {
    targetTriple: "x86_64-unknown-linux-musl",
    integrity:
      "sha512-l66NZkQgdk2C3pbcfULDz42yEUB581MVA6I+Y43Wp4OIqEy73HCdmZ0GTjeAHY2ycuH4N00d9VsLrwT1jxshTw==",
  },
  "win32-arm64": {
    targetTriple: "aarch64-pc-windows-msvc",
    integrity:
      "sha512-kkavDHtAkkNaYtO7eBw4IdBbE/PsWP+Ezp9JXcr/mBu/Cc7EevzFVIVC3sZYvWsF9xuvyjIUv9CKeN0LU0+N9Q==",
  },
  "win32-x64": {
    targetTriple: "x86_64-pc-windows-msvc",
    integrity:
      "sha512-HKWBK25tLQxdEg6svw0CrBf+v0bQhRyF8EBVdNqeRxErqpfFa/dfSar6r3sJt6tyPqozOtgz2BH8B2G3n/+gnQ==",
  },
} as const;

export type CodexNativeReleaseKey = keyof typeof RELEASES;

function releaseKey(
  platform: NodeJS.Platform,
  arch: string,
): CodexNativeReleaseKey | undefined {
  if (
    (platform === "darwin" || platform === "linux" || platform === "win32") &&
    (arch === "arm64" || arch === "x64")
  ) {
    return `${platform}-${arch}` as CodexNativeReleaseKey;
  }
  return undefined;
}

/** Exact package identity and lockfile-pinned tarball integrity for this host. */
export function codexNativeRelease(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CodexNativeRelease | undefined {
  const key = releaseKey(platform, arch);
  if (!key) return undefined;
  const pinned = RELEASES[key];
  const packageVersion = `${CODEX_NATIVE_VERSION}-${key}`;
  return {
    platform: platform as CodexNativePlatform,
    arch: arch as CodexNativeArch,
    targetTriple: pinned.targetTriple,
    packageName: CODEX_NATIVE_PACKAGE,
    packageVersion,
    platformPackageName: `@openai/codex-${key}`,
    integrity: pinned.integrity,
    tarballUrl: `${CODEX_NATIVE_REGISTRY}/@openai/codex/-/codex-${packageVersion}.tgz`,
  };
}
