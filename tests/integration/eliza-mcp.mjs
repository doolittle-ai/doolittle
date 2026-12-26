// Run after nub run sdk:core. The child is an offline MCP stdio fixture.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  desktopMcpEntry,
  withDesktopMcp,
} from "../../packages/agent/src/runtime/application/eliza-services.ts";

if (process.argv[2] === "server") {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          }
        : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
} else {
  process.env.DOOLITTLE_DESKTOP_RUNTIME = "1";
  assert.ok(desktopMcpEntry(), "Run nub run sdk:core first");
  const loaded = new Set();
  const observer = registerHooks({
    load(url, context, next) {
      if (/\/(?:@modelcontextprotocol\/sdk|ajv)\//u.test(url)) loaded.add(url);
      return next(url, context);
    },
  });
  const plugin = await withDesktopMcp(() => import("@elizaos/plugin-mcp"));
  assert.equal(plugin, await import("@elizaos/plugin-mcp"));
  assert.ok(plugin.default.services.includes(plugin.McpService));
  for (const name of Object.keys(process.env))
    if (/^MCP_SERVER_.+_URL$/.test(name)) delete process.env[name];
  const service = await plugin.McpService.start({
    character: {},
    getSetting: () => undefined,
  });
  assert.equal(loaded.size, 0);
  assert.equal(
    plugin.validateJsonSchema("ok", { type: "string" }).success,
    true,
  );
  assert.equal(
    plugin.validateJsonSchema(42, { type: "string" }).success,
    false,
  );

  try {
    await assert.rejects(
      service.buildStdioClientTransport("bad", { command: "/invalid" }),
      /rejected/,
    );
    await service.initializeConnection("fixture", {
      type: "stdio",
      command: "node",
      args: [fileURLToPath(import.meta.url), "server"],
    });
    assert.equal(
      service.getServerConnection("fixture").server.tools[0].name,
      "echo",
    );
    assert.ok([...loaded].some((url) => url.endsWith("/client/stdio.js")));
  } finally {
    await service.stop();
    observer.deregister();
  }
}
