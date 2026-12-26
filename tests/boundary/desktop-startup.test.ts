import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_DATABASE_START_FAILED,
  DESKTOP_RUNTIME_LISTENING,
  DESKTOP_RUNTIME_READY_ACK,
  isRecoverablePgliteStartupFailure,
} from "@doolittle/contracts/engine";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import {
  BackendManager,
  findPackagedRuntime,
  sourceRuntimeTarget,
} from "../../apps/desktop/src/main/backend";
import { BotCatalog } from "../../apps/desktop/src/main/bot-catalog";
import { BotProcessRegistry } from "../../apps/desktop/src/main/bot-process-registry";
import { DesktopExecutionAdmission } from "../../apps/desktop/src/main/execution-admission";
import {
  type RegisterIpcDependencies,
  registerIpc,
} from "../../apps/desktop/src/main/ipc";
import type { SessionMessagesResponse } from "../../apps/desktop/src/shared/contracts";
import { desktopIpcChannels } from "../../apps/desktop/src/shared/ipc-channels";
import { readWorkerBotProfile } from "../../packages/agent/src/runtime/bootstrap/bot-profile";
import { NodeSessionDatabase } from "../../packages/agent/src/services/session/database";
import { SessionMessageStore } from "../../packages/agent/src/services/session/messages";
import { migrateSessionDatabase } from "../../packages/agent/src/services/session/schema";
import { writeJsonAtomicSync } from "../../packages/storage/src/index";

const directories: string[] = [];
function createDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "doolittle-startup-test-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function runtimeFixture(
  withHost = false,
  runtimeFetch: typeof fetch = async (url) =>
    String(url).endsWith("/runtime/bot-identity")
      ? Response.json({ botId: "default", agentId: "test", name: "Test" })
      : Response.json({ ok: true }),
  beforeSpawn?: Promise<void>,
  sharedEngine = false,
) {
  const directory = createDirectory();
  const marker = join(directory, "launch-environment");
  const acknowledged = join(directory, "host-acknowledged");
  const target = {
    executable: process.execPath,
    args: [
      "-e",
      `require("node:fs").writeFileSync(process.env.DOOLITTLE_TEST_MARKER, process.env.DOOLITTLE_TEST_BRIDGE ?? "");
      if (process.connected) {
        process.on("message", (message) => {
          if (message === ${JSON.stringify(DESKTOP_RUNTIME_READY_ACK)}) {
            require("node:fs").writeFileSync(process.env.DOOLITTLE_TEST_ACK, "ready");
          }
        });
        const type = ${JSON.stringify(DESKTOP_RUNTIME_LISTENING)};
        process.send({ type, url: "http://192.0.2.1:32769" });
        process.send({ type, url: "http://127.0.0.1:65536" });
        process.send({ type, url: "http://127.0.0.1:32769" });
      } else {
        console.log("API listening on http://127.0.0.1:32769");
      }
      setInterval(() => {}, 1000);`,
    ],
    repoRoot: directory,
    environment: {
      DOOLITTLE_TEST_MARKER: marker,
      DOOLITTLE_TEST_ACK: acknowledged,
      DOOLITTLE_TEST_BRIDGE: "",
    },
  };
  const probe = vi.fn(runtimeFetch);
  const runtime = new BackendManager(target, directory, directory, probe, {
    beforeSpawn,
    sharedEngine,
    ...(withHost
      ? { hostRpcBotId: "default", workerHostHandler: async () => undefined }
      : {}),
  });
  return { marker, acknowledged, runtime, target, probe };
}

it("starts once with the capture environment and accepts the listening line without IPC", async () => {
  let finishEnvironment = () => {};
  const environment = new Promise<void>((resolve) => {
    finishEnvironment = resolve;
  });
  const { marker, runtime, target } = runtimeFixture(
    false,
    undefined,
    environment,
  );
  const startup = runtime.start();
  try {
    expect(runtime.start()).toBe(startup);
    expect(runtime.getState().phase).toBe("booting");
    expect(existsSync(marker)).toBe(false);
    target.environment.DOOLITTLE_TEST_BRIDGE = "bound";
    finishEnvironment();
    await expect(startup).resolves.toMatchObject({ phase: "ready" });
    expect(readFileSync(marker, "utf8")).toBe("bound");
  } finally {
    await runtime.stop();
    finishEnvironment();
    await startup;
  }
});

it("does not launch after stopping while the worker is awaiting its capture environment", async () => {
  let finishEnvironment = () => {};
  const environment = new Promise<void>((resolve) => {
    finishEnvironment = resolve;
  });
  const { marker, runtime } = runtimeFixture(false, undefined, environment);
  const startup = runtime.start();
  expect(runtime.getState().phase).toBe("booting");
  await runtime.stop();
  finishEnvironment();
  await expect(startup).resolves.toMatchObject({ phase: "stopped" });
  expect(existsSync(marker)).toBe(false);
});

it("keeps a runtime stopped if its startup health check returns late", async () => {
  let releaseHealth = (_value: Response) => {};
  const health = new Promise<Response>((resolve) => {
    releaseHealth = resolve;
  });
  const { runtime, probe } = runtimeFixture(true, async (url) =>
    String(url).endsWith("/health")
      ? health
      : Response.json({ botId: "default", agentId: "test", name: "Test" }),
  );
  const startup = runtime.start();
  try {
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    await runtime.stop();
    releaseHealth(Response.json({ ok: true }));
    await expect(startup).resolves.toMatchObject({ phase: "stopped" });
    expect(probe).toHaveBeenCalledTimes(2);
  } finally {
    releaseHealth(Response.json({ ok: true }));
    await runtime.stop();
    await startup;
  }
});

it("runs the health and identity probes together before acknowledgement", async () => {
  let releaseHealth = (_value: Response) => {};
  let releaseIdentity = (_value: Response) => {};
  const health = new Promise<Response>((resolve) => {
    releaseHealth = resolve;
  });
  const identity = new Promise<Response>((resolve) => {
    releaseIdentity = resolve;
  });
  const { acknowledged, runtime, probe } = runtimeFixture(true, async (url) => {
    const value = String(url);
    if (value.endsWith("/health")) return health;
    if (value.endsWith("/runtime/bot-identity")) return identity;
    throw new Error(`Unexpected probe: ${value}`);
  });
  const startup = runtime.start();
  try {
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    expect(probe.mock.calls.map(([url]) => String(url))).toEqual([
      "http://127.0.0.1:32769/health",
      "http://127.0.0.1:32769/runtime/bot-identity",
    ]);
    releaseIdentity(
      Response.json({ botId: "default", agentId: "test", name: "Test" }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(existsSync(acknowledged)).toBe(false);
    releaseHealth(Response.json({ ok: true }));
    await expect(startup).resolves.toMatchObject({ phase: "ready" });
    await vi.waitFor(() =>
      expect(readFileSync(acknowledged, "utf8")).toBe("ready"),
    );
  } finally {
    releaseHealth(Response.json({ ok: true }));
    releaseIdentity(
      Response.json({ botId: "default", agentId: "test", name: "Test" }),
    );
    await runtime.stop();
    await startup;
  }
});

it("verifies health and identity before acknowledging a valid private endpoint reported on IPC", async () => {
  const { acknowledged, runtime, probe } = runtimeFixture(true);
  try {
    await expect(runtime.start()).resolves.toMatchObject({
      phase: "ready",
      agentId: "test",
      url: "http://127.0.0.1:32769",
    });
    expect(probe.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:32769/health",
      "http://127.0.0.1:32769/runtime/bot-identity",
    ]);
    await vi.waitFor(() =>
      expect(readFileSync(acknowledged, "utf8")).toBe("ready"),
    );
  } finally {
    await runtime.stop();
  }
});

it("uses embedded Node for Electron source launches and honors the explicit Nub override", () => {
  const directory = createDirectory();
  vi.stubEnv("DOOLITTLE_NUB_PATH", undefined);
  const flags = [
    "--max-semi-space-size=2",
    "--memory-saver-mode",
    "--heap-growing-percent=40",
    "--initial-old-space-size=40",
    "--concurrent-marking-max-worker-num=1",
    "--wasm-tiering-budget=130000000",
  ];
  const bin = join(directory, "runtime", "bin");
  mkdirSync(bin, { recursive: true });
  const entry = join(bin, "doolittle-runtime.mjs");
  writeFileSync(entry, "");
  expect(findPackagedRuntime(directory)?.args).toEqual([
    ...flags,
    entry,
    "api",
  ]);
  expect(sourceRuntimeTarget(directory, process.execPath)).toEqual({
    executable: process.execPath,
    args: [...flags, "apps/cli/dist/managed-runtime.js", "api"],
    repoRoot: directory,
    environment: { ELECTRON_RUN_AS_NODE: "1" },
  });
  const override = join(directory, "nub");
  vi.stubEnv("DOOLITTLE_NUB_PATH", override);
  expect(sourceRuntimeTarget(directory, process.execPath)).toEqual({
    executable: override,
    args: ["apps/cli/dist/managed-runtime.js", "api"],
    repoRoot: directory,
  });
});

function desktopIpcFixture(
  runtime: BackendManager,
  bots?: BotProcessRegistry,
  options: Pick<
    RegisterIpcDependencies,
    "admission" | "importChatAttachments" | "sensitiveActionDependencies"
  > = {},
) {
  const workspace = {
    currentPath: runtime.getWorkspaceDirectory(),
    recentPaths: [],
  };
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const sender = {
    sender: Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      },
    }),
  } as unknown as IpcMainInvokeEvent;
  const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>();
  const dispose = registerIpc({
    ipcMain: {
      handle: handlers.set.bind(handlers),
      removeHandler: handlers.delete.bind(handlers),
    } as unknown as IpcMain,
    backend: runtime,
    bots,
    ...options,
    getMainWindow: () => null,
    authorizeSender: (event) => event === sender,
    pickFiles: async () => ({ canceled: true, paths: [] }),
    workspace: {
      getState: () => workspace,
      pickWorkspace: async () => ({ canceled: true, state: workspace }),
      switchWorkspace: async () => ({ canceled: true, state: workspace }),
      subscribe: () => () => undefined,
    },
  });
  return { dispose, handlers, sender, sent };
}

it("validates and routes composer attachment imports through trusted desktop IPC", async () => {
  const { runtime } = runtimeFixture();
  const selection = {
    canceled: false,
    attachments: [
      {
        id: "attachment-1",
        name: "notes.txt",
        kind: "document" as const,
        mimeType: "text/plain",
        sizeBytes: 2,
        sha256: "a".repeat(64),
      },
    ],
    cleanupCapability: crypto.randomUUID(),
  };
  const importChatAttachments = vi.fn(() => selection);
  const { dispose, handlers, sender } = desktopIpcFixture(runtime, undefined, {
    importChatAttachments,
  });
  try {
    const invoke = handlers.get(
      desktopIpcChannels.invoke.chatImportAttachments,
    );
    if (!invoke) throw new Error("Attachment import handler is missing.");
    const bytes = new Uint8Array([0x68, 0x69]);
    expect(invoke(sender, { files: [{ name: "hi.txt", bytes }] })).toEqual(
      selection,
    );
    expect(importChatAttachments).toHaveBeenCalledExactlyOnceWith({
      botId: "default",
      files: [{ name: "hi.txt", bytes }],
    });
    expect(() => invoke(sender, { files: [] })).toThrow(
      /Select between 1 and 8 attachments/u,
    );
    expect(importChatAttachments).toHaveBeenCalledOnce();
  } finally {
    dispose();
  }
});

it("dispatches an editor save with the approved chat origin and rechecks the workspace after the dialog", async () => {
  const { runtime, target } = runtimeFixture();
  const replacement = realpathSync(createDirectory());
  const project = {
    id: "approved-project",
    name: "Approved project",
    workspacePath: realpathSync(createDirectory()),
  };
  const bots = new BotProcessRegistry(
    target,
    target.repoRoot,
    runtime,
    target.repoRoot,
  );
  const bot = bots.create({
    name: "Local writer",
    persona: "Edit the selected project.",
    permissions: { allowMutation: true },
  });
  const scope = bots.bindConversationWorkspace(
    bot.id,
    "approved-chat",
    project,
  );
  vi.spyOn(bots, "readLeadProject").mockImplementation(async () => project);
  const backendFor = vi.spyOn(bots, "backendFor").mockResolvedValue(runtime);
  const url = "http://127.0.0.1:32769";
  vi.spyOn(runtime, "getState").mockReturnValue({
    phase: "ready",
    url,
    message: "Ready",
  });
  const confirm = vi.fn(async () => true);
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ path: join(project.workspacePath, "main.ts") }),
  );
  const { dispose, handlers, sender } = desktopIpcFixture(runtime, bots, {
    admission: new DesktopExecutionAdmission(),
    sensitiveActionDependencies: { confirm, fetch },
  });
  try {
    const invoke = handlers.get(
      desktopIpcChannels.invoke.workspaceSaveConfirmed,
    );
    if (!invoke) throw new Error("Workspace save handler is missing.");
    const write = {
      path: "main.ts",
      expectedContent: "export const count = 1;\n",
      content: "export const count = 2;\n",
    };
    const request = {
      ...write,
      botId: bot.id,
      originConversationId: scope.sessionId,
      workspacePath: project.workspacePath,
    };
    confirm.mockResolvedValueOnce(false);
    await expect(invoke(sender, request)).resolves.toEqual({
      status: "cancelled",
    });
    expect(fetch).not.toHaveBeenCalled();

    await expect(invoke(sender, request)).resolves.toEqual({
      status: "saved",
      path: join(project.workspacePath, "main.ts"),
    });
    expect(backendFor).toHaveBeenCalledWith(bot.id);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${url}/workspace/write`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-doolittle-origin-conversation": scope.sessionId,
      },
      body: expect.any(String),
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual(write);

    await expect(
      invoke(sender, { ...request, overwrite: true }),
    ).resolves.toEqual({
      status: "saved",
      path: join(project.workspacePath, "main.ts"),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      ...write,
      overwrite: true,
    });

    confirm.mockImplementationOnce(async () => {
      project.workspacePath = replacement;
      return true;
    });
    await expect(invoke(sender, request)).rejects.toThrow(
      "Conversation project root changed",
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
  }
});

it("loads the editor resolver through trusted desktop IPC and preserves its workspace checks", async () => {
  const { runtime, target } = runtimeFixture();
  const workspacePath = target.repoRoot;
  writeFileSync(join(workspacePath, "main.ts"), "export const count = 1;\n");
  const { dispose, handlers, sender } = desktopIpcFixture(runtime);
  try {
    const invoke = handlers.get(desktopIpcChannels.invoke.editorProjectContext);
    if (!invoke) throw new Error("Editor IPC handler is missing.");
    expect(() => invoke({} as IpcMainInvokeEvent, {})).toThrow(
      "untrusted sender",
    );
    await expect(
      invoke(sender, { workspacePath, entryPath: "main.ts" }),
    ).resolves.toMatchObject({
      workspacePath,
      entryPath: join(workspacePath, "main.ts"),
      revision: expect.any(String),
    });
  } finally {
    dispose();
  }
});

it("refuses a stale conversation inventory read without activating a stopped named bot", async () => {
  const { runtime, target } = runtimeFixture();
  const bots = new BotProcessRegistry(
    target,
    target.repoRoot,
    runtime,
    target.repoRoot,
  );
  const named = bots.create({
    name: "Sleeping bot",
    persona: "Help with coding.",
  });
  const activate = vi.spyOn(bots, "activate");
  const { dispose, handlers, sender } = desktopIpcFixture(runtime, bots);
  try {
    const invoke = handlers.get(desktopIpcChannels.invoke.agentRequest);
    if (!invoke) throw new Error("Agent transport IPC handler is missing.");
    await expect(
      invoke(sender, {
        requestId: "inventory",
        botId: named.id,
        path: "/sessions?limit=200",
        method: "GET",
        headers: {},
      }),
    ).rejects.toThrow("conversation inventory is unavailable");
    expect(activate).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("serves owner-verified paged named-bot history without activating a stopped worker", async () => {
  const { runtime, target } = runtimeFixture();
  const bots = new BotProcessRegistry(
    target,
    target.repoRoot,
    runtime,
    target.repoRoot,
  );
  const named = bots.create({
    name: "Archived worker",
    persona: "Own saved history.",
    model: { provider: "offline", model: "offline" },
  });
  const other = bots.create({
    name: "Other worker",
    persona: "Must not read another bot's history.",
    model: { provider: "offline", model: "offline" },
  });
  const scope = bots.bindConversationWorkspace(named.id, "owned-history");
  const dataDir = bots.dataDirectory(named.id);
  mkdirSync(dataDir, { recursive: true });
  const database = new NodeSessionDatabase(join(dataDir, "state.db"));
  migrateSessionDatabase(database);
  const messages = new SessionMessageStore(database, new EventEmitter());
  for (const [index, text] of ["first", "second", "third"].entries()) {
    messages.storeMessage({
      id: `message-${index + 1}`,
      sessionId: scope.sessionId,
      roomId: scope.sessionId,
      entityId: index === 1 ? "assistant" : "user",
      role: index === 1 ? "assistant" : "user",
      text,
      createdAt: new Date(1_700_000_000_000 + index * 1_000).toISOString(),
    });
    if (index === 1) {
      messages.recordRunTerminalBoundary(
        "before-third",
        scope.sessionId,
        "complete",
      );
      bots.bindRun(named.id, scope.sessionId, "before-third");
    }
  }
  bots.bindRun(named.id, scope.sessionId, "missing-boundary");
  const alternate = bots.bindConversationWorkspace(
    named.id,
    "alternate-history",
  );
  bots.bindRun(named.id, alternate.sessionId, "alternate-run");
  database.close();
  const activate = vi.spyOn(bots, "activate");
  const { dispose, handlers, sender } = desktopIpcFixture(runtime, bots);
  try {
    const invoke = handlers.get(desktopIpcChannels.invoke.agentRequest);
    if (!invoke) throw new Error("Agent transport IPC handler is missing.");
    // A stale renderer catalog can still show this retired bot as ready.
    // Every automatic composer poll must stay off the activation path.
    const hold = vi.spyOn(bots, "retainNamedActivity");
    for (const [index, path] of [
      "/execution/approvals?status=pending",
      "/execution/input-requests?status=pending",
      "/commands/catalog",
      "/profiles/users/recall?userId=desktop-user&query=notes",
      "/sessions/usage?sessionId=owned-history",
      "/sessions/summary?sessionId=owned-history",
    ].entries()) {
      await expect(
        invoke(sender, {
          requestId: `stale-composer-${index}`,
          botId: named.id,
          path,
          method: "GET",
          headers: {},
        }),
      ).rejects.toThrow("runtime is not live");
    }
    expect(hold).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    const first = await invoke(sender, {
      requestId: "passive-history-first",
      botId: named.id,
      path: `/sessions/messages?sessionId=${encodeURIComponent(scope.sessionId)}&limit=2&offset=0`,
      method: "GET",
      headers: {},
    });
    expect(first.status).toBe(200);
    const firstPage: SessionMessagesResponse = JSON.parse(first.body);
    expect(firstPage).toMatchObject({
      hasEarlier: true,
      nextOffset: 2,
      totalMessages: 3,
    });
    expect(
      firstPage.messages.map((row) => [row.id, row.text, row.botId]),
    ).toEqual([
      ["message-2", "second", named.id],
      ["message-3", "third", named.id],
    ]);
    const older = await invoke(sender, {
      requestId: "passive-history-older",
      botId: named.id,
      path: `/sessions/messages?sessionId=${encodeURIComponent(scope.sessionId)}&limit=2&offset=2`,
      method: "GET",
      headers: {},
    });
    expect(JSON.parse(older.body)).toMatchObject({
      messages: [{ id: "message-1", text: "first", botId: named.id }],
      hasEarlier: false,
      nextOffset: 3,
      totalMessages: 3,
    });
    const through = (runId: string) =>
      invoke(sender, {
        requestId: "passive-bounded-history",
        botId: named.id,
        path: `/sessions/messages?sessionId=${encodeURIComponent(scope.sessionId)}&throughRunId=${runId}`,
        method: "GET",
        headers: {},
      });
    const bounded = await through("before-third");
    expect(JSON.parse(bounded.body)).toMatchObject({
      messages: [{ text: "first" }, { text: "second" }],
      terminalStatus: "complete",
      throughRunId: "before-third",
    });
    await expect(through("missing-boundary")).resolves.toMatchObject({
      status: 410,
    });
    await expect(through("alternate-run")).rejects.toThrow("this conversation");
    await expect(through("invalid%2Frun")).rejects.toThrow("Unsupported query");
    await expect(
      through("before-third&throughRunId=alternate-run"),
    ).rejects.toThrow("Unsupported query");
    await expect(
      invoke(sender, {
        requestId: "passive-history-denied",
        botId: other.id,
        path: `/sessions/messages?sessionId=${encodeURIComponent(scope.sessionId)}&limit=2`,
        method: "GET",
        headers: {},
      }),
    ).rejects.toThrow("different bot");
    // Profiles saved before the activity index must be readable without
    // starting a runtime or quietly migrating the worker's database.
    const legacy = new NodeSessionDatabase(join(dataDir, "state.db"));
    legacy.exec("DROP TABLE session_message_activity; PRAGMA user_version=0");
    legacy.close();
    const previous = await invoke(sender, {
      requestId: "passive-legacy-history",
      botId: named.id,
      path: `/sessions/messages?sessionId=${encodeURIComponent(scope.sessionId)}&limit=2&offset=0`,
      method: "GET",
      headers: {},
    });
    expect(JSON.parse(previous.body)).toEqual(firstPage);
    const saved = new NodeSessionDatabase(join(dataDir, "state.db"), {
      readOnly: true,
    });
    try {
      expect(saved.query("PRAGMA user_version").get()).toMatchObject({
        user_version: 0,
      });
      expect(
        saved
          .query(
            "SELECT 1 FROM sqlite_schema WHERE name = 'session_message_activity'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      saved.close();
    }
    expect(activate).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("warms a named bot before accepting a chat send while preserving ownership checks", async () => {
  const { runtime, target } = runtimeFixture();
  const { runtime: worker } = runtimeFixture();
  const order: string[] = [];
  const ready = {
    phase: "ready" as const,
    message: "Fixture",
    url: "http://127.0.0.1:3211",
  };
  vi.spyOn(worker, "start").mockImplementation(async () => {
    order.push("activate");
    return ready;
  });
  vi.spyOn(worker, "getState").mockReturnValue(ready);
  const bots = new BotProcessRegistry(
    target,
    target.repoRoot,
    runtime,
    target.repoRoot,
    { createBackend: () => worker },
  );
  const named = bots.create({
    name: "Intent worker",
    persona: "Start only for a send.",
    model: { provider: "offline", model: "offline" },
  });
  const other = bots.create({
    name: "Foreign worker",
    persona: "Cannot use another bot's chat.",
    model: { provider: "offline", model: "offline" },
  });
  const scope = bots.bindConversationWorkspace(named.id, "intent-chat");
  const backendFor = vi.spyOn(bots, "backendFor");
  const fetchRuntime = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    order.push(url.includes("/events?") ? "events" : "submit");
    expect(backendFor).toHaveBeenCalledWith(named.id);
    if (url.endsWith("/chat/runs")) {
      return Response.json({ run_id: "intent-run", bot_id: named.id });
    }
    return new Response('event: response.completed\ndata: {"event_id":1}\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  const { dispose, handlers, sender, sent } = desktopIpcFixture(runtime, bots, {
    sensitiveActionDependencies: {
      confirm: async () => true,
      fetch: fetchRuntime,
    },
  });
  try {
    const invoke = handlers.get(desktopIpcChannels.invoke.chatStart);
    if (!invoke) throw new Error("Chat start IPC handler is missing.");
    await invoke(sender, {
      requestId: "intent-run",
      botId: named.id,
      roomId: scope.sessionId,
      message: "hello",
      workspacePath: scope.workspacePath,
      projectId: scope.projectId,
    });
    expect(order.slice(0, 2)).toEqual(["activate", "submit"]);
    expect(
      sent.some(
        ({ payload }) =>
          typeof payload === "object" &&
          payload !== null &&
          (payload as { event?: unknown }).event === "response.completed",
      ),
    ).toBe(true);
    await expect(
      invoke(sender, {
        requestId: "foreign-run",
        botId: other.id,
        roomId: scope.sessionId,
        message: "hello",
        workspacePath: scope.workspacePath,
      }),
    ).rejects.toThrow();
    expect(worker.start).toHaveBeenCalledOnce();
  } finally {
    dispose();
    await bots.stopAll();
  }
});

it("cancels a pending cold chat before submit without letting another worker cancel it", async () => {
  const { runtime, target } = runtimeFixture();
  const { runtime: worker } = runtimeFixture();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const state = {
    phase: "ready" as const,
    message: "Ready",
    url: "http://127.0.0.1:3211",
  };
  vi.spyOn(worker, "getState").mockReturnValue(state);
  const start = vi.spyOn(worker, "start").mockImplementation(async () => {
    await ready;
    return state;
  });
  const bots = new BotProcessRegistry(
    target,
    target.repoRoot,
    runtime,
    target.repoRoot,
    {
      createBackend: () => worker,
    },
  );
  const bot = bots.create({
    name: "Delayed",
    persona: "Wait for startup.",
    model: { provider: "offline", model: "offline" },
  });
  const scope = bots.bindConversationWorkspace(bot.id, "pending-chat");
  const submit = vi.fn<typeof fetch>();
  const { dispose, handlers, sender, sent } = desktopIpcFixture(runtime, bots, {
    sensitiveActionDependencies: { confirm: async () => true, fetch: submit },
  });
  try {
    const invoke = handlers.get(desktopIpcChannels.invoke.chatStart);
    const cancel = handlers.get(desktopIpcChannels.invoke.chatCancel);
    if (!invoke || !cancel) throw new Error("Chat handlers are missing.");
    const pending = invoke(sender, {
      requestId: "pending-run",
      botId: bot.id,
      roomId: scope.sessionId,
      message: "hello",
      workspacePath: scope.workspacePath,
    });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    await expect(cancel(sender, "pending-run", "default")).rejects.toThrow(
      "different bot",
    );
    await cancel(sender, "pending-run", bot.id);
    await pending;
    expect(sent).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          event: "cancelled",
          requestId: "pending-run",
        }),
      }),
    );
    started();
    await bots.activate(bot.id);
    expect(submit).not.toHaveBeenCalled();
    expect(bots.conversations.getRun("pending-run")).toBeNull();
  } finally {
    started();
    dispose();
    await bots.stopAll();
  }
});

it("cancels a pending search before the bot runtime opens its transport", async () => {
  const { runtime, target } = runtimeFixture();
  const bots = new BotProcessRegistry(
    target,
    target.repoRoot,
    runtime,
    target.repoRoot,
  );
  let finishStart = (_runtime: BackendManager) => {};
  const starting = new Promise<BackendManager>((resolve) => {
    finishStart = resolve;
  });
  const backendFor = vi.spyOn(bots, "backendFor").mockReturnValue(starting);
  const { dispose, handlers, sender } = desktopIpcFixture(runtime, bots);
  try {
    const request = handlers.get(desktopIpcChannels.invoke.agentRequest);
    const cancel = handlers.get(desktopIpcChannels.invoke.agentRequestCancel);
    if (!request || !cancel)
      throw new Error("Agent transport IPC handlers are missing.");

    const pending = request(sender, {
      requestId: "superseded-search",
      path: "/workspace/search?query=old",
      method: "GET",
      headers: {},
    });
    const cancelled = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.waitFor(() => expect(backendFor).toHaveBeenCalledOnce());
    expect(() => cancel(sender, "superseded-search", "other")).toThrow(
      "different bot",
    );
    cancel(sender, "superseded-search");
    await cancelled;
  } finally {
    finishStart(runtime);
    dispose();
  }
});

it("publishes private client JSON and cleans up an unsuccessful replacement", () => {
  const directory = createDirectory();
  const path = join(directory, "settings", "state.json");
  writeJsonAtomicSync(
    path,
    { saved: true },
    { indent: 0, trailingNewline: true },
  );
  expect(readFileSync(path, "utf8")).toBe('{"saved":true}\n');
  if (process.platform !== "win32") {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(directory, "settings")).mode & 0o777).toBe(0o700);
  }
  const occupied = join(directory, "settings", "occupied");
  mkdirSync(occupied);
  expect(() => writeJsonAtomicSync(occupied, { invalid: true })).toThrow();
  expect(readdirSync(join(directory, "settings")).sort()).toEqual([
    "occupied",
    "state.json",
  ]);
});

it("persists a bounded character sheet and accepts it through named runtime validation", () => {
  const directory = createDirectory();
  const backend = {
    getState: () => ({ phase: "stopped" }),
  } as ConstructorParameters<typeof BotCatalog>[1];
  const catalog = new BotCatalog(directory, backend, directory);
  const created = catalog.create({
    name: "Fixture",
    character: {
      system: " Help with coding. ",
      bio: "Guide",
      style: { chat: ["Plain language"] },
      messageExamples: [
        { examples: [{ name: "Fixture", content: { text: "Hi" } }] },
      ],
    },
  });
  const saved = new BotCatalog(directory, backend, directory).get(created.id);
  expect(saved?.character?.system).toBe("Help with coding.");
  expect(() =>
    catalog.update(created.id, {
      character: { system: "Try this", plugins: ["untrusted"] } as never,
    }),
  ).toThrow("unsupported fields");
  expect(catalog.get(created.id)?.character).toEqual(saved?.character);
  expect(
    readWorkerBotProfile({
      DOOLITTLE_BOT_RUNTIME: "worker",
      DOOLITTLE_BOT_PROFILE: JSON.stringify(saved),
    })?.character,
  ).toEqual(saved?.character);
});

it("preserves a failed lead database once even if startup fails after listening", async () => {
  expect(
    isRecoverablePgliteStartupFailure(
      "PGlite initialization failed: lock already held",
    ),
  ).toBe(false);
  expect(
    isRecoverablePgliteStartupFailure("PGlite initialization failed"),
  ).toBe(true);
  const { runtime, target, probe } = runtimeFixture(
    true,
    undefined,
    undefined,
    true,
  );
  const data = join(target.repoRoot, "pglite");
  mkdirSync(data);
  writeFileSync(join(data, "user-data"), "keep");
  target.args[1] = target.args[1].replace(
    'process.env.DOOLITTLE_TEST_ACK, "ready");',
    'process.env.DOOLITTLE_TEST_ACK, "ready"); process.exit(' +
      DESKTOP_DATABASE_START_FAILED +
      ");",
  );
  try {
    await runtime.start();
    await vi.waitFor(() => expect(runtime.getState().phase).toBe("degraded"), {
      timeout: 5000,
    });
    expect(probe).toHaveBeenCalledTimes(4);
    const backups = readdirSync(target.repoRoot).filter((entry) =>
      entry.startsWith("pglite.failed-"),
    );
    expect(backups).toHaveLength(1);
    expect(
      readFileSync(join(target.repoRoot, backups[0], "user-data"), "utf8"),
    ).toBe("keep");
  } finally {
    await runtime.stop();
  }
});

it("runs only the vault helper in Electron's Node mode without leaking it to user commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "doolittle-keychain-"));
  try {
    const binding = join(dir, "binding.cjs");
    writeFileSync(
      binding,
      `
      exports.Entry = class {
        getPassword() {
          if (process.env.ELECTRON_RUN_AS_NODE !== "1") throw Error("helper launched in app mode");
          return Buffer.alloc(32, 17).toString("base64");
        }
      };
    `,
    );
    // A fresh process exercises Node's real module loader and the SDK's
    // private worker pipe without touching the machine's login keychain.
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { spawnSync } from "node:child_process";
      import { prepareDesktopKeychain } from "./packages/agent/src/runtime/application/eliza-services.ts";
      delete process.env.ELECTRON_RUN_AS_NODE;
      await prepareDesktopKeychain();
      const { readKeychainKeySync } = await import("@elizaos/auth/vault/keychain-process");
      const key = readKeychainKeySync("fixture", "test", {binding:process.argv[1]});
      if (!key.equals(Buffer.alloc(32, 17))) process.exit(1);
      const app = spawnSync(process.execPath, ["-e", "if (process.env.ELECTRON_RUN_AS_NODE) process.exit(1)"]);
      if (app.status !== 0 || process.env.ELECTRON_RUN_AS_NODE) process.exit(2);
    `,
        binding,
      ],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(child.status, child.stderr).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
