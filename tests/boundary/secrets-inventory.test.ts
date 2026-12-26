import type { IAgentRuntime } from "@elizaos/core";
import {
  SECRETS_SERVICE_TYPE,
  secretsManagerPlugin,
} from "@elizaos/plugin-assistant";
import { afterEach, expect, it, vi } from "vitest";
import type { AppContext } from "../../packages/agent/src/runtime/bootstrap/index";
import { listEffectiveSecretKeys } from "../../packages/agent/src/runtime/native/service-bridge/autocoder/secrets";
import { handleSecretsRoutes } from "../../packages/agent/src/server/routes/secrets";

afterEach(() => vi.unstubAllEnvs());

it("saves global credentials outside a conversation and lists names only through the real SDK", async () => {
  vi.stubEnv("DOOLITTLE_DESKTOP_RUNTIME", "1");
  const SecretsService = secretsManagerPlugin.services?.find(
    (service) => service.serviceType === SECRETS_SERVICE_TYPE,
  );
  if (!SecretsService) throw new Error("SDK secrets service is unavailable");
  const runtime = {
    agentId: "5c36ca3d-8c6d-4b93-a387-d91c36949016",
    character: { name: "inventory-fixture", settings: {} },
    getSetting: (key: string) =>
      key === "ENCRYPTION_SALT" ? "inventory-fixture-salt" : null,
    getService: (name: string) =>
      name === SECRETS_SERVICE_TYPE ? secrets : null,
  } as unknown as IAgentRuntime;
  const secrets = await SecretsService.start(runtime);
  const context = { runtime, services: {} } as AppContext;
  const url = new URL("http://localhost/secrets");
  const inventory = () => handleSecretsRoutes(context, new Request(url), url);

  try {
    const empty = await inventory();
    expect(empty?.status).toBe(200);
    await expect(empty?.json()).resolves.toEqual({ keys: [] });

    const saveUrl = new URL("http://localhost/secrets/set");
    for (const key of ["Z_FIXTURE_TOKEN", "A_FIXTURE_TOKEN"]) {
      const response = await handleSecretsRoutes(
        context,
        new Request(saveUrl, {
          method: "POST",
          body: JSON.stringify({ key, value: "synthetic-fixture-value" }),
        }),
        saveUrl,
      );
      expect(response?.status).toBe(200);
      await expect(response?.json()).resolves.toEqual({
        key,
        valueSet: true,
      });
    }
    const populated = await inventory();
    expect(populated?.status).toBe(200);
    await expect(populated?.json()).resolves.toEqual({
      keys: ["A_FIXTURE_TOKEN", "Z_FIXTURE_TOKEN"],
    });

    const revealUrl = new URL("http://localhost/secrets/get");
    const revealed = await handleSecretsRoutes(
      context,
      new Request(revealUrl, {
        method: "POST",
        body: JSON.stringify({ key: "A_FIXTURE_TOKEN" }),
      }),
      revealUrl,
    );
    await expect(revealed?.json()).resolves.toEqual({
      key: "A_FIXTURE_TOKEN",
      value: "synthetic-fixture-value",
    });
  } finally {
    await secrets.stop();
  }
});

it.each([
  {
    failure: "refuses the write",
    result: false,
    message:
      "Could not securely save this key. Try again. If it still fails, restart Doolittle.",
  },
  {
    failure: "throws a storage error containing sensitive details",
    result: new Error("Cannot store fixture-value for FIXTURE_TOKEN"),
    message:
      "Could not securely save this key. Try again. If it still fails, restart Doolittle.",
  },
  {
    failure: "cannot access the system keychain",
    result: new Error(
      "vault: master key unavailable (keychain://eliza/vault.masterKey): fixture-value",
    ),
    message:
      "Secure storage is locked or unavailable. Unlock your system keychain (or install GNOME Keyring/KWallet on Linux), then try Save key again.",
  },
])(
  "returns safe recovery guidance when the SDK $failure",
  async ({ result, message }) => {
    const setGlobal = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    const context = {
      runtime: {
        getService: (name: string) =>
          name === SECRETS_SERVICE_TYPE ? { setGlobal } : null,
      },
    } as unknown as AppContext;
    const url = new URL("http://localhost/secrets/set");
    const response = await handleSecretsRoutes(
      context,
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ key: "FIXTURE_TOKEN", value: "fixture-value" }),
      }),
      url,
    );
    expect(response?.status).toBe(503);
    await expect(response?.json()).resolves.toEqual({
      error: message,
    });
  },
);

it("does not disguise an unavailable inventory as an empty store", async () => {
  await expect(
    listEffectiveSecretKeys({
      agentId: "5c36ca3d-8c6d-4b93-a387-d91c36949016",
      getService: () => null,
    }),
  ).rejects.toThrow("Eliza secrets service is unavailable");
});

it("enables testing, rotates and removes the Exa credential without revealing it or charging on save", async () => {
  vi.stubEnv("EXA_API_KEY", "");
  vi.stubEnv("ELIZA_WEB_SEARCH", "true");
  vi.stubEnv("ELIZA_INLINE_WEB_SEARCH", "true");
  const { createShortcutCompatibleWebSearchAction } = await import(
    "../../packages/plugins/doolittle-plugin/web-search-action"
  );
  const { resolveRegisteredClientControl } = await import(
    "../../packages/agent/src/runtime/command-shortcut-match"
  );
  const service = secretsManagerPlugin.services?.find(
    (s) => s.serviceType === SECRETS_SERVICE_TYPE,
  );
  if (!service) throw new Error("Missing SDK secrets service");
  const runtime = {
    agentId: "5c36ca3d-8c6d-4b93-a387-d91c36949016",
    actions: [createShortcutCompatibleWebSearchAction()],
    character: { name: "search-fixture", settings: {} },
    getSetting: (key: string) =>
      key === "ENCRYPTION_SALT" ? "search-fixture-salt" : null,
    getService: (name: string) =>
      name === SECRETS_SERVICE_TYPE ? secrets : null,
  } as unknown as IAgentRuntime;
  const secrets = await service.start(runtime);
  const context = { runtime, services: {} } as AppContext;
  const call = async (path: string, value?: string) => {
    const url = new URL(`http://localhost/secrets/${path}`);
    const reply = await handleSecretsRoutes(
      context,
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ key: "EXA_API_KEY", value }),
      }),
      url,
    );
    return reply?.json();
  };
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({
      costDollars: { total: 0.005 },
      results: [{ title: "Test", url: "https://exa.ai/docs" }],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const shortcut = () =>
    resolveRegisteredClientControl(runtime, "/web example", "desktop");
  try {
    expect(await shortcut()).toBeUndefined();
    expect(await call("exa/test")).toMatchObject({ ok: false });
    for (const [i, key] of ["synthetic-first", "synthetic-second"].entries()) {
      expect(await call("set", key)).toEqual({
        key: "EXA_API_KEY",
        valueSet: true,
      });
      expect(await shortcut()).toEqual({
        name: "WEB_SEARCH",
        query: "example",
      });
      expect(fetch).toHaveBeenCalledTimes(i);
      const response = await call("exa/test");
      expect(response).toEqual({
        ok: true,
        message: expect.stringContaining("$0.005"),
      });
      expect(JSON.stringify(response)).not.toContain(key);
      expect(fetch.mock.calls[i]?.[1].headers).toMatchObject({
        "x-api-key": key,
      });
      expect(process.env.EXA_API_KEY).toBe("");
    }
    vi.stubEnv("ELIZA_WEB_SEARCH", "false");
    expect(await call("exa/test")).toMatchObject({ ok: false });
    vi.stubEnv("ELIZA_WEB_SEARCH", "true");
    vi.stubEnv("DOOLITTLE_BOT_RUNTIME", "worker");
    expect(await shortcut()).toBeUndefined();
    expect(await call("exa/test")).toMatchObject({ ok: false });
    vi.stubEnv("DOOLITTLE_BOT_RUNTIME", "");
    expect(await call("exa/remove")).toEqual({ removed: true });
    expect(await shortcut()).toBeUndefined();
    expect(await call("exa/test")).toMatchObject({ ok: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    await secrets.stop();
  }
});
