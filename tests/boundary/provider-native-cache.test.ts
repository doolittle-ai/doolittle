import { expect, it, vi } from "vitest";
import {
  createCodexReasoningBackend,
  createDoolittleCodexReasoningPlugin,
} from "../../packages/agent/src/runtime/native/plugin-registry/codex-reasoning";
import { CodexResponsesBackend } from "../../packages/agent/src/runtime/native/plugin-registry/codex-responses-backend";
import { runWithConversationWorkspace } from "../../packages/agent/src/runtime/workspace-scope";

const workspace = {
  workspacePath: "/private/project-alpha",
  botId: "private-bot",
  projectId: "private-project",
  sessionId: "private-session",
};

function account(accountId = "private-account") {
  return {
    OPENAI_API_KEY: null,
    auth_mode: "chatgpt" as const,
    last_refresh: "2026-01-01T00:00:00Z",
    tokens: {
      account_id: accountId,
      access_token: "fixture-token",
      refresh_token: "fixture-refresh",
      id_token: "",
    },
  };
}

function completion(cached?: unknown) {
  const event = {
    type: "response.completed",
    response: {
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "OK" }] },
      ],
      usage: {
        input_tokens: 2048,
        output_tokens: 1,
        total_tokens: 2049,
        input_tokens_details: { cached_tokens: cached },
      },
    },
  };
  return new Response(
    `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

function request(prefix = "v5:private-prefix", prompt = "First question") {
  return {
    model: "gpt-6-luna",
    system: "Stable reusable instruction. ".repeat(300),
    prompt,
    providerOptions: {
      openai: { promptCacheKey: prefix, promptCacheRetention: "24h" },
      eliza: { conversationId: "private-caller" },
    },
  };
}

it("preserves full input and scopes the SDK prefix hint to the admitted workspace, account and model", async () => {
  let current = account();
  const bodies: string[] = [];
  const options = {
    loadAuth: async () => current,
    fetchImpl: vi.fn<typeof fetch>(async (_, init) => {
      bodies.push(String(init?.body));
      return completion();
    }),
  };
  const backend = new CodexResponsesBackend(options);
  await backend.generate(request());
  const baseline = JSON.parse(bodies[0]);
  expect(baseline).not.toHaveProperty("prompt_cache_key");
  expect(baseline).not.toHaveProperty("prompt_cache_retention");
  expect(baseline).not.toHaveProperty("previous_response_id");
  expect(baseline.instructions).toBe(request().system);
  const send = async (
    scope = workspace,
    params = request(),
    target = backend,
  ) => {
    await runWithConversationWorkspace(scope, () => target.generate(params));
    const body = bodies.at(-1) ?? "";
    expect(body).not.toContain("private-");
    return JSON.parse(body).prompt_cache_key;
  };
  const first = await send();
  expect(first).toMatch(/^[a-f0-9]{32}$/u);
  expect(JSON.parse(bodies[1])).toEqual({
    ...baseline,
    store: false,
    prompt_cache_key: first,
  });
  expect(Buffer.byteLength(bodies[1]) - Buffer.byteLength(bodies[0])).toBe(54);
  expect(await send(workspace, request(undefined, "Second question"))).toBe(
    first,
  );
  const keys = [first];
  for (const field of Object.keys(workspace)) {
    keys.push(await send({ ...workspace, [field]: "other" }));
  }
  keys.push(await send(workspace, request("v5:next-prefix")));
  keys.push(await send(workspace, { ...request(), model: "other-model" }));
  keys.push(
    await send(workspace, request(), new CodexResponsesBackend(options)),
  );
  current = account("other-account");
  keys.push(await send());
  expect(new Set(keys).size).toBe(keys.length);
  for (const key of keys) expect(key).toMatch(/^[a-f0-9]{32}$/u);
  for (const prefix of ["", " ", "x".repeat(65), "v5:no-context-segments"]) {
    expect(await send(workspace, request(prefix))).toBeUndefined();
  }
  current = account("");
  expect(await send()).toBeUndefined();
});

it("recomputes cache scope after an account refresh", async () => {
  const keys: string[] = [];
  const backend = new CodexResponsesBackend({
    loadAuth: async () => account(),
    refreshAuth: async () => account("other-account"),
    fetchImpl: async (_, init) => {
      keys.push(JSON.parse(String(init?.body)).prompt_cache_key);
      return keys.length === 1
        ? new Response("{}", { status: 401 })
        : completion();
    },
  });
  await runWithConversationWorkspace(workspace, () =>
    backend.generate(request()),
  );
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBeTruthy();
  expect(keys[0]).not.toBe(keys[1]);
});

it("reports only validated, explicit cache reads through the SDK and opt-in usage observer", async () => {
  const observed = vi.fn();
  let cached: unknown;
  const bodies: string[] = [];
  const plugin = createDoolittleCodexReasoningPlugin(
    {
      name: "codex-cli",
      description: "Fixture",
      models: { TEXT_LARGE: vi.fn() },
    },
    {
      createBackend: (runtime) =>
        createCodexReasoningBackend(runtime, {
          loadAuth: async () => account(),
          fetchImpl: async (_, init) => {
            bodies.push(String(init?.body));
            return completion(cached);
          },
        }),
      observeUsage: observed,
    },
  );
  const handler = plugin.models?.TEXT_LARGE;
  if (!handler) throw new Error("Missing Codex handler");
  const runtime = { getSetting: () => undefined } as unknown as Parameters<
    typeof handler
  >[0];
  for (cached of [1024, 0, undefined, -1, 2.5, 2049, "private-string"]) {
    const result = await runWithConversationWorkspace(workspace, () =>
      handler(runtime, { ...request(), stream: true }),
    );
    if (typeof result === "string") throw new Error("Missing stream");
    const usage = await result.usage;
    const metric = observed.mock.lastCall?.[0];
    expect(JSON.parse(bodies.at(-1) ?? "").prompt_cache_key).toBeTruthy();
    expect(JSON.stringify(metric)).not.toContain("private-");
    if (cached === 1024 || cached === 0) {
      expect(usage?.cacheReadInputTokens).toBe(cached);
      expect(metric.cacheReadInputTokens).toBe(cached);
    } else {
      expect(usage).not.toHaveProperty("cacheReadInputTokens");
      expect(metric).not.toHaveProperty("cacheReadInputTokens");
    }
  }
});
