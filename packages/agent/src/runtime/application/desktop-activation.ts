import { lstatSync } from "node:fs";
import { registerHooks } from "node:module";
import { Worker } from "node:worker_threads";
import {
  assertPgliteRepairIdle,
  getPgliteDataDir,
} from "../bootstrap/env/pglite";
import type { RuntimeOwnershipObserver } from "../bootstrap/runtime/initialization";
import { appendBootstrapTrace } from "../bootstrap/trace";
import type { ApplicationServiceGraph } from "./service-graph";

async function prepareDatabase(graph: ApplicationServiceGraph) {
  if (process.env.DOOLITTLE_KNOWLEDGE_BROKER === "1") return;
  const path = getPgliteDataDir(graph.config);
  assertPgliteRepairIdle(path);
  if (
    process.env.DATABASE_URL?.trim() ||
    process.env.POSTGRES_URL?.trim() ||
    process.env.ELIZA_PGLITE_DISABLE_EXTENSIONS === "1" ||
    lstatSync(path, { throwIfNoEntry: false })
  )
    return;
  appendBootstrapTrace("phase:pglite-seed:start");
  // Tar extraction and SDK parsing both take a CPU core. Join on worker exit
  // so a failed extraction can never race the SDK opening its own database.
  const published = await new Promise<boolean>((resolve) => {
    const url = new URL(
      process.env.DOOLITTLE_DISTRIBUTED_DESKTOP_RUNTIME === "1"
        ? "./doolittle-seed.mjs"
        : "./doolittle-seed.js",
      import.meta.url,
    );
    const worker = new Worker(url, {
      workerData: { dataDir: graph.config.dataDir, databaseDir: path },
      execArgv: [],
      env: {},
    });
    let installed = false;
    worker.once("message", (success) => {
      installed = success === true;
    });
    worker.once("error", () => {
      installed = false;
    });
    worker.once("exit", (code) => resolve(code === 0 && installed));
  }).catch(() => false);
  appendBootstrapTrace(
    published ? "phase:pglite-seed:published" : "phase:pglite-seed:skipped",
  );
}

// Drizzle imports the same ESM files from hundreds of relative paths.
// Reuse only canonical file URLs that Node has already resolved unchanged.
// Bare specifiers, custom import attributes and all other packages go
// through normal resolution. Drop the cache before any user plugin runs.
async function importDesktopContext() {
  const seen = new Set<string>();
  const hooks = registerHooks({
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
      if (seen.has(url)) return { url, format: "module", shortCircuit: true };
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
  try {
    return await import("../bootstrap/app-context");
  } finally {
    hooks.deregister();
  }
}

/** Plugin assembly can overlap extraction. The SDK must wait for publication
 * before opening SQL, and a failed activation must drain both operations. */
export async function activateDesktopContext(
  graph: ApplicationServiceGraph,
  ownership: RuntimeOwnershipObserver,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const databaseReady = prepareDatabase(graph);
  const [database, activation] = await Promise.allSettled([
    databaseReady,
    importDesktopContext().then(({ buildAppContext }) => {
      signal.throwIfAborted();
      return buildAppContext(graph, ownership, { databaseReady, signal });
    }),
  ]);
  if (database.status === "rejected") throw database.reason;
  if (activation.status === "rejected") throw activation.reason;
  return activation.value;
}
