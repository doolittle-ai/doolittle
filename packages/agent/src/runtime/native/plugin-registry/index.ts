import type { BotDefinition } from "@doolittle/contracts/bots";
import type { AppServices } from "../../../services";
import type { EnvConfig } from "../../../types/runtime";
import { getNativePluginCatalog } from "../plugin-catalog";
import { loadFoundationPlugins } from "./foundation";
import { loadHotIdentityPlugins } from "./hot-identity";
import { createDoolittleProductPlugin } from "./product";
import { loadProviderPlugins } from "./providers";

export async function buildNativePluginAssembly(
  services: AppServices,
  config: EnvConfig,
  workerBot: BotDefinition | null,
  selectedProvider: string,
) {
  const [providers, identity, execution, foundation, product] =
    await Promise.all([
      loadProviderPlugins(config, workerBot, selectedProvider),
      loadHotIdentityPlugins(services),
      workerBot
        ? []
        : import("./hot-execution").then(({ loadHotExecutionPlugins }) =>
            loadHotExecutionPlugins(services, config),
          ),
      loadFoundationPlugins(Boolean(workerBot)),
      createDoolittleProductPlugin(services, config, workerBot),
    ]);
  return {
    bindProviders: providers.bind,
    catalog: getNativePluginCatalog(config),
    initial: [
      ...foundation,
      ...providers.initial,
      ...identity,
      ...execution,
      product,
    ],
  };
}
