// Keep canonical Drizzle URLs and live bindings. Only coalesce the file reads.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  drizzleArchive,
  migrationChunk,
  pgliteHelper,
  serviceCommit,
  vectorEntry,
} from "../packages/agent/src/runtime/application/eliza-services";

function publish(target: URL, source: string | Buffer) {
  const temp = new URL(`${target.href}.${process.pid}`);
  writeFileSync(temp, source, { flag: "wx" });
  renameSync(temp, target);
}

const root = new URL("../node_modules/drizzle-orm/", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
if (
  pkg.name !== "drizzle-orm" ||
  pkg.version !== drizzleArchive.version ||
  pkg.type !== "module" ||
  import.meta.resolve("drizzle-orm") !== new URL("index.js", root).href
)
  throw new Error("Expected the pinned local Drizzle installation");
const directory = fileURLToPath(root);
const { metafile } = await build({
  entryPoints: [
    "drizzle-orm",
    "drizzle-orm/pg-core",
    "drizzle-orm/pglite",
    "drizzle-orm/node-postgres",
  ].map((name) => fileURLToPath(import.meta.resolve(name))),
  outdir: resolve(directory, ".trace"),
  write: false,
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  metafile: true,
});
const files: Record<string, number> = {};
const chunks: Buffer[] = [];
for (const input of Object.keys(metafile.inputs)) {
  const path = realpathSync(input);
  const key = relative(directory, path).split(sep).join("/");
  if (!path.startsWith(directory) || !key.endsWith(".js"))
    throw new Error(`Unexpected Drizzle input: ${input}`);
  const bytes = readFileSync(path);
  files[key] = bytes.length;
  chunks.push(bytes);
}
publish(
  new URL(drizzleArchive.name, root),
  Buffer.concat([Buffer.from(`${JSON.stringify(files)}\n`), ...chunks]),
);

const entry = new URL(
  migrationChunk,
  import.meta.resolve("@elizaos/plugin-sql"),
);
const sql = readFileSync(entry, "utf8");
if (
  entry.href !==
    new URL(
      `../node_modules/@elizaos/plugin-sql/dist/${migrationChunk}`,
      import.meta.url,
    ).href ||
  JSON.parse(readFileSync(new URL("../package.json", entry), "utf8"))
    .gitHead !== serviceCommit ||
  createHash("sha256").update(sql).digest("hex") !==
    "bfeada739379809c512080825f9bc2b87d0b9e8b0ae65580cc4d64250da875ee"
)
  throw new Error("Expected the pinned local ElizaOS SQL migration module");

// Preserve the SDK's four 32-bit accumulators, UTF-16 order and hex padding.
// Only the snapshot path changes. Advisory locks still use the original helper.
function snapshotFingerprint(str: string) {
  let a = 5381,
    b = 7919,
    c = 104729,
    d = 224737;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    a = Math.imul(a, 33) ^ code;
    b = Math.imul(b, 33) ^ code;
    c = Math.imul(c, 33) ^ code;
    d = Math.imul(d, 33) ^ code;
  }
  return [a, b, c, d]
    .map((value) => (value >>> 0).toString(16).padStart(8, "0"))
    .join("");
}
const output = sql.replace(
  "return extendedHash(content);",
  "return snapshotFingerprint(content);",
);
publish(
  new URL(`doolittle-${migrationChunk}`, entry),
  `${output}\n${snapshotFingerprint.toString()}\n`,
);

// The SDK binds the same vector separately for scoring and ORDER BY. Select
// the distance once, sort by its alias, then decode similarity for the few
// returned rows. Keep the original scope, tie breakers and threshold checks.
const adapter = new URL(import.meta.resolve("@elizaos/plugin-sql"));
const adapterSource = readFileSync(adapter, "utf8");
if (
  adapter.href !== new URL("index.js", entry).href ||
  createHash("sha256").update(adapterSource).digest("hex") !==
    "e39c088142b6a5ffd393bd19f4ee842547a8321af52b744dacb5a043ea472f8c"
)
  throw new Error("Expected the pinned local ElizaOS SQL adapter");
const vectorSearch = adapterSource
  .replace(
    `const distance = cosineDistance(activeColumn, cleanVector);
      const similarity = sql4\`1 - (\${distance})\`;`,
    `const distance = cosineDistance(activeColumn, cleanVector);
      const scoped = this.databaseBackend === "pglite" && params.tableName === "long_term_memories";
      const similarity = scoped
        ? distance.mapWith(d => 1 - d).as("doolittle_distance")
        : sql4\`1 - (\${distance})\`;`,
  )
  .replace(
    ".orderBy(asc(distance), desc2(memoryTable.createdAt), desc2(memoryTable.id))",
    '.orderBy(asc(scoped ? sql4`"doolittle_distance"` : distance), desc2(memoryTable.createdAt), desc2(memoryTable.id))',
  );
publish(new URL(vectorEntry, adapter), vectorSearch);

// The managed child is already waiting for the bundled engine here. Avoid
// repeated event-loop turns for the 9.4 MiB local file. Keep initdb and
// extension reads asynchronous, and never apply this to database files.
// Keep the combined instantiate(bytes, imports) call and existing module cache.
const helper = new URL(
  pgliteHelper,
  import.meta.resolve("@electric-sql/pglite"),
);
const source = readFileSync(helper, "utf8");
if (
  helper.href !==
    new URL(
      `../node_modules/@electric-sql/pglite/dist/${pgliteHelper}`,
      import.meta.url,
    ).href ||
  createHash("sha256").update(source).digest("hex") !==
    "caa21fbf4c7c4ea51f3c19243271107233258ff430db921b81c17dbb1d5e029c"
)
  throw new Error("Expected the pinned PGlite artifact loader");
const prepared = source.replace(
  'let a=await(await import("fs/promises")).readFile(e),',
  'let a=e.href===engineURL.href?readFileSync(e):await(await import("fs/promises")).readFile(e),',
);
publish(
  new URL(`doolittle-${pgliteHelper}`, helper),
  `import {readFileSync} from "node:fs";
const engineURL = new URL("./pglite.wasm",import.meta.url);
${prepared}`,
);
