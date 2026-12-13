import type { PlatformName } from "../../../types/gateway";
import {
  buildGatewayDaemonRuntimeState,
  ensureGatewayRestartState,
  GATEWAY_DAEMON_POLICY,
  type GatewayDaemonRuntimeState,
  type GatewayRestartState,
} from "../../daemon-state";
import { nowIso, type PlatformHealth } from "../../platforms/base/index";
import type {
  GatewayHistoryFilter,
  GatewayTraceRecord,
} from "../../read/history-view/index";
import {
  collectGatewayReadiness,
  mergePlatformHealthState,
} from "../../read/status-readiness/index";
import {
  applyGatewayHealthToPlatformState,
  createGatewayPlatformState,
} from "../../state/platform-state";
import type {
  GatewayControlPlaneView,
  GatewayPlatformStateView,
  GatewayStateSnapshot,
} from "../../state/state-snapshot/index";
import { applyGatewayTraceToPlatformState } from "../../state/trace-state";
import { buildGatewayRunnerPresence } from "./projections";
import {
  buildGatewayRunnerHistorySnapshot,
  buildGatewayRunnerStateSnapshot,
} from "./snapshot";
import type {
  GatewayRunnerHistoryWindow,
  GatewayRunnerStateBookkeepingDeps,
} from "./types";

export class GatewayRunnerStateBookkeeping {
  constructor(private readonly deps: GatewayRunnerStateBookkeepingDeps) {}

  ensureRestartState(platform: PlatformName): GatewayRestartState {
    return ensureGatewayRestartState(
      this.deps.restartBackoffByPlatform,
      platform,
      GATEWAY_DAEMON_POLICY,
    );
  }

  buildDaemonRuntimeState(): GatewayDaemonRuntimeState {
    const activePlatforms = this.deps.adapters.size;
    const unhealthyPlatforms = Array.from(
      this.deps.platformStates.values(),
    ).filter((state) => state.status !== "running" || !state.ready).length;
    const backoffPlatforms = Array.from(
      this.deps.restartBackoffByPlatform.values(),
    ).filter((entry) => Boolean(entry.nextEligibleAt)).length;

    return buildGatewayDaemonRuntimeState({
      policy: GATEWAY_DAEMON_POLICY,
      state: this.deps.daemonState,
      restartBackoffByPlatform: this.deps.restartBackoffByPlatform,
      running: this.deps.isRunning(),
      activePlatforms,
      unhealthyPlatforms,
      backoffPlatforms,
    });
  }

  ensurePlatformState(platform: PlatformName): GatewayPlatformStateView {
    const existing = this.deps.platformStates.get(platform);
    if (existing) {
      return existing;
    }

    const created = createGatewayPlatformState(
      platform,
      this.deps.resolveNativeMessagingPlugin(
        platform,
        this.deps.getTransportControlPlane(),
      ),
    ) as GatewayPlatformStateView;
    this.deps.platformStates.set(platform, created);
    return created;
  }

  syncPlatformStateFromHealth(
    health: PlatformHealth,
    controlPlane = this.deps.getTransportControlPlane(),
  ): GatewayPlatformStateView {
    const nativePlugin = this.deps.resolveNativeMessagingPlugin(
      health.platform,
      controlPlane,
    );
    const state =
      this.deps.platformStates.get(health.platform) ??
      createGatewayPlatformState(health.platform, nativePlugin);
    this.deps.platformStates.set(health.platform, state);
    applyGatewayHealthToPlatformState({
      state,
      health,
      nativePlugin,
      nowIso,
    });
    return state;
  }

  updatePlatformStateFromTrace(entry: GatewayTraceRecord): void {
    if (entry.platform === "gateway") {
      return;
    }

    const state = this.ensurePlatformState(entry.platform);
    applyGatewayTraceToPlatformState({
      state,
      entry,
      buildPresence: buildGatewayRunnerPresence,
    });
  }

  async collectReadiness() {
    const controlPlane = this.deps.getTransportControlPlane();
    const readiness = await collectGatewayReadiness({
      configuredPlatforms: this.deps.getConfiguredPlatforms(),
      getAdapterPlatforms: () => this.deps.adapters.keys(),
      getAdapterHealth: async (platform) => {
        const adapter = this.deps.adapters.get(platform);
        if (!adapter) {
          throw new Error(`Platform adapter for ${platform} is not available.`);
        }
        return adapter.health();
      },
      isPlatformEnabled: this.deps.isPlatformEnabled,
      syncPlatformStateFromHealth: (health) =>
        this.syncPlatformStateFromHealth(health, controlPlane),
      mergePlatformHealth: (health) =>
        mergePlatformHealthState({
          health,
          getPlatformState: this.ensurePlatformState.bind(this),
          getTransportInventoryEntry: (platform) =>
            controlPlane.transportInventory.find(
              (entry) => entry.platform === platform,
            ),
        }),
    });
    return { readiness, controlPlane };
  }

  buildStateSnapshot(
    readiness: PlatformHealth[],
    window: GatewayRunnerHistoryWindow,
    reason: string,
    controlPlane: GatewayControlPlaneView,
  ): GatewayStateSnapshot {
    return buildGatewayRunnerStateSnapshot({
      deps: this.deps,
      reason,
      readiness,
      daemon: this.buildDaemonRuntimeState(),
      controlPlane,
      window,
    });
  }

  // Query projections must never overwrite the operator snapshot with a
  // filtered view, or append a new history entry for each status poll.
  async readSnapshot(
    reason: string,
    limit = 20,
    filters?: GatewayHistoryFilter,
  ) {
    const { readiness, controlPlane } = await this.collectReadiness();
    const window = this.deps.loadHistoryWindow(limit, filters);
    const state = this.buildStateSnapshot(
      readiness,
      window,
      reason,
      controlPlane,
    );
    return buildGatewayRunnerHistorySnapshot({
      deps: this.deps,
      reason,
      readiness,
      window,
      state,
    });
  }

  async snapshotState(
    reason: string,
    limit = 20,
    filters?: GatewayHistoryFilter,
  ) {
    const snapshot = await this.readSnapshot(reason, limit, filters);
    await this.deps.persistSnapshot(reason, snapshot);
    return snapshot;
  }
}
