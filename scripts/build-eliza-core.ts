// Optional companion to the pinned service split. Leave npm entrypoints intact.
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  bundleManifest,
  serviceCommit,
} from "../packages/agent/src/runtime/application/eliza-services";

const root = fileURLToPath(new URL("../", import.meta.url));
const { elizaSdk } = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);

// The host imports core before it can accept requests. Only assistant text
// needs CommonMark, and its public cleanup API is synchronous.
function lazyAssistantMarkdown(path: string) {
  const source = readFileSync(path, "utf8");
  if (
    createHash("sha256").update(source).digest("hex") !==
    "24793e58b8f9f6d01f7c9101929d8bf522299f864d9fde9081102348eed6939a"
  )
    throw new Error("Expected the pinned ElizaOS assistant text module");
  return source
    .replace(
      'import MarkdownIt from "markdown-it";',
      'import { createRequire } from "node:module";',
    )
    .replace(
      'const assistantMarkdown = new MarkdownIt("commonmark");',
      `let assistantMarkdown;
      function getAssistantMarkdown() {
        if (!assistantMarkdown) {
          const MarkdownIt = createRequire(import.meta.url)("markdown-it");
          assistantMarkdown = new MarkdownIt("commonmark");
        }
        return assistantMarkdown;
      }`,
    )
    .replace("assistantMarkdown.parse(", "getAssistantMarkdown().parse(");
}

// The protocol barrel exports this synchronous parser to every worker. Keep
// the SDK's depth, alias and duplicate-key checks, loading YAML only after
// the SDK has identified a bounded frontmatter block.
function lazyFrontmatter(path: string) {
  const source = readFileSync(path, "utf8");
  if (
    createHash("sha256").update(source).digest("hex") !==
    "43af427fde4807fb13df5a0531f6079556cec475303a4aa23e250484aca4ac93"
  )
    throw new Error("Expected the pinned ElizaOS frontmatter module");
  return source
    .replace(
      'import YAML from "yaml";',
      'import { createRequire } from "node:module";',
    )
    .replace(
      "preflightFrontmatter(text, maxDepth)",
      "preflightFrontmatter(text, maxDepth, YAML)",
    )
    .replace(
      "const preflightError = preflightFrontmatter(raw, maxDepth);",
      'const YAML = createRequire(import.meta.url)("yaml"); const preflightError = preflightFrontmatter(raw, maxDepth, YAML);',
    );
}

for (const kind of ["core", "contracts"] as const) {
  const specifier = `@elizaos/${kind}`;
  const manifest = bundleManifest(kind);
  const dist = dirname(fileURLToPath(import.meta.resolve(specifier)));
  const pkg = JSON.parse(readFileSync(join(dist, "../package.json"), "utf8"));
  if (
    dist !== join(realpathSync(root), "node_modules", specifier, "dist") ||
    pkg.name !== specifier ||
    pkg.gitHead !== serviceCommit ||
    elizaSdk.commit !== serviceCommit ||
    pkg.version !== elizaSdk.version
  )
    throw new Error(`Expected the pinned local ${specifier} installation`);

  const entries = Object.values<{ import?: string }>(pkg.exports).flatMap(
    (entry) => (entry.import ? [resolve(dist, "..", entry.import)] : []),
  );
  const stage = mkdtempSync(join(dist, `.${kind}-`));
  try {
    const result = await build({
      entryPoints: entries,
      entryNames: `doolittle-${kind}-[name]-[hash]`,
      chunkNames: `doolittle-${kind}-[hash]`,
      outdir: stage,
      platform: "node",
      target: "node24",
      format: "esm",
      packages: "external",
      bundle: true,
      splitting: true,
      minifyWhitespace: true,
      minifyIdentifiers: true,
      keepNames: true,
      metafile: true,
      plugins: [
        {
          name: "desktop-core",
          setup(builder) {
            if (kind === "core") {
              builder.onLoad(
                { filter: /[\\/]markdown[\\/]frontmatter\.js$/ },
                ({ path }) => ({
                  contents: lazyFrontmatter(path),
                  loader: "js",
                }),
              );
              builder.onLoad(
                { filter: /[\\/]utils[\\/]assistant-text\.js$/ },
                ({ path }) => ({
                  contents: lazyAssistantMarkdown(path),
                  loader: "js",
                }),
              );
            }
            // The registry reads generated.json relative to its original module.
            builder.onLoad(
              { filter: /\/catalog\/registry\.js$/ },
              ({ path }) => ({
                contents: readFileSync(path, "utf8").replaceAll(
                  "import.meta.url",
                  'new URL("./catalog/registry.js", import.meta.url).href',
                ),
                loader: "js",
              }),
            );
          },
        },
      ],
    });
    const mapping: Record<string, string> = {};
    for (const [path, output] of Object.entries(result.metafile.outputs)) {
      if (output.entryPoint && entries.includes(resolve(output.entryPoint))) {
        if (output.exports.includes("default"))
          throw new Error(`Unexpected default ${specifier} export`);
        mapping[resolve(output.entryPoint).slice(dist.length + 1)] =
          basename(path);
      }
      renameSync(path, join(dist, basename(path)));
    }
    if (Object.keys(mapping).length !== entries.length)
      throw new Error(`Incomplete ${specifier} bundle`);
    // One atomic switch for every facade. Older processes retain their chunks.
    writeFileSync(join(stage, manifest), JSON.stringify(mapping));
    renameSync(join(stage, manifest), join(dist, manifest));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
