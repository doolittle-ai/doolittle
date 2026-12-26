import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import type { AppLogger } from "@doolittle/agent/logging/logger";
import type { AgentRuntime } from "@elizaos/core";
import type { EntrypointInvocation } from "./invocation";
import { installMachineStdoutFirewall } from "./machine-stdout-firewall";
import { prepareEntrypointRuntimeBoot } from "./runtime-boot";
import { installRuntimeProcessLifecycle } from "./runtime-process-lifecycle";

export async function runEntrypointRuntime(
  invocation: EntrypointInvocation,
  entryLogger: AppLogger,
  entryUrl: string,
): Promise<number> {
  let sharedEngineHost: ReturnType<
    typeof import("@doolittle/agent/runtime/engine/host").installSharedEngineHost
  >;
  if (!isMainThread) {
    const { installEngineWorkerTransport } = await import(
      "@doolittle/agent/runtime/engine/worker-transport"
    );
    installEngineWorkerTransport();
  } else if (
    process.env.DOOLITTLE_DESKTOP_RUNTIME === "1" &&
    process.env.DOOLITTLE_SHARED_ENGINE === "1" &&
    typeof process.send === "function"
  ) {
    const { installSharedEngineHost } = await import(
      "@doolittle/agent/runtime/engine/host"
    );
    const workerEntry = process.env.DOOLITTLE_ENGINE_WORKER_ENTRY;
    sharedEngineHost = installSharedEngineHost(
      workerEntry ? pathToFileURL(workerEntry) : entryUrl,
    );
  }
  const { command, oneShot, jobControlDir } = invocation;
  // Only the private managed lead can prove profile identity before SDK activation.
  const profileBoot =
    command === "api" && Boolean(process.env.DOOLITTLE_DESKTOP_CONTROL_TOKEN);
  if (sharedEngineHost && profileBoot) {
    const { loadLocalRuntimeEnv } = await import("../cli/startup");
    loadLocalRuntimeEnv();
    const [{ getApplicationSession }, api] = await Promise.all([
      import("@doolittle/agent/runtime/bootstrap"),
      import("@doolittle/agent/server"),
    ]);
    const session = getApplicationSession();
    const profileBootMode = api.resolveDesktopProfileBootMode(session);
    if (profileBootMode) {
      const engine = sharedEngineHost;
      const close = async (reason: string) => {
        try {
          await api.stopApiServer();
        } finally {
          try {
            await engine.stopAll();
          } finally {
            const publish = await profile.prepareClose();
            await session.dispose(reason, { fast: true });
            publish?.();
          }
        }
      };
      const lifecycle = installRuntimeProcessLifecycle({
        label: `${session.config.agentName} api`,
        close,
        captureFatal: (error, origin) =>
          entryLogger.captureError("runtime-process-fatal", error, {
            command,
            origin,
          }),
      });
      const profile = api.desktopProfile(session, profileBootMode);
      try {
        const { url } = await api.startApiServer(profile);
        const {
          IDLE_PROBE,
          IDLE_READY,
          IDLE_COMMIT,
          IDLE_BUSY,
          DESKTOP_RUNTIME_LISTENING,
          DESKTOP_DATABASE_START_FAILED,
        } = await import("@doolittle/contracts/engine");
        let commit: (() => boolean) | undefined;
        let probing = false;
        let trimmed = false;
        process.on("message", (message) => {
          if (lifecycle.closing) return;
          if (message === IDLE_PROBE && !probing && !engine.hasWorkers()) {
            const unchanged = api.captureDesktopIdle();
            if (!unchanged) return;
            if (profile.phase() === "idle") {
              // Once per passive lead, only after the host confirms it is
              // hidden. A local inspector session opens no debugging port.
              if (trimmed) return;
              trimmed = true;
              void import("node:inspector/promises")
                .then(async ({ Session }) => {
                  if (
                    lifecycle.closing ||
                    !unchanged() ||
                    engine.hasWorkers() ||
                    profile.phase() !== "idle"
                  )
                    return;
                  const inspector = new Session();
                  inspector.connect();
                  try {
                    await inspector.post("HeapProfiler.collectGarbage");
                  } finally {
                    inspector.disconnect();
                  }
                })
                .catch(() => {
                  // Opportunistic only. Some packaged runtimes omit inspector.
                });
              return;
            }
            probing = true;
            void profile
              .probeIdle()
              .then((quiet) => {
                if (
                  !quiet ||
                  lifecycle.closing ||
                  !unchanged() ||
                  engine.hasWorkers()
                )
                  return;
                commit = () => unchanged() && !engine.hasWorkers() && quiet();
                process.send?.(IDLE_READY, () => {});
              })
              .catch(() => {})
              .finally(() => {
                probing = false;
              });
          } else if (message === IDLE_COMMIT) {
            const check = commit;
            commit = undefined;
            try {
              if (check?.()) {
                // The shutdown microtask closes admission before the next I/O turn.
                void lifecycle.hibernate();
                return;
              }
            } catch {
              /* A failed final probe keeps the runtime awake. */
            }
            process.send?.(IDLE_BUSY, () => {});
          }
        });
        if (profileBootMode === "eager") {
          // Passive reads can proceed while the existing scheduler and any
          // unfinished work recover. The desktop owns the single repair retry.
          void profile.activate().catch(async (error: unknown) => {
            if (lifecycle.closing || session.shutdownSignal.aborted) return;
            lifecycle.dispose();
            entryLogger.captureError("desktop-lead-activation-failed", error);
            const { canRecoverDesktopDatabase } = await import(
              "@doolittle/agent/runtime/bootstrap/runtime/desktop-recovery"
            );
            const databaseFailure = canRecoverDesktopDatabase(error);
            try {
              await close("Desktop runtime activation failed");
            } catch {
              process.exit(1);
            }
            process.exit(databaseFailure ? DESKTOP_DATABASE_START_FAILED : 1);
          });
        }
        if (process.connected) {
          try {
            process.send?.({ type: DESKTOP_RUNTIME_LISTENING, url }, () => {});
          } catch {
            // The startup listener also recognizes the stdout announcement.
          }
        }
        console.log(`${session.config.agentName} API listening on ${url}`);
        return 0;
      } catch (error) {
        lifecycle.dispose();
        await close("Doolittle desktop API could not start");
        throw error;
      }
    }
  }
  if (invocation.immediatePrompt?.trim()) {
    // Once a one-shot prompt reaches this point it is runtime-backed (static
    // prompts returned earlier). stdout now belongs exclusively to the result
    // or event encoder; SDK boot, hydration, and shutdown logs must never
    // share that byte stream.
    installMachineStdoutFirewall();
  }
  const {
    context,
    bootLogs,
    runtimePlan,
    runtimeLogger,
    startServer,
    startServerWhenShellReady,
    apiOwnsRuntimeAfterCli,
  } = await prepareEntrypointRuntimeBoot(
    invocation,
    Boolean(sharedEngineHost && profileBoot),
  );

  let closing: Promise<void> | undefined;
  const closeRuntime = (reason: string) =>
    (closing ??= (async () => {
      try {
        await sharedEngineHost?.stopAll();
      } finally {
        const { shutdownApplicationRuntime } = await import(
          "@doolittle/agent/runtime/application"
        );
        await shutdownApplicationRuntime(
          context.runtime as AgentRuntime,
          reason,
          { fast: true },
        );
      }
    })());
  const installApiLifecycle = () =>
    installRuntimeProcessLifecycle({
      label: `${context.config.agentName} ${command}`,
      close: closeRuntime,
      captureFatal: (error, origin) => {
        entryLogger.captureError("runtime-process-fatal", error, {
          command,
          origin,
        });
      },
    });

  if (runtimePlan.shouldStartApiImmediately) {
    const lifecycle = installApiLifecycle();
    let started: boolean;
    try {
      started = await startServer();
    } catch (error) {
      lifecycle.dispose();
      await closeRuntime("Doolittle API could not start").catch(
        (cleanupError: unknown) => {
          throw new AggregateError(
            [error, cleanupError],
            "Doolittle API startup and runtime cleanup failed",
          );
        },
      );
      throw error;
    }
    if (!started) {
      lifecycle.dispose();
      await closeRuntime("Doolittle API unavailable");
      return 1;
    }
    if (command === "api") return 0;
  }

  const { handleEntrypointRuntimeSurface } = await import("./runtime-surface");
  const runtimeSurface = await handleEntrypointRuntimeSurface({
    command,
    oneShot,
    jobControlDir,
    context,
    runtimePlan,
    runtimeLogger,
    startServerWhenShellReady,
    apiOwnsRuntimeAfterCli,
    bootLogs,
  });

  if (runtimeSurface.apiOwnsRuntime) installApiLifecycle();
  return runtimeSurface.exitCode;
}
