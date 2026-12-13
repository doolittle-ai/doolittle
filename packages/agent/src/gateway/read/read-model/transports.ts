import { projectMessagingTransportState } from "../../../runtime/native/service-bridge/transport-control";
import type { PlatformName } from "../../../types/gateway";
import {
  buildPlatformStateFromSnapshot,
  createGatewayPlatformStateView,
} from "../platform-state-view";
import { buildGatewayTransportDetail } from "../transport-detail";
import type {
  GatewayRunnerReadModelDeps,
  GatewayTransportOverview,
} from "./types";

export async function readGatewayTransportOverview(
  deps: GatewayRunnerReadModelDeps,
  platforms: readonly PlatformName[],
): Promise<GatewayTransportOverview> {
  // A single observation for the whole request. A global history window
  // would let one noisy platform displace the others' recent activity.
  const { readiness: health, controlPlane } = await deps.collectReadiness();
  const now = new Date().toISOString();
  const details = platforms.map((platform) => {
    const readiness = health.find((entry) => entry.platform === platform);
    const bridge = controlPlane.messagingBridge.find(
      (entry) => entry.platform === platform,
    );
    const inbox = deps.historyView.inbox(100, { platform });
    const outbox = deps.historyView.outbox(100, { platform });
    const attachments = deps.historyView.attachments(100, { platform });
    const platformState = readiness
      ? buildPlatformStateFromSnapshot({
          platform,
          readiness,
          now,
          platformState:
            deps.platformStates.get(platform) ??
            createGatewayPlatformStateView(platform),
          allTraces: deps.traceLog,
          inbox,
          outbox,
          attachments,
        })
      : undefined;
    return buildGatewayTransportDetail({
      platform,
      controlPlane,
      platformState,
      readiness,
      traces: deps.traceLog,
      // History windows are newest-first. The detail builder expects log order.
      inbox: inbox.reverse(),
      outbox: outbox.reverse(),
      attachments: attachments.reverse(),
      nativeMessagingState: bridge && projectMessagingTransportState(bridge),
      includeHealthMismatch: true,
      recentLimit: 20,
      countFromRecent: true,
    });
  });
  return {
    details,
    mismatchCount: details.filter((entry) => entry.mismatchFlags.length > 0)
      .length,
    operationalCount: details.filter((entry) => entry.inventory?.operational)
      .length,
  };
}
