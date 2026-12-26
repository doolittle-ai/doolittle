import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  capabilitiesForPlatform,
  type PlatformHealth,
} from "../../packages/agent/src/gateway/platforms/base";
import type { GatewayOutboxRecord } from "../../packages/agent/src/gateway/read/history-view";
import { bootstrapGatewayRunnerReadPlane } from "../../packages/agent/src/gateway/runner/bootstrap";
import { resolveNativeMessagingPlugin } from "../../packages/agent/src/gateway/runner/native-resolution";
import { initializeGatewayRunnerPersistence } from "../../packages/agent/src/gateway/runner/persistence";
import { GatewayRunnerRuntimeState } from "../../packages/agent/src/gateway/runner/service-runtime/state";
import { getNativeTransportControlPlane } from "../../packages/agent/src/runtime/native/service-bridge/transport-control";
import type { GatewayConfig } from "../../packages/agent/src/types/gateway";
import type { EnvConfig } from "../../packages/agent/src/types/runtime";

function sent(
  platform: "discord" | "slack",
  index: number,
): GatewayOutboxRecord {
  return {
    platform,
    at: new Date(index * 1000).toISOString(),
    recordId: String(index),
    traceId: String(index),
    roomId: "room",
    status: "sent",
    textPreview: "preview",
    metadata: {},
    metadataKeys: [],
    attachmentCount: 0,
    attachmentKinds: [],
    attachmentNames: [],
    attachmentUrls: [],
    attachmentMimeTypes: [],
    outbound: { roomId: "room", text: "private retry body" },
  };
}

it("samples each adapter once, preserves platform windows and only persists explicit checkpoints", async () => {
  const gatewayDataDir = mkdtempSync(join(tmpdir(), "doolittle-gateway-read-"));
  try {
    const state = new GatewayRunnerRuntimeState();
    let ready = true;
    const health = vi.fn(
      async (): Promise<PlatformHealth> => ({
        platform: "slack",
        status: "running",
        mode: "mock",
        ready,
        detail: "test",
        events: [],
        capabilities: capabilitiesForPlatform("slack"),
      }),
    );
    state.adapters.set("slack", {
      name: "slack",
      health,
      canReceive: () => true,
      async start() {},
      async stop() {},
      async send() {
        throw new Error("unexpected send");
      },
    });
    const getMessageConnectors = vi.fn(() => []);
    const inventory = vi.fn(() =>
      getNativeTransportControlPlane(
        { getMessageConnectors },
        {
          slackBotToken: "fixture",
          slackAppToken: "fixture",
          // The compatibility transport is ready while the native connector is missing.
          slackWebhookUrl: "https://example.invalid",
          slackSigningSecret: "fixture",
        } as EnvConfig,
        { platforms: { slack: { enabled: true } } } as GatewayConfig,
      ),
    );
    const snapshotPath = join(gatewayDataDir, "snapshots/gateway-state.json");
    const historyPath = join(
      gatewayDataDir,
      "snapshots/gateway-state-history.jsonl",
    );
    const { readModel, stateBookkeeping, outboxLog } =
      bootstrapGatewayRunnerReadPlane({
        context: {
          config: { gatewayDataDir },
          services: {
            delivery: { recent: () => [] },
            gatewaySessions: { list: () => [] },
          },
        },
        adapters: state.adapters,
        platformStates: state.platformStates,
        daemonState: state.daemonState,
        restartBackoffByPlatform: state.restartBackoffByPlatform,
        getConfiguredPlatforms: () => ["slack", "discord"],
        isPlatformEnabled: () => true,
        resolveNativeMessagingPlugin,
        getTransportControlPlane: inventory,
        isRunning: () => true,
        getWatchdogAt: () => undefined,
        getRuntimeMeta: () => state.getRuntimeMeta(),
        getSnapshotStatePaths: () => ({ snapshotPath, historyPath }),
        async receive() {
          throw new Error("unexpected receive");
        },
      });
    outboxLog.push(sent("slack", 1), sent("slack", 2));
    for (let i = 3; i <= 150; i++) outboxLog.push(sent("discord", i));
    const overview = await readModel.transportOverview();
    expect(health).toHaveBeenCalledOnce();
    expect(inventory).toHaveBeenCalledOnce();
    expect(getMessageConnectors).toHaveBeenCalledOnce();
    const [quiet, busy] = overview.details;
    expect(quiet.mismatchFlags).toContain(
      "plugin-enabled-without-runtime-service",
    );
    expect(quiet.nativeMessagingState).toMatchObject({
      platform: "slack",
      pluginEnabled: true,
      ready: false,
    });
    expect(quiet.platformState?.nativePluginNotes).toContain(
      "send connector is not registered",
    );
    expect(quiet.platformState).toMatchObject({
      ready: true,
      lastOutboundAt: outboxLog[1].at,
      outboxCount: 2,
    });
    expect(quiet.recentOutbox.map((record) => record.recordId)).toEqual([
      "2",
      "1",
    ]);
    expect(busy.platformState?.outboxCount).toBe(100);
    expect(busy.recentOutbox).toHaveLength(20);
    expect(busy.recentOutbox[0].recordId).toBe("150");
    expect(JSON.stringify(overview)).not.toContain("private retry body");
    expect(outboxLog[0].outbound?.text).toBe("private retry body");
    expect(existsSync(historyPath)).toBe(false);
    expect(existsSync(snapshotPath)).toBe(false);
    await stateBookkeeping.snapshotState("heartbeat");
    const snapshot = readFileSync(snapshotPath, "utf8");
    const history = readFileSync(historyPath, "utf8");
    expect(JSON.parse(snapshot).reason).toBe("heartbeat");
    expect(history.trim().split("\n")).toHaveLength(1);
    const earlier = await readModel.history(2, { platform: "slack" });
    ready = false;
    expect((await readModel.health())[0].ready).toBe(false);
    expect((await readModel.transport("slack")).platformState?.ready).toBe(
      false,
    );
    const filtered = await readModel.history(2, { platform: "slack" });
    expect(earlier.transportOverview.details[0].platformState).toMatchObject({
      ready: true,
      lastOutboundAt: outboxLog[1].at,
      outboxCount: 2,
    });
    expect(filtered.transportOverview.details[0].platformState?.ready).toBe(
      false,
    );
    expect(filtered.state.platforms[0].lastOutboundAt).toBe(outboxLog[1].at);
    expect(filtered.transportOverview.details[0].recentOutbox).toEqual(
      filtered.outbox,
    );
    expect((await readModel.state(1)).totals.outboxMessages).toBe(1);
    expect(readFileSync(snapshotPath, "utf8")).toBe(snapshot);
    expect(readFileSync(historyPath, "utf8")).toBe(history);
  } finally {
    rmSync(gatewayDataDir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "keeps batched journals private, preserves records on reopen and refuses links",
  () => {
    const gatewayDataDir = mkdtempSync(join(tmpdir(), "doolittle-journals-"));
    const open = () =>
      initializeGatewayRunnerPersistence({
        config: { gatewayDataDir },
        services: {
          delivery: { recent: () => [] },
          gatewaySessions: { list: () => [] },
        },
      });
    try {
      const state = open();
      expect(statSync(state.journalDir).mode & 0o777).toBe(0o700);
      for (const path of [
        state.inboxPath,
        state.outboxPath,
        state.attachmentsPath,
        state.supervisionPath,
      ]) {
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }
      const record = sent("slack", 1);
      writeFileSync(state.outboxPath, JSON.stringify(record));
      rmSync(state.inboxPath);
      expect(open().outboxLog).toEqual([record]);
      expect(existsSync(state.inboxPath)).toBe(true);
      rmSync(state.supervisionPath);
      symlinkSync(state.outboxPath, state.supervisionPath);
      expect(open).toThrow();
      expect(readFileSync(state.outboxPath, "utf8")).toBe(
        JSON.stringify(record),
      );
    } finally {
      rmSync(gatewayDataDir, { recursive: true, force: true });
    }
  },
);
