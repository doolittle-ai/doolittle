import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiHostEvent } from "@doolittle/contracts/ui-host";
import { expect, it, onTestFinished, vi } from "vitest";
import type { BackendManager } from "../../apps/desktop/src/main/backend";
import { BotProcessRegistry } from "../../apps/desktop/src/main/bot-process-registry";
import {
  assertBotSessionRequest,
  attributeBotSessionResponse,
} from "../../apps/desktop/src/main/bot-session-routing";
import { UiExtensionHost } from "../../apps/desktop/src/main/ui-extensions/host";
import { NativeUiBackend } from "../../apps/desktop/src/main/ui-host-integration";
import type { AppContext } from "../../packages/agent/src/runtime/bootstrap/index";
import { handleConversationRoutes } from "../../packages/agent/src/server/routes/conversation";
import { handleSessionRoutes } from "../../packages/agent/src/server/routes/sessions";
import { RunControllerService } from "../../packages/agent/src/services/run-controller-service/index";
import { SessionService } from "../../packages/agent/src/services/session/service/index";
import { getSessionServiceState } from "../../packages/agent/src/services/session/service/state";

const botId = "28d93d83-2182-4118-89b9-8ca94bcc9781";
const sessionId = "session";
const runId = "run";
const target = { botId, sessionId };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "doolittle-ui-runtime-"));
  const state = { agentId: botId, phase: "ready", url: "http://localhost" };
  const sessions = new SessionService(dir);
  const runs = new RunControllerService();
  const context = {
    runtime: { agentId: botId },
    services: { sessions, runController: runs },
  } as AppContext;
  const responses: Response[] = [];
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const route = url.pathname.startsWith("/sessions")
      ? handleSessionRoutes
      : handleConversationRoutes;
    const response = await route(context, req, url);
    if (!response) throw new Error("Unexpected route");
    responses.push(response.clone());
    return response;
  });
  const registry = new BotProcessRegistry(
    { executable: process.execPath, args: [], repoRoot: dir },
    dir,
    {
      getState: () => state,
      getWorkspaceDirectory: () => dir,
      getRuntimeDataDirectory: () => dir,
    } as unknown as BackendManager,
    dir,
    { runtimeFetch: request },
  );
  const createBackend = () =>
    new NativeUiBackend({
      registry,
      currentWorkspace: () => dir,
      fetch: request,
      pickAttachments: async () => [],
      commitAttachments: vi.fn(),
      openSurface: vi.fn(),
      presentApproval: vi.fn(),
    });
  const backend = createBackend();
  onTestFinished(() => {
    backend.dispose();
    runs.dispose();
    getSessionServiceState(sessions).db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  registry.bindConversation(botId, sessionId);
  registry.bindRun(botId, sessionId, runId);
  sessions.storeMessage({
    id: "first",
    sessionId,
    roomId: sessionId,
    entityId: "person",
    role: "user",
    text: "Private content",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  sessions.rename(sessionId, "Original");
  runs.startTurn({
    sessionId,
    roomId: sessionId,
    runId,
    source: "desktop",
    message: "Private content",
    runDepth: "standard",
    configuredMaxIterations: 15,
    progressMode: "new",
  });
  return {
    backend,
    createBackend,
    registry,
    sessions,
    runs,
    state,
    responses,
    request,
    path: join(dir, "host-state.json"),
  };
}

it("counts active work even after 100 newer runs have finished", async () => {
  const { backend, registry, runs, responses } = fixture();
  for (let i = 0; i < 100; i++) {
    runs.startTurn({
      sessionId: "other",
      roomId: "other",
      runId: `other-${i}`,
      source: "desktop",
      message: "other",
      runDepth: "standard",
      configuredMaxIterations: 15,
      progressMode: "new",
    });
    runs.finishTurn("other", "complete");
  }
  await registry.refreshActiveRuns();
  expect(registry.list().bots[0].activeRunCount).toBe(1);
  expect(await responses[0].json()).toEqual({
    runs: [
      { botId, runId, sessionId, status: "thinking", pendingApprovals: 0 },
    ],
  });
  expect((await backend.getSnapshot()).conversations[0].state).toBe("running");
  for (let i = 0; i < 100; i++) {
    runs.startTurn({
      sessionId: `queued-${i}`,
      roomId: `queued-${i}`,
      runId: `queued-${i}`,
      source: "desktop",
      message: "other",
      runDepth: "standard",
      configuredMaxIterations: 15,
      progressMode: "new",
    });
  }
  await registry.refreshActiveRuns();
  expect(registry.list().bots[0].activeRunCount).toBe(101);
});

it("revalidates one small inventory, observes ownership and status changes, and never serves a failed poll from cache", async () => {
  const { backend, registry, sessions, runs, state, responses, request } =
    fixture();
  const initial = await backend.getSnapshot();
  expect(initial.conversations).toEqual([
    { ...target, title: "Original", state: "running" },
  ]);
  expect(responses).toHaveLength(1);
  expect(await responses[0].json()).toEqual({
    botId,
    sessions: [{ sessionId, title: "Original" }],
    runs: [
      { botId, runId, sessionId, status: "thinking", pendingApprovals: 0 },
    ],
  });
  // Evidence still belongs on full receipts, never on a status refresh.
  runs.recordLocalMutation(sessionId, {
    action: "write",
    success: true,
    resolvedPath: "sensitive.ts",
  });
  expect(await backend.getSnapshot()).toEqual(initial);
  expect(responses[1].status).toBe(304);
  expect(responses[1].body).toBeNull();
  sessions.rename(sessionId, "Changed");
  runs.setPendingApprovals(sessionId, 1);
  expect((await backend.getSnapshot()).conversations).toEqual([
    { ...target, title: "Changed", state: "attention" },
  ]);
  expect(responses[2].status).toBe(200);
  await registry.refreshActiveRuns();
  expect(registry.list().bots[0].activeRunCount).toBe(1);
  runs.finishTurn(sessionId, "complete");
  await registry.refreshActiveRuns();
  expect(registry.list().bots[0].activeRunCount).toBe(0);
  expect(await responses.at(-1)?.json()).toEqual({ runs: [] });
  expect((await backend.getSnapshot()).conversations[0].state).toBe("complete");
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await backend.getSnapshot()).bots[0].state).toBe("offline");
  await backend.getSnapshot();
  state.url = "http://replacement";
  await backend.getSnapshot();
  expect(responses.at(-1)?.status).toBe(200);
  expect(
    await (await request(`${state.url}/chat/runs/run`)).json(),
  ).toMatchObject({
    run: {
      message: "Private content",
      localMutations: [{ resolvedPath: "sensitive.ts" }],
    },
  });
  expect(
    await (await request(`${state.url}/chat/runs/run?view=status`)).json(),
  ).toEqual({
    run: { botId, runId, sessionId, status: "complete", pendingApprovals: 1 },
  });
});

it.each([{ sessionId: "other" }, { projectId: "other" }])(
  "checks a cached run against its current conversation and project binding %j",
  async (conflict) => {
    const { backend, registry, request, responses, path } = fixture();
    expect((await backend.getSnapshot()).conversations[0].state).toBe(
      "running",
    );
    const saved = registry.conversations.getRun(runId);
    if (!saved) throw new Error("Missing run binding");
    vi.spyOn(registry.conversations, "getRun").mockReturnValue({
      ...saved,
      ...conflict,
    });
    backend.attachHost(new UiExtensionHost(backend, path));
    const snapshot = await backend.getSnapshot();
    expect(responses[1].status).toBe(304);
    expect(snapshot.conversations).toEqual([
      { ...target, title: "Original", state: "ready" },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("discards a matching 304 if the endpoint changes during revalidation", async () => {
  const { backend, request, responses, state } = fixture();
  await backend.getSnapshot();
  const etag = responses[0].headers.get("etag");
  if (!etag) throw new Error("Missing inventory validator");
  request.mockImplementationOnce(async () => {
    state.url = "http://replacement";
    return new Response(null, { status: 304, headers: { etag } });
  });
  const snapshot = await backend.getSnapshot();
  const headers = new Headers(request.mock.calls.at(-1)?.[1]?.headers);
  expect(headers.get("if-none-match")).toBe(etag);
  expect(snapshot.conversations).toEqual([
    { ...target, title: "Conversation", state: "offline" },
  ]);
  expect(snapshot.bots[0].state).toBe("offline");
  expect((await backend.getSnapshot()).conversations[0].title).toBe("Original");
  expect(responses.at(-1)?.status).toBe(200);
});

it.each(["stop", "replacement"])(
  "does not adopt a legacy conversation from a poll interrupted by worker %s",
  async (change) => {
    const { backend, registry, request, state } = fixture();
    const initial = registry.readyBackendFor(botId);
    if (!initial) throw new Error("Fixture worker is unavailable");
    request.mockImplementationOnce(async () => {
      if (change === "stop") state.phase = "stopped";
      else
        vi.spyOn(registry, "readyBackendFor").mockReturnValue(
          new Proxy(initial, {}),
        );
      return Response.json({
        botId,
        sessions: [{ sessionId: "legacy", title: "Stale" }],
        runs: [],
      });
    });
    const snapshot = await backend.getSnapshot();
    expect(snapshot.bots[0].state).toBe("offline");
    expect(registry.resolveSavedConversationOwner("legacy")).toBeNull();
  },
);

it("accepts older worker receipts without an inventory projection and rejects a conflicting worker", async () => {
  const { backend, request } = fixture();
  request.mockResolvedValueOnce(
    Response.json({
      runs: [{ ...target, runId, status: "thinking", pendingApprovals: 0 }],
    }),
  );
  expect((await backend.getSnapshot()).conversations).toEqual([
    { ...target, title: "Original", state: "running" },
  ]);
  request.mockResolvedValueOnce(
    Response.json({
      botId: "wrong",
      runs: [],
      sessions: [{ sessionId, title: "Wrong" }],
    }),
  );
  expect((await backend.getSnapshot()).conversations).toEqual([
    { ...target, title: "Conversation", state: "offline" },
  ]);
});

it("replays hundreds of deltas in order with bounded atomic writes and durable terminal recovery", async () => {
  const { backend, runs, path } = fixture();
  const host = new UiExtensionHost(backend, path);
  backend.attachHost(host);
  const events: UiHostEvent[] = [];
  const commits = vi.spyOn(host, "publishCanonical");
  let firstAcknowledgement = 0;
  host.subscribe((event) => {
    if (!events.length)
      firstAcknowledgement = JSON.parse(readFileSync(path, "utf8")).sequence;
    events.push(event);
  });
  const deltas = Array.from({ length: 129 }, (_, index) => `${index}λ`);
  for (const delta of deltas)
    runs.appendTaskEvent(runId, "response.output_text.delta", { delta });
  runs.finishTurn(sessionId, "complete");
  const terminal = await runs.finishTaskEvent(runId, "response.completed", {
    response: deltas.join(""),
  });
  const receipt = await backend.readRun(target, runId);
  expect(events.map((event) => event.sequence)).toEqual(
    events.map((_, i) => i + 1),
  );
  expect(
    events
      .filter((event) => event.type === "message.delta")
      .map((event) => event.text),
  ).toEqual(deltas);
  expect(events.at(-1)).toMatchObject({ type: "run.state", state: "complete" });
  expect(receipt?.sequence).toBe(events.length);
  expect(firstAcknowledgement).toBeGreaterThan(1);
  expect(commits.mock.calls.length).toBeLessThanOrEqual(5);
  const restored = new UiExtensionHost(backend, path);
  const source = commits.mock.calls[0][0];
  expect(restored.canonicalCursor(source)).toEqual({
    cursor: terminal.id,
    sequence: events.length,
    textStarted: true,
  });
});

it("does not replay stale text into a fresh batch or acknowledge a malformed frame", async () => {
  const { backend, request, runs, path } = fixture();
  const host = new UiExtensionHost(backend, path);
  backend.attachHost(host);
  const messages: string[] = [];
  host.subscribe((event) => {
    if (event.type === "message.delta") messages.push(event.text);
  });
  runs.finishTurn(sessionId, "complete");
  request
    .mockResolvedValueOnce(
      Response.json({
        run: { ...target, runId, status: "complete", pendingApprovals: 0 },
      }),
    )
    .mockResolvedValueOnce(
      new Response(
        [
          [1, "a"],
          [2, "b"],
          [2, "duplicate"],
          [3, "c"],
          [4, null],
        ]
          .map(
            ([event_id, delta]) =>
              `event: response.output_text.delta\ndata: ${JSON.stringify({ event_id, delta })}\n\n`,
          )
          .join(""),
      ),
    );
  await expect(backend.readRun(target, runId)).rejects.toThrow(
    "Invalid native text delta.",
  );
  expect(messages).toEqual(["a", "b", "c"]);
  expect(
    Object.values(JSON.parse(readFileSync(path, "utf8")).canonicalCursors),
  ).toEqual([{ cursor: 3, sequence: 3, textStarted: true }]);
});

it("replaces an expired replay suffix with the complete terminal answer", async () => {
  const { backend, runs, path } = fixture();
  const host = new UiExtensionHost(backend, path);
  backend.attachHost(host);
  const events: UiHostEvent[] = [];
  host.subscribe((event) => events.push(event));
  runs.appendTaskEvent(runId, "agent.progress", {
    detail: "expired".repeat(80000),
  });
  runs.appendTaskEvent(runId, "response.output_text.delta", {
    delta: "suffix",
  });
  runs.finishTurn(sessionId, "complete");
  await runs.finishTaskEvent(runId, "response.completed", {
    response: "entire answer",
  });
  await backend.readRun(target, runId);
  expect(events).toMatchObject([
    { type: "custom", name: "response.notice", value: { code: "replay_gap" } },
    { type: "message.delta", text: "entire answer" },
    { type: "message.completed" },
    { type: "run.state", state: "complete" },
  ]);
});

it("requires the transcript after a replay gap interrupts text, including after a restart", async () => {
  const { backend, createBackend, request, runs, path } = fixture();
  const host = new UiExtensionHost(backend, path);
  backend.attachHost(host);
  runs.finishTurn(sessionId, "complete");
  request
    .mockResolvedValueOnce(
      Response.json({
        run: { ...target, runId, status: "complete", pendingApprovals: 0 },
      }),
    )
    .mockResolvedValueOnce(
      new Response(
        'event: response.output_text.delta\ndata: {"event_id":1,"delta":"start"}\n\n' +
          'event: response.notice\ndata: {"code":"replay_gap"}\n\n' +
          'event: response.output_text.delta\ndata: {"event_id":5,"delta":"fragment"}\n\n',
      ),
    );
  await backend.readRun(target, runId);
  backend.dispose();
  const nextBackend = createBackend();
  onTestFinished(() => nextBackend.dispose());
  const restored = new UiExtensionHost(nextBackend, path);
  nextBackend.attachHost(restored);
  const events: UiHostEvent[] = [];
  restored.subscribe((event) => events.push(event), 0);
  request
    .mockResolvedValueOnce(
      Response.json({
        run: { ...target, runId, status: "complete", pendingApprovals: 0 },
      }),
    )
    .mockResolvedValueOnce(
      new Response(
        'event: response.output_text.delta\ndata: {"event_id":6,"delta":"suffix"}\n\n' +
          'event: response.completed\ndata: {"event_id":7,"response":"start, missing content, fragment, suffix"}\n\n',
      ),
    );
  await nextBackend.readRun(target, runId);
  await vi.waitFor(() =>
    expect(events.at(-1)).toMatchObject({
      type: "run.state",
      state: "complete",
    }),
  );
  expect(events).toMatchObject([
    { type: "message.delta", text: "start" },
    { type: "custom", name: "response.notice", value: { code: "replay_gap" } },
    {
      type: "custom",
      name: "doolittle.message.final",
      value: { transcriptRequired: true },
    },
    { type: "run.state", state: "complete" },
  ]);
});

it("reads the canonical transcript through the recovered run without exposing a later turn", async () => {
  const { backend, sessions, request } = fixture();
  const message = {
    id: "answer",
    sessionId,
    roomId: sessionId,
    entityId: "assistant",
    role: "assistant" as const,
    text: "Complete answer",
    createdAt: "2026-01-02T00:00:00.000Z",
  };
  sessions.storeMessage(message);
  sessions.recordRunTerminalBoundary(runId, sessionId, "complete");
  sessions.storeMessage({
    ...message,
    id: "later",
    text: "Later turn",
    createdAt: "2026-01-03T00:00:00.000Z",
  });
  await expect(backend.readTranscript(target, runId)).resolves.toMatchObject({
    transcriptThroughRunId: runId,
    messages: [
      { id: "first", role: "user", text: "Private content" },
      {
        id: "answer",
        role: "assistant",
        text: "Complete answer",
        sourceBotId: botId,
      },
    ],
  });
  request.mockResolvedValueOnce(
    Response.json({
      transcriptThroughRunId: runId,
      messages: [
        {
          id: "legacy",
          role: "assistant",
          content: "Legacy",
          createdAt: message.createdAt,
        },
      ],
    }),
  );
  expect((await backend.readTranscript(target, runId)).messages[0].text).toBe(
    "Legacy",
  );
  request.mockResolvedValueOnce(
    Response.json({
      throughRunId: "other",
      transcriptThroughRunId: runId,
      messages: [message],
    }),
  );
  await expect(backend.readTranscript(target, runId)).rejects.toThrow(
    /as-of run/,
  );
  request.mockResolvedValueOnce(
    Response.json({
      throughRunId: runId,
      messages: [{ ...message, sessionId: "other" }],
    }),
  );
  await expect(backend.readTranscript(target, runId)).rejects.toThrow(
    /invalid message/,
  );
});

const listRuns = {
  method: "GET",
  path: "/chat/runs?limit=50&include_updates=true",
  requestId: "history",
  headers: {},
} as const;

async function historyResponse(request: typeof fetch) {
  const response = await request(`http://localhost${listRuns.path}`);
  return {
    status: response.status,
    statusText: response.statusText,
    headers: {},
    body: await response.text(),
  };
}

it("reopens lead history without individual receipt or session requests, including project-only sessions", async () => {
  const { registry, sessions, runs, request } = fixture();
  const project = sessions.createProject({ name: "Project without messages" });
  expect(sessions.assignSessionProject("history-127", project.id)).toBe(true);
  for (let i = 0; i < 128; i++) {
    const id = `history-${i}`;
    runs.startTurn({
      sessionId: id,
      roomId: id,
      runId: `run-${i}`,
      source: "desktop",
      message: "history",
      runDepth: "standard",
      configuredMaxIterations: 15,
      progressMode: "new",
    });
    runs.finishTurn(id, "complete");
  }
  const response = await historyResponse(request);
  request.mockClear();
  const lists = await Promise.all(
    ["default", botId, "default"].map((id) =>
      attributeBotSessionResponse(registry, listRuns, id, response),
    ),
  );
  for (const list of lists) expect(JSON.parse(list.body).runs).toHaveLength(50);
  expect(registry.conversations.getRun("run-127")).toMatchObject({
    botId,
    sessionId: "history-127",
    projectId: project.id,
  });
  expect(registry.conversations.getRun("run-78")).toMatchObject({
    botId,
    sessionId: "history-78",
  });
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "http://localhost/chat/runs?limit=100&view=inventory",
  ]);
});

it("refuses conflicting lead projects and never adopts named history without a ledger binding", async () => {
  const { registry, request, sessions, runs } = fixture();
  const project = sessions.createProject({ name: "Other project" });
  sessions.assignSessionProject("other", project.id);
  registry.bindConversation(botId, "other", "old-project");
  runs.startTurn({
    sessionId: "other",
    roomId: "other",
    runId: "other-run",
    source: "desktop",
    message: "history",
    runDepth: "standard",
    configuredMaxIterations: 15,
    progressMode: "new",
  });
  const response = await historyResponse(request);
  await expect(
    attributeBotSessionResponse(registry, listRuns, "default", response),
  ).rejects.toThrow(/project/);
  expect(registry.conversations.getRun("other-run")).toBeNull();
  const named = registry.create({
    name: "Named",
    persona: "Help.",
    model: { provider: "offline", model: "offline" },
  });
  await expect(
    attributeBotSessionResponse(registry, listRuns, named.id, response),
  ).rejects.toThrow(/bot identity/);
  const payload = JSON.parse(response.body);
  payload.runs = [
    {
      ...payload.runs[0],
      botId: named.id,
      runId: "unbound",
      sessionId: "unbound-session",
    },
  ];
  await expect(
    attributeBotSessionResponse(registry, listRuns, named.id, {
      ...response,
      body: JSON.stringify(payload),
    }),
  ).rejects.toThrow(/named run/);
  expect(registry.conversations.getRun("unbound")).toBeNull();
});

it.each(["conversation", "runtime", "identity", "duplicate"])(
  "rejects conflicting %s evidence before adopting a history page",
  async (conflict) => {
    const { registry, request, state } = fixture();
    const row = { botId, sessionId: "legacy", runId: "legacy-run" };
    const response = {
      status: 200,
      statusText: "OK",
      headers: {},
      body: JSON.stringify({ runs: [row] }),
    };
    request.mockImplementationOnce(async () => {
      if (conflict === "runtime") state.url = "http://other";
      return Response.json({
        botId: conflict === "identity" ? "other" : botId,
        runs:
          conflict === "duplicate"
            ? [row, row]
            : [
                {
                  ...row,
                  sessionId: conflict === "conversation" ? "other" : "legacy",
                },
              ],
      });
    });
    await expect(
      attributeBotSessionResponse(registry, listRuns, "default", response),
    ).rejects.toThrow(/inventory|conversation/);
    expect(registry.conversations.getRun(row.runId)).toBeNull();
    expect(registry.resolveSavedConversationOwner(row.sessionId)).toBeNull();
  },
);

it("checks the run owner before steering a restored run", async () => {
  const { registry } = fixture();
  const named = registry.create({
    name: "Named",
    persona: "Help.",
    model: { provider: "offline", model: "offline" },
  });
  await expect(
    assertBotSessionRequest(
      registry,
      { ...listRuns, path: "/chat/runs/run/steer", method: "POST" },
      named.id,
    ),
  ).rejects.toThrow(/different bot/);
});

it("commits native text ranges without crossing messages and resumes at the final cursor", async () => {
  const { backend, runs, path, createBackend } = fixture();
  const host = new UiExtensionHost(backend, path);
  backend.attachHost(host);
  const events: UiHostEvent[] = [];
  host.subscribe((event) => events.push(event));
  const commits = vi.spyOn(host, "publishCanonical");
  for (const id of ["first", "second"]) {
    for (let i = 0; i < 256; i++)
      runs.appendTaskEvent(runId, "response.output_text.delta", {
        id,
        delta: "λ🙂",
        sequence: i + 1,
      });
  }
  runs.finishTurn(sessionId, "complete");
  const terminal = await runs.finishTaskEvent(runId, "response.completed", {
    response: "λ🙂".repeat(512),
  });
  await backend.readRun(target, runId);
  expect(
    events.filter((event) => event.type === "message.delta"),
  ).toMatchObject([
    { messageId: "first", text: "λ🙂".repeat(256) },
    { messageId: "second", text: "λ🙂".repeat(256) },
  ]);
  expect(commits.mock.calls.map((call) => call[1])).toEqual([
    256,
    512,
    terminal.id,
  ]);
  const restoredBackend = createBackend();
  try {
    const restored = new UiExtensionHost(restoredBackend, path);
    restoredBackend.attachHost(restored);
    const publish = vi.spyOn(restored, "publishCanonical");
    await restoredBackend.readRun(target, runId);
    expect(publish).not.toHaveBeenCalled();
    expect(restored.canonicalCursor(commits.mock.calls[0][0]).cursor).toBe(
      terminal.id,
    );
  } finally {
    restoredBackend.dispose();
  }
});

it("keeps a Unicode character intact across the native UI chunk boundary", async () => {
  const { backend, runs, path } = fixture();
  const host = new UiExtensionHost(backend, path);
  backend.attachHost(host);
  const chunks: string[] = [];
  host.subscribe((event) => {
    if (event.type === "message.delta") chunks.push(event.text);
  });
  const prefix = "a".repeat(2047);
  for (const delta of [prefix, "🙂end"])
    runs.appendTaskEvent(runId, "response.output_text.delta", {
      id: "message",
      delta,
    });
  runs.finishTurn(sessionId, "complete");
  await runs.finishTaskEvent(runId, "response.completed", {
    response: `${prefix}🙂end`,
  });
  await backend.readRun(target, runId);
  expect(chunks).toEqual([prefix, "🙂end"]);
});
