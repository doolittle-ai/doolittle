import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
  BackendManager,
  BackendManagerOptions,
} from "../../apps/desktop/src/main/backend";
import { handleBotApiRequest } from "../../apps/desktop/src/main/bot-api";
import {
  BotActivationCancelledError,
  BotProcessRegistry,
  type BotProcessRegistryOptions,
} from "../../apps/desktop/src/main/bot-process-registry";

import { DesktopExecutionAdmission } from "../../apps/desktop/src/main/execution-admission";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of directories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

function fixture(options: BotProcessRegistryOptions = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "doolittle-bot-connections-"));
  directories.push(dir);
  const backend = {
    getState: () => ({ phase: "ready", url: "http://127.0.0.1:9" }),
    getWorkspaceDirectory: () => dir,
    start: async () => ({ phase: "ready" }),
    stop: vi.fn(async () => undefined),
  } as unknown as BackendManager;
  let workerOptions: BackendManagerOptions | undefined;
  const createBackend = vi.fn(
    (_target, _data, _workspace, _fetch, next: BackendManagerOptions) => {
      workerOptions = next;
      return backend;
    },
  );
  const registry = new BotProcessRegistry(
    {
      executable: "nub",
      args: [],
      repoRoot: dir,
      environment: {
        ELECTRON_RUN_AS_NODE: "1",
        OPENAI_API_KEY: "unscoped-launch-key",
      },
    },
    dir,
    backend,
    dir,
    { ...options, createBackend },
  );
  return {
    dir,
    registry,
    backend,
    createBackend,
    workerOptions: () => workerOptions,
  };
}

function prepareBrokerWork(registry: BotProcessRegistry, targetBotId: string) {
  const lead = registry.get("default");
  const target = registry.get(targetBotId);
  const now = new Date().toISOString();
  const approvalId = randomUUID();
  const jobId = randomUUID();
  const fireId = randomUUID();
  const automationRunId = `automation:${fireId}`;
  registry.automations.ledger.approve({
    id: approvalId,
    jobId,
    targetBotId,
    definitionDigest: "a".repeat(64),
    permissions: target.permissions,
    targetRevision: target.updatedAt,
    createdAt: now,
  });
  registry.automations.ledger.prepare({
    fireId,
    jobId,
    approvalId,
    targetBotId,
    fireKeyDigest: "b".repeat(64),
    sessionId: `automation:${jobId}:${fireId}`,
    runId: automationRunId,
    status: "accepted",
    createdAt: now,
    updatedAt: now,
  });
  const dispatchId = randomUUID();
  const consultationRunId = `consultation:${dispatchId}`;
  const rootRunId = randomUUID();
  registry.consultations.ledger.prepare({
    dispatchId,
    rootRunId,
    depth: 1,
    ancestry: [lead.id],
    origin: {
      botId: lead.id,
      agentId: lead.agentId,
      sessionId: "lead-chat",
      runId: rootRunId,
    },
    targetBotId,
    targetSessionId: `consult:${dispatchId}`,
    targetRunId: consultationRunId,
    permissions: target.permissions,
    deadline: new Date(Date.now() + 30_000).toISOString(),
    status: "accepted",
    createdAt: now,
    updatedAt: now,
  });
  return { fireId, dispatchId, automationRunId, consultationRunId };
}

it("leaves a stopped worker stopped while reading and cancelling saved work", async () => {
  const runtimeFetch = vi.fn<typeof fetch>();
  const { registry, createBackend } = fixture({ runtimeFetch });
  const bot = registry.create({
    name: "Stopped worker",
    persona: "Own the saved work.",
    model: { provider: "offline", model: "offline" },
  });
  const { fireId, dispatchId } = prepareBrokerWork(registry, bot.id);

  await expect(registry.automations.wait("default", fireId)).rejects.toThrow(
    "worker is unavailable",
  );
  await expect(
    registry.consultations.wait("default", dispatchId),
  ).rejects.toThrow("selected bot is stopped");
  await registry.stop(bot.id);

  expect(registry.automations.ledger.get(fireId)?.status).toBe("cancelled");
  expect(registry.consultations.ledger.get(dispatchId)?.status).toBe(
    "cancelled",
  );
  expect(createBackend).not.toHaveBeenCalled();
  expect(runtimeFetch).not.toHaveBeenCalled();
});

it("serves the full bot catalog even when a ready worker's status read fails", async () => {
  const runtimeFetch = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ runs: [] }))
    .mockRejectedValueOnce(new Error("Worker receipt lookup failed"));
  const { registry, createBackend } = fixture({ runtimeFetch });
  const ready = registry.create({
    name: "Ready worker",
    persona: "Own its current chat.",
    model: { provider: "offline", model: "offline" },
  });
  const stopped = registry.create({
    name: "Stopped worker",
    persona: "Own its saved chat.",
    model: { provider: "offline", model: "offline" },
  });
  await registry.activate(ready.id);
  registry.beginRun("default", "old-lead-run");
  registry.beginRun(ready.id, "known-worker-run");

  const response = await handleBotApiRequest(registry, {
    requestId: "catalog",
    method: "GET",
    path: "/bots",
    headers: {},
  });
  expect(response?.status).toBe(200);
  expect(JSON.parse(response?.body ?? "{}").bots).toMatchObject([
    { isDefault: true, activeRunCount: 0, state: "ready" },
    { id: ready.id, activeRunCount: 1, state: "busy" },
    { id: stopped.id, activeRunCount: 0, state: "stopped" },
  ]);
  expect(runtimeFetch).toHaveBeenCalledTimes(2);
  expect(createBackend).toHaveBeenCalledOnce();
});

it("cancels both live broker runs before releasing the worker", async () => {
  let finishCancellation!: () => void;
  const cancellation = new Promise<void>((resolve) => {
    finishCancellation = resolve;
  });
  const runtimeFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
    await cancellation;
    return Response.json({ cancelled: true });
  });
  const { registry, backend } = fixture({ runtimeFetch });
  const bot = registry.create({
    name: "Live worker",
    persona: "Finish assigned work.",
    model: { provider: "offline", model: "offline" },
  });
  await registry.activate(bot.id);
  const { fireId, dispatchId, automationRunId, consultationRunId } =
    prepareBrokerWork(registry, bot.id);

  const stopping = registry.stop(bot.id);
  try {
    await vi.waitFor(() => expect(runtimeFetch).toHaveBeenCalledTimes(2));
    expect(backend.stop).not.toHaveBeenCalled();
    expect(registry.automations.ledger.get(fireId)?.status).toBe("cancelled");
    expect(registry.consultations.ledger.get(dispatchId)?.status).toBe(
      "cancelled",
    );
    for (const runId of [automationRunId, consultationRunId]) {
      expect(runtimeFetch).toHaveBeenCalledWith(
        `http://127.0.0.1:9/chat/runs/${encodeURIComponent(runId)}/cancel`,
        expect.objectContaining({ method: "POST" }),
      );
    }
  } finally {
    finishCancellation();
    await stopping;
  }
  expect(backend.stop).toHaveBeenCalledOnce();
});

it.each([
  ["openai", "openai-api", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
  ["anthropic", "anthropic-api", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
])(
  "activates %s with only the selected worker credential",
  async (provider, accountProvider, key, otherKey) => {
    vi.stubEnv("OPENAI_API_KEY", "unscoped-host-openai");
    vi.stubEnv("ANTHROPIC_API_KEY", "unscoped-host-anthropic");
    vi.stubEnv("NODE_OPTIONS", "--inspect");
    const tokenResolver = vi.fn(async () => "selected-connection-token");
    const f = fixture({ tokenResolver });
    const bot = f.registry.create({
      name: "Scoped worker",
      persona: "Use only the approved account.",
      model: { provider, model: "fixture-model" },
      permissions: { connectionIds: [`${accountProvider}:selected`] },
    });

    await f.registry.activate(bot.id);
    expect(tokenResolver).toHaveBeenCalledWith(accountProvider, "selected");
    const environment = f.workerOptions()?.isolatedEnvironment;
    expect(environment?.[key]).toBe("selected-connection-token");
    expect(environment?.[otherKey]).toBeUndefined();
    expect(environment?.NODE_OPTIONS).toBeUndefined();
    expect(environment?.HOME).toBe(resolve(f.dir, "bots", bot.id));
    expect(environment?.ELIZA_STATE_DIR).toBe(environment?.HOME);
    expect(environment?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(environment?.DOOLITTLE_BOT_PROFILE).not.toContain(
      "selected-connection-token",
    );
  },
);

it.each([
  { connectionIds: [] },
  { connectionIds: ["anthropic-api:other"] },
  { connectionIds: ["openai-api:first", "openai-api:second"] },
  { connectionIds: ["invalid-account-reference"] },
])(
  "does not create a worker for an ambiguous or invalid account grant %j",
  async ({ connectionIds }) => {
    const tokenResolver = vi.fn(async () => "unused-token");
    const f = fixture({ tokenResolver });
    const bot = f.registry.create({
      name: "Denied worker",
      persona: "Stay stopped without an approved account.",
      model: { provider: "openai", model: "fixture-model" },
      permissions: { connectionIds },
    });
    await expect(f.registry.activate(bot.id)).rejects.toThrow();
    expect(f.createBackend).not.toHaveBeenCalled();
    expect(tokenResolver).not.toHaveBeenCalled();
  },
);

function codexToken(accountId: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
  ).toString("base64url");
  return `fixture.${payload}.signature`;
}

it("keeps native Codex credentials in the host and refreshes only the selected account", async () => {
  const tokenResolver = vi.fn(async () => codexToken("original"));
  const f = fixture({ tokenResolver });
  const bot = f.registry.create({
    name: "Codex worker",
    persona: "Use the host-owned subscription.",
    model: { provider: "codex", model: "fixture-model" },
    permissions: { connectionIds: ["openai-codex:selected"] },
  });
  await f.registry.activate(bot.id);
  const options = f.workerOptions();
  expect(options?.isolatedEnvironment?.OPENAI_API_KEY).toBeUndefined();
  expect(options?.isolatedEnvironment?.ANTHROPIC_API_KEY).toBeUndefined();
  tokenResolver.mockResolvedValue(codexToken("refreshed"));
  const response = await options?.workerHostHandler?.(
    { operation: "codex.auth", payload: null },
    new AbortController().signal,
  );
  expect(response).toMatchObject({ accountId: "refreshed" });
  expect(tokenResolver.mock.calls).toEqual([
    ["openai-codex", "selected"],
    ["openai-codex", "selected"],
  ]);
});

it("rechecks Claude subscription availability before each host invocation", async () => {
  let available = true;
  const invokeClaudeCli = vi.fn();
  const tokenResolver = vi.fn();
  const f = fixture({
    invokeClaudeCli,
    tokenResolver,
    subscriptionStatus: () => [
      {
        provider: "anthropic-subscription",
        accountId: "selected",
        label: "Fixture account",
        configured: true,
        valid: true,
        expiresAt: null,
        source: "claude-code-cli",
        available,
      },
    ],
  });
  const bot = f.registry.create({
    name: "Claude worker",
    persona: "Use the approved CLI account.",
    model: { provider: "claude-code", model: "fixture-model" },
    permissions: { connectionIds: ["anthropic-subscription:selected"] },
  });
  await f.registry.activate(bot.id);
  available = false;
  await expect(
    f
      .workerOptions()
      ?.workerHostHandler?.(
        { operation: "claude.invoke", payload: {} },
        new AbortController().signal,
      ),
  ).rejects.toThrow(/selected Claude Code CLI account is unavailable/);
  expect(invokeClaudeCli).not.toHaveBeenCalled();
  expect(tokenResolver).not.toHaveBeenCalled();
});

it("does not publish a worker when its credential resolves after Stop", async () => {
  let resolveToken: (token: string) => void = () => undefined;
  const token = new Promise<string>((resolvePromise) => {
    resolveToken = resolvePromise;
  });
  const f = fixture({ tokenResolver: () => token });
  const bot = f.registry.create({
    name: "Delayed worker",
    persona: "Respect cancellation while resolving credentials.",
    model: { provider: "openai", model: "fixture-model" },
    permissions: { connectionIds: ["openai-api:selected"] },
  });
  const starting = f.registry.activate(bot.id);
  expect(f.registry.hasPendingWorkerActivity()).toBe(true);
  await f.registry.stop(bot.id);
  resolveToken("late-token");
  await expect(starting).rejects.toBeInstanceOf(BotActivationCancelledError);
  expect(f.registry.hasPendingWorkerActivity()).toBe(false);
  expect(f.createBackend).not.toHaveBeenCalled();
});

it("retires a quiescent named worker and restarts it once on later intent", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture({
      runtimeFetch: async () => Response.json({ idle: true }),
    });
    const bot = f.registry.create({
      name: "Idle worker",
      persona: "Sleep when no work remains.",
      model: { provider: "offline", model: "offline" },
    });
    await f.registry.activate(bot.id);
    expect(f.createBackend).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(119_999);
    expect(f.backend.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(f.backend.stop).toHaveBeenCalledOnce());
    expect(f.registry.summary(bot.id).state).toBe("stopped");

    await f.registry.activate(bot.id);
    expect(f.createBackend).toHaveBeenCalledTimes(2);
    expect(f.backend.stop).toHaveBeenCalledOnce();
    await f.registry.stopAll();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("retires only idle workers at the hide deadline and leaves broker work intact", async () => {
  const poll = vi.fn<typeof fetch>(async () => Response.json({ idle: true }));
  const { registry, backend } = fixture({
    runtimeFetch: poll,
    maxWarmNamedBots: 3,
  });
  const create = (name: string) =>
    registry.create({
      name,
      persona: "Work locally.",
      model: { provider: "offline", model: "offline" },
    });
  const chat = create("Chat");
  const jobs = create("Jobs");
  const quiet = create("Quiet");
  for (const worker of [chat, jobs, quiet]) await registry.activate(worker.id);
  registry.beginRun(chat.id, "live-turn");
  const { fireId, dispatchId } = prepareBrokerWork(registry, jobs.id);
  const cancel = vi.spyOn(registry.automations, "cancelForBot");
  await registry.retireIdleWorkers(() => true);
  expect(poll).toHaveBeenCalledOnce();
  expect(backend.stop).toHaveBeenCalledExactlyOnceWith("idle");
  expect(registry.readyBackendFor(quiet.id)).toBeNull();
  expect(registry.readyBackendFor(chat.id)).toBe(backend);
  expect(registry.readyBackendFor(jobs.id)).toBe(backend);
  expect(cancel).not.toHaveBeenCalled();
  expect(registry.automations.ledger.get(fireId)?.status).toBe("accepted");
  expect(registry.consultations.ledger.get(dispatchId)?.status).toBe(
    "accepted",
  );
  registry.endRun(chat.id, "live-turn");
  await registry.retireIdleWorkers(() => true);
  expect(registry.readyBackendFor(chat.id)).toBeNull();
  await registry.stopAll();
});

it("discards a hidden idle reply after show or a new turn, then serializes wake with exit", async () => {
  const { registry, backend, createBackend } = fixture({
    runtimeFetch: async () => Response.json({ idle: true }),
  });
  const bot = registry.create({
    name: "Returning",
    persona: "Wait.",
    model: { provider: "offline", model: "offline" },
  });
  await registry.activate(bot.id);
  let hidden = true;
  const sweep = registry.retireIdleWorkers(() => hidden);
  hidden = false;
  await sweep;
  expect(backend.stop).not.toHaveBeenCalled();
  const raced = registry.retireIdleWorkers(() => true);
  const release = registry.retainNamedActivity(bot.id);
  await raced;
  expect(backend.stop).not.toHaveBeenCalled();
  release();
  let finish!: () => void;
  const exiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(backend.stop).mockReturnValueOnce(exiting);
  const retiring = registry.retireIdleWorkers(() => true);
  await vi.waitFor(() => expect(backend.stop).toHaveBeenCalledOnce());
  const wake = registry.activate(bot.id);
  expect(registry.hasPendingWorkerActivity()).toBe(true);
  expect(createBackend).toHaveBeenCalledOnce();
  finish();
  await Promise.all([retiring, wake]);
  expect(createBackend).toHaveBeenCalledTimes(2);
  expect(registry.hasPendingWorkerActivity()).toBe(false);
  expect(registry.readyBackendFor(bot.id)).toBe(backend);
  await registry.stopAll();
});

it("keeps the ordinary idle deadline when the window returns during a hide probe", async () => {
  vi.useFakeTimers();
  try {
    const { registry, backend } = fixture({
      idleTimeoutMs: 100,
      runtimeFetch: async () => Response.json({ idle: true }),
    });
    const bot = registry.create({
      name: "Warm",
      persona: "Wait.",
      model: { provider: "offline", model: "offline" },
    });
    await registry.activate(bot.id);
    await vi.advanceTimersByTimeAsync(90);
    let hidden = true;
    const sweep = registry.retireIdleWorkers(() => hidden);
    hidden = false;
    await sweep;
    expect(backend.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(backend.stop).toHaveBeenCalledOnce());
  } finally {
    vi.useRealTimers();
  }
});

it("does not retire a worker with an active run", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture({
      idleTimeoutMs: 50,
      runtimeFetch: async () => Response.json({ idle: true }),
    });
    const bot = f.registry.create({
      name: "Busy worker",
      persona: "Stay warm while work is in flight.",
      model: { provider: "offline", model: "offline" },
    });
    await f.registry.activate(bot.id);

    f.registry.beginRun(bot.id, "active-run");
    await vi.advanceTimersByTimeAsync(200);
    expect(f.backend.stop).not.toHaveBeenCalled();
    f.registry.endRun(bot.id, "active-run");
    await vi.advanceTimersByTimeAsync(50);
    await vi.waitFor(() => expect(f.backend.stop).toHaveBeenCalledOnce());
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a worker warm until every concurrent host RPC releases", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture({
      idleTimeoutMs: 50,
      runtimeFetch: async () => Response.json({ idle: true }),
    });
    const bot = f.registry.create({
      name: "RPC worker",
      persona: "Stay warm while host work is in flight.",
      model: { provider: "offline", model: "offline" },
    });
    const project = {
      id: "project-1",
      name: "Project",
      workspacePath: realpathSync(f.dir),
    };
    await f.registry.activate(bot.id);
    f.registry.bindConversationWorkspace(bot.id, "rpc-chat", project);
    let finishFirst!: (value: typeof project) => void;
    let finishSecond!: (value: typeof project) => void;
    const firstProject = new Promise<typeof project>((resolve) => {
      finishFirst = resolve;
    });
    const secondProject = new Promise<typeof project>((resolve) => {
      finishSecond = resolve;
    });
    vi.spyOn(f.registry, "readLeadProject")
      .mockImplementationOnce(async () => firstProject)
      .mockImplementationOnce(async () => secondProject);
    const handler = f.workerOptions()?.workerHostHandler;
    if (!handler) throw new Error("Worker host handler is missing.");
    const signal = new AbortController().signal;
    const first = handler(
      { operation: "workspace.resolve", payload: { sessionId: "rpc-chat" } },
      signal,
    );
    const second = handler(
      { operation: "workspace.resolve", payload: { sessionId: "rpc-chat" } },
      signal,
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(f.backend.stop).not.toHaveBeenCalled();
    finishFirst(project);
    await first;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.backend.stop).not.toHaveBeenCalled();
    finishSecond(project);
    await second;
    await vi.advanceTimersByTimeAsync(49);
    expect(f.backend.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(f.backend.stop).toHaveBeenCalledOnce());
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a named worker while admission is pending or granted and retries after release", async () => {
  vi.useFakeTimers();
  try {
    const admission = new DesktopExecutionAdmission({ maxConcurrent: 1 });
    const poll = vi.fn<typeof fetch>(async () => Response.json({ idle: true }));
    const { registry, backend } = fixture({
      idleTimeoutMs: 50,
      admission,
      runtimeFetch: poll,
    });
    const bot = registry.create({
      name: "Admission",
      persona: "Wait for dispatch.",
      model: { provider: "offline", model: "offline" },
    });
    await registry.activate(bot.id);
    const lead = admission.claim({
      botId: "default",
      sessionId: "lead",
      runId: "lead",
      kind: "foreground",
    });
    if (!lead.accepted) throw new Error("Lead admission failed.");
    const queued = admission.acquire({
      botId: bot.id,
      sessionId: "session",
      runId: "work",
      kind: "foreground",
    });
    await vi.advanceTimersByTimeAsync(75);
    expect(backend.stop).not.toHaveBeenCalled();
    admission.release({
      botId: "default",
      runId: "lead",
      leaseId: lead.leaseId,
    });
    const active = await queued;
    if (!active.accepted) throw new Error("Named admission failed.");
    await vi.advanceTimersByTimeAsync(75);
    expect(backend.stop).not.toHaveBeenCalled();
    expect(poll).not.toHaveBeenCalled();
    admission.release({
      botId: bot.id,
      runId: "work",
      leaseId: active.leaseId,
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(backend.stop).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("invalidates stale idle checks on fresh activity, rejects uncertain checks and cleans up on stop", async () => {
  vi.useFakeTimers();
  try {
    let finish!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const poll = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce(Response.json({ idle: false }))
      .mockRejectedValueOnce(new Error("poll unavailable"))
      .mockResolvedValueOnce(Response.json({ idle: true }));
    const { registry, backend } = fixture({
      idleTimeoutMs: 50,
      runtimeFetch: poll,
    });
    const bot = registry.create({
      name: "Polling",
      persona: "Recover safely.",
      model: { provider: "offline", model: "offline" },
    });
    await registry.activate(bot.id);
    await vi.advanceTimersByTimeAsync(50);
    expect(poll).toHaveBeenCalledOnce();
    expect(poll.mock.calls[0][0]).toBe(
      "http://127.0.0.1:9/runtime/status?view=idle",
    );
    const release = registry.retainNamedActivity(bot.id);
    expect(poll.mock.calls[0][1]?.signal?.aborted).toBe(true);
    finish(Response.json({ idle: true }));
    await vi.advanceTimersByTimeAsync(100);
    expect(backend.stop).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(125);
    expect(backend.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    expect(backend.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("evicts the oldest idle worker at the warm limit and ignores a previous generation's release", async () => {
  vi.useFakeTimers();
  try {
    const { registry, backend } = fixture({
      idleTimeoutMs: 50,
      runtimeFetch: async () => Response.json({ idle: true }),
    });
    const create = (name: string) =>
      registry.create({
        name,
        persona: "Hold.",
        model: { provider: "offline", model: "offline" },
      });
    const a = create("A");
    const b = create("B");
    await registry.activate(a.id);
    await vi.advanceTimersByTimeAsync(10);
    await registry.activate(b.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.readyBackendFor(a.id)).toBeNull();
    expect(registry.readyBackendFor(b.id)).toBe(backend);
    const stale = registry.retainNamedActivity(b.id);
    const stopping = registry.stop(b.id);
    expect(registry.readyBackendFor(b.id)).toBeNull();
    const release = registry.retainNamedActivity(b.id);
    const next = registry.backendFor(b.id);
    await stopping;
    await expect(next).resolves.toBe(backend);
    stale();
    await vi.advanceTimersByTimeAsync(100);
    expect(registry.readyBackendFor(b.id)).toBe(backend);
    release();
    await registry.stopAll();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("does not evict an activating worker while every older worker is busy", async () => {
  vi.useFakeTimers();
  try {
    const { registry, backend } = fixture({
      idleTimeoutMs: 50,
      runtimeFetch: async () => Response.json({ idle: true }),
    });
    const create = (name: string) =>
      registry.create({
        name,
        persona: "Hold.",
        model: { provider: "offline", model: "offline" },
      });
    const a = create("A");
    const b = create("B");
    await registry.activate(a.id);
    const release = registry.retainNamedActivity(a.id);
    await registry.activate(b.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.readyBackendFor(a.id)).toBe(backend);
    expect(registry.readyBackendFor(b.id)).toBe(backend);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.readyBackendFor(b.id)).toBeNull();
    await registry.stopAll();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
