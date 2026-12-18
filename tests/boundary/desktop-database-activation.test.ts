import { expect, it, vi } from "vitest";
import type { ApplicationServiceGraph } from "../../packages/agent/src/runtime/application/service-graph";
import { buildAppContext } from "../../packages/agent/src/runtime/bootstrap/app-context";
import { createDeferred } from "../support/deferred";

const boot = vi.hoisted(() => ({
  assemble: vi.fn(async () => ({ initial: [] })),
  open: vi.fn(async () => {
    throw new Error("SDK reached");
  }),
}));
vi.mock(
  "../../packages/agent/src/runtime/native/plugin-registry/index",
  () => ({
    buildNativePluginAssembly: boot.assemble,
  }),
);
vi.mock("../../packages/agent/src/runtime/bootstrap/runtime/index", () => ({
  initializeElizaRuntime: boot.open,
}));

it.each(["success", "abort", "failure"])(
  "assembles plugins during desktop seeding and gates SQL on publication (%s)",
  async (result) => {
    boot.assemble.mockClear();
    boot.open.mockClear();
    const graph = {
      config: { dataDir: "/fixture" },
      workerBot: { id: "fixture" },
      services: {
        settings: { get: () => ({ model: { provider: "offline" } }) },
        startupState: { markWarming: vi.fn(), markDeferred: vi.fn() },
      },
    } as unknown as ApplicationServiceGraph;
    const controller = new AbortController();
    const seed = createDeferred<void>();
    const startup = buildAppContext(graph, undefined, {
      databaseReady: seed.promise,
      signal: controller.signal,
    });
    const outcome = expect(startup).rejects.toThrow(
      result === "success" ? "SDK reached" : "Stopped during seeding",
    );
    await vi.waitFor(() => expect(boot.assemble).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.open).not.toHaveBeenCalled();
    const error = new Error("Stopped during seeding");
    if (result === "abort") controller.abort(error);
    if (result === "failure") seed.reject(error);
    else seed.resolve();
    await outcome;
    expect(boot.open).toHaveBeenCalledTimes(result === "success" ? 1 : 0);
  },
);
