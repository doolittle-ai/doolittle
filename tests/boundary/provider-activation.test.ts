import type { BotDefinition } from "@doolittle/contracts/bots";
import { installRuntimePluginLifecycle } from "@elizaos/agent/runtime/plugin-lifecycle";
import { AgentRuntime, ModelType, type Plugin } from "@elizaos/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildEnvConfig } from "../../packages/agent/src/config/env/build";
import { resolveManagedDirectories } from "../../packages/agent/src/config/env/directories";
import { parseEnv } from "../../packages/agent/src/config/env/schema";
import { prepareDesktopDirectApiCredentials } from "../../packages/agent/src/runtime/linked-provider-accounts/direct-api";
import {
  ensureDoolittleProvider,
  loadProviderPlugins,
} from "../../packages/agent/src/runtime/native/plugin-registry/providers";

function config() {
  const env = parseEnv({});
  return {
    ...buildEnvConfig(env, resolveManagedDirectories("/test", env), {}),
    ollamaApiEndpoint: "",
    offlineBootstrapMode: true,
  };
}

function host() {
  return {
    registerPlugin: vi.fn(async (_plugin: Plugin) => {}),
  };
}

beforeEach(() => {
  for (const key of [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "DOOLITTLE_EMBEDDING_PROVIDER",
    "ELIZAOS_CLOUD_USE_INFERENCE",
    "ELIZAOS_CLOUD_USE_EMBEDDINGS",
    "ELIZAOS_CLOUD_USE_MEDIA",
    "ELIZAOS_CLOUD_USE_TTS",
    "ELIZAOS_CLOUD_USE_STT",
    "DOOLITTLE_BOT_RUNTIME",
  ])
    vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uses the worker's fixed grant and never hot-loads host providers", async () => {
  const runtime = host();
  const worker = { model: { provider: "codex" } } as BotDefinition;
  const assembly = await loadProviderPlugins(config(), worker, "claude-code");
  const providers = assembly.initial.map((plugin) => plugin.name);
  expect(providers).toContain("codex-cli");
  expect(providers).not.toContain("anthropic");
  expect(providers).not.toContain("@doolittle/plugin-claude-code");
  expect(providers).not.toContain("elizaOSCloud");
  assembly.bind(runtime);
  await ensureDoolittleProvider(runtime, "claude-code");
  expect(runtime.registerPlugin).not.toHaveBeenCalled();
});

it("keeps both OAuth and desktop CLI handlers for Claude workers", async () => {
  const worker = { model: { provider: "claude-code" } } as BotDefinition;
  const assembly = await loadProviderPlugins(config(), worker, "codex");
  const providers = assembly.initial.map((plugin) => plugin.name);
  expect(providers).toContain("anthropic");
  expect(providers).toContain("@doolittle/plugin-claude-code");
  expect(providers).not.toContain("codex-cli");
});

it("coalesces route switches and per-turn overrides, with retries isolated by runtime", async () => {
  const assembly = await loadProviderPlugins(config(), null, "codex");
  const runtime = host();
  const other = host();
  assembly.bind(runtime);
  assembly.bind(other);
  runtime.registerPlugin.mockRejectedValueOnce(
    new Error("registration failed"),
  );
  await expect(ensureDoolittleProvider(runtime, "anthropic")).rejects.toThrow(
    "registration failed",
  );
  await Promise.all([
    ensureDoolittleProvider(runtime, "anthropic"),
    prepareDesktopDirectApiCredentials(runtime as never, "claude-code"),
  ]);
  await ensureDoolittleProvider(runtime, "anthropic");
  expect(runtime.registerPlugin).toHaveBeenCalledTimes(2);
  expect(runtime.registerPlugin.mock.calls[1][0].name).toBe("anthropic");
  expect(other.registerPlugin).not.toHaveBeenCalled();
  await ensureDoolittleProvider(other, "anthropic");
  expect(other.registerPlugin).toHaveBeenCalledTimes(1);
});

it("sends the complete cloud plugin through the SDK lifecycle on a late selection", async () => {
  const assembly = await loadProviderPlugins(config(), null, "codex");
  const runtime = host();
  assembly.bind(runtime);
  const activation = ensureDoolittleProvider(runtime, "elizacloud");
  expect(activation).toBeDefined();
  expect(ensureDoolittleProvider(runtime, "elizacloud")).toBe(activation);
  await activation;
  expect(
    runtime.registerPlugin.mock.calls.map(([plugin]) => plugin.name),
  ).toEqual(["elizaOSCloud"]);
  expect(runtime.registerPlugin.mock.calls[0][0].schema).toBeDefined();
  expect(ensureDoolittleProvider(runtime, "elizacloud")).toBeUndefined();
});

it.each([{ elizaCloudEnabled: true }, { elizaCloudEmbeddingDimensions: 768 }])(
  "keeps configured secondary cloud roles ready at startup %o",
  async (cloud) => {
    const assembly = await loadProviderPlugins(
      { ...config(), ...cloud },
      null,
      "codex",
    );
    expect(assembly.initial.map((plugin) => plugin.name)).toContain(
      "elizaOSCloud",
    );
  },
);

it("registers Ollama embeddings only with a successful model probe", async () => {
  const request = vi.fn(async () =>
    Response.json({ models: [{ name: "embed:latest" }] }),
  );
  vi.stubGlobal("fetch", request);
  const assembly = await loadProviderPlugins(
    {
      ...config(),
      ollamaApiEndpoint: "http://localhost:11434/api",
      ollamaEmbeddingModel: "embed",
    },
    null,
    "codex",
  );
  const ollama = assembly.initial.find((plugin) => plugin.name === "ollama");
  expect(request).toHaveBeenCalledTimes(1);
  expect(ollama?.models?.[ModelType.TEXT_EMBEDDING]).toBeTypeOf("function");
});

it("keeps local embeddings for a fixed worker but skips unreachable secondary text handlers", async () => {
  const settings = {
    ...config(),
    ollamaApiEndpoint: "http://localhost:11434/api",
    ollamaEmbeddingModel: "embed",
  };
  const worker = { model: { provider: "codex" } } as BotDefinition;
  const request = vi.fn(async () =>
    Response.json({ models: [{ name: "embed:latest" }] }),
  );
  vi.stubGlobal("fetch", request);
  request.mockRejectedValueOnce(new Error("connection refused"));
  const offline = await loadProviderPlugins(settings, worker, "ollama");
  const names = offline.initial.map((plugin) => plugin.name);
  expect(names).toContain("codex-cli");
  expect(names).not.toContain("ollama");
  expect(names).not.toContain("doolittle-ollama-ux");
  const runtime = host();
  offline.bind(runtime);
  expect(ensureDoolittleProvider(runtime, "ollama")).toBeUndefined();

  request.mockRejectedValueOnce(new Error("connection refused"));
  const local = await loadProviderPlugins(
    settings,
    { model: { provider: "ollama" } } as BotDefinition,
    "codex",
  );
  const text = local.initial.find((plugin) => plugin.name === "ollama");
  expect(text?.models?.[ModelType.TEXT_LARGE]).toBeTypeOf("function");
  expect(text?.models?.[ModelType.TEXT_EMBEDDING]).toBeUndefined();

  const online = await loadProviderPlugins(settings, worker, "codex");
  const memory = online.initial.find((plugin) => plugin.name === "ollama");
  expect(memory?.models?.[ModelType.TEXT_EMBEDDING]).toBeTypeOf("function");
});

it("registers an overridden text provider with the SDK before the first model call", async () => {
  const assembly = await loadProviderPlugins(config(), null, "ollama");
  const runtime = new AgentRuntime({ character: { name: "Fixture", bio: [] } });
  installRuntimePluginLifecycle(runtime);
  assembly.bind(runtime);
  const codexHandlers = () =>
    runtime
      .getModelRegistrations()
      .filter(
        (registration) =>
          registration.provider === "codex-cli" &&
          registration.modelType === ModelType.TEXT_LARGE,
      );
  try {
    expect(codexHandlers()).toHaveLength(0);
    await prepareDesktopDirectApiCredentials(runtime, "codex");
    expect(codexHandlers()).toHaveLength(1);
    await prepareDesktopDirectApiCredentials(runtime, "codex");
    expect(codexHandlers()).toHaveLength(1);
  } finally {
    await runtime.stop();
  }
});

it("retains explicitly enabled SDK media on a local text route", async () => {
  vi.stubEnv("ELIZAOS_CLOUD_USE_MEDIA", "true");
  const assembly = await loadProviderPlugins(config(), null, "ollama");
  expect(assembly.initial.map((plugin) => plugin.name)).toContain(
    "elizaOSCloud",
  );
});

it("defers unreachable secondary Ollama until selection and resumes a partially registered group", async () => {
  const request = vi.fn(async () => {
    throw new Error("connection refused");
  });
  vi.stubGlobal("fetch", request);
  const settings = {
    ...config(),
    ollamaApiEndpoint: "http://localhost:11434/api",
    ollamaEmbeddingModel: "embed",
  };
  const assembly = await loadProviderPlugins(settings, null, "offline");
  expect(assembly.initial.map((p) => p.name)).not.toContain("ollama");
  expect(assembly.initial.map((p) => p.name)).not.toContain(
    "doolittle-ollama-ux",
  );
  const runtime = host();
  assembly.bind(runtime);
  runtime.registerPlugin
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("hook failed"));
  const first = ensureDoolittleProvider(runtime, "ollama");
  expect(ensureDoolittleProvider(runtime, "ollama")).toBe(first);
  await expect(first).rejects.toThrow("hook failed");
  await ensureDoolittleProvider(runtime, "ollama");
  expect(runtime.registerPlugin.mock.calls.map(([p]) => p.name)).toEqual([
    "ollama",
    "doolittle-ollama-ux",
    "doolittle-ollama-ux",
  ]);
  const provider = runtime.registerPlugin.mock.calls[0][0];
  expect(provider.models?.[ModelType.TEXT_LARGE]).toBeTypeOf("function");
  expect(provider.models?.[ModelType.TEXT_EMBEDDING]).toBeUndefined();
  expect(ensureDoolittleProvider(runtime, "ollama")).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
  const selected = await loadProviderPlugins(settings, null, "ollama");
  expect(selected.initial.map((p) => p.name)).toContain("ollama");
});
