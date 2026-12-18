import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  type DesktopStartupTimings,
  launchDesktop,
} from "../tests/support/desktop-core";

const { values, positionals } = parseArgs({
  options: {
    runs: { type: "string", default: "5" },
    history: { type: "boolean" },
    resources: { type: "boolean" },
    footprint: { type: "boolean" },
    idle: { type: "boolean" },
    warm: { type: "boolean" },
    profile: { type: "string" },
  },
  allowPositionals: true,
});
const runs = Number(values.runs);
if (!Number.isSafeInteger(runs) || runs < 1) {
  throw new Error("--runs must be a positive integer.");
}
if (values.warm && values.profile) {
  throw new Error("Choose either --warm or --profile.");
}
const profile =
  values.profile ?? (values.warm || values.history ? "reopened" : "fresh");
if (profile !== "fresh" && profile !== "reopened" && profile !== "both") {
  throw new Error("--profile must be fresh, reopened, or both.");
}

if (values.history && profile === "fresh") {
  throw new Error("--history needs a reopened profile.");
}
if (
  (values.resources || values.idle) &&
  !["darwin", "linux"].includes(process.platform)
) {
  throw new Error("--resources needs macOS or Linux ps.");
}

if (
  values.footprint &&
  (process.platform !== "darwin" || !(values.resources || values.idle))
)
  throw new Error("--footprint needs --resources or --idle on macOS.");

function physicalMiB(pid: number): number {
  const summary = execFileSync("vmmap", ["-summary", String(pid)], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  const match = /^Physical footprint:\s+([0-9.]+)([KMG])/m.exec(summary);
  if (!match) throw new Error("Missing physical memory measurement.");
  return (
    Number(match[1]) *
    (match[2] === "G" ? 1024 : match[2] === "K" ? 1 / 1024 : 1)
  );
}

// Use process IDs only. Chromium can share pages, so summed RSS is an
// upper estimate. CPU time excludes children that have already exited.
function sampleTree(root: number | undefined) {
  if (!root) throw new Error("Missing Electron process ID");
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time="], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/));
  const family = new Set([root]);
  let count = 0;
  while (count !== family.size) {
    count = family.size;
    for (const [pid, parent] of rows)
      if (family.has(Number(parent))) family.add(Number(pid));
  }
  let rssKiB = 0;
  let cpuSeconds = 0;
  for (const [pid, , rss, time] of rows) {
    if (!family.has(Number(pid))) continue;
    rssKiB += Number(rss);
    cpuSeconds += time
      .split(":")
      .reduce((seconds, part) => 60 * seconds + Number(part), 0);
  }
  if (!rssKiB || !Number.isFinite(cpuSeconds))
    throw new Error("Incomplete process tree sample");
  return {
    rssKiB,
    cpuSeconds,
    processes: family.size,
    ...(values.footprint
      ? {
          physicalMiB: [...family].reduce(
            (sum, pid) => sum + physicalMiB(pid),
            0,
          ),
        }
      : {}),
  };
}

const targets = (positionals.length ? positionals : [undefined]).map(
  (input) => {
    const path = input ? realpathSync(input) : undefined;
    const sourceCheckout =
      path && statSync(path).isDirectory() ? path : undefined;
    if (
      sourceCheckout &&
      !["apps/desktop/dist/main/main.mjs", "apps/cli/dist/index.js"].every(
        (file) => existsSync(join(sourceCheckout, file)),
      )
    ) {
      throw new Error(
        `Build the desktop and CLI before benchmarking ${sourceCheckout}.`,
      );
    }
    return {
      label: path ?? "local build",
      executable: sourceCheckout ? undefined : path,
      sourceCheckout,
      samples: {
        fresh: [] as DesktopStartupTimings[],
        reopened: [] as DesktopStartupTimings[],
      },
    };
  },
);

function record(
  target: (typeof targets)[number],
  profile: "fresh" | "reopened",
  run: number,
  timings: DesktopStartupTimings,
) {
  target.samples[profile].push(timings);
  console.log(
    JSON.stringify({ target: target.label, profile, run, ...timings }),
  );
}

// Alternate launch order so one artifact doesn't always inherit warmer caches.
for (let round = 0; round < runs; round++) {
  for (const target of round % 2 === 0 ? targets : [...targets].reverse()) {
    let opening = 0;
    const desktop = await launchDesktop(target.executable, {
      beforeRuntimeRequest: values.idle
        ? async (app, page, launchedAt) => {
            const stage = opening++ === 0 ? "fresh" : "reopened";
            const profileRead = await page.evaluate(async () => {
              const inventory = await window.doolittle.requestAgent({
                requestId: crypto.randomUUID(),
                path: "/sessions?limit=20",
                method: "GET",
                headers: {},
              });
              if (
                inventory.status !== 200 ||
                !Array.isArray(JSON.parse(inventory.body).sessions)
              )
                throw new Error(
                  "Could not browse history before the first agent request.",
                );
              const readStatus = (path: string) =>
                window.doolittle.requestAgent({
                  requestId: crypto.randomUUID(),
                  path,
                  method: "GET",
                  headers: {},
                });
              // Pre-projection builds allow only the full status route.
              const lean = await readStatus(
                "/runtime/status?view=workspace",
              ).catch(() => null);
              const status =
                lean?.status === 200
                  ? lean
                  : await readStatus("/runtime/status");
              const body = JSON.parse(status.body);
              if (status.status !== 200 || !body.provider || !body.model)
                throw new Error("Incomplete workspace status");
              return {
                at: Date.now(),
                engineReady: body.startup?.hotPathReady,
                statusBytes: new TextEncoder().encode(status.body).length,
                inventoryBytes: new TextEncoder().encode(inventory.body).length,
                workspaceView: status === lean,
              };
            });
            await delay(1000);
            const dwellMs = Date.now() - profileRead.at;
            const metrics = sampleTree(app.process().pid);
            console.log(
              JSON.stringify({
                target: target.label,
                run: round + 1,
                browsing: stage,
                browseReadyMs: profileRead.at - launchedAt,
                engineReady: profileRead.engineReady,
                ...metrics,
                statusBytes: profileRead.statusBytes,
                inventoryBytes: profileRead.inventoryBytes,
                workspaceView: profileRead.workspaceView,
                dwellMs,
              }),
            );
          }
        : undefined,
      sourceCheckout: target.sourceCheckout,
    });
    try {
      if (profile !== "reopened") {
        record(target, "fresh", round + 1, desktop.startup);
      }
      if (profile !== "fresh") {
        if (values.history) {
          await desktop.close();
          const { seedRunHistory } = await import(
            "../tests/support/benchmark-history"
          );
          seedRunHistory(join(desktop.profile, "runtime"), 128, 1400, true);
        }
        await desktop.restart();
        record(target, "reopened", round + 1, desktop.startup);
      }
      if (values.resources) {
        await delay(1_000);
        console.log(
          JSON.stringify({
            target: target.label,
            run: round + 1,
            ...sampleTree(desktop.app.process().pid),
          }),
        );
      }
    } finally {
      await desktop.dispose();
    }
  }
}

function summarize(samples: number[]): {
  median: number;
  min: number;
  max: number;
} {
  samples.sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  const upper = samples[middle] ?? 0;
  const lower = samples[middle - 1] ?? upper;
  return {
    median: samples.length % 2 === 0 ? (lower + upper) / 2 : upper,
    min: samples[0] ?? 0,
    max: samples.at(-1) ?? 0,
  };
}

for (const target of targets) {
  for (const kind of ["fresh", "reopened"] as const) {
    const samples = target.samples[kind];
    if (!samples.length) continue;
    if (values.history && kind === "reopened") {
      console.log(
        "Profile includes 128 completed streams of 1,400 events each.",
      );
    }
    if (values.idle)
      console.log(
        "Full hydration times include the intentional one-second browse interval.",
      );
    console.log(
      `Milliseconds after launch for ${target.label} (${kind} profile)`,
    );
    console.table({
      "Visible workbench": summarize(
        samples.map((sample) => sample.workbenchMs),
      ),
      "Worker API ready": summarize(samples.map((sample) => sample.apiReadyMs)),
      "Eliza core ready": summarize(
        samples.map((sample) => sample.coreReadyMs),
      ),
      "Eliza runtime hydrated": summarize(
        samples.map((sample) => sample.runtimeReadyMs),
      ),
    });
    const snapshotCount = samples.filter(
      (sample) => sample.apiReadyObservation === "snapshot",
    ).length;
    if (snapshotCount) {
      console.log(
        `Worker API ready before observation in ${snapshotCount}/${samples.length} runs.`,
      );
    }
  }
}
