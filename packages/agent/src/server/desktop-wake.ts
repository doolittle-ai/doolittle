import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type IAgentRuntime, writeJsonAtomicSync } from "@elizaos/core";

function stamp(path: string) {
  const control = statSync(join(path, "global", "pg_control"), {
    bigint: true,
  });
  return [control.dev, control.ino, control.ctimeNs, control.size].join("/");
}
const file = (path: string) => `${path}.desktop-wake.json`;
export function invalidateWake(path: string) {
  rmSync(file(path), { force: true });
}
export function publishWake(path: string, wake: number | null) {
  try {
    writeJsonAtomicSync(file(path), { version: 1, store: stamp(path), wake });
  } catch {
    /* Missing receipt forces recovery. */
  }
}
export function readWake(path: string): number | null | undefined {
  try {
    const record = JSON.parse(readFileSync(file(path), "utf8"));
    if (record.version !== 1 || record.store !== stamp(path)) return;
    if (record.wake === null || Number.isSafeInteger(record.wake))
      return record.wake;
  } catch {
    /* Older profiles and interrupted shutdown require recovery. */
  }
}

// Unknown SDK work always recovers immediately. The desktop never executes a
// trigger itself. ElizaOS remains the scheduler and owns delivery and retries.
export async function nextWake(
  runtime: IAgentRuntime,
  hibernating = false,
): Promise<number | null | undefined> {
  const [
    { readTriggerConfig, TRIGGER_TASK_NAME },
    { getOfficialOrchestrator, projectOfficialStatus },
  ] = await Promise.all([
    import("@elizaos/agent/triggers/runtime"),
    import("../runtime/native/service-bridge/delegation/official"),
  ]);
  const tasks = await runtime.getTasks({
    agentIds: [runtime.agentId],
    limit: 101,
  });
  const orchestrator = getOfficialOrchestrator(runtime);
  const threads = (await orchestrator?.listTasks({ limit: 101 })) ?? [];
  if (
    tasks.length > 100 ||
    threads.length > 100 ||
    threads.some(
      (t) =>
        !["completed", "failed", "cancelled"].includes(
          projectOfficialStatus(t.status),
        ),
    )
  )
    return;
  let wake: number | null = null;
  for (const task of tasks) {
    if (
      [
        "TRAJECTORY_FILE_RETENTION",
        "DOOLITTLE_SELF_MAINTENANCE",
        "EMBEDDING_DRAIN",
      ].includes(task.name)
    )
      continue;
    if (task.name !== TRIGGER_TASK_NAME) return;
    const trigger = readTriggerConfig(task);
    if (
      !trigger ||
      typeof trigger.enabled !== "boolean" ||
      (task.metadata as { doolittleManualFire?: { pending?: boolean } })
        ?.doolittleManualFire?.pending
    )
      return;
    if (!trigger.enabled) continue;
    if (hibernating) return;
    if (trigger.triggerType === "event") continue;
    const due = trigger.nextRunAtMs;
    if (typeof due !== "number" || !Number.isSafeInteger(due)) return;
    wake = Math.min(wake ?? due, due);
  }
  return wake;
}
