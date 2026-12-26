import { expect, it, vi } from "vitest";
import { AgentSdkService } from "../../packages/agent/src/services/agent-sdk-service";

const loaded = vi.hoisted(() => new Set<string>());
vi.mock("@elizaos/agent/services/update-checker", () => {
  loaded.add("updates");
  return { CHANNEL_DIST_TAGS: { stable: "latest" } };
});
vi.mock("@elizaos/agent/services/registry-client", () => {
  loaded.add("registry");
  return { searchNonAppPlugins: async () => [] };
});
vi.mock("@elizaos/agent/services/plugin-installer", () => ({
  listInstalledPlugins: () => [],
}));

it("loads SDK diagnostics and registry access independently on demand", async () => {
  const service = new AgentSdkService();
  expect(service.snapshot().audit).toBeUndefined();
  expect(loaded.size).toBe(0);
  expect((await service.audit()).channels).toEqual({ stable: "latest" });
  expect([...loaded]).toEqual(["updates"]);
  expect(await service.searchRegistry("offline")).toMatchObject({
    available: true,
    results: [],
  });
  expect([...loaded]).toEqual(["updates", "registry"]);
});
