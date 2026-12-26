import { execFileSync } from "node:child_process";

// Darwin sys/resource.h, rusage_info_v0. The fixed V0 ABI has a 16-byte
// UUID followed by ten uint64 fields. ri_phys_footprint is the eighth.
function darwinFootprint() {
  if (process.platform !== "darwin") return;
  try {
    const ffi = process.getBuiltinModule("node:ffi") as
      | typeof import("node:ffi")
      | undefined;
    if (!ffi) return;
    const handle = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
      proc_pid_rusage: { arguments: ["i32", "i32", "pointer"], return: "i32" },
    });
    const info = Buffer.alloc(96);
    return (pid: number) => {
      if (
        handle.functions.proc_pid_rusage(pid, 0, ffi.getRawPointer(info)) !== 0
      )
        throw new Error("Process footprint unavailable");
      return Number(info.readBigUInt64LE(72)) / 1048576;
    };
  } catch {
    return;
  }
}

let reader: ((pid: number) => number) | undefined;
export function footprintReader() {
  reader ??= darwinFootprint() ?? vmmapFootprint;
  return reader;
}

export function vmmapFootprint(pid: number): number {
  const summary = execFileSync("vmmap", ["-summary", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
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
export function sampleTree(
  root: number | undefined,
  footprint = false,
  cpuByPid?: Map<number, number>,
) {
  if (!root) throw new Error("Missing desktop process ID");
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
    const elapsed = time
      .split(":")
      .reduce((seconds, part) => 60 * seconds + Number(part), 0);
    cpuByPid?.set(Number(pid), elapsed);
    cpuSeconds += elapsed;
  }
  if (!rssKiB || !Number.isFinite(cpuSeconds))
    throw new Error("Incomplete process tree sample");
  const footprints = footprint ? [...family].map(footprintReader()) : [];
  return {
    rssKiB,
    cpuSeconds,
    processes: family.size,
    ...(footprint
      ? {
          pids: [...family],
          footprints,
          physicalMiB: footprints.reduce((sum, value) => sum + value, 0),
        }
      : {}),
  };
}
