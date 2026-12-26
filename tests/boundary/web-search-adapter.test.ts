import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectActionActivity } from "../../packages/agent/src/runtime/tool-activity";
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

it("shares in-flight searches, honors site filters and projects dated Exa evidence", async () => {
  vi.stubEnv("EXA_API_KEY", "fixture");
  const response = {
    results: [
      { url: "https://secret@example.org/private" },
      {
        title: "Reference",
        url: "https://example.org/docs/search",
        publishedDate: "2026-01-04T12:00:00Z",
        highlights: ["First excerpt", "second excerpt"],
        text: "Full article body",
      },
      { url: "https://example.org/docs/search", title: "Duplicate" },
    ],
  };
  const request = vi.fn(async () => Response.json(response));
  vi.stubGlobal("fetch", request);
  const { handler, description } = createShortcutCompatibleWebSearchAction();
  expect(description).toContain("site:example.org");
  const runtime = {} as IAgentRuntime;
  const query = "site:example.org/docs language reference";
  const message = { content: { text: "private conversation" } } as Memory;
  const call = () =>
    handler(runtime, message, undefined, { parameters: { query } });
  const [result, shortcut] = await Promise.all([
    call(),
    handler(
      runtime,
      { content: { text: `/web ${query}` } } as Memory,
      undefined,
    ),
  ]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    "https://api.exa.ai/search",
    expect.objectContaining({
      body: expect.stringContaining('"includeDomains":["example.org/docs"]'),
    }),
  );
  expect(request).toHaveBeenCalledWith(
    "https://api.exa.ai/search",
    expect.objectContaining({
      body: expect.stringContaining('"query":"language reference"'),
    }),
  );
  expect(result).toEqual(shortcut);
  expect(result.data).toMatchObject({
    provider: "exa",
    value: result.text,
    query,
  });
  expect(result.promptDataMode).toBe("replace-data");
  expect(result.promptData).not.toHaveProperty("value");
  expect(result.text).not.toContain("Full article body");
  expect(projectActionActivity("WEB_SEARCH", result).sources).toEqual([
    {
      title: "Reference",
      url: "https://example.org/docs/search",
      excerpt: "First excerpt second excerpt",
      publishDate: "2026-01-04",
    },
  ]);
  expect(shortcut.data).not.toBe(result.data);
  await Promise.all([
    call(),
    handler({} as IAgentRuntime, message, undefined, { query }),
  ]);
  expect(request).toHaveBeenCalledTimes(3);
});

it("does not send an implicit private message or retry a rejected Exa request", async () => {
  vi.stubEnv("EXA_API_KEY", "fixture");
  const request = vi.fn(
    async () =>
      new Response("private response", {
        status: 429,
        headers: { "Retry-After": "12" },
      }),
  );
  vi.stubGlobal("fetch", request);
  const { handler } = createShortcutCompatibleWebSearchAction();
  const runtime = {} as IAgentRuntime;
  const message = { content: { text: "private conversation" } } as Memory;
  expect(await handler(runtime, message)).toMatchObject({ success: false });
  expect(
    await handler(runtime, message, undefined, { query: "site:example.org" }),
  ).toMatchObject({ success: false });
  expect(request).not.toHaveBeenCalled();
  const search = () =>
    handler(runtime, message, undefined, { parameters: { q: "public topic" } });
  const failed = await search();
  expect(failed.userFacingText).toContain("Retry in 12 seconds");
  expect(JSON.stringify(failed)).not.toContain("private");
  expect(request).toHaveBeenCalledTimes(1);
  await search();
  expect(request).toHaveBeenCalledTimes(2);
});

it("sends structured date, domain and lite filters and shows only reported cost", async () => {
  vi.stubEnv("EXA_API_KEY", "fixture");
  const request = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({
      requestId: "internal-id",
      costDollars: { total: 0.003 },
      results: [
        {
          url: "https://docs.example.com/a(b)",
          title: "Release [notes]",
          publishedDate: "2026-04-15",
          highlights: ["Useful [source](javascript:bad)"],
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", request);
  const { handler } = createShortcutCompatibleWebSearchAction();
  const search = (query: string) =>
    handler(
      {} as IAgentRuntime,
      { content: { text: "unrelated private details" } } as Memory,
      undefined,
      { parameters: { query } },
    );
  for (const query of [
    "-site:example.org site:example.com test",
    "after:2026-02-30 test",
    "after:2026-06-01 before:2026-05-01 test",
    "mode:deep test",
    "site:https://example.org test",
    "mode:lite",
    "a".repeat(2001),
  ]) {
    expect(await search(query)).toMatchObject({ success: false });
  }
  expect(request).not.toHaveBeenCalled();
  const result = await search(
    "mode:lite after:2026-04-01 -site:*.Example.org before:2026-05-01 release notes",
  );
  expect(JSON.parse(String(request.mock.calls[0][1].body))).toEqual({
    query: "release notes",
    type: "lite",
    numResults: 5,
    contents: { highlights: { maxCharacters: 600 } },
    startPublishedDate: "2026-04-01T00:00:00.000Z",
    endPublishedDate: "2026-05-01T00:00:00.000Z",
    excludeDomains: ["*.example.org"],
  });
  expect(result.data).toMatchObject({
    provider: "exa",
    costUsd: 0.003,
    searchType: "lite",
    resultCount: 1,
  });
  expect(result.userFacingText).toContain("2026-04-15");
  expect(result.userFacingText).toContain("$0.003");
  expect(result.userFacingText).not.toContain("[source](javascript:");
  expect(result.userFacingText).toContain("a%28b%29");
  expect(JSON.stringify(result)).not.toContain("internal-id");
});

it("stops reading oversized search responses and does not retry failed requests", async () => {
  vi.stubEnv("EXA_API_KEY", "fixture");
  const cancel = vi.fn();
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(524289));
          },
          cancel,
        }),
      ),
    )
    .mockResolvedValueOnce(new Response("not json"))
    .mockResolvedValueOnce(new Response("private rejection", { status: 402 }));
  vi.stubGlobal("fetch", request);
  const { handler } = createShortcutCompatibleWebSearchAction();
  const search = () =>
    handler({} as IAgentRuntime, { content: { text: "/web help" } } as Memory);
  expect((await search()).userFacingText).toContain("invalid search response");
  expect(cancel).toHaveBeenCalledOnce();
  expect((await search()).success).toBe(false);
  expect((await search()).userFacingText).toContain("budget");
  expect(request).toHaveBeenCalledTimes(3);
});

it("gates the desktop handoff search and projects sources without provider credentials", async () => {
  const { handoffWebEvidence } = await import(
    "../../packages/agent/src/runtime/web-lookup"
  );
  const { approvedWebEvidence } = await import(
    "../../packages/contracts/src/web-lookup"
  );
  const query = "latest stable version of ExampleJS";
  vi.stubEnv("EXA_API_KEY", "fixture-exa-secret");
  vi.stubEnv("ELIZA_INLINE_WEB_SEARCH", "true");
  vi.stubEnv("ELIZA_WEB_SEARCH", "true");
  const fetch = vi.fn(async () =>
    Response.json({
      results: [
        {
          title: "ExampleJS",
          url: "https://example.org/release",
          highlights: ["Version 42"],
          raw: "not for the agent",
        },
      ],
      costDollars: { total: 0.007 },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const { stableRuntimeUuid } = await import(
    "../../packages/agent/src/runtime/stable-runtime-uuid"
  );
  const runtime = {
    agentId: stableRuntimeUuid("agent"),
    actions: [
      {
        ...createShortcutCompatibleWebSearchAction(),
        roleGate: { minRole: "OWNER" },
      },
    ],
    getRoom: async (roomId: string) =>
      roomId === stableRuntimeUuid("session")
        ? { worldId: stableRuntimeUuid("world") }
        : null,
    getWorld: async () => ({
      metadata: { ownership: { ownerId: stableRuntimeUuid("desktop-user") } },
    }),
    getSetting: () => undefined,
  } as unknown as IAgentRuntime;
  const search = (session = "session") =>
    handoffWebEvidence(runtime, session, query, new AbortController().signal);
  expect(await search("unrelated")).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  const evidence = await search();
  expect(evidence).toMatchObject({
    query,
    sources: [{ title: "ExampleJS", excerpt: "Version 42" }],
    costUsd: 0.007,
  });
  expect(JSON.stringify(evidence)).not.toMatch(
    /fixture-exa-secret|not for the agent/,
  );
  expect(() => approvedWebEvidence(evidence, "different")).toThrow();
  expect(() => approvedWebEvidence(evidence)).toThrow();
  expect(() =>
    approvedWebEvidence(
      { ...evidence, sources: [{ url: "file:///private", title: "invalid" }] },
      query,
    ),
  ).toThrow();
  expect(
    approvedWebEvidence({ ...evidence, prompt: "unexpected" }, query),
  ).toEqual(evidence);
  vi.stubEnv("ELIZA_WEB_SEARCH", "false");
  expect(await search()).toBeUndefined();
  vi.stubEnv("ELIZA_WEB_SEARCH", "true");
  vi.stubEnv("DOOLITTLE_BOT_RUNTIME", "worker");
  expect(await search()).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("honors an explicit web opt-out even if the planner proposes a query", async () => {
  vi.stubEnv("EXA_API_KEY", "fixture");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const result = await createShortcutCompatibleWebSearchAction().handler(
    {} as IAgentRuntime,
    {
      content: {
        text: "What is the latest Node.js version? Don't search the web.",
      },
    } as Memory,
    undefined,
    { parameters: { query: "Node.js version" } },
  );
  expect(result?.success).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
