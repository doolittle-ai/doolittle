import type { BotDefinition } from "@doolittle/contracts/bots";
import type { IAgentRuntime, Plugin } from "@elizaos/core";
import type { CodexAuth } from "@elizaos/plugin-codex-cli";
import type { EnvConfig } from "../../../types/runtime";
import { shouldUseCloudEmbeddings } from "../../bootstrap/env/plugin-settings/embedding";
import { requestWorkerHost } from "../../bootstrap/worker-host-rpc";
import { requireConversationWorkspace } from "../../workspace-scope";
import { refreshLinkedClaudeCodeCredentials } from "../account-auth";
import { getClaudeCodeAccountStatus } from "../account-auth/claude-code";
import { resolveDoolittleDirectApiCredential } from "../account-pool";
import {
  createEvalModelInputObservationsPlugin,
  observeEvalModelInputUsage,
} from "./eval-model-input-observations";
import { recordEvalCodexModelCall } from "./eval-model-metrics";
import {
  createDoolittleOllamaUxPlugin,
  withOllamaTextReadiness,
} from "./local-ollama";
import {
  withOllamaEmbeddingReadiness,
  withOllamaEmbeddingStartupReadiness,
} from "./ollama-embedding-readiness";
import { checkOllamaReadiness } from "./ollama-readiness";
import { createPlannerToolExposurePlugin } from "./planner-tool-exposure";
import { normalizePlugin } from "./support";

type ProviderRuntime = Pick<IAgentRuntime, "registerPlugin">;
type LoadPlugin = () => Promise<Plugin>;
type DeferredProviders = Map<string, LoadPlugin | (() => Promise<Plugin[]>)>;
const pendingProviders = new WeakMap<
  ProviderRuntime,
  Map<string, () => Promise<void>>
>();

/**
 * A plugin becomes visible in the SDK before its init promise resolves. Share
 * the actual registration, including schema migrations, across concurrent
 * settings changes, automation overrides and chat turns. Failed loads can retry.
 */
function bindDeferredProviders(
  runtime: ProviderRuntime,
  deferred: DeferredProviders,
) {
  if (!deferred.size) return;
  const routes = new Map<string, () => Promise<void>>();
  for (const [provider, load] of deferred) {
    let pending: Promise<void> | undefined;
    let registered = 0;
    const register = async () => {
      // installRuntimePluginLifecycle handles schema migration and role gates
      // before making the newly selected plugin available.
      const result = await load();
      const plugins = Array.isArray(result) ? result : [result];
      // A retry after a partial group failure must not install hooks twice.
      for (; registered < plugins.length; registered++)
        await runtime.registerPlugin(plugins[registered]);
      routes.delete(provider);
      if (!routes.size) pendingProviders.delete(runtime);
    };
    routes.set(
      provider,
      () =>
        (pending ??= register().finally(() => {
          pending = undefined;
        })),
    );
  }
  pendingProviders.set(runtime, routes);
}

export function ensureDoolittleProvider(
  runtime: ProviderRuntime,
  provider: string,
): Promise<void> | undefined {
  // Both Claude OAuth and direct API routes use the official Anthropic plugin.
  return pendingProviders
    .get(runtime)
    ?.get(provider === "claude-code" ? "anthropic" : provider)?.();
}

function cloudConfigured(config: EnvConfig): boolean {
  // SDK media, inference and embedding policy can be configured independently
  // of the saved chat route. Keep those handlers available to background work.
  return (
    config.elizaCloudEnabled ||
    Boolean(config.elizaCloudApiKey?.trim()) ||
    shouldUseCloudEmbeddings(config, process.env) ||
    [
      "ELIZAOS_CLOUD_USE_INFERENCE",
      "ELIZAOS_CLOUD_USE_EMBEDDINGS",
      "ELIZAOS_CLOUD_USE_MEDIA",
      "ELIZAOS_CLOUD_USE_TTS",
      "ELIZAOS_CLOUD_USE_STT",
    ].some((key) => /^(true|1)$/iu.test(process.env[key]?.trim() ?? ""))
  );
}

export async function loadProviderPlugins(
  config: EnvConfig,
  workerBot: BotDefinition | null,
  selectedProvider: string,
) {
  // A worker's provider grant is fixed at launch. Never install a host
  // credential loader or a route-switch hook into a named bot.
  const provider = workerBot?.model.provider ?? selectedProvider;
  const deferred: DeferredProviders = new Map();
  function optional(route: string, configured: boolean, load: LoadPlugin) {
    if (provider === route || configured) return load();
    if (!workerBot) deferred.set(route, load);
    return undefined;
  }
  const [
    { default: sqlPlugin },
    { pdfPlugin },
    codex,
    anthropic,
    claudeCode,
    cloud,
    ollamaProviders,
    openAiProvider,
  ] = await Promise.all([
    import("@elizaos/plugin-sql"),
    import("@elizaos/plugin-pdf"),
    optional("codex", false, () => loadCodexProvider(config, workerBot)),
    optional(
      "anthropic",
      provider === "claude-code" ||
        Boolean(
          config.anthropicApiKey || process.env.ANTHROPIC_API_KEY?.trim(),
        ),
      async () =>
        normalizePlugin((await import("@elizaos/plugin-anthropic")).default),
    ),
    // The lightweight host service supports linked account status and refresh
    // even if the active text model belongs to another provider.
    !workerBot || provider === "claude-code"
      ? loadClaudeCodeBridge(config, workerBot)
      : undefined,
    optional("elizacloud", cloudConfigured(config), async () =>
      normalizePlugin((await import("@elizaos/plugin-elizacloud")).default),
    ),
    loadOllamaProviders(
      config,
      provider === "ollama",
      workerBot ? undefined : deferred,
    ),
    loadConfiguredOpenAiProvider(config),
  ]);

  const initial: Plugin[] = [
    normalizePlugin(sqlPlugin),
    normalizePlugin(pdfPlugin),
    ...(codex ? [codex] : []),
    createEvalModelInputObservationsPlugin(),
    createPlannerToolExposurePlugin(),
    ...(anthropic ? [anthropic] : []),
    ...(claudeCode ? [claudeCode] : []),
    ...(cloud ? [cloud] : []),
    ...ollamaProviders,
    ...(openAiProvider ? [openAiProvider] : []),
  ];
  return {
    initial,
    bind: (runtime: ProviderRuntime) =>
      bindDeferredProviders(runtime, deferred),
  };
}

async function requestWorkerCodexAuth(): Promise<CodexAuth> {
  const grant = await requestWorkerHost("codex.auth", null);
  if (
    !grant ||
    typeof grant !== "object" ||
    typeof (grant as Record<string, unknown>).accessToken !== "string" ||
    typeof (grant as Record<string, unknown>).accountId !== "string"
  ) {
    throw new Error("The approved Codex account is unavailable.");
  }
  const value = grant as {
    accessToken: string;
    accountId: string;
  };
  return {
    OPENAI_API_KEY: null,
    auth_mode: "chatgpt",
    last_refresh: new Date().toISOString(),
    tokens: {
      id_token: "",
      access_token: value.accessToken,
      refresh_token: "",
      account_id: value.accountId,
    },
  } satisfies CodexAuth;
}

async function loadCodexProvider(
  config: EnvConfig,
  workerBot: BotDefinition | null,
): Promise<Plugin> {
  const [
    { codexCliPlugin },
    { createCodexReasoningBackend, createDoolittleCodexReasoningPlugin },
    { loadOfficialCodexAccountAuth, refreshOfficialCodexAccountAuth },
  ] = await Promise.all([
    import("@elizaos/plugin-codex-cli"),
    import("./codex-reasoning"),
    import("./codex-account-auth"),
  ]);
  return createDoolittleCodexReasoningPlugin(normalizePlugin(codexCliPlugin), {
    ...(workerBot?.model.provider === "codex"
      ? {
          createBackend: (runtime: IAgentRuntime) =>
            createCodexReasoningBackend(runtime, {
              authPath: `${config.dataDir}/host-codex-auth-not-on-disk`,
              loadAuth: requestWorkerCodexAuth,
              refreshAuth: requestWorkerCodexAuth,
            }),
        }
      : {
          // Host runtimes serve the default chat. In-app OAuth sign-in
          // lands in the official Eliza account store, which the upstream
          // CLI-file loader cannot see; bridge it here so a successful
          // sign-in can actually execute. CLI-store credentials keep
          // precedence, matching the account probe chain.
          createBackend: (runtime: IAgentRuntime) =>
            createCodexReasoningBackend(runtime, {
              loadAuth: (path) => loadOfficialCodexAccountAuth(path),
              refreshAuth: (currentAuth, path) =>
                refreshOfficialCodexAccountAuth(currentAuth, path),
            }),
        }),
    observeUsage: recordEvalCodexModelCall,
    observeContext: observeEvalModelInputUsage,
  });
}

async function loadClaudeCodeBridge(
  config: EnvConfig,
  workerBot: BotDefinition | null,
): Promise<Plugin> {
  const { createClaudeCodePlugin } = await import(
    "@doolittle/plugin-claude-code"
  );
  return createClaudeCodePlugin({
    enabled: true,
    allowCliFallback:
      workerBot?.model.provider === "claude-code" ||
      config.claudeCodeCliFallback,
    getStatus: workerBot
      ? () => ({
          provider: "claude-code",
          available: workerBot.model.provider === "claude-code",
          reusable: false,
          fallbackReady: workerBot.model.provider === "claude-code",
          detail: "Desktop-hosted Claude Code CLI",
        })
      : () => getClaudeCodeAccountStatus(),
    refreshCredentials: workerBot
      ? undefined
      : () => refreshLinkedClaudeCodeCredentials(),
    ...(workerBot?.model.provider === "claude-code"
      ? {
          invokeCliPrint: async (
            params: Parameters<
              typeof import("@doolittle/plugin-claude-code").invokeClaudeCodeCliPrint
            >[0],
          ) => {
            const { signal, ...payload } = params;
            const { sessionId } = requireConversationWorkspace();
            const result = await requestWorkerHost(
              "claude.invoke",
              { ...payload, sessionId },
              {
                timeoutMs: 125_000,
                signal,
              },
            );
            if (typeof result !== "string")
              throw new Error(
                "The Claude Code host returned an invalid response.",
              );
            return result;
          },
        }
      : {}),
  });
}

// This plugin-assembly boundary intentionally observes the official
// account-pool credential projection because accounts can be selected after
// EnvConfig is parsed. HTTP status/model routes remain launch-config only.
async function loadConfiguredOpenAiProvider(config: EnvConfig) {
  // Direct API accounts are materialized into the process environment by the
  // official Eliza account-pool adapter before plugin assembly. Treat that
  // native credential path the same as an explicit config key so the OpenAI
  // plugin is registered even when the key never came from `.env`.
  if (!config.openAiApiKey && !process.env.OPENAI_API_KEY?.trim()) return;
  const { openaiPlugin } = await import("@elizaos/plugin-openai");
  return normalizePlugin(openaiPlugin);
}

async function loadOllamaProviders(
  config: EnvConfig,
  selected: boolean,
  deferred?: DeferredProviders,
): Promise<Plugin[]> {
  if (!config.ollamaApiEndpoint?.trim()) return [];
  const availability = await checkOllamaReadiness(
    config.ollamaApiEndpoint,
    config.ollamaEmbeddingModel,
  );
  // The default loopback URL exists even on machines without Ollama. Keep
  // healthy embedding providers eager regardless of the selected chat model.
  if (!selected && availability.unreachable) {
    console.warn(
      `Semantic memory is unavailable: ${availability.detail} Restart Doolittle after restoring Ollama to enable local embeddings.`,
    );
    // Only the lead can switch routes. A fixed-grant worker has no reason
    // to import the text SDK when the optional embedding server is down.
    deferred?.set("ollama", () =>
      assembleOllamaProviders(config, availability),
    );
    return [];
  }
  return assembleOllamaProviders(config, availability);
}

async function assembleOllamaProviders(
  config: EnvConfig,
  availability: Awaited<ReturnType<typeof checkOllamaReadiness>>,
): Promise<Plugin[]> {
  const { default: ollamaPlugin } = await import("@elizaos/plugin-ollama");
  const embeddingReadyPlugin = await withOllamaEmbeddingStartupReadiness(
    withOllamaEmbeddingReadiness(
      withOllamaTextReadiness(normalizePlugin(ollamaPlugin), config),
      config,
    ),
    config,
    availability,
  );
  return [embeddingReadyPlugin, createDoolittleOllamaUxPlugin(config)];
}

/**
 * Hot-load providers whose credentials can arrive after runtime bootstrap.
 * OpenAI registration is conditional on a usable direct API credential.
 */
export async function ensureDoolittleDirectApiPlugins(
  runtime: Pick<IAgentRuntime, "plugins" | "registerPlugin">,
): Promise<void> {
  if (runtime.plugins.some((plugin) => plugin.name === "openai")) return;
  const resolution = await resolveDoolittleDirectApiCredential("openai-api");
  const apiKey =
    resolution.source === "none"
      ? process.env.OPENAI_API_KEY?.trim()
      : resolution.apiKey;
  if (!apiKey) return;
  const { openaiPlugin } = await import("@elizaos/plugin-openai");
  await runtime.registerPlugin(normalizePlugin(openaiPlugin));
}
