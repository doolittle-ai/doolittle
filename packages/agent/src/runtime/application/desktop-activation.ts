import { lstatSync } from "node:fs";
import { Worker } from "node:worker_threads";
import {
  assertPgliteRepairIdle,
  getPgliteDataDir,
} from "../bootstrap/env/pglite";
import type { RuntimeOwnershipObserver } from "../bootstrap/runtime/initialization";
import { appendBootstrapTrace } from "../bootstrap/trace";
import { tuneDesktopPglite } from "./desktop-pglite-memory";
import { registerDesktopActivationHooks } from "./eliza-services";
import type { ApplicationServiceGraph } from "./service-graph";

function prepareDatabase(graph: ApplicationServiceGraph) {
  if (process.env.DOOLITTLE_KNOWLEDGE_BROKER === "1") return;
  const path = getPgliteDataDir(graph.config);
  assertPgliteRepairIdle(path);
  if (
    process.env.DATABASE_URL?.trim() ||
    process.env.POSTGRES_URL?.trim() ||
    process.env.ELIZA_PGLITE_DISABLE_EXTENSIONS === "1"
  )
    return;
  if (lstatSync(path, { throwIfNoEntry: false })) {
    tuneDesktopPglite(graph.config.dataDir, path);
    return { reopening: true, ready: Promise.resolve() };
  }
  return { reopening: false, ready: seedDatabase(graph, path) };
}

async function seedDatabase(graph: ApplicationServiceGraph, path: string) {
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
  if (published) tuneDesktopPglite(graph.config.dataDir, path);
  appendBootstrapTrace(
    published ? "phase:pglite-seed:published" : "phase:pglite-seed:skipped",
  );
}

async function importDesktopContext(lead: boolean, reopening: boolean) {
  const hooks = registerDesktopActivationHooks(reopening);
  try {
    // The managed lead always needs the assistant and orchestrator. Let
    // Node link both graphs together instead of waiting for settings and
    // account setup before starting the orchestrator's dependency walk.
    // Assembly still owns registration, order and execution admission.
    const [context] = await Promise.all([
      import("../bootstrap/app-context"),
      lead ? import("../native/plugin-registry/hot-execution") : undefined,
    ]);
    return context;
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
  const preparation = prepareDatabase(graph);
  const databaseReady = preparation?.ready ?? Promise.resolve();
  const [database, activation] = await Promise.allSettled([
    databaseReady,
    importDesktopContext(
      !graph.workerBot && process.env.DOOLITTLE_KNOWLEDGE_BROKER !== "1",
      preparation?.reopening === true,
    ).then(({ buildAppContext }) => {
      signal.throwIfAborted();
      return buildAppContext(graph, ownership, { databaseReady, signal });
    }),
  ]);
  if (database.status === "rejected") throw database.reason;
  if (activation.status === "rejected") throw activation.reason;
  return activation.value;
}
