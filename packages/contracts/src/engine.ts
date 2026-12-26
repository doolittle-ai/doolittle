// Private lead IPC. The host fences new requests before committing an idle probe.
export const IDLE_PROBE = "doolittle-idle-probe";
export const IDLE_READY = "doolittle-idle-ready";
export const IDLE_COMMIT = "doolittle-idle-commit";
export const IDLE_BUSY = "doolittle-idle-busy";

/** Production shared-engine fleet limits; custom host test overrides may differ. */
export const SHARED_ENGINE_MAX_WORKERS = 64;
export const SHARED_ENGINE_DEFAULT_CONCURRENT_STARTS = 2;
export const SHARED_ENGINE_DEFAULT_BOOT_TIMEOUT_MS = 45_000;
export const SHARED_ENGINE_STOP_CONTROL_TIMEOUT_MS = 45_000;

/** Report the bound private API over the owned desktop child IPC. */
export const DESKTOP_RUNTIME_LISTENING =
  "doolittle-desktop-runtime-listening-v1";

/** Sent over the owned desktop child IPC after the API identity is verified. */
export const DESKTOP_RUNTIME_READY_ACK = "doolittle-desktop-runtime-ready-v1";

// A host may use one bootstrap slot. The final resident can wait through 63
// bounded boots and its own boot; one extra window covers IPC scheduling.
export const SHARED_ENGINE_START_CONTROL_TIMEOUT_MS =
  (SHARED_ENGINE_MAX_WORKERS + 1) * SHARED_ENGINE_DEFAULT_BOOT_TIMEOUT_MS;

/** A reopened desktop host can finish its identity check before SQL opens.
 * Only the owned child can report this specific initialization failure. */
export const DESKTOP_DATABASE_START_FAILED = 78;

export function isRecoverablePgliteStartupFailure(output: string): boolean {
  const normalized = output.toLowerCase();
  // Contention is not corruption. Another live process may own this healthy
  // directory; never move it aside and start a second, empty database.
  if (
    /already\s+(?:in\s+use|locked)|lock.*(?:held|in\s+use)/u.test(normalized)
  ) {
    return false;
  }
  return (
    normalized.includes("pglite") &&
    (normalized.includes("aborted()") ||
      normalized.includes("initialization failed") ||
      normalized.includes("startup failed"))
  );
}
