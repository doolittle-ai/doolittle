import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DESKTOP_DATABASE_START_FAILED,
  DESKTOP_RUNTIME_LISTENING,
  DESKTOP_RUNTIME_READY_ACK,
  IDLE_BUSY,
  IDLE_COMMIT,
  IDLE_PROBE,
  IDLE_READY,
  isRecoverablePgliteStartupFailure,
} from "@doolittle/contracts/engine";
import type { BackendState } from "../shared/contracts";
import { BackendUrlParser } from "./backend-url";
import { EngineClient } from "./engine-client";
import { readBoundedResponseText } from "./ipc/runtime-http";
import { providerAuthExecutableCandidates } from "./provider-auth";
import { RuntimeEndpoint } from "./runtime-endpoint";
import { runtimeStartsAllowed } from "./runtime-start-admission";
import {
  attachWorkerHostRpc,
  type WorkerHostHandler,
  type WorkerHostRpcOptions,
} from "./worker-host-rpc";

const STARTUP_TIMEOUT_MS = 45_000;
const HEALTH_POLL_MS = 250;
const STARTUP_OUTPUT_LIMIT = 16_000;
const SHUTDOWN_GRACE_MS = 3_000;
const FORCE_EXIT_WAIT_MS = 2_000;
const EXIT_DIAGNOSTIC_LIMIT = 2_000;
const MIN_ENV_SECRET_LENGTH = 8;
const SENSITIVE_ENV_KEY_PATTERN =
  /(?:api[_-]?key|auth|authorization|bearer|cookie|password|secret|token)\b/i;
const AUTHORIZATION_VALUE_PATTERN =
  /(["']?\bauthorization\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,;}]+)/giu;
const BEARER_VALUE_PATTERN = /(\bbearer\s+)[a-z0-9._~+/=-]+/giu;
const SENSITIVE_ASSIGNMENT_PATTERN =
  /(["']?(?:[a-z0-9_-]*(?:api[_-]?key|password|secret|token))\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/giu;

type StoppableChild = Pick<
  ChildProcess,
  "exitCode" | "signalCode" | "kill" | "once"
>;

async function waitForExit(
  child: StoppableChild,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolvePromise(exited);
    };
    const timeout = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", () => finish(true));
  });
}

/** Stop a runtime process without allowing a replacement to overlap it. */
export async function terminateBackendChild(
  child: StoppableChild,
  graceMs = SHUTDOWN_GRACE_MS,
  forceWaitMs = FORCE_EXIT_WAIT_MS,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, graceMs)) return;

  child.kill("SIGKILL");
  if (await waitForExit(child, forceWaitMs)) return;
  throw new Error(
    "The previous Doolittle runtime did not exit after SIGKILL; restart was cancelled to protect the local database.",
  );
}

function backendExitDetail(
  code: number | null,
  signal: NodeJS.Signals | null,
  output: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const summary = `Runtime exited (${signal ?? `code ${code ?? "unknown"}`}).`;
  const diagnostic = sanitizeBackendDiagnostic(output, environment);
  return diagnostic
    ? `${summary}\nRecent runtime output:\n${diagnostic}`
    : summary;
}

function recordUnexpectedBackendExit(
  runtimeDataDir: string,
  detail: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  try {
    const logDir = resolve(runtimeDataDir, "logs");
    mkdirSync(logDir, { recursive: true });
    appendFileSync(
      resolve(logDir, "desktop-backend.jsonl"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        event: "runtime-exit",
        code,
        signal,
        detail,
      })}\n`,
      "utf8",
    );
  } catch {
    // The renderer still receives the degraded state below. Diagnostics must
    // never turn one backend failure into a main-process failure.
  }
}

function sanitizeBackendDiagnostic(
  output: string,
  environment: NodeJS.ProcessEnv,
): string {
  let redacted = output
    .replace(AUTHORIZATION_VALUE_PATTERN, "$1[REDACTED]")
    .replace(BEARER_VALUE_PATTERN, "$1[REDACTED]")
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, "$1[REDACTED]");
  for (const [key, secret] of Object.entries(environment)) {
    if (
      !SENSITIVE_ENV_KEY_PATTERN.test(key) ||
      !secret ||
      secret.length < MIN_ENV_SECRET_LENGTH
    ) {
      continue;
    }
    redacted = redacted.replaceAll(secret, "[REDACTED]");
  }
  return redacted.trim().slice(-EXIT_DIAGNOSTIC_LIMIT);
}

function preserveFailedPgliteDataDir(
  runtimeDataDir: string,
  stamp = Date.now(),
): string | null {
  const dataDir = resolve(runtimeDataDir, "pglite");
  if (!existsSync(dataDir)) return null;

  const backupDir = `${dataDir}.failed-${stamp}`;
  renameSync(dataDir, backupDir);
  mkdirSync(dataDir, { recursive: true });
  return backupDir;
}

export function buildBackendEnvironment(
  runtimeDataDir: string,
  repoRoot: string,
  workspaceDir: string,
  baseEnvironment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const providerPath = Array.from(
    new Set(
      (["codex", "claude-code"] as const)
        .flatMap((provider) =>
          providerAuthExecutableCandidates(provider, {
            environment: baseEnvironment,
          }),
        )
        .map((candidate) => dirname(candidate))
        .concat((baseEnvironment.PATH ?? "").split(delimiter))
        .filter(Boolean),
    ),
  ).join(delimiter);
  const environment: NodeJS.ProcessEnv = {
    ...baseEnvironment,
    PATH: providerPath,
    DOOLITTLE_REPO_ROOT: repoRoot,
    ELIZA_API_BIND: "127.0.0.1",
    ELIZA_API_PORT: "0",
    DOOLITTLE_MODE: "api",
    DOOLITTLE_DESKTOP_RUNTIME: "1",
    DOOLITTLE_OFFLINE_BOOTSTRAP:
      baseEnvironment.DOOLITTLE_OFFLINE_BOOTSTRAP || "true",
    // Desktop provider sign-in explicitly supports the official Claude CLI
    // session. Do not let a project-local .env disable that app capability
    // merely because Doolittle was launched from the project directory.
    DOOLITTLE_CLAUDE_CODE_CLI_FALLBACK:
      baseEnvironment.DOOLITTLE_BOT_RUNTIME === "worker" ? "false" : "true",
    DOOLITTLE_DATA_DIR: runtimeDataDir,
    // Generated skills and their metadata are mutable. Keep them in the
    // desktop data directory so a packaged, signed application never writes
    // into its sealed Resources tree.
    DOOLITTLE_SKILLS_DIR: resolve(runtimeDataDir, "skills"),
    ELIZAOS_BUNDLED_SKILLS_DIR: resolve(repoRoot, "packages", "skills"),
    DOOLITTLE_WORKSPACE_DIR: workspaceDir,
    DOOLITTLE_GATEWAY_DATA_DIR: resolve(runtimeDataDir, "gateway"),
    DOOLITTLE_HOOKS_DIR: resolve(runtimeDataDir, "hooks"),
    PGLITE_DATA_DIR: resolve(runtimeDataDir, "pglite"),
    DATABASE_URL: "",
    POSTGRES_URL: "",
  };

  // The backend runs through Electron's embedded Node binary. Never forward
  // host loaders or debugger hooks that Electron rejected for its own process.
  delete environment.NODE_OPTIONS;
  return environment;
}

// Source and built main modules share the same depth under apps/desktop.
// Resolve code from the application's own checkout, never from a workspace
// that happens to contain a CLI-shaped file.
const sourceRepositoryUrl = new URL("../../../../", import.meta.url);
const sourceRepositoryRoot = resolve(fileURLToPath(sourceRepositoryUrl));
const sourceCliEntry = new URL("apps/cli/src/index.ts", sourceRepositoryUrl);

export function findRepoRoot(startPaths: string[]): string {
  for (const startPath of startPaths) {
    let current = resolve(startPath);
    while (true) {
      if (current === sourceRepositoryRoot) {
        if (existsSync(sourceCliEntry)) return sourceRepositoryRoot;
        break;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  throw new Error(
    "Could not locate the Doolittle repository root in the application's checkout.",
  );
}

export interface BackendLaunchTarget {
  executable: string;
  args: string[];
  repoRoot: string;
  environment?: NodeJS.ProcessEnv;
}

export interface BackendManagerOptions {
  isWindowHidden?: () => boolean;
  retireIdleWorkers?: (stillHidden: () => boolean) => Promise<void>;
  hasPendingWorkerActivity?: () => boolean;
  /** Optional environment setup for the runtime child. */
  beforeSpawn?: Promise<void>;
  /** The desktop's single runtime host owns named agent worker isolates. */
  sharedEngine?: boolean;
  /** An exact worker environment, never merged with desktop process.env. */
  isolatedEnvironment?: NodeJS.ProcessEnv;
  expectedBotId?: string;
  expectedAgentId?: string;
  workerHostHandler?: WorkerHostHandler;
  /** IPC process identity can differ from the lead runtime's SDK agent ID. */
  hostRpcBotId?: string;
  onHostDisconnect?: () => void;
  workerHostOnAbandonedResult?: WorkerHostRpcOptions["onAbandonedResult"];
}

// The managed runtime loads the SDK and PGlite in one burst. Prefer returning
// temporary pages over retaining them for the next burst. Allow 40% growth
// between major collections to avoid memory-saver's default GC frequency.
// Start below the passive runtime's allocation burst so it still collects
// before activation. One background marker limits CPU on these small heaps.
// Neither setting caps the heap. Keep them off the Electron host.
const embeddedNodeArgs = [
  "--max-semi-space-size=2",
  "--memory-saver-mode",
  "--heap-growing-percent=40",
  "--initial-old-space-size=40",
  "--concurrent-marking-max-worker-num=1",
  // PGlite touches large PostgreSQL functions during startup. At 10x the
  // embedded V8 default, fewer get recompiled just to open the database.
  "--wasm-tiering-budget=130000000",
];

export function findPackagedRuntime(
  resourcesPath: string,
): BackendLaunchTarget | null {
  const runtimeRoot = resolve(resourcesPath, "runtime");
  const entry = resolve(runtimeRoot, "bin", "doolittle-runtime.mjs");
  return existsSync(entry)
    ? {
        executable: process.execPath,
        args: [...embeddedNodeArgs, entry, "api"],
        repoRoot: runtimeRoot,
        environment: { ELECTRON_RUN_AS_NODE: "1" },
      }
    : null;
}

export function sourceRuntimeTarget(
  repoRoot: string,
  electronExecutable?: string,
): BackendLaunchTarget {
  // Use the same embedded Node runtime as the packaged app from Electron.
  // Standalone harnesses and explicit development toolchains can use Nub.
  const launch =
    electronExecutable && !process.env.DOOLITTLE_NUB_PATH
      ? {
          executable: electronExecutable,
          environment: { ELECTRON_RUN_AS_NODE: "1" },
        }
      : { executable: resolveNubExecutable(repoRoot) };
  return {
    ...launch,
    args: [
      ...(launch.environment ? embeddedNodeArgs : []),
      "apps/cli/dist/managed-runtime.js",
      "api",
    ],
    repoRoot,
  };
}

export function desktopHibernateDelay() {
  const delay = Number(process.env.DOOLITTLE_DESKTOP_HIBERNATE_MS ?? 300_000);
  return Number.isSafeInteger(delay) && delay >= 1000 && delay <= 2147483647
    ? delay
    : 0;
}

export class BackendManager extends RuntimeEndpoint {
  private child: ChildProcess | null = null;
  private engineClient: EngineClient | null = null;
  private startup: Promise<BackendState> | null = null;
  private restartInFlight: Promise<BackendState> | null = null;
  private childStop: { child: ChildProcess; done: Promise<void> } | null = null;
  private stopping = false;
  private activeStops = 0;
  private hidden = false;
  private idleProbeSent = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private retirement?: Promise<BackendState>;

  get hibernatingWhileHidden() {
    return this.hidden && this.retirement !== undefined;
  }

  waitForRetirement() {
    return this.retirement ?? this.startup;
  }

  private readonly visibleListeners = new Set<() => void>();

  onWindowVisible(listener: () => void) {
    this.visibleListeners.add(listener);
    return () => this.visibleListeners.delete(listener);
  }

  // Native visibility events can be dropped or delivered before AppKit
  // updates the window. Confirm the current state at both IPC boundaries.
  private stillHidden() {
    if (this.hidden && this.options.isWindowHidden?.() === false)
      this.setHidden(false);
    return this.hidden;
  }

  setHidden(hidden: boolean) {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.idleProbeSent = false;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (!hidden) {
      for (const listener of this.visibleListeners) listener();
      return;
    }
    const delay = desktopHibernateDelay();
    if (!delay) return;
    // A show followed by another hide starts a new grace period. A worker
    // probe from the old period must neither stop it nor rearm its timer.
    const current = () =>
      this.idleTimer === timer &&
      this.stillHidden() &&
      !this.stopping &&
      runtimeStartsAllowed();
    const probe = async () => {
      if (!current()) return;
      const engine = this.engineClient;
      if (engine?.hasWorkers() && this.state.phase === "ready") {
        try {
          await this.options.retireIdleWorkers?.(
            () =>
              current() &&
              this.engineClient === engine &&
              this.state.phase === "ready",
          );
        } catch {
          // An unconfirmed worker stays resident. Check again while hidden.
        }
        if (!current()) return;
      }
      const busy =
        engine?.hasWorkers() || this.options.hasPendingWorkerActivity?.();
      if (
        this.child?.connected &&
        this.state.phase === "ready" &&
        engine &&
        engine === this.engineClient &&
        !busy
      ) {
        this.idleProbeSent = true;
        this.child.send(IDLE_PROBE, () => {});
      }
      // A busy or starting worker should not cost another full grace period.
      arm(busy ? Math.min(delay, 30_000) : delay);
    };
    let timer: ReturnType<typeof setTimeout>;
    const arm = (ms: number) => {
      timer = setTimeout(probe, ms);
      timer.unref();
      this.idleTimer = timer;
    };
    arm(delay);
  }

  constructor(
    private readonly target: BackendLaunchTarget,
    private readonly runtimeDataDir: string,
    private workspaceDir: string,
    runtimeFetch: typeof fetch = fetch,
    private readonly options: BackendManagerOptions = {},
  ) {
    super(
      { phase: "stopped", message: "The local runtime is stopped." },
      runtimeFetch,
    );
  }

  getRuntimeDataDirectory(): string {
    return this.runtimeDataDir;
  }

  getWorkspaceDirectory(): string {
    return this.workspaceDir;
  }

  /** Private main-process authorization for the lead's read-only inventory. */
  override operatorInventoryHeaders(): Record<string, string> {
    return this.options.expectedBotId
      ? {}
      : { "x-doolittle-desktop-control-token": this.controlToken };
  }

  /** A degraded state alone does not attest process or database termination. */
  hasLiveRuntime(): boolean {
    return this.child !== null || this.startup !== null;
  }

  /** Main-process only: grants and control traffic never cross renderer IPC. */
  getEngineClient(): EngineClient {
    if (!this.engineClient || this.state.phase !== "ready") {
      throw new Error("The shared agent engine is not ready.");
    }
    return this.engineClient;
  }

  start(): Promise<BackendState> {
    return this.beginStart(false);
  }

  private beginStart(recovered: boolean): Promise<BackendState> {
    if (this.retirement) return this.retirement;
    if (this.activeStops > 0 || !runtimeStartsAllowed()) {
      return Promise.resolve(this.getState());
    }
    if (this.state.phase === "ready") return Promise.resolve(this.getState());
    if (this.startup) return this.startup;
    this.startup = this.startImpl(recovered)
      .catch((error: unknown) => {
        if (this.stopping) return this.getState();
        const next: BackendState = {
          phase: "degraded",
          message: "Doolittle could not start its local runtime.",
          detail: sanitizeBackendDiagnostic(
            error instanceof Error ? error.message : String(error),
            this.options.isolatedEnvironment ?? {
              ...process.env,
              ...this.target.environment,
            },
          ),
        };
        this.update(next);
        return next;
      })
      .finally(() => {
        this.startup = null;
      });
    return this.startup;
  }

  restart(
    message = "Restarting the private Doolittle runtime…",
  ): Promise<BackendState> {
    if (this.restartInFlight) return this.restartInFlight;
    const stop = this.stopRuntime(false);
    const restart = stop
      .then(async () => {
        await this.startup;
        return this.start();
      })
      .finally(() => {
        if (this.restartInFlight === restart) this.restartInFlight = null;
      });
    this.restartInFlight = restart;
    // Publish the transition before terminating the old process. Renderer
    // requests made during a workspace handoff can then wait for the next
    // runtime instead of racing the socket that is about to close. The stop
    // captures the prior socket for authenticated execution cancellation.
    this.update({
      phase: "booting",
      message,
    });
    return restart;
  }

  async switchWorkspace(workspaceDir: string): Promise<BackendState> {
    const nextWorkspace = resolve(workspaceDir);
    if (nextWorkspace === this.workspaceDir) return this.getState();

    let state = this.getState();
    if (state.phase !== "ready" || !state.url) {
      if (state.phase === "stopped" || state.phase === "degraded") {
        this.workspaceDir = nextWorkspace;
      }
      state = await this.start();
    }
    if (state.phase !== "ready" || !state.url) {
      throw new Error(
        state.detail ?? "The local runtime was not ready to change workspaces.",
      );
    }

    const response = await this.runtimeFetch(`${state.url}/runtime/workspace`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...this.operatorInventoryHeaders(),
      },
      body: JSON.stringify({ workspaceDir: nextWorkspace }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      throw new Error(
        typeof payload?.error === "string"
          ? payload.error
          : `The runtime rejected the workspace change (${response.status}).`,
      );
    }
    const payload = (await response.json()) as {
      workspaceDir?: unknown;
      processId?: unknown;
    };
    if (
      typeof payload.workspaceDir !== "string" ||
      resolve(payload.workspaceDir) !== nextWorkspace
    ) {
      throw new Error("The runtime did not confirm the selected workspace.");
    }
    if (
      typeof payload.processId !== "number" ||
      !Number.isSafeInteger(payload.processId) ||
      payload.processId <= 0
    ) {
      throw new Error("The runtime returned an invalid process identity.");
    }

    this.workspaceDir = payload.workspaceDir;
    return this.getState();
  }

  private async startImpl(
    pgliteRecoveryAttempted = false,
  ): Promise<BackendState> {
    this.stopping = false;
    if (this.child) {
      // A failed cleanup can leave the old process holding the database lock.
      // Do not spawn a second runtime until that process has exited.
      try {
        await this.stopChild(false);
      } catch {
        return this.getState();
      }
      if (this.stopping || !runtimeStartsAllowed()) return this.getState();
    }
    this.update({
      phase: "booting",
      message: "Starting the private Doolittle runtime…",
    });
    if (this.options.beforeSpawn) await this.options.beforeSpawn;
    if (this.stopping || !runtimeStartsAllowed()) return this.getState();
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;

    let recentOutput = "";
    const urlParser = new BackendUrlParser();
    let resolveUrl: ((url: string) => void) | undefined;
    let rejectUrl: ((error: Error) => void) | undefined;
    const urlPromise = new Promise<string>((resolvePromise, rejectPromise) => {
      resolveUrl = resolvePromise;
      rejectUrl = rejectPromise;
    });

    const environment = buildBackendEnvironment(
      this.runtimeDataDir,
      this.target.repoRoot,
      this.workspaceDir,
      this.options.isolatedEnvironment ?? {
        ...process.env,
        ...this.target.environment,
      },
    );
    environment.DOOLITTLE_DESKTOP_CONTROL_TOKEN = this.controlToken;
    if (this.options.sharedEngine) {
      environment.DOOLITTLE_SHARED_ENGINE = "1";
      delete environment.DOOLITTLE_ENGINE_WORKER_ENTRY;
    }
    if (this.options.hostRpcBotId) {
      environment.DOOLITTLE_HOST_BOT_ID = this.options.hostRpcBotId;
    }
    const child = spawn(this.target.executable, this.target.args, {
      cwd: this.target.repoRoot,
      env: environment,
      shell: false,
      stdio: this.options.workerHostHandler
        ? ["ignore", "pipe", "pipe", "ipc"]
        : ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    const engineClient = this.options.sharedEngine
      ? new EngineClient(child)
      : null;
    this.engineClient = engineClient;
    const detachWorkerHost =
      this.options.workerHostHandler &&
      (this.options.hostRpcBotId ?? this.options.expectedBotId)
        ? attachWorkerHostRpc(
            child,
            (this.options.hostRpcBotId ?? this.options.expectedBotId) as string,
            this.options.workerHostHandler,
            { onAbandonedResult: this.options.workerHostOnAbandonedResult },
          )
        : () => undefined;

    const consume = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      recentOutput = `${recentOutput}${text}`.slice(-STARTUP_OUTPUT_LIMIT);
      const parsed = urlParser.push(text);
      if (parsed) resolveUrl?.(parsed);
    };
    const onListening = (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const { type, url } = message as { type?: unknown; url?: unknown };
      if (type !== DESKTOP_RUNTIME_LISTENING || typeof url !== "string") return;
      const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u.exec(url);
      if (match && Number(match[1]) <= 65_535) resolveUrl?.(url);
    };
    child.stdout?.on("data", consume);
    child.stderr?.on("data", consume);
    child.on("message", onListening);
    let prior: BackendState | undefined;
    let finish:
      | ((state: BackendState | Promise<BackendState>) => void)
      | undefined;
    const cancelRetirement = () => {
      if (!prior || this.child !== child || this.stopping) return;
      const restore = prior;
      prior = undefined;
      this.retirement = undefined;
      finish?.(this.update(restore));
      finish = undefined;
    };
    if (engineClient)
      child.on("message", (message) => {
        if (this.child !== child || this.stopping) return;
        if (message === IDLE_BUSY) cancelRetirement();
        else if (
          message === IDLE_READY &&
          this.idleProbeSent &&
          this.stillHidden() &&
          !this.startup &&
          !engineClient.hasWorkers() &&
          !this.options.hasPendingWorkerActivity?.() &&
          this.state.phase === "ready" &&
          child.connected &&
          runtimeStartsAllowed()
        ) {
          prior = this.getState();
          this.retirement = new Promise((resolve) => {
            finish = resolve;
          });
          this.update({
            phase: "booting",
            message: "Releasing idle runtime memory…",
          });
          child.send(IDLE_COMMIT, (error) => {
            if (error) cancelRetirement();
          });
        }
      });
    child.once("error", (error) => {
      if (child.pid === undefined && this.child === child) {
        // A spawn error has no process to reap and may never emit exit.
        this.child = null;
        engineClient?.dispose();
        if (this.engineClient === engineClient) this.engineClient = null;
        detachWorkerHost();
      }
      rejectUrl?.(error);
    });
    let databaseStartFailed = false;
    child.once("exit", (code, signal) => {
      engineClient?.dispose();
      if (this.engineClient === engineClient) this.engineClient = null;
      detachWorkerHost();
      this.options.onHostDisconnect?.();
      if (this.child !== child) return;
      this.child = null;
      this.retirement = undefined;
      if (prior && !this.stopping && runtimeStartsAllowed()) {
        if (code === 0) {
          // Reopen only the passive API. The SDK and SQL stay unloaded.
          finish?.(this.start());
        } else {
          finish?.(
            this.update({
              phase: "degraded",
              message: "Idle runtime shutdown failed. Restart to reconnect.",
            }),
          );
        }
        return;
      }
      finish?.(this.getState());
      databaseStartFailed =
        this.options.sharedEngine === true &&
        code === DESKTOP_DATABASE_START_FAILED;
      const detail = backendExitDetail(code, signal, recentOutput, environment);
      rejectUrl?.(new Error(detail));
      if (!this.stopping && this.state.phase === "ready") {
        if (
          databaseStartFailed &&
          !pgliteRecoveryAttempted &&
          runtimeStartsAllowed() &&
          !this.activeStops
        ) {
          try {
            preserveFailedPgliteDataDir(this.runtimeDataDir);
            this.update({
              phase: "booting",
              message:
                "Recovering the local database and restarting Doolittle…",
            });
            void this.beginStart(true);
            return;
          } catch {
            // Leave the failed store intact and surface the original failure.
          }
        }
        recordUnexpectedBackendExit(this.runtimeDataDir, detail, code, signal);
        this.update({
          phase: "degraded",
          message: "Doolittle’s local runtime stopped unexpectedly.",
          detail,
        });
      }
    });

    const timeout = setTimeout(
      () => {
        rejectUrl?.(
          new Error(
            `Timed out waiting for the runtime listening URL.${recentOutput ? `\n${sanitizeBackendDiagnostic(recentOutput, environment)}` : ""}`,
          ),
        );
      },
      Math.max(0, deadline - Date.now()),
    );

    try {
      const url = await urlPromise;
      this.assertStartingChild(child);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Runtime identity check timed out.");
      // Health and identity are independent pre-activation probes. Run them
      // together so the hydration acknowledgement is not serialized behind a
      // second loopback round trip.
      const [, identity] = await Promise.all([
        this.waitForHealth(url, child, deadline),
        this.readBotIdentity(url, Math.min(5_000, remaining)),
      ]);
      this.assertStartingChild(child);
      const next: BackendState = {
        phase: "ready",
        url,
        agentId: identity.agentId,
        name: identity.name,
        message: "Local runtime ready",
      };
      this.update(next);
      if (child.connected && !this.stopping && this.child === child) {
        try {
          child.send(DESKTOP_RUNTIME_READY_ACK, () => {});
          // The replacement has no SDK to retire. Let it release temporary
          // startup allocations without waiting another hibernation interval.
          if (
            this.idleProbeSent &&
            this.stillHidden() &&
            engineClient &&
            !engineClient.hasWorkers()
          )
            child.send(IDLE_PROBE, () => {});
        } catch {
          // The worker's fallback covers a host IPC disconnect.
        }
      }
      return next;
    } catch (error) {
      // This stop is startup cleanup, not a shutdown request. Preserve an
      // already-requested shutdown so recovery cannot relaunch the backend.
      try {
        await this.stopChild(false);
      } catch {
        return this.getState();
      }
      const detail = error instanceof Error ? error.message : String(error);
      if (this.stopping) return this.getState();
      if (
        !pgliteRecoveryAttempted &&
        (databaseStartFailed || isRecoverablePgliteStartupFailure(recentOutput))
      ) {
        try {
          preserveFailedPgliteDataDir(this.runtimeDataDir);
          this.update({
            phase: "booting",
            message: "Recovering the local database and restarting Doolittle…",
          });
          if (this.stopping) return this.getState();
          return this.startImpl(true);
        } catch (recoveryError) {
          const recoveryDetail =
            recoveryError instanceof Error
              ? recoveryError.message
              : String(recoveryError);
          const next: BackendState = {
            phase: "degraded",
            message: "Doolittle could not recover its local database.",
            detail: `${detail} Recovery failed: ${recoveryDetail}`,
          };
          this.update(next);
          return next;
        }
      }
      const next: BackendState = {
        phase: "degraded",
        message: "Doolittle could not start its local runtime.",
        detail,
      };
      this.update(next);
      return next;
    } finally {
      clearTimeout(timeout);
      child.off("message", onListening);
    }
  }

  private async readBotIdentity(
    url: string,
    timeoutMs: number,
  ): Promise<{ botId: string; agentId: string; name: string }> {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await this.runtimeFetch(`${url}/runtime/bot-identity`, {
      signal,
      ...(this.options.sharedEngine
        ? { headers: this.operatorInventoryHeaders() }
        : {}),
    });
    if (!response.ok) {
      throw new Error("The local runtime did not confirm its bot identity.");
    }
    const value = JSON.parse(
      await readBoundedResponseText(response, 16_384, signal),
    ) as {
      botId?: unknown;
      agentId?: unknown;
      name?: unknown;
    };
    if (
      typeof value.botId !== "string" ||
      typeof value.agentId !== "string" ||
      typeof value.name !== "string" ||
      (this.options.expectedBotId &&
        value.botId !== this.options.expectedBotId) ||
      (this.options.expectedAgentId &&
        value.agentId !== this.options.expectedAgentId)
    ) {
      throw new Error("The local runtime reported a different bot identity.");
    }
    return { botId: value.botId, agentId: value.agentId, name: value.name };
  }

  private assertStartingChild(child: ChildProcess): void {
    if (this.stopping || this.child !== child) {
      throw new Error("The local runtime startup was cancelled.");
    }
  }

  private async waitForHealth(
    url: string,
    child: ChildProcess,
    deadline: number,
  ): Promise<void> {
    let lastError = "Health endpoint did not respond.";
    let remaining = deadline - Date.now();
    while (remaining > 0) {
      this.assertStartingChild(child);
      try {
        const response = await this.runtimeFetch(`${url}/health`, {
          signal: AbortSignal.timeout(Math.min(2_000, remaining)),
        });
        this.assertStartingChild(child);
        if (response.ok) return;
        lastError = `Health endpoint returned ${response.status}.`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      remaining = deadline - Date.now();
      if (remaining > 0) {
        await new Promise((resolvePromise) =>
          setTimeout(resolvePromise, Math.min(HEALTH_POLL_MS, remaining)),
        );
      }
      remaining = deadline - Date.now();
    }
    throw new Error(`Runtime health check timed out: ${lastError}`);
  }

  stop(): Promise<void> {
    return this.stopRuntime(true);
  }

  private async stopRuntime(updateState: boolean): Promise<void> {
    this.stopping = true;
    this.activeStops += 1;
    try {
      await this.stopChild(updateState);
    } finally {
      this.activeStops -= 1;
    }
  }

  private async stopChild(updateState = true): Promise<void> {
    const child = this.child;
    if (child) {
      if (this.childStop?.child !== child) {
        const done = this.terminateChild(child, this.state.url).finally(() => {
          if (this.childStop?.done === done) this.childStop = null;
        });
        this.childStop = { child, done };
      }
      await this.childStop.done;
    }
    if (updateState) {
      this.update({
        phase: "stopped",
        message: "The local runtime is stopped.",
      });
    }
  }

  private async terminateChild(
    child: ChildProcess,
    url: string | undefined,
  ): Promise<void> {
    try {
      if (url) await this.stopExecutionsAt(url);
    } catch {
      // SIGTERM still invokes the SDK service cleanup; a stale listener must
      // never prevent the host from terminating its owned child process.
    }
    try {
      await terminateBackendChild(child);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.update({
        phase: "degraded",
        message: "Doolittle could not stop its previous local runtime.",
        detail,
      });
      throw error;
    }
    if (this.child === child) this.child = null;
  }
}

function resolveNubExecutable(repoRoot: string): string {
  if (process.env.DOOLITTLE_NUB_PATH) return process.env.DOOLITTLE_NUB_PATH;
  const executable = process.platform === "win32" ? "nub.exe" : "nub";
  const candidates = [
    resolve(repoRoot, "node_modules", ".bin", executable),
    resolve(homedir(), ".nub", "bin", executable),
    resolve(homedir(), ".local", "bin", executable),
    ...(process.platform === "darwin"
      ? ["/opt/homebrew/bin/nub", "/usr/local/bin/nub"]
      : []),
  ];
  return candidates.find(existsSync) ?? executable;
}
