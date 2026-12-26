import { setTimeout as delay } from "node:timers/promises";
import { agentRequest, launchDesktop } from "../tests/support/desktop-core";
import {
  footprintReader,
  sampleTree,
  vmmapFootprint,
} from "../tests/support/desktop-resources";

const args = process.argv.slice(2);
const runs = Number(args.find((a) => !a.startsWith("--")) ?? 3);
if (!Number.isSafeInteger(runs) || runs < 1)
  throw new Error("Expected a positive run count");
const check = args.includes("--check");
const read = footprintReader();
for (let n = 0; n < runs; n++) {
  const d = await launchDesktop();
  try {
    const sample = () =>
      sampleTree(d.app.process().pid, process.platform === "darwin");
    const gpu = await d.app.evaluate(
      ({ app }) => app.getAppMetrics().find((m) => m.type === "GPU")?.pid,
    );
    const readGpu =
      gpu && read !== vmmapFootprint ? () => read(gpu) : undefined;
    if (!n && (check || args.includes("--compare-sampler"))) {
      if (!gpu || !readGpu)
        throw new Error(
          "GPU comparison needs macOS, node:ffi, and a GPU process",
        );
      const measure = (sample: () => number, count: number) => {
        const start = performance.now();
        let mib = 0;
        for (let i = 0; i < count; i++) mib = sample();
        return {
          mib,
          usPerSample: ((performance.now() - start) * 1000) / count,
        };
      };
      const vmmap = measure(() => vmmapFootprint(gpu), 5);
      const rusage = measure(readGpu, 5000);
      const samplerSpeedup = vmmap.usPerSample / rusage.usPerSample;
      console.log(JSON.stringify({ vmmap, rusage, samplerSpeedup }));
      if (check && samplerSpeedup < 100)
        throw new Error("GPU sampler missed the 100x budget");
    }
    await delay(1000);
    const active = sample();
    await d.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].hide(),
    );
    const startMiB = readGpu?.();
    let peakMiB = startMiB;
    const deadline = performance.now() + 5500;
    while (performance.now() < deadline) {
      await delay(Math.min(readGpu ? 50 : 5500, deadline - performance.now()));
      if (readGpu) peakMiB = Math.max(peakMiB ?? 0, readGpu());
    }
    const hiddenMiB = readGpu?.();
    const hidden = sample();
    const status = await agentRequest<{
      startup: { phases: { runtime: { status: string } } };
    }>(d.page, "/runtime/status?view=workspace");
    const phase = status.startup.phases.runtime.status;
    if (Number(process.env.DOOLITTLE_TEST_HIBERNATE_MS) && phase !== "deferred")
      throw new Error("Engine did not hibernate");
    if (check && phase !== "deferred")
      throw new Error(
        "Set DOOLITTLE_TEST_HIBERNATE_MS=1500 to exercise hibernation",
      );
    const initial = sampleTree(d.app.process().pid);
    await delay(3000);
    const idleCpuMs = Math.round(
      1000 * (sampleTree(d.app.process().pid).cpuSeconds - initial.cpuSeconds),
    );
    await d.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].show(),
    );
    const start = performance.now();
    await agentRequest(d.page, "/runtime/status", "GET");
    console.log(
      JSON.stringify({
        gpu: { startMiB, peakMiB, hiddenMiB },
        active,
        hidden,
        phase,
        idleCpuMs,
        wakeMs: Math.round(performance.now() - start),
      }),
    );
    // Allow normal allocation noise but catch a second set of compositor surfaces.
    if (
      check &&
      (peakMiB === undefined ||
        startMiB === undefined ||
        peakMiB - startMiB > 32)
    )
      throw new Error("Hidden GPU footprint grew by more than 32 MiB");
  } finally {
    await d.dispose();
  }
}
