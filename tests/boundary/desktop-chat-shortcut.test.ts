import type { Action, Content, IAgentRuntime, Memory } from "@elizaos/core";
import { resolveStreamingUpdate } from "@elizaos/shared/utils/streaming-text";
import { expect, it, vi } from "vitest";
import type { AgentExecutionContext } from "../../packages/agent/src/runtime/chat";
import { executeProviderMessageTurn } from "../../packages/agent/src/runtime/chat-turn/provider-handler";
import { createProviderStreamState } from "../../packages/agent/src/runtime/chat-turn/provider-streaming";
import { extractCompatTextContent } from "../../packages/agent/src/runtime/chat-turn/state";
import {
  DOOLITTLE_SHELL_SHORTCUT_ACTION,
  resolveRegisteredClientControl,
} from "../../packages/agent/src/runtime/command-shortcut-match";
import {
  recordScopedTurnActionResult,
  runWithTurnRuntimeScope,
} from "../../packages/agent/src/runtime/turn-runtime-scope";
import { createShortcutCompatibleWebSearchAction } from "../../packages/plugins/doolittle-plugin/web-search-action";

const shell = { name: DOOLITTLE_SHELL_SHORTCUT_ACTION };
const command = '!node -p "process.cwd()"';

async function runShortcut(options: {
  replies: [Content, string][];
  result?: { success: boolean };
  denied?: boolean;
  web?: Action;
  prompt?: string;
  model?: () => Promise<string>;
}) {
  const handleMessage = vi.fn();
  const runActionsByMode = vi.fn<IAgentRuntime["runActionsByMode"]>(
    async (_mode, _memory, _state, sdkOptions) => {
      if (options.result)
        recordScopedTurnActionResult(runtime, {
          success: options.result.success,
          data: { actionName: shell.name },
        });
      for (const [content, actionName] of options.replies)
        await sdkOptions?.callback?.(content, actionName);
      return (options.denied ? [] : [shell]) as Awaited<
        ReturnType<IAgentRuntime["runActionsByMode"]>
      >;
    },
  );
  const runtime = {
    actions: options.web ? [options.web, shell] : [shell],
    getSetting: () => undefined,
    messageService: { handleMessage },
    useModel: options.model,
    runActionsByMode,
  } as unknown as IAgentRuntime;
  const streamState = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
  });
  const result = await runWithTurnRuntimeScope(
    runtime,
    { settings: new Map(), settledActionResults: [] },
    () =>
      executeProviderMessageTurn({
        context: {
          runtime,
          config: { offlineBootstrapMode: true },
          services: {},
        } as AgentExecutionContext,
        memory: {
          content: {
            text:
              options.prompt ??
              (options.web ? "/web site:example.org guide" : command),
          },
          roomId: "chat",
        } as Memory,
        roomId: "chat",
        connectionSource: "desktop",
        abortSignal: undefined,
        streamState,
        messagePolicy: { maxIterations: 1 },
        settingsDuring: {
          model: {
            provider: options.model ? "ollama" : "offline",
            model: "offline",
            baseUrl: "",
            temperature: 0,
            maxTokens: 128,
          },
        },
        buildProviderFailureMessage: () => "No model available",
      }),
  );
  expect(runActionsByMode).toHaveBeenCalledTimes(options.web ? 0 : 1);
  expect(handleMessage).not.toHaveBeenCalled();
  expect(streamState.getResponse()).toBe(result.response);
  return result;
}

it("runs local Exa shortcuts through the SDK web gate without a text model", async () => {
  vi.stubEnv("EXA_API_KEY", "fixture");
  vi.stubEnv("ELIZA_WEB_SEARCH", "true");
  vi.stubEnv("ELIZA_INLINE_WEB_SEARCH", "true");
  const fetch = vi.fn(async () =>
    Response.json({
      results: [{ url: "https://example.org/docs", title: "Guide" }],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  try {
    const web: Action = {
      ...createShortcutCompatibleWebSearchAction(),
      contexts: ["web"],
    };
    const runtime = { actions: [web, shell] } as IAgentRuntime;
    expect(
      await resolveRegisteredClientControl(runtime, "!web: guide", "cli"),
    ).toEqual({ name: "WEB_SEARCH", query: "guide" });
    expect(
      await resolveRegisteredClientControl(runtime, "/web guide", "gateway"),
    ).toBeUndefined();
    expect(
      await resolveRegisteredClientControl(
        runtime,
        "/web fetch https://example.org",
        "desktop",
      ),
    ).toBeUndefined();
    const result = await runShortcut({ replies: [], web });
    expect(result.response).toContain("[Guide](https://example.org/docs)");
    expect(result.actionResults).toMatchObject([
      { success: true, data: { provider: "exa" } },
    ]);
    vi.stubEnv("ELIZA_WEB_SEARCH", "false");
    const denied = await runShortcut({ replies: [], web });
    expect(denied.runFailureMessage).toContain("action settings");
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.stubEnv("EXA_API_KEY", "");
    expect(
      await resolveRegisteredClientControl(runtime, "/web guide", "desktop"),
    ).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it("only delivers the SDK’s verified reply from the explicitly selected shell action", async () => {
  const text = "STDOUT:\n/approved/project";
  await expect(
    runShortcut({
      replies: [
        [{ text, agentVoiced: true }, shell.name],
        [{ text: "Unverified shell text" }, shell.name],
        [{ text: "Another hook's output", agentVoiced: true }, "OTHER_HOOK"],
      ],
      result: { success: true },
    }),
  ).resolves.toMatchObject({ handledMessage: true, response: text });
});

it("rejects a reply without SDK action authorization and preserves a settled shell failure", async () => {
  const text = "Shell command failed: workspace unavailable";
  const replies: [Content, string][] = [
    [{ text, agentVoiced: true }, shell.name],
  ];
  await expect(runShortcut({ replies, denied: true })).resolves.toMatchObject({
    response: expect.stringContaining("action permissions"),
    runFailureMessage: expect.stringContaining("action permissions"),
  });
  await expect(
    runShortcut({ replies, result: { success: false } }),
  ).resolves.toMatchObject({ response: text, runFailureMessage: text });
});

it("answers a current public question with one SDK search and preserves sources on model failure", async () => {
  vi.stubEnv("EXA_API_KEY", "fixture");
  vi.stubEnv("ELIZA_WEB_SEARCH", "true");
  vi.stubEnv("ELIZA_INLINE_WEB_SEARCH", "true");
  const search = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({
      results: [
        {
          url: "https://example.org/news",
          title: "Release",
          highlights: ["The latest version is 42."],
        },
      ],
      costDollars: { total: 0.007 },
    }),
  );
  vi.stubGlobal("fetch", search);
  const model = vi.fn(async () => "Version 42 [1].");
  const web = createShortcutCompatibleWebSearchAction();
  try {
    const result = await runShortcut({
      replies: [],
      web,
      model,
      prompt: "What is the latest stable version of ExampleJS?",
    });
    expect(search).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(search.mock.calls[0][1].body)).query).toBe(
      "latest stable version of ExampleJS",
    );
    expect(model).toHaveBeenCalledTimes(1);
    expect(result.response).toContain("Version 42 [1].");
    expect(result.response).toContain("[Release](https://example.org/news)");
    expect(result.response).toContain("$0.007");
    expect(result.actionResults).toMatchObject([
      { success: true, data: { provider: "exa" } },
    ]);
    model.mockRejectedValueOnce(new Error("unavailable"));
    const fallback = await runShortcut({
      replies: [],
      web,
      model,
      prompt: "Please search the web for ExampleJS release notes.",
    });
    expect(fallback.response).toContain("[Release](https://example.org/news)");
    expect(search).toHaveBeenCalledTimes(2);
    const runtime = { actions: [web] } as IAgentRuntime;
    for (const prompt of [
      "Hi",
      "Search my files for ExampleJS",
      "What is the latest change to our repo?",
      "Look up my private message",
      "Look up a@example.com",
      "Look up site:intranet.local cost",
      "What are the latest releases? Don't use tools.",
      "Look up ExampleJS and then edit README",
      "Search the web for abc\nprivate details",
      "What is the latest API key?",
      "Look up http://localhost:8080",
      "Search the web for sk-XXXXXXXXXXXXXXXXXXXXXXXXXXXX",
      "What did we discuss today?",
    ]) {
      expect(
        await resolveRegisteredClientControl(runtime, prompt, "desktop"),
        prompt,
      ).toBeUndefined();
    }
    expect(
      await resolveRegisteredClientControl(
        runtime,
        "What's new in Node.js?",
        "cli",
      ),
    ).toMatchObject({ name: "WEB_SEARCH", query: "new in Node.js" });
    expect(
      await resolveRegisteredClientControl(
        runtime,
        "What's new in Node.js?",
        "gateway",
      ),
    ).toBeUndefined();
    vi.stubEnv("DOOLITTLE_BOT_RUNTIME", "worker");
    expect(
      await resolveRegisteredClientControl(
        runtime,
        "What's new in Node.js?",
        "desktop",
      ),
    ).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
