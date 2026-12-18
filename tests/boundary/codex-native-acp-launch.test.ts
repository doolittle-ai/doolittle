import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IAgentRuntime } from "@elizaos/core";
import {
  AcpService,
  InMemorySessionStore,
} from "@elizaos/plugin-agent-orchestrator";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { runWithExecutionLease } from "../../packages/agent/src/runtime/execution-admission";
import { bundledCodexAcpCommand } from "../../packages/agent/src/runtime/native/coding-delegation/model";
import { DesktopAdmittedAcpService } from "../../packages/agent/src/runtime/native/desktop-admitted-acp";

const ensureCodexNativeCli = vi.hoisted(() => vi.fn());
vi.mock(
  "../../packages/agent/src/runtime/native/coding-delegation/codex-native",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../packages/agent/src/runtime/native/coding-delegation/codex-native")
    >()),
    ensureCodexNativeCli,
  }),
);

function runtime(settings: Record<string, string>): IAgentRuntime {
  return {
    getSetting: (key: string) => settings[key] ?? null,
    getService: () => null,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    reportError: vi.fn(),
  } as unknown as IAgentRuntime;
}

function service(root: string, command = bundledCodexAcpCommand()) {
  const state = join(root, "plugin-acp");
  return new DesktopAdmittedAcpService(
    runtime({
      ELIZA_ACP_STATE_DIR: state,
      ELIZA_ACP_TRANSPORT: "native",
      ELIZA_ACP_WORKSPACE_ROOT: join(state, "workspaces"),
      ELIZA_CODEX_ACP_COMMAND: command,
    }),
    { store: new InMemorySessionStore() },
  );
}

const host = vi.hoisted(() => vi.fn());
vi.mock("../../packages/agent/src/runtime/bootstrap/worker-host-rpc", () => ({
  requestWorkerHost: host,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ensureCodexNativeCli.mockReset();
  host.mockReset();
});

function setup() {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "doolittle-codex-launch-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("DOOLITTLE_DESKTOP_RUNTIME", "1");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const parent = {
    runId: "parent",
    sessionId: "room",
    release: async () => {},
    yieldFor: <T>(work: () => Promise<T>) => work(),
  };
  const request = {
    agentType: "codex",
    workdir: workspace,
    metadata: { doolittleParentRunId: parent.runId },
  };
  host.mockImplementation(async (method: string) => {
    if (method === "workspace.resolve")
      return {
        sessionId: parent.sessionId,
        botId: "bot",
        workspacePath: workspace,
      };
    if (method === "execution.claim")
      return { accepted: true, leaseId: randomUUID() };
    if (method === "execution.release") return {};
    throw new Error("unexpected host call");
  });
  return { root, request, parent };
}

// Exercise Doolittle's real admission and launch hooks without opening an
// account, launching a provider, or performing any network requests.
function simulateSdkLaunch() {
  type Session = { agentType?: string };
  type Hooks = {
    attachNativeClientWithManagedCodexFallback(options: {
      session: Session;
      env: Record<string, string>;
    }): Promise<void>;
    createNativeClient(
      session: Session,
      options: { env?: Record<string, string> },
    ): {
      client: { start(): Promise<void>; createSession(): Promise<void> };
    };
  };
  const sdk = AcpService.prototype as unknown as Hooks;
  const client = vi.spyOn(sdk, "createNativeClient").mockReturnValue({
    client: { async start() {}, async createSession() {} },
  });
  vi.spyOn(AcpService.prototype, "spawnSession").mockImplementation(
    async function (this: AcpService, options) {
      await (
        this as unknown as Hooks
      ).attachNativeClientWithManagedCodexFallback({
        session: options,
        env: { CODEX_PATH: "inherited" },
      });
      throw new Error("fixture launch complete");
    },
  );
  return client;
}

it("keeps downloads out of service startup, rejected work, custom commands and unrelated adapters", async () => {
  const { root, request, parent } = setup();
  const client = simulateSdkLaunch();
  const acp = service(root);
  await acp.start();
  try {
    await expect(acp.spawnSession(request)).rejects.toThrow(
      "active, matching desktop run",
    );
    await runWithExecutionLease(parent, async () => {
      await expect(
        acp.spawnSession({ ...request, workdir: root }),
      ).rejects.toThrow("outside the approved workspace");
      await expect(
        acp.spawnSession({ ...request, agentType: "claude" }),
      ).rejects.toThrow("fixture launch complete");
      const custom = service(root, "custom-codex-acp");
      await expect(custom.spawnSession(request)).rejects.toThrow(
        "fixture launch complete",
      );
    });
    expect(client).toHaveBeenCalledTimes(2);
    expect(client.mock.calls[1]?.[1].env?.CODEX_PATH).toBe("inherited");
    expect(ensureCodexNativeCli).not.toHaveBeenCalled();
  } finally {
    await acp.stop();
  }
});

it("passes the verified binary only to admitted Codex launches and keeps recovery offline", async () => {
  const { root, request, parent } = setup();
  const client = simulateSdkLaunch();
  const acp = service(root);
  const executable = join(root, "verified");
  ensureCodexNativeCli.mockResolvedValue({ executable });
  await runWithExecutionLease(parent, async () => {
    await expect(acp.spawnSession(request)).rejects.toThrow(
      "fixture launch complete",
    );
    await expect(
      acp.spawnSession({
        ...request,
        metadata: { ...request.metadata, reattachedFrom: "previous" },
      }),
    ).rejects.toThrow("fixture launch complete");
  });
  expect(ensureCodexNativeCli).toHaveBeenCalledTimes(2);
  expect(ensureCodexNativeCli).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      stateDir: join(root, "plugin-acp"),
      allowDownload: true,
      signal: expect.any(AbortSignal),
    }),
  );
  expect(ensureCodexNativeCli).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ allowDownload: false }),
  );
  expect(client.mock.calls[0]?.[1].env?.CODEX_PATH).toBe(executable);
});

it("stops an in-flight installation and releases the lease before confirming an emergency stop", async () => {
  const { root, request, parent } = setup();
  const client = simulateSdkLaunch();
  const acp = service(root);
  let announce!: () => void;
  const started = new Promise<void>((resolve) => {
    announce = resolve;
  });
  ensureCodexNativeCli.mockImplementation(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("install aborted")),
          { once: true },
        );
        announce();
      }),
  );
  const pending = runWithExecutionLease(parent, () =>
    acp.spawnSession(request),
  );
  const rejection = expect(pending).rejects.toThrow("install aborted");
  await Promise.race([started, rejection]);
  await acp.stopAllAdmittedSessions();
  expect(
    host.mock.calls.some(([method]) => method === "execution.release"),
  ).toBe(true);
  await rejection;
  expect(client).not.toHaveBeenCalled();
});
