import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createShortcutCompatibleWebSearchAction } from "../../packages/plugins/doolittle-plugin/web-search-action";

beforeEach(() => vi.stubEnv("EXA_API_KEY", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("passes the explicit query to Eliza and formats only complete structured results", async () => {
  const handler = vi.fn<Action["handler"]>().mockResolvedValue({
    success: true,
    text: JSON.stringify({
      results: [
        {
          url: "https://example.org/search",
          title: "SDK result",
          excerpt: "An answer",
        },
      ],
    }),
  });
  const action = createShortcutCompatibleWebSearchAction({
    name: "WEB_SEARCH",
    description: "Search",
    similes: [],
    examples: [],
    validate: async () => true,
    handler,
  });
  const runtime = {} as IAgentRuntime;
  const message = { content: { text: "/web: ElizaOS" } } as Memory;
  const result = await action.handler(runtime, message, undefined);
  expect(handler.mock.calls[0]?.[3]).toMatchObject({
    parameters: { query: "ElizaOS" },
  });
  expect(result).toMatchObject({
    verifiedUserFacing: true,
    userFacingText: expect.stringContaining(
      "[SDK result](https://example.org/search)",
    ),
  });

  handler.mockResolvedValueOnce({
    success: true,
    text: '{"results":[{"url":"https://example.org/","title":"Incomplete',
  });
  const malformed = await action.handler(runtime, message, undefined);
  expect(malformed).not.toHaveProperty("verifiedUserFacing");
});

it("uses Exa for the same WEB_SEARCH query when explicitly configured", async () => {
  vi.stubEnv("EXA_API_KEY", "test-key");
  const request = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        results: [
          {
            title: "TypeScript docs",
            url: "https://example.org/ts",
            highlights: ["A discriminated union"],
          },
          {
            title: "Unsafe",
            url: "javascript:alert(1)",
            highlights: ["Ignore"],
          },
        ],
      }),
    ),
  );
  vi.stubGlobal("fetch", request);
  const sdk = vi.fn<Action["handler"]>();
  const action = createShortcutCompatibleWebSearchAction({
    name: "WEB_SEARCH",
    description: "Search",
    similes: [],
    examples: [],
    validate: async () => true,
    handler: sdk,
  });
  const result = await action.handler(
    {} as IAgentRuntime,
    { content: { text: "/web TypeScript unions" } } as Memory,
    undefined,
  );
  expect(sdk).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledWith(
    "https://api.exa.ai/search",
    expect.objectContaining({
      headers: expect.objectContaining({ "x-api-key": "test-key" }),
      body: expect.stringContaining('"query":"TypeScript unions"'),
      redirect: "error",
    }),
  );
  expect(result).toMatchObject({
    success: true,
    data: { provider: "exa" },
    userFacingText: expect.stringContaining(
      "[TypeScript docs](https://example.org/ts)",
    ),
  });
  expect(result?.text).not.toContain("javascript:");
  expect(result?.text).not.toContain("test-key");
  request.mockResolvedValue(new Response("private response", { status: 429 }));
  const failed = await action.handler(
    {} as IAgentRuntime,
    { content: { text: "/web TypeScript unions" } } as Memory,
    undefined,
  );
  expect(failed).toMatchObject({
    success: false,
    userFacingText: "Exa search failed (HTTP 429).",
  });
  expect(sdk).not.toHaveBeenCalled();
});
