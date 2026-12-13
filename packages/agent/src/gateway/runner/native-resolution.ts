import {
  type NativeTransportControlPlane,
  projectMessagingTransportState,
} from "../../runtime/native/service-bridge/transport-control/index";
import type { PlatformName } from "../../types/gateway";

export function resolveNativeMessagingPlugin(
  platform: PlatformName,
  controlPlane: NativeTransportControlPlane,
) {
  const suffix = `.${platform}`;
  const plugin = controlPlane.messagingPlugins.find((entry) =>
    entry.id.endsWith(suffix),
  );
  const bridge = controlPlane.messagingBridge.find(
    (entry) => entry.platform === platform,
  );
  const nativeState =
    bridge && (platform === "telegram" || platform === "discord")
      ? projectMessagingTransportState(bridge)
      : undefined;

  if (!plugin) {
    return bridge
      ? {
          id: bridge.pluginId,
          source: bridge.pluginSource,
          enabled: bridge.pluginEnabled,
          notes: nativeState
            ? `${nativeState.summary} ${nativeState.detail}`
            : bridge.detail,
        }
      : undefined;
  }

  return {
    ...plugin,
    notes: bridge
      ? `${plugin.notes} ${
          nativeState
            ? `${nativeState.summary} ${nativeState.detail}`
            : bridge.detail
        }`
      : plugin.notes,
  };
}
