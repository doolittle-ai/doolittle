import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { ApplicationSession } from "../../packages/agent/src/runtime/application";
import type { AppContext } from "../../packages/agent/src/runtime/bootstrap";
import { createApiServer } from "../../packages/agent/src/server";
import {
  desktopProfile,
  resolveDesktopProfileBootMode,
} from "../../packages/agent/src/server/desktop-profile";
import { StartupStateService } from "../../packages/agent/src/services/startup-state-service";
import { createDeferred } from "../support/deferred";

afterEach(() => vi.unstubAllEnvs());

function profileFixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "doolittle-profile-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  vi.stubEnv("PGLITE_DATA_DIR", undefined);
  vi.stubEnv("POSTGRES_URL", undefined);
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("DOOLITTLE_DESKTOP_RUNTIME", "1");
  vi.stubEnv("DOOLITTLE_BOT_RUNTIME", "lead");
  vi.stubEnv("DOOLITTLE_DESKTOP_CONTROL_TOKEN", "fixture-capability");
  vi.stubEnv("ELIZA_REQUIRE_LOCAL_AUTH", "1");
  vi.stubEnv("ELIZA_API_TOKEN", "fixture-token");
  const config = { port: 0, host: "127.0.0.1", dataDir, agentName: "Fixture" };
  const services = {
    startupState: new StartupStateService(),
    runController: { cancelAllActiveRuns: vi.fn(async () => 0) },
    acp: { cancelAllProtocolSessions: vi.fn(() => 0) },
    terminal: { disposeInteractiveSessions: vi.fn() },
    logger: { error: vi.fn(), captureError: vi.fn() },
    sessions: { listProjects: () => [], listSessions: () => [] },
    settings: {
      get: () => ({ model: { model: "offline", provider: "offline" } }),
    },
    gatewayConfig: {
      platforms: { api: { enabled: true }, discord: { enabled: false } },
    },
  };
  const gate = createDeferred<AppContext>();
  const session = {
    config,
    services,
    phase: "idle",
    shutdownSignal: new AbortController().signal,
    ensureRuntime: vi.fn(() => {
      session.phase = "activating";
      return gate.promise;
    }),
  };
  return {
    config,
    services,
    gate,
    session,
    owner: session as unknown as ApplicationSession,
  };
}

it("keeps existing scheduled work, remote stores and configured connectors on normal startup", () => {
  const { config, services, owner } = profileFixture();
  expect(resolveDesktopProfileBootMode(owner)).toBe("deferred");
  services.gatewayConfig.platforms.discord.enabled = true;
  expect(resolveDesktopProfileBootMode(owner)).toBeNull();
  services.gatewayConfig.platforms.discord.enabled = false;
  vi.stubEnv("POSTGRES_URL", "fixture");
  expect(resolveDesktopProfileBootMode(owner)).toBeNull();
  vi.stubEnv("POSTGRES_URL", undefined);
  mkdirSync(join(config.dataDir, "pglite"));
  expect(resolveDesktopProfileBootMode(owner)).toBe("eager");
  mkdirSync(join(config.dataDir, "pglite.repair-in-progress"));
  expect(() => resolveDesktopProfileBootMode(owner)).toThrow(/maintenance/);
});

it("authorizes passive reads, reports cold status and shares one activation without blocking health", async () => {
  const { gate, owner, session } = profileFixture();
  const profile = desktopProfile(owner);
  const listener = await createApiServer(profile);
  const get = (path: string, token = "fixture-token") =>
    fetch(listener.address.url + path, {
      headers: { authorization: `Bearer ${token}` },
    });
  const startIngress = vi.fn();
  const hydrate = vi.fn(async () => {});
  try {
    expect((await get("/sessions", "denied")).status).toBe(401);
    expect((await get("/runtime/status", "denied")).status).toBe(401);
    expect(await (await get("/projects")).json()).toEqual({ projects: [] });
    expect(
      await (await get("/runtime/status?view=workspace")).json(),
    ).toMatchObject({
      startup: {
        hotPathReady: false,
        phases: { runtime: { status: "deferred" } },
      },
    });
    expect(session.ensureRuntime).not.toHaveBeenCalled();
    const one = profile.activate();
    const two = profile.activate();
    expect(one).toBe(two);
    expect(await (await get("/health")).json()).toMatchObject({
      runtime: "activating",
    });
    expect(session.ensureRuntime).toHaveBeenCalledTimes(1);
    gate.resolve({
      gateway: { startIngress },
      ensureDeferredHydration: hydrate,
    } as unknown as AppContext);
    await Promise.all([one, two]);
    expect(startIngress).toHaveBeenCalledOnce();
    expect(hydrate).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(hydrate).toHaveBeenCalledOnce();
  } finally {
    await listener.close();
  }
});

it("keeps history readable on activation failure and retries on the next action", async () => {
  const { session, owner } = profileFixture();
  const profile = desktopProfile(owner);
  session.ensureRuntime.mockRejectedValueOnce(new Error("start failed"));
  await expect(profile.activate()).rejects.toThrow("start failed");
  session.phase = "failed";
  const listener = await createApiServer(profile);
  try {
    const headers = { authorization: "Bearer fixture-token" };
    expect(
      (await fetch(`${listener.address.url}/health`, { headers })).status,
    ).toBe(503);
    expect(
      (await fetch(`${listener.address.url}/sessions`, { headers })).status,
    ).toBe(200);
    session.ensureRuntime.mockRejectedValueOnce(new Error("retry"));
    await expect(profile.activate()).rejects.toThrow("retry");
    expect(session.ensureRuntime).toHaveBeenCalledTimes(2);
  } finally {
    await listener.close();
  }
});

it("closes without waiting for a pending first activation", async () => {
  const { session, gate, owner } = profileFixture();
  const listener = await createApiServer(desktopProfile(owner));
  const pending = fetch(`${listener.address.url}/chat/runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer fixture-token",
      "content-type": "application/json",
    },
    body: "{}",
  }).catch((error: unknown) => error);
  await vi.waitFor(() => expect(session.ensureRuntime).toHaveBeenCalledOnce());
  const closing = listener.close().then(() => "closed" as const);
  const outcome = await Promise.race([
    closing,
    new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), 500),
    ),
  ]);
  expect(outcome).toBe("closed");
  await closing;
  expect(await pending).toBeInstanceOf(Error);
  gate.reject(new Error("disposed"));
});

it("does not launch a queued first turn after an authenticated stop", async () => {
  const { session, gate, owner } = profileFixture();
  const listener = await createApiServer(desktopProfile(owner));
  const post = (path: string, token?: string) =>
    fetch(new URL(path, listener.address.url), {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-token",
        "content-type": "application/json",
        ...(token ? { "x-doolittle-desktop-control-token": token } : {}),
      },
      body: "{}",
    });
  try {
    const coldTurn = post("/chat/runs");
    await vi.waitFor(() =>
      expect(session.ensureRuntime).toHaveBeenCalledOnce(),
    );
    expect((await post("/runtime/executions/stop-all", "invalid")).status).toBe(
      403,
    );
    const stop = await post(
      "/runtime/executions/stop-all",
      "fixture-capability",
    );
    expect(await stop.json()).toMatchObject({ stopped: true });
    gate.resolve({
      gateway: { startIngress: vi.fn() },
      ensureDeferredHydration: async () => {},
    } as unknown as AppContext);
    const response = await coldTurn;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "Request cancelled by desktop stop.",
    });
  } finally {
    await listener.close();
  }
});

it("serves reopened history while waiting for the original scheduler to recover its tasks", async () => {
  const { owner, gate, session } = profileFixture();
  const profile = desktopProfile(owner, "eager");
  const activation = profile.activate();
  const listener = await createApiServer(profile);
  try {
    const read = (path: string) =>
      fetch(listener.address.url + path, {
        headers: { authorization: "Bearer fixture-token" },
      });
    expect(await (await read("/sessions?limit=20")).json()).toMatchObject({
      sessions: [],
    });
    const request = new Request(
      `${listener.address.url}/delegation/tasks?status=running`,
    );
    const { readDesktopProfile } = await import(
      "../../packages/agent/src/server/desktop-profile"
    );
    expect(
      await readDesktopProfile(profile, request, new URL(request.url)),
    ).toBeNull();
    expect(session.ensureRuntime).toHaveBeenCalledOnce();
    gate.reject(new Error("fixture activation failed"));
    await expect(activation).rejects.toThrow("fixture activation failed");
    await expect(profile.activate()).rejects.toThrow(
      "fixture activation failed",
    );
    expect(session.ensureRuntime).toHaveBeenCalledOnce();
  } finally {
    await listener.close();
  }
});

it("defers only a clean matching store and consumes the receipt before activation", async () => {
  const { writeFileSync } = await import("node:fs");
  const { publishWake, readWake } = await import(
    "../../packages/agent/src/server/desktop-wake"
  );
  const { owner, config } = profileFixture();
  const path = join(config.dataDir, "pglite");
  mkdirSync(join(path, "global"), { recursive: true });
  const control = join(path, "global", "pg_control");
  writeFileSync(control, "store");
  publishWake(path, null);
  expect(resolveDesktopProfileBootMode(owner)).toBe("deferred");
  writeFileSync(control, "changed");
  expect(resolveDesktopProfileBootMode(owner)).toBe("eager");
  publishWake(path, Date.now() - 1);
  expect(resolveDesktopProfileBootMode(owner)).toBe("eager");
  publishWake(path, Date.now() + 60000);
  expect(resolveDesktopProfileBootMode(owner)).toBe("deferred");
  const profile = desktopProfile(owner);
  void profile.activate();
  expect(readWake(path)).toBeUndefined();
});
it("recovers unknown work immediately and chooses the earliest active scheduled task", async () => {
  const { nextWake } = await import(
    "../../packages/agent/src/server/desktop-wake"
  );
  const tasks = [40000, 20000, 10000].map((time) => ({
    name: "TRIGGER_DISPATCH",
    metadata: {
      trigger: {
        triggerId: "t",
        enabled: time !== 10000,
        triggerType: "once",
        nextRunAtMs: time,
      },
    },
  }));
  const runtime = { getTasks: async () => tasks } as unknown as Parameters<
    typeof nextWake
  >[0];
  expect(await nextWake(runtime)).toBe(20000);
  expect(await nextWake(runtime, true)).toBeUndefined();
  tasks[0].name = "UNKNOWN";
  expect(await nextWake(runtime)).toBeUndefined();
});

it("retries a failed foreground activation that overlapped a scheduled wake", async () => {
  const { writeFileSync } = await import("node:fs");
  const { publishWake } = await import(
    "../../packages/agent/src/server/desktop-wake"
  );
  const { owner, config, session, gate } = profileFixture();
  const path = join(config.dataDir, "pglite");
  mkdirSync(join(path, "global"), { recursive: true });
  writeFileSync(join(path, "global", "pg_control"), "store");
  vi.useFakeTimers();
  try {
    publishWake(path, Date.now() + 6000);
    const profile = desktopProfile(owner);
    const foreground = profile.activate();
    await vi.advanceTimersByTimeAsync(1000);
    expect(session.ensureRuntime).toHaveBeenCalledOnce();
    gate.reject(new Error("transient"));
    await expect(foreground).rejects.toThrow("transient");
    await vi.advanceTimersByTimeAsync(10000);
    expect(session.ensureRuntime).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("invalidates an idle observation even when intervening requests complete", async () => {
  const { owner } = profileFixture();
  const listener = await createApiServer(desktopProfile(owner));
  try {
    const check = listener.captureIdle();
    expect(check?.()).toBe(true);
    const response = await fetch(`${listener.address.url}/health`, {
      headers: { authorization: "Bearer fixture-token" },
    });
    await response.text();
    expect(response.status).toBe(200);
    expect(check?.()).toBe(false);
    expect(listener.captureIdle()?.()).toBe(true);
  } finally {
    await listener.close();
  }
});

it("refuses idle retirement on live work, approvals, connectors or unknown tasks and rechecks before commit", async () => {
  const { owner, session, services, gate } = profileFixture();
  const profile = desktopProfile(owner);
  expect(await profile.probeIdle()).toBeUndefined();
  const activation = profile.activate();
  const tasks: { name: string }[] = [];
  const flags = new Set<string>();
  Object.assign(services, {
    executionApprovals: { list: () => (flags.has("approval") ? [{}] : []) },
    inputRequests: { list: () => (flags.has("input") ? [{}] : []) },
  });
  Object.assign(services.terminal, {
    hasLiveWork: () => flags.has("terminal"),
  });
  Object.assign(services.runController, {
    listReceiptStatuses: () => (flags.has("run") ? [{}] : []),
  });
  Object.assign(services.acp, { hasProtocolSessions: () => flags.has("acp") });
  gate.resolve({
    runtime: { getTasks: async () => tasks },
    gateway: { startIngress() {} },
    ensureDeferredHydration: async () => {},
  } as unknown as AppContext);
  await activation;
  session.phase = "ready";
  expect(await profile.probeIdle()).toBeUndefined();
  for (const phase of Object.values(services.startupState.getSnapshot().phases))
    services.startupState.markReady(phase.id);
  const check = await profile.probeIdle();
  expect(check?.()).toBe(true);
  for (const flag of ["terminal", "approval", "input", "run", "acp"]) {
    flags.add(flag);
    expect(check?.()).toBe(false);
    expect(await profile.probeIdle()).toBeUndefined();
    flags.clear();
  }
  services.gatewayConfig.platforms.discord.enabled = true;
  expect(check?.()).toBe(false);
  services.gatewayConfig.platforms.discord.enabled = false;
  tasks.push({ name: "UNKNOWN" });
  expect(await profile.probeIdle()).toBeUndefined();
});
