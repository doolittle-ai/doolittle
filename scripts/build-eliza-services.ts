// Optional, pinned source build. Leave npm's entrypoints and user checkouts intact.
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { rollup } from "rollup";
import {
  serviceCommit as commit,
  serviceEntry,
} from "../packages/agent/src/runtime/application/eliza-services";

const root = fileURLToPath(new URL("../", import.meta.url));
const { elizaSdk } = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);

if (elizaSdk.commit !== commit)
  throw new Error("Rebase the service patch for the new SDK");
const plugins = [
  ["plugin-assistant", "src/index.ts"],
  ["plugin-agent-orchestrator", "index.node.ts"],
] as const;
const scratch = mkdtempSync(join(tmpdir(), "doolittle-services-"));
function git(...args: string[]) {
  return execFileSync("git", args, { cwd: scratch, encoding: "utf8" }).trim();
}
try {
  git("init", "-q");
  git(
    "remote",
    "add",
    "origin",
    process.argv[2]
      ? resolve(process.argv[2])
      : "https://github.com/elizaOS/eliza.git",
  );
  git("fetch", "-q", "--depth=1", "--filter=blob:none", "origin", commit);
  git("sparse-checkout", "init", "--cone");
  git(
    "sparse-checkout",
    "set",
    ...plugins.map(([name]) => "plugins/" + name),
    "plugins/plugin-calendar",
    "plugins/plugin-notes",
  );
  git("checkout", "-q", "--detach", commit);
  git("apply", join(root, "patches/eliza-services.patch"));

  for (const [name, entry] of plugins) {
    const pkg = join(root, "node_modules/@elizaos", name);
    const manifest = JSON.parse(
      readFileSync(join(pkg, "package.json"), "utf8"),
    );
    const outdir = dirname(fileURLToPath(import.meta.resolve(manifest.name)));
    if (
      manifest.name !== "@elizaos/" + name ||
      manifest.gitHead !== commit ||
      manifest.version !== elizaSdk.version ||
      realpathSync(outdir) !==
        join(
          realpathSync(root),
          "node_modules/@elizaos",
          name,
          dirname(manifest.main),
        )
    ) {
      throw new Error("Expected a local pinned SDK installation for " + name);
    }
    const intermediate = join(scratch, "compiled", name);
    await build({
      absWorkingDir: scratch,
      entryPoints: {
        [basename(serviceEntry, ".js")]: join(scratch, "plugins", name, entry),
      },
      platform: "node",
      format: "esm",
      target: "node24",
      packages: "external",
      tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
      bundle: true,
      splitting: true,
      chunkNames: "[name]-[hash]",
      // Shorten internal bindings without breaking SDK class and function names.
      minifyIdentifiers: true,
      keepNames: true,
      minifySyntax: true,
      minifyWhitespace: true,
      outdir: intermediate,
      plugins:
        name === "plugin-assistant"
          ? [
              {
                name: "shared-template-renderer",
                setup(builder) {
                  // Assistant actions and agent trajectory storage must reuse one cache.
                  builder.onResolve(
                    { filter: /\/text\/template-(engine|rendering)\.js$/ },
                    () => ({
                      path: "@elizaos/plugin-assistant/text/template-rendering",
                      external: true,
                    }),
                  );
                },
              },
            ]
          : [],
    });
    // esbuild also splits shared synchronous imports into many tiny chunks.
    // Collapse only the static closure. Lazy imports must share its bindings.
    const input = join(intermediate, serviceEntry);
    const bundle = await rollup({
      input,
      external: (id) => !id.startsWith(".") && !isAbsolute(id),
      treeshake: false,
      onwarn(warning, warn) {
        if (warning.code !== "UNUSED_EXTERNAL_IMPORT") warn(warning);
      },
    });
    const stage = mkdtempSync(join(outdir, ".services-"));
    try {
      const hot = new Set<string>();
      const { output } = await bundle.write({
        dir: stage,
        format: "esm",
        compact: true,
        entryFileNames: serviceEntry,
        chunkFileNames: "doolittle-[name]-[hash].js",
        manualChunks(id, { getModuleInfo }) {
          function visit(file: string) {
            if (hot.has(file)) return;
            hot.add(file);
            for (const dep of getModuleInfo(file)?.importedIds ?? [])
              if (isAbsolute(dep)) visit(dep);
          }
          if (!hot.size) visit(input);
          if (hot.has(id)) return "activation";
        },
      });
      if (name === "plugin-assistant") {
        await build({
          entryPoints: [
            join(scratch, "plugins", name, "src/text/template-rendering.ts"),
          ],
          platform: "node",
          format: "esm",
          target: "node24",
          packages: "external",
          bundle: true,
          tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
          minify: true,
          keepNames: true,
          outfile: join(stage, "templates.js"),
        });
        renameSync(
          join(stage, "templates.js"),
          join(outdir, "text", serviceEntry),
        );
      }
      // Publish the canonical entry last so running workers retain old chunks.
      for (const { fileName } of output) {
        if (fileName !== serviceEntry)
          renameSync(join(stage, fileName), join(outdir, fileName));
      }
      renameSync(join(stage, serviceEntry), join(outdir, serviceEntry));
      console.log(name, output.length, "service files");
    } finally {
      await bundle.close();
      rmSync(stage, { recursive: true, force: true });
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
