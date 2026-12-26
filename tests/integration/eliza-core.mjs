// Run explicitly after nub run sdk:core. Each variant needs its own ESM cache.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { withDesktopCore } from "../../packages/agent/src/runtime/application/eliza-services.ts";

const mode = process.argv[2];
if (!mode) {
  const run = (variant) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(import.meta.url), variant],
        { encoding: "utf8" },
      ),
    );
  const published = run("published");
  const optimized = run("optimized");
  assert.deepEqual(optimized.surface, published.surface);
  assert.ok(
    optimized.coreBytes < 2_250_000,
    "Core exceeded its activation byte budget",
  );
  assert.ok(
    optimized.files < published.files / 5,
    "Expected bundled core. Run nub run sdk:core first.",
  );
  assert.ok(
    optimized.contracts < published.contracts / 2,
    "Expected bundled contracts",
  );
  console.log(
    "Contracts modules",
    published.contracts,
    "→",
    optimized.contracts,
  );
  console.log("Core modules", published.files, "→", optimized.files);
} else {
  const files = new Set();
  let coreBytes = 0;
  let markdownLoaded = false;
  let yamlLoaded = false;
  const contracts = new Set();
  const observer = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url.includes("/node_modules/markdown-it/")) markdownLoaded = true;
      if (url.includes("/node_modules/yaml/")) yamlLoaded = true;
      if (url.includes("/@elizaos/core/dist/") && !files.has(url)) {
        files.add(url);
        coreBytes += Buffer.byteLength(result.source);
      }
      if (url.includes("/@elizaos/contracts/dist/")) contracts.add(url);
      return result;
    },
  });
  const capture = async () => {
    (await import("@elizaos/host")).captureHostExecutionBaseline();
  };
  if (mode === "optimized") await withDesktopCore(capture);
  else await capture();
  const core = await import("@elizaos/core");
  const surface = {
    name: core.AgentRuntime.name,
    catalog: core.loadRegistry().all.map((x) => x.id),
    entries: {},
  };
  assert.ok(surface.catalog.length);
  for (const pkgName of ["@elizaos/core", "@elizaos/contracts"]) {
    const root = import.meta.resolve(pkgName);
    const main = await import(pkgName);
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", root), "utf8"),
    );
    for (const [key, entry] of Object.entries(pkg.exports)) {
      if (!entry.import) continue;
      const api = await import(new URL(`../${entry.import}`, root).href);
      // Some contracts share a name but deliberately use different functions.
      // Compare identity against the published package for each subpath.
      surface.entries[pkgName + key] = Object.entries(api).map(
        ([name, value]) => [
          name,
          typeof value,
          typeof value === "function" ? value.name : null,
          Object.hasOwn(main, name) && Object.is(value, main[name]),
        ],
      );
    }
  }
  if (mode === "optimized")
    assert.equal(markdownLoaded, false, "Loaded Markdown during host startup");
  const { parseFrontmatterDocument } = await import("@elizaos/core/protocol");
  surface.plain = parseFrontmatterDocument("No header");
  if (mode === "optimized") assert.equal(yamlLoaded, false);
  surface.header = parseFrontmatterDocument("---\ntags: [a, b]\n---\nbody");
  assert.equal(yamlLoaded, true);
  assert.deepEqual(surface.header.frontmatter, { tags: ["a", "b"] });
  surface.deep = parseFrontmatterDocument("---\na: [[1]]\n---\nbody", {
    maxDepth: 1,
  });
  assert.equal(surface.deep.code, "nest-bound");
  surface.duplicate = parseFrontmatterDocument(
    "---\na: 1\na: 2\n---\nbody",
  ).code;
  assert.equal(surface.duplicate, "invalid-yaml");
  // Compare the synchronous first call and reuse against the published SDK.
  // Fenced and inline code must survive stage direction cleanup verbatim.
  surface.replies = [
    "*smiles* Hi\n\n```\n*smiles*\n```\n",
    "A `*waves*` example\r\n\r\n> ~~~\r\n> *smiles*\r\n> ~~~\r\n",
  ].map((reply) => core.stripAssistantStageDirections(reply));
  assert.equal(surface.replies[0], "Hi\n\n```\n*smiles*\n```\n");
  assert.ok(markdownLoaded, "First assistant reply did not load Markdown");
  observer.deregister();
  console.log(
    JSON.stringify({
      surface,
      coreBytes,
      files: files.size,
      contracts: contracts.size,
    }),
  );
}
