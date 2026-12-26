import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ElectronApplication, Page } from "@playwright/test";
import {
  agentRequest,
  chooseSidebarChatScope,
  launchDesktop,
} from "../tests/support/desktop-core";
import {
  footprintReader,
  sampleTree,
  vmmapFootprint,
} from "../tests/support/desktop-resources";

// Electron does not include the managed Node child in app.getAppMetrics.
async function processes(
  app: ElectronApplication,
): Promise<Record<string, number | undefined>> {
  const pid = app.process().pid;
  const metrics = await app.evaluate(({ app }) =>
    app.getAppMetrics().map(({ type, pid }) => ({ type, pid })),
  );
  const cpuByPid = new Map<number, number>();
  const tree = sampleTree(pid, true, cpuByPid);
  const sizes: Record<string, number> = { runtimeAndChildren: 0 };
  for (const [i, id] of (tree.pids ?? []).entries()) {
    const role =
      metrics.find((m) => m.pid === id)?.type ?? "runtimeAndChildren";
    const key = `${role}CpuSeconds`;
    sizes[key] = (sizes[key] ?? 0) + (cpuByPid.get(id) ?? 0);
    sizes[role] = (sizes[role] ?? 0) + (tree.footprints?.[i] ?? 0);
  }
  return {
    total: tree.physicalMiB,
    ...sizes,
    totalCpuSeconds: tree.cpuSeconds,
  };
}
// Opt in to the real sidebar and chat path. Offline dispatch has a predictable
// terminal response and never needs a credential or a live model.
async function exerciseNamedWorkers(page: Page) {
  const workers = ["Scout Alpha", "Scout Beta"];
  const ids: string[] = [];
  for (const name of workers) {
    const { id } = await agentRequest<{ id: string }>(page, "/bots", "POST", {
      name,
      persona: "A disposable offline fixture.",
      model: { provider: "offline", model: "offline" },
    });
    ids.push(id);
  }
  // Refresh the catalog in place. Reloading retains an extra document until
  // GC and races restoration of the selected conversation.
  await page.evaluate(() =>
    window.dispatchEvent(new Event("doolittle:bot-catalog-changed")),
  );
  const send = async (name: string, followUp = false) => {
    const label = `Message ${name}`;
    const composer = page.getByRole("combobox", { name: label });
    const pane = page
      .getByLabel("Conversation detail")
      .filter({ has: composer });
    await composer.fill(
      followUp ? "Another offline hello" : "A short offline hello",
    );
    await pane.getByRole("button", { name: "Send message" }).click();
    // Locator retries can add up to 500 ms after the reply is painted. Sample
    // the resumed pane each frame, then verify visibility and session identity.
    if (followUp)
      await page.waitForFunction(
        (label) => {
          const detail = document
            .querySelector(`[aria-label="${label}"]`)
            ?.closest('[aria-label="Conversation detail"]');
          return (
            (detail?.textContent?.split("model provider is unavailable")
              .length ?? 0) >= 3
          );
        },
        label,
        { polling: "raf", timeout: 18000 },
      );
    await pane
      .getByText("model provider is unavailable", { exact: false })
      .nth(followUp ? 1 : 0)
      .waitFor({ state: "visible", timeout: 18000 });
    if (
      followUp &&
      !(await pane.getByText("A short offline hello", { exact: true }).count())
    )
      throw new Error("Lost the previous turn after waking the named bot");
  };
  for (const name of workers) {
    await chooseSidebarChatScope(page, name);
    await send(name);
  }
  const selected = await page.evaluate(
    async () => (await window.doolittle.ui?.getSelection())?.sessionId,
  );
  if (!selected) throw new Error("Expected a selected named conversation");
  return async () => {
    const start = performance.now();
    await send(workers[1], true);
    const elapsed = performance.now() - start;
    const resumed = await page.evaluate(
      async () => (await window.doolittle.ui?.getSelection())?.sessionId,
    );
    if (selected !== resumed) throw new Error("Changed conversations on wake");
    // Time only activation on the other retired worker. Do this last so it
    // can't prewarm the selected chat or affect the hibernation sample.
    const catalog = await agentRequest<{
      bots: { id: string; state: string }[];
    }>(page, "/bots");
    if (catalog.bots.find((bot) => bot.id === ids[0])?.state !== "stopped")
      throw new Error("Expected the other named bot to remain asleep");
    const activation = performance.now();
    const bot = await agentRequest<{ id: string; state: string }>(
      page,
      `/bots/${ids[0]}/activate`,
      "POST",
    );
    if (bot.id !== ids[0] || bot.state !== "ready")
      throw new Error("Could not reactivate the other named bot");
    return {
      namedReplyMs: elapsed,
      namedActivationMs: performance.now() - activation,
    };
  };
}

const read = footprintReader();
const check = process.argv.includes("--check");
// One second after activation, allow headroom above the ~173 MiB median
// while catching the previous 220 MiB startup allocation plateau.
const activeRuntimeBudgetMiB = 205;
// The passive replacement settles around 47 MiB after dropping startup
// allocations. Catch the former ~60 MiB plateau independently of Chromium.
const hiddenRuntimeBudgetMiB = 56;
const runs = Number(
  process.argv.slice(2).find((a) => !a.startsWith("--")) ?? 3,
);
if (process.platform !== "darwin" || !Number.isSafeInteger(runs) || runs < 1)
  throw new Error("Expected macOS and a positive sample count");
for (let i = 0; i < runs; i++) {
  let peakGpuMiB: number | undefined;
  let sampler: ReturnType<typeof setInterval> | undefined;
  let passiveMiB = 0;
  let passiveTree: Awaited<ReturnType<typeof processes>> | undefined;
  const d = await launchDesktop(undefined, {
    hibernateMs: 1500,
    beforeRuntimeRequest: async (app) => {
      const pid = app.process().pid;
      if (!pid) throw new Error("No Electron main process");
      if (process.argv.includes("--gpu-peak")) {
        const gpu = await app.evaluate(
          ({ app }) => app.getAppMetrics().find((m) => m.type === "GPU")?.pid,
        );
        if (!gpu || read === vmmapFootprint)
          throw new Error("Peak sampling requires a GPU process and node:ffi");
        peakGpuMiB = read(gpu);
        sampler = setInterval(() => {
          try {
            peakGpuMiB = Math.max(peakGpuMiB ?? 0, read(gpu));
          } catch {
            clearInterval(sampler);
            peakGpuMiB = undefined;
          }
        }, 25);
        sampler.unref();
      }
      passiveMiB = read(pid);
      passiveTree = await processes(app);
    },
  }).catch((error) => {
    clearInterval(sampler);
    throw error;
  });
  try {
    const pid = d.app.process().pid;
    if (!pid) throw new Error("No Electron main process");
    const sample = async () => ({
      physicalMiB: read(pid),
      tree: await processes(d.app),
      ...(await d.app.evaluate(() => {
        const v = process.memoryUsage();
        return {
          usedHeapMiB: v.heapUsed / 1048576,
          heapMiB: v.heapTotal / 1048576,
          externalMiB: v.external / 1048576,
        };
      })),
    });
    await delay(1000);
    clearInterval(sampler);
    if (sampler && peakGpuMiB === undefined)
      throw new Error("Lost GPU during startup sampling");
    const active = await sample();
    if (check) {
      if (active.physicalMiB > 100)
        throw new Error("Active main process exceeded 100 MiB");
      const runtime = active.tree.runtimeAndChildren;
      if (!runtime || runtime > activeRuntimeBudgetMiB)
        throw new Error(
          `Expected active runtime within ${activeRuntimeBudgetMiB} MiB, measured ${runtime}`,
        );
      const tray = await d.app.evaluate(({ nativeImage, app }) => {
        const icon = nativeImage.createFromPath(
          `${app.getAppPath()}/dist/main/tray.png`,
        );
        return { scales: icon.getScaleFactors(), ...icon.getSize() };
      });
      if (
        tray.width !== 18 ||
        tray.height !== 18 ||
        !tray.scales.includes(1) ||
        !tray.scales.includes(2)
      )
        throw new Error(`Missing tray representations ${JSON.stringify(tray)}`);
    }
    const startup = {
      passiveMiB,
      passiveTree,
      peakGpuMiB,
      active,
      workbenchMs: d.startup.workbenchMs,
      apiReadyMs: d.startup.apiReadyMs,
      coreReadyMs: d.startup.coreReadyMs,
      runtimeReadyMs: d.startup.runtimeReadyMs,
    };
    if (process.argv.includes("--startup-only")) {
      console.log(JSON.stringify(startup));
      continue;
    }
    const resume = process.argv.includes("--named-workers")
      ? await exerciseNamedWorkers(d.page)
      : undefined;
    const namedActive = resume ? await sample() : undefined;
    await d.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window.isVisible()) throw new Error("Expected visible workbench");
      window.hide();
    });
    const hiddenAt = performance.now();
    await delay(resume ? 10500 : 5500);
    // A busy probe defers retirement. Wait without issuing requests that
    // would invalidate the next idle observation.
    const receipt = join(d.profile, "runtime", "pglite.desktop-wake.json");
    while (
      !existsSync(receipt) ||
      !(await d.page.evaluate(
        async () =>
          (await window.doolittle.getBackendState()).phase === "ready",
      ))
    ) {
      if (performance.now() - hiddenAt > 15000) {
        const visible = await d.app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].isVisible(),
        );
        const phase = await d.page.evaluate(
          async () => (await window.doolittle.getBackendState()).phase,
        );
        throw new Error(
          `Runtime did not retire (visible=${visible}, phase=${phase}, receipt=${existsSync(receipt)})`,
        );
      }
      await delay(150);
    }
    const hiddenSampleMs = performance.now() - hiddenAt;
    const hidden = await sample();
    const status = await agentRequest<{
      startup: { phases: { runtime: { status: string } } };
    }>(d.page, "/runtime/status?view=workspace");
    if (status.startup.phases.runtime.status !== "deferred")
      throw new Error("Expected sleeping runtime");
    await d.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].show(),
    );
    const start = performance.now();
    await agentRequest(d.page, "/runtime/status");
    const wakeMs = performance.now() - start;
    const named = await resume?.();
    console.log(
      JSON.stringify({
        ...startup,
        namedActive,
        hidden,
        hiddenSampleMs,
        wakeMs,
        ...named,
      }),
    );
    if (check) {
      const runtime = hidden.tree.runtimeAndChildren;
      if (!runtime || runtime > hiddenRuntimeBudgetMiB)
        throw new Error(
          `Expected hidden runtime within ${hiddenRuntimeBudgetMiB} MiB, measured ${runtime}`,
        );
    }
    if (check && hidden.physicalMiB > 100)
      throw new Error("Hidden main process exceeded 100 MiB");
  } finally {
    clearInterval(sampler);
    await d.dispose();
  }
}
