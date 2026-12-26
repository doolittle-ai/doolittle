import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseApiPath } from "../../apps/desktop/src/main/ipc/agent-api-policy";
import type { AppContext } from "../../packages/agent/src/runtime/bootstrap";
import { runWithConversationWorkspace } from "../../packages/agent/src/runtime/workspace-scope";
import { handleRuntimeStatusRoutes } from "../../packages/agent/src/server/routes/runtime/status";
import { TerminalServiceCommandOrchestrator } from "../../packages/agent/src/services/terminal/command/orchestrator";
import { TerminalService } from "../../packages/agent/src/services/terminal/service";

vi.mock("@lydell/node-pty", () => ({
  spawn: () => ({ onData() {}, onExit() {}, kill() {} }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("reports only worker idleness and protects approvals, active runs, commands and interactive terminals", async () => {
  const directory = mkdtempSync(join(tmpdir(), "doolittle-worker-idle-"));
  const terminal = new TerminalService(directory, directory, () => {
    throw new Error("No live shell work is allowed here");
  });
  const runs = vi.fn<() => object[]>(() => []);
  const inputs = vi.fn<() => object[]>(() => []);
  const approvals = vi.fn<() => object[]>(() => []);
  const hasProtocolSessions = vi.fn(() => false);
  const getTasks = vi.fn<() => Promise<object[]>>(async () => []);
  const listTasks = vi.fn<() => Promise<object[]>>(async () => []);
  const context = {
    runtime: { getTasks, getService: () => ({ listTasks }) },
    services: {
      acp: { hasProtocolSessions },
      runController: { listReceiptStatuses: runs },
      inputRequests: { list: inputs },
      executionApprovals: { list: approvals },
      terminal,
    },
  } as unknown as AppContext;
  const path = "/runtime/status?view=idle";
  const url = new URL(path, "http://127.0.0.1:9");
  const read = async () =>
    (await handleRuntimeStatusRoutes(context, new Request(url), url))?.json();
  try {
    expect(() => parseApiPath(path, "GET")).toThrow("Unsupported query");
    vi.stubEnv("DOOLITTLE_BOT_RUNTIME", "lead");
    expect(await read()).toEqual({ idle: false });
    vi.stubEnv("DOOLITTLE_BOT_RUNTIME", "worker");
    expect(await read()).toEqual({ idle: true });
    expect(runs).toHaveBeenCalledWith(0);
    expect(approvals).toHaveBeenCalledWith("pending");
    runs.mockReturnValueOnce([{ status: "waiting" }]);
    expect(await read()).toEqual({ idle: false });
    inputs.mockReturnValueOnce([{ status: "pending" }]);
    expect(await read()).toEqual({ idle: false });
    expect(inputs).toHaveBeenCalledWith("pending");
    approvals.mockReturnValueOnce([{ status: "pending" }]);
    expect(await read()).toEqual({ idle: false });
    hasProtocolSessions.mockReturnValueOnce(true);
    expect(await read()).toEqual({ idle: false });
    getTasks.mockResolvedValueOnce([{ name: "BACKGROUND_JOB" }]);
    expect(await read()).toEqual({ idle: false });
    getTasks.mockRejectedValueOnce(new Error("unavailable"));
    expect(await read()).toEqual({ idle: false });
    listTasks.mockResolvedValueOnce([{ status: "active" }]);
    expect(await read()).toEqual({ idle: false });
    listTasks.mockResolvedValueOnce([{ status: "done" }]);
    expect(await read()).toEqual({ idle: true });
    listTasks.mockImplementationOnce(async () => {
      runs.mockReturnValueOnce([{ status: "running" }]);
      return [];
    });
    expect(await read()).toEqual({ idle: false });

    await runWithConversationWorkspace(
      { sessionId: "worker-test", botId: "worker", workspacePath: directory },
      async () => {
        const session = terminal.startInteractiveSession();
        expect(await read()).toEqual({ idle: false });
        terminal.closeInteractiveSession(session.id);
        expect(await read()).toEqual({ idle: true });

        let finish!: () => void;
        const hold = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const reject = async (): Promise<never> => {
          await hold;
          throw new Error("cancelled");
        };
        vi.spyOn(
          TerminalServiceCommandOrchestrator.prototype,
          "run",
        ).mockImplementation(reject);
        vi.spyOn(
          TerminalServiceCommandOrchestrator.prototype,
          "runStreamingLocal",
        ).mockImplementation(reject);
        const pending = [
          terminal.run("pwd"),
          terminal.runStreamingLocal("pwd"),
        ];
        expect(await read()).toEqual({ idle: false });
        finish();
        await Promise.allSettled(pending);
        expect(await read()).toEqual({ idle: true });
      },
    );
  } finally {
    terminal.disposeInteractiveSessions();
    rmSync(directory, { recursive: true, force: true });
  }
});
