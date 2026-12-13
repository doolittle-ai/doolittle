import type {
  IncomingPlatformMessage,
  PlatformName,
} from "../../../types/gateway";
import type { GatewayDaemonRuntimeState } from "../../daemon-state";
import type { PlatformHealth } from "../../platforms/base";
import type { GatewayReceiveResult } from "../../receive/index";
import type {
  GatewayControlPlaneView,
  GatewayHistorySnapshot,
  GatewayPlatformStateView,
  GatewayStateSnapshot,
} from "../../state/state-snapshot";
import type { GatewaySupervisionRecord } from "../../supervision/index";
import type {
  GatewayHistoryFilter,
  GatewayHistoryView,
  GatewayInboxRecord,
  GatewayTraceRecord,
} from "../history-view";

export interface GatewayRuntimeStatus {
  pid: number;
  running: boolean;
  updatedAt: string;
  startedAt?: string;
  stoppedAt?: string;
  lastHeartbeatAt?: string;
  lastWatchdogAt?: string;
  lastSupervisionAt?: string;
  supervisionEvents: number;
  adapters: PlatformName[];
  daemon: GatewayDaemonRuntimeState;
  journalPaths: {
    snapshot: string;
    history: string;
    runtime: string;
    supervision: string;
    inbox: string;
    outbox: string;
    attachments: string;
  };
  transportControl: GatewayControlPlaneView["totals"];
  messagingBridge: GatewayControlPlaneView["messagingBridge"];
  transportInventory: GatewayControlPlaneView["transportInventory"];
}

export interface GatewayRunnerReadModelRuntimeMeta {
  pid: number;
  running: boolean;
  updatedAt: string;
  startedAt?: string;
  stoppedAt?: string;
  lastHeartbeatAt?: string;
  lastWatchdogAt?: string;
  lastSupervisionAt?: string;
  adapterPlatforms: PlatformName[];
  journalPaths: GatewayRuntimeStatus["journalPaths"];
}

export interface GatewayRunnerReadModelDeps {
  historyView: GatewayHistoryView;
  collectReadiness: () => Promise<{
    readiness: PlatformHealth[];
    controlPlane: GatewayControlPlaneView;
  }>;
  platformStates: ReadonlyMap<PlatformName, GatewayPlatformStateView>;
  traceLog: readonly GatewayTraceRecord[];
  inboxLog: readonly GatewayInboxRecord[];
  supervisionLog: readonly GatewaySupervisionRecord[];
  getTransportControlPlane: () => GatewayControlPlaneView;
  buildDaemonRuntimeState: () => GatewayDaemonRuntimeState;
  getRuntimeMeta: () => GatewayRunnerReadModelRuntimeMeta;
  snapshotState: (
    reason: string,
    limit?: number,
    filters?: GatewayHistoryFilter,
  ) => Promise<GatewayHistorySnapshot>;
  getConfiguredPlatforms: () => PlatformName[];
  receive: (message: IncomingPlatformMessage) => Promise<GatewayReceiveResult>;
}

export type GatewayTransportOverview =
  GatewayStateSnapshot["transportOverview"];
