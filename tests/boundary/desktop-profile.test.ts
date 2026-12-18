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
