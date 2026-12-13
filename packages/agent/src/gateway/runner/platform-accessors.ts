import type { PlatformName } from "../../types/gateway";
import type { GatewayRunnerContext } from "./context";

export interface GatewayRunnerPlatformAccessors {
  getConfiguredPlatforms(): PlatformName[];
  isPlatformEnabled(platform: PlatformName): boolean;
}

export function createGatewayRunnerPlatformAccessors(
  context: GatewayRunnerContext,
): GatewayRunnerPlatformAccessors {
  return {
    getConfiguredPlatforms: () =>
      Object.keys(context.services.gatewayConfig.platforms) as PlatformName[],
    isPlatformEnabled: (platform) => {
      const platformConfig =
        context.services.gatewayConfig.platforms[
          platform as keyof typeof context.services.gatewayConfig.platforms
        ];
      return platformConfig?.enabled ?? false;
    },
  };
}
