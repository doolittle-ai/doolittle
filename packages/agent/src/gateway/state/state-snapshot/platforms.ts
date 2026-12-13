import type { PlatformName } from "../../../types/gateway";
import {
  buildPlatformStateFromSnapshot,
  createGatewayPlatformStateView,
  type GatewayPlatformStateView,
} from "../../read/platform-state-view";
import {
  buildGatewayTransportDetail,
  buildGatewayTransportJournalEntry,
  buildGatewayTransportSummaryEntry,
} from "../../read/transport-detail";
import type {
  GatewayStateSnapshotInputs,
  GatewayTransportDetail,
  GatewayTransportJournalEntry,
  GatewayTransportSummaryEntry,
} from "./types";

export interface GatewaySnapshotPlatformViews {
  platformSummary: GatewayPlatformStateView[];
  transportOverviewDetails: GatewayTransportDetail[];
  transportSummaries: GatewayTransportSummaryEntry[];
  transportJournal: GatewayTransportJournalEntry[];
}

interface BuildGatewaySnapshotPlatformViewsArgs
  extends Pick<
    GatewayStateSnapshotInputs,
    | "attachments"
    | "allTraces"
    | "controlPlane"
    | "inbox"
    | "outbox"
    | "platformStates"
    | "readiness"
  > {
  timestamp: string;
}

export function buildGatewaySnapshotPlatformViews(
  args: BuildGatewaySnapshotPlatformViewsArgs,
): GatewaySnapshotPlatformViews {
  const readinessByPlatform = new Map(
    args.readiness.map((entry) => [entry.platform, entry] as const),
  );
  const getPlatformState = (platform: PlatformName): GatewayPlatformStateView =>
    args.platformStates.get(platform) ??
    createGatewayPlatformStateView(platform);

  const platformSummary = args.readiness.map((entry) =>
    buildPlatformStateFromSnapshot({
      platform: entry.platform,
      readiness: entry,
      platformState: getPlatformState(entry.platform),
      allTraces: args.allTraces,
      inbox: args.inbox,
      outbox: args.outbox,
      attachments: args.attachments,
      now: args.timestamp,
    }),
  );
  // The detail builder takes chronological logs. Reverse the bounded windows
  // once, leaving the public newest-first snapshot untouched.
  const inbox = [...args.inbox].reverse();
  const outbox = [...args.outbox].reverse();
  const attachments = [...args.attachments].reverse();
  const transportOverviewDetails = platformSummary.map((entry) =>
    buildGatewayTransportDetail({
      platform: entry.platform,
      controlPlane: args.controlPlane,
      platformState: entry,
      readiness: readinessByPlatform.get(entry.platform),
      traces: args.allTraces,
      inbox,
      outbox,
      attachments,
      recentLimit: 20,
      includeHealthMismatch: false,
    }),
  );

  return {
    platformSummary,
    transportOverviewDetails,
    transportSummaries: transportOverviewDetails.map(
      buildGatewayTransportSummaryEntry,
    ),
    transportJournal: transportOverviewDetails.map(
      buildGatewayTransportJournalEntry,
    ),
  };
}
