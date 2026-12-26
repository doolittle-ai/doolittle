/** Offline desktop host + worker routes over loopback. One process, disposable profiles. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendManager } from "../apps/desktop/src/main/backend";
import { BotProcessRegistry } from "../apps/desktop/src/main/bot-process-registry";
import { UiExtensionHost } from "../apps/desktop/src/main/ui-extensions/host";
import { NativeUiBackend } from "../apps/desktop/src/main/ui-host-integration";
import type { AppContext } from "../packages/agent/src/runtime/bootstrap/index";
import { writeWebResponse } from "../packages/agent/src/server";
import { handleConversationRoutes } from "../packages/agent/src/server/routes/conversation";
import { handleSessionRoutes } from "../packages/agent/src/server/routes/sessions";
import { RunControllerService } from "../packages/agent/src/services/run-controller-service/index";
import { SessionService } from "../packages/agent/src/services/session/service/index";
import { getSessionServiceState } from "../packages/agent/src/services/session/service/state";

const dir = mkdtempSync(join(tmpdir(), "doolittle-benchmark-transport-"));
const agentId = "28d93d83-2182-4118-89b9-8ca94bcc9781";
const sessions = new SessionService(dir);
const runController = new RunControllerService();
const context = {
  runtime: { agentId },
  services: { sessions, runController },
} as AppContext;
let bytes = 0;
let requestBytes = 0;
const received = new WeakMap<object, number>();
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const request = new Request(url, { headers: req.headers as HeadersInit });
  if (process.argv.includes("--legacy-stream"))
    request.headers.delete("x-doolittle-text-ranges");
  const route =
    url.pathname === "/sessions"
      ? handleSessionRoutes
      : handleConversationRoutes;
  const response = await route(context, request, url);
  assert(response);
  const socket = req.socket;
  requestBytes += socket.bytesRead - (received.get(socket) ?? 0);
  received.set(socket, socket.bytesRead);
  const before = socket.bytesWritten;
  await writeWebResponse(response, res);
  bytes += socket.bytesWritten - before;
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const registry = new BotProcessRegistry(
    { executable: process.execPath, args: [], repoRoot: dir },
    dir,
    {
      getState: () => ({ phase: "ready", url, agentId }),
      getWorkspaceDirectory: () => dir,
    } as unknown as BackendManager,
    dir,
  );
  const host = new NativeUiBackend({
    registry,
    currentWorkspace: () => dir,
    pickAttachments: async () => [],
    commitAttachments() {},
    openSurface() {},
    presentApproval: async () => {},
  });
  const source = readFileSync("scripts/seed-visual-audit.mjs", "utf8");
  for (let i = 0; i < 200; i++) {
    const sessionId = `session-${i}`;
    const title = `Review changes to module ${i}`;
    registry.bindConversation(agentId, sessionId);
    sessions.replaceSessionMessages(
      sessionId,
      Array.from({ length: 8 }, (_, j) => ({
        id: `${sessionId}-${j}`,
        sessionId,
        roomId: sessionId,
        entityId: "person",
        role: j % 2 === 0 ? "user" : "assistant",
        text: j % 2 === 0 ? title : source.slice(j * 500, j * 500 + 4096),
        createdAt: new Date(
          1_760_000_000_000 + i * 60_000 + j * 1000,
        ).toISOString(),
      })),
    );
    sessions.rename(sessionId, title);
    if (i < 100) continue;
    const runId = `run-${i}`;
    registry.bindRun(agentId, sessionId, runId);
    runController.startTurn({
      sessionId,
      roomId: sessionId,
      runId,
      source: "desktop",
      message: title,
      runDepth: "standard",
      configuredMaxIterations: 15,
      progressMode: "new",
    });
    for (let j = 0; j < 4; j++)
      runController.recordLocalMutation(sessionId, {
        action: "write",
        resolvedPath: `src/module-${i}/file-${j}.ts`,
        success: true,
        bytes: 1024,
      });
    runController.finishTurn(sessionId, "complete");
  }

  // 10 seconds of visible desktop activity without sleeps. Measure separately
  // from setup, which intentionally uses real SQLite and ownership ledgers.
  const samples: Array<{
    elapsed: number;
    cpu: number;
    bytes: number;
    bothDirections: number;
  }> = [];
  for (let pass = 0; pass < 10; pass++) {
    bytes = 0;
    requestBytes = 0;
    const cpu = process.cpuUsage();
    const start = performance.now();
    for (let j = 0; j < 5; j++) {
      const snapshot = await host.getSnapshot();
      assert.equal(snapshot.conversations.length, 200);
      assert.equal(
        snapshot.conversations.filter((item) => item.state === "complete")
          .length,
        100,
      );
      assert.equal(snapshot.bots[0].state, "ready");
      if (j === 0 || j === 3) await registry.refreshActiveRuns();
    }
    const elapsed = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    samples.push({
      elapsed,
      cpu: (usage.user + usage.system) / 1000,
      bytes,
      bothDirections: bytes + requestBytes,
    });
  }
  const median = (key: keyof (typeof samples)[number]) =>
    samples
      .slice(1)
      .map((sample) => sample[key])
      .sort((a, b) => a - b)[4];
  console.log({
    node: process.version,
    firstWindowResponseBytes: samples[0].bytes,
    medianResponseBytes: median("bytes"),
    medianHttpBytes: median("bothDirections"),
    medianWindowMs: median("elapsed"),
    medianCpuMs: median("cpu"),
  });
  // A UI extension receiving an existing answer via the worker's actual SSE
  // replay route. Count bytes persisted across rewrites, not final disk size.
  const statePath = join(dir, "ui-host.json");
  class MeasuredHost extends UiExtensionHost {
    writes = 0;
    written = 0;
    override publishCanonical(
      ...args: Parameters<UiExtensionHost["publishCanonical"]>
    ) {
      super.publishCanonical(...args);
      this.writes++;
      this.written += statSync(statePath).size;
    }
  }
  const ui = new MeasuredHost(host, statePath);
  host.attachHost(ui);
  let answer = "";
  ui.subscribe((event) => {
    if (event.type === "message.delta") answer += event.text;
  });
  const results = [];
  for (let i = 100; i < 105; i++) {
    const runId = `run-${i}`;
    for (let j = 0; j < 512; j++) {
      runController.appendTaskEvent(runId, "response.output_text.delta", {
        id: runId,
        sequence: j + 1,
        part_id: "assistant-text",
        delta: source.slice(j * 8, j * 8 + 8),
      });
    }
    await runController.finishTaskEvent(runId, "response.completed", {
      response: source.slice(0, 4096),
    });
    ui.writes = 0;
    ui.written = 0;
    answer = "";
    bytes = 0;
    const cpu = process.cpuUsage();
    const start = performance.now();
    const result = await host.readRun(
      { botId: agentId, sessionId: `session-${i}` },
      runId,
    );
    const elapsed = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    assert.equal(answer, source.slice(0, 4096));
    assert.equal(result?.state, "complete");
    results.push({
      elapsed,
      cpu: (usage.user + usage.system) / 1000,
      responseBytes: bytes,
      writes: ui.writes,
      bytes: ui.written,
    });
  }
  const medianReplayByElapsed = results.sort(
    (a, b) => a.elapsed - b.elapsed,
  )[2];
  const totalStateBytes = results.reduce(
    (sum, result) => sum + result.bytes,
    0,
  );
  console.log({ medianReplayByElapsed, totalStateBytes });
  if (process.argv.includes("--check")) {
    // Allow for different HTTP headers, chunk splits and timestamp lengths.
    assert.ok(median("bothDirections") < 8192, "Warm polls sent too much data");
    assert.ok(samples[0].bytes < 65536, "Cold poll returned full histories");
    assert.ok(totalStateBytes < 180000, "Replay rewrote too much host state");
    assert.ok(medianReplayByElapsed.writes <= 3, "Replay committed per token");
    assert.ok(
      medianReplayByElapsed.responseBytes < 12000,
      "Replay repeated token metadata",
    );
  }
  host.dispose();
} finally {
  server.close();
  runController.dispose();
  getSessionServiceState(sessions).db.close();
  rmSync(dir, { recursive: true, force: true });
}
