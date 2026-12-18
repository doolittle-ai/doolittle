import { expect, it, vi } from "vitest";
import { CodexResponsesBackend } from "../../packages/agent/src/runtime/native/plugin-registry/codex-responses-backend";
import { codexResponsesInput } from "../../packages/agent/src/runtime/native/plugin-registry/codex-responses-input";

const auth = {
  OPENAI_API_KEY: null,
  auth_mode: "chatgpt" as const,
  last_refresh: "2026-10-25T00:00:00Z",
  tokens: {
    id_token: "",
    access_token: "fixture-token",
    refresh_token: "fixture-refresh",
    account_id: "fixture-account",
  },
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
  "base64",
);

it("loads the file type detector only when validating image bytes", async () => {
  vi.resetModules();
  const fileTypeFromBuffer = vi.fn(async () => ({
    ext: "png",
    mime: "image/png",
  }));
  const loadDetector = vi.fn(() => ({ fileTypeFromBuffer }));
  vi.doMock("file-type", loadDetector);
  try {
    const { codexResponsesInput: translate } = await import(
      "../../packages/agent/src/runtime/native/plugin-registry/codex-responses-input"
    );
    await translate([{ role: "user", content: "Hello" }]);
    await translate([
      {
        role: "user",
        content: [{ type: "image", image: "https://example.com/diagram.png" }],
      },
    ]);
    expect(loadDetector).not.toHaveBeenCalled();

    await translate([
      { role: "user", content: [{ type: "image", image: png }] },
    ]);
    expect(loadDetector).toHaveBeenCalledOnce();
    expect(fileTypeFromBuffer).toHaveBeenCalledExactlyOnceWith(png);
  } finally {
    vi.doUnmock("file-type");
    vi.resetModules();
  }
});

function response(
  output: unknown[] = [
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Verified", annotations: [] }],
    },
  ],
  completed = true,
) {
  return new Response(
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Verified" })}\n\n${completed ? `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "fixture-response", object: "response", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } })}\n\n` : ""}`,
    { headers: { "content-type": "text/event-stream" } },
  );
}
it("uses the official Responses client for text, image, reasoning, tools and usage", async () => {
  let body: Record<string, unknown> = {};
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return response([
      {
        type: "function_call",
        call_id: "call-one",
        name: "read",
        arguments: '{"path":"sum.mjs"}',
      },
    ]);
  });
  const delta = vi.fn();
  const backend = new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl,
    reasoningEffort: () => "medium",
  });
  const result = await backend.generate({
    prompt: "Inspect this",
    system: "Coding assistant",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect this" },
          { type: "image", image: png },
        ],
      },
    ],
    tools: [{ name: "read", parameters: { type: "object", properties: {} } }],
    toolChoice: "required",
    onTextDelta: delta,
  });
  expect(body).toMatchObject({
    store: false,
    stream: true,
    instructions: "Coding assistant",
    reasoning: { effort: "medium" },
    tool_choice: "required",
  });
  expect(JSON.stringify(body.input)).toContain("data:image/png;base64,");
  expect(body.tools).toEqual([
    expect.objectContaining({ type: "function", name: "read" }),
  ]);
  expect(result.toolCalls).toEqual([
    { id: "call-one", name: "read", arguments: '{"path":"sum.mjs"}' },
  ]);
  expect(result.usage).toEqual({
    inputTokens: 5,
    outputTokens: 2,
    totalTokens: 7,
  });
  expect(delta).toHaveBeenCalledWith("Verified");
});

it("round-trips strict tool placeholders using the original required fields", async () => {
  const tasks = {
    type: "array",
    items: {
      type: "object",
      required: ["kind", "path"],
      properties: {
        kind: { type: "string" },
        path: { type: "string" },
        query: { type: "string" },
        fromLine: { type: "integer" },
        label: { type: ["string", "null"] },
      },
    },
  };
  const parameters = {
    type: "object",
    required: ["eliza_turn_scope", "tasks"],
    properties: {
      eliza_turn_scope: { type: "object" },
      names: { type: "array", items: { type: "string" } },
      contexts: { type: "array", items: { type: "string" } },
      spawn: { type: "boolean" },
      arguments: { anyOf: [{ type: "object" }, { type: "string" }] },
      nullable: { anyOf: [{ type: "integer" }, { type: "null" }] },
      tasks,
    },
  };
  const data = {
    eliza_turn_scope: null,
    names: null,
    contexts: null,
    spawn: null,
    arguments: null,
    nullable: null,
    unknown: null,
    tasks: [
      {
        kind: "read",
        path: "sum.mjs",
        query: null,
        fromLine: null,
        label: null,
      },
      { kind: "search", path: null, query: "sum", fromLine: null },
      null,
    ],
  };
  const malformed = '{"names":null,';
  const raw = JSON.stringify(data);
  const output = [
    ["inspect", raw],
    ["inspect", malformed],
    ["unknown-tool", raw],
  ].map(([name, args], index) => ({
    type: "function_call",
    call_id: String(index),
    name,
    arguments: args,
  }));
  const backend = new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl: async (_url, init) => {
      const { tools } = JSON.parse(String(init?.body));
      expect(tools[0].parameters.required).toContain("names");
      expect(tools[0].parameters.properties.names.type).toEqual([
        "array",
        "null",
      ]);
      expect(tools[0].parameters.properties.tasks.items.required).toContain(
        "query",
      );
      return response(output);
    },
  });

  const result = await backend.generate({
    prompt: "Inspect this",
    tools: [{ name: "inspect", strict: true, parameters }],
  });
  expect(result.toolCalls.map((call) => call.arguments)).toEqual([
    JSON.stringify({
      eliza_turn_scope: null,
      nullable: null,
      unknown: null,
      tasks: [
        { kind: "read", path: "sum.mjs", label: null },
        { kind: "search", path: null, query: "sum" },
        null,
      ],
    }),
    malformed,
    raw,
  ]);
  expect(parameters.required).toEqual(["eliza_turn_scope", "tasks"]);
  expect(tasks.items.required).toEqual(["kind", "path"]);
});

it("preserves optional SDK response fields through the supported non-strict schema mode", async () => {
  let body: Record<string, unknown> = {};
  const schema = {
    type: "object",
    properties: {
      copyToClipboard: {
        type: "object",
        properties: { tags: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  };
  const backend = new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return response();
    },
  });
  await backend.generate({
    prompt: "Reply",
    responseFormat: { type: "json_schema", schema },
  });
  expect(body.text).toEqual({
    format: { type: "json_schema", name: "response", schema, strict: false },
  });
  expect(schema.properties.copyToClipboard).not.toHaveProperty("required");
});

it("retains paired, out-of-order tool results and avoids duplicate calls", async () => {
  const input = await codexResponsesInput([
    {
      role: "assistant",
      toolCalls: [
        { id: "a", name: "read", arguments: {} },
        { id: "b", name: "read", arguments: {} },
      ],
      content: [
        { type: "tool-call", toolCallId: "a", toolName: "read", args: {} },
      ],
    },
    { role: "tool", toolCallId: "b", content: "second" },
    { role: "tool", toolCallId: "a", content: "first" },
  ]);
  expect(input).toEqual([
    { type: "function_call", call_id: "a", name: "read", arguments: "{}" },
    { type: "function_call", call_id: "b", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "b", output: "second" },
    { type: "function_call_output", call_id: "a", output: "first" },
  ]);
});
it("refreshes an unauthorized linked token once without exposing provider bodies", async () => {
  const headers: Headers[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    headers.push(new Headers(init?.headers));
    return headers.length === 1
      ? new Response('{"error":{"message":"private-fixture-content"}}', {
          status: 401,
          headers: { "content-type": "application/json" },
        })
      : response();
  });
  const refreshAuth = vi.fn(async () => ({
    ...auth,
    tokens: { ...auth.tokens, access_token: "refreshed-fixture" },
  }));
  const result = await new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    refreshAuth,
    fetchImpl,
  }).generate({ prompt: "Hello" });
  expect(result.text).toBe("Verified");
  expect(refreshAuth).toHaveBeenCalledTimes(1);
  expect(headers.map((item) => item.get("authorization"))).toEqual([
    "Bearer fixture-token",
    "Bearer refreshed-fixture",
  ]);
});
it("does not automatically retry a failed request or disclose echoed private input", async () => {
  const fetchImpl = vi.fn<typeof fetch>(
    async () =>
      new Response('{"error":{"message":"private-fixture-content"}}', {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
  );
  const backend = new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl,
  });
  await expect(backend.generate({ prompt: "Hello" })).rejects.toThrow(
    "HTTP 403",
  );
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
it("rejects incomplete streams instead of claiming success", async () => {
  const backend = new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl: async () => response([], false),
  });
  await expect(backend.generate({ prompt: "Hello" })).rejects.toThrow(
    "did not complete",
  );
});
it("rejects invalid images and remote credential destinations before fetching", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const backend = new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl,
  });
  for (const image of [
    "file:///private/secret.png",
    "data:image/png;base64,not-valid!",
    new Uint8Array([1, 2]),
  ]) {
    await expect(
      backend.generate({
        prompt: "Inspect",
        messages: [{ role: "user", content: [{ type: "image", image }] }],
      }),
    ).rejects.toThrow("Unsupported Codex image");
  }
  await expect(
    backend.generate({
      prompt: "Inspect",
      messages: [
        { role: "assistant", content: [{ type: "image", image: png }] },
      ],
    }),
  ).rejects.toThrow("user message");
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(
    () =>
      new CodexResponsesBackend({ baseUrl: "https://untrusted.example/codex" }),
  ).toThrow("base URL");
});
it("honors cancellation without dispatching a request", async () => {
  const controller = new AbortController();
  controller.abort();
  const fetchImpl = vi.fn<typeof fetch>();
  const backend = new CodexResponsesBackend({
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl,
  });
  await expect(
    backend.generate({ prompt: "Hello", abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("uses the modern transport for every registered Codex model even without a reasoning override", async () => {
  const { createDoolittleCodexReasoningPlugin } = await import(
    "../../packages/agent/src/runtime/native/plugin-registry/codex-reasoning"
  );
  const legacy = vi
    .fn()
    .mockRejectedValue(new Error("Legacy backend must not run"));
  const generate = vi
    .fn()
    .mockResolvedValue({ text: "Modern transport", toolCalls: [] });
  const plugin = createDoolittleCodexReasoningPlugin(
    {
      name: "codex-cli",
      description: "Fixture model provider",
      models: { TEXT_LARGE: legacy },
    },
    { createBackend: () => ({ generate }) },
  );
  const handler = plugin.models?.TEXT_LARGE;
  if (!handler) throw new Error("Codex model registration missing");
  expect(
    await handler(
      { getSetting: () => undefined } as unknown as Parameters<
        typeof handler
      >[0],
      { prompt: "Hello" },
    ),
  ).toBe("Modern transport");
  expect(generate).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});
it("carries structured streaming provenance fields from the SDK into the backend request", async () => {
  const { createDoolittleCodexReasoningPlugin } = await import(
    "../../packages/agent/src/runtime/native/plugin-registry/codex-reasoning"
  );
  const generate = vi.fn().mockResolvedValue({
    text: "structured",
    toolCalls: [],
    finishReason: "stop",
  });
  const plugin = createDoolittleCodexReasoningPlugin(
    {
      name: "codex-cli",
      description: "Fixture model provider",
      models: { TEXT_LARGE: vi.fn() },
    },
    { createBackend: () => ({ generate }) },
  );
  const handler = plugin.models?.TEXT_LARGE;
  if (!handler) throw new Error("Codex model registration missing");
  const responseSkeleton = {
    spans: [{ kind: "free-string", key: "replyText" }],
  };
  const result = await handler(
    { getSetting: () => undefined } as unknown as Parameters<typeof handler>[0],
    {
      prompt: "Hello",
      stream: true,
      streamStructured: true,
      responseSkeleton,
    } as Parameters<typeof handler>[1],
  );
  if (typeof result === "string") throw new Error("Expected streaming result");
  for await (const _chunk of result.textStream) {
  }
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({
      streamStructured: true,
      responseSkeleton,
    }),
  );
});

it("preserves the SDK's structured tool output messages", async () => {
  const input = await codexResponsesInput([
    {
      role: "assistant",
      toolCalls: [{ id: "structured", name: "read", arguments: {} }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "structured",
          output: { type: "text", value: "Contents" },
        },
      ],
    },
  ]);
  expect(input.at(-1)).toEqual({
    type: "function_call_output",
    call_id: "structured",
    output: "Contents",
  });
});
it("pins the credential destination at construction and refuses redirects", async () => {
  const options = {
    baseUrl: "https://chatgpt.com/backend-api/codex",
    jitterMaxMs: 0,
    loadAuth: async () => auth,
    fetchImpl: vi.fn<typeof fetch>(async () => response()),
  };
  const backend = new CodexResponsesBackend(options);
  options.baseUrl = "https://untrusted.example";
  await backend.generate({ prompt: "Hello" });
  expect(options.fetchImpl.mock.calls[0][0].toString()).toContain(
    "https://chatgpt.com/",
  );
  expect(options.fetchImpl.mock.calls[0][1]?.redirect).toBe("error");
});

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(
    events
      .map(
        (event) =>
          `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function completedEvent(output: unknown[] = []) {
  return {
    type: "response.completed",
    response: {
      id: "fixture-response",
      object: "response",
      status: "completed",
      output,
      usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    },
  };
}

function handleResponseArgumentStream(
  deltas: string[],
  output: unknown[] = [],
): Response {
  return sse([
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: "item-handle-response",
        type: "function_call",
        call_id: "call-handle-response",
        name: "HANDLE_RESPONSE",
        arguments: "",
      },
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "other",
      output_index: 0,
      delta: "unrelated item",
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "item-handle-response",
      output_index: 1,
      delta: "unrelated index",
    },
    ...deltas.map((delta) => ({
      type: "response.function_call_arguments.delta",
      item_id: "item-handle-response",
      output_index: 0,
      delta,
    })),
    {
      type: "response.output_item.added",
      output_index: 1,
      item: {
        id: "item-write-file",
        type: "function_call",
        call_id: "call-write-file",
        name: "WRITE_FILE",
        arguments: "",
      },
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "item-write-file",
      output_index: 1,
      delta: '{"path":"private-fixture',
    },
    {
      type: "response.reasoning_text.delta",
      item_id: "reasoning-item",
      output_index: 2,
      delta: "private reasoning fixture",
    },
    completedEvent(output),
  ]);
}

it("starts independent requests concurrently without applying blind default jitter", async () => {
  const random = vi.spyOn(Math, "random").mockReturnValue(1);
  const resolvers: Array<(value: Response) => void> = [];
  const fetchImpl = vi.fn<typeof fetch>(
    () =>
      new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  try {
    const backend = new CodexResponsesBackend({
      loadAuth: async () => auth,
      fetchImpl,
    });
    const first = backend.generate({ prompt: "first independent request" });
    const second = backend.generate({ prompt: "second independent request" });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    expect(resolvers).toHaveLength(2);
    resolvers[0]?.(response());
    resolvers[1]?.(response());
    await expect(first).resolves.toMatchObject({ text: "Verified" });
    await expect(second).resolves.toMatchObject({ text: "Verified" });
  } finally {
    random.mockRestore();
  }
});

it("keeps explicit jitter configuration cancellable before dispatch", async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(1);
  const fetchImpl = vi.fn<typeof fetch>(async () => response());
  const controller = new AbortController();
  try {
    const backend = new CodexResponsesBackend({
      jitterMaxMs: 25,
      loadAuth: async () => auth,
      fetchImpl,
    });
    const pending = backend.generate({
      prompt: "explicitly delayed",
      abortSignal: controller.signal,
    });
    const rejection = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchImpl).not.toHaveBeenCalled();
    controller.abort();
    await rejection;
    await vi.advanceTimersByTimeAsync(25);
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
});

it("shares one in-flight auth refresh across concurrent unauthorized requests", async () => {
  let calls = 0;
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    calls += 1;
    return calls <= 2
      ? new Response('{"error":{"message":"expired fixture"}}', {
          status: 401,
          headers: { "content-type": "application/json" },
        })
      : response();
  });
  const refreshAuth = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      ...auth,
      tokens: { ...auth.tokens, access_token: "singleflight-fixture" },
    };
  });
  const backend = new CodexResponsesBackend({
    loadAuth: async () => auth,
    refreshAuth,
    fetchImpl,
  });
  const [first, second] = await Promise.all([
    backend.generate({ prompt: "first expired" }),
    backend.generate({ prompt: "second expired" }),
  ]);
  expect(first.text).toBe("Verified");
  expect(second.text).toBe("Verified");
  expect(refreshAuth).toHaveBeenCalledTimes(1);
});

it("reuses a completed refresh for staggered concurrent unauthorized retries", async () => {
  let oldTokenCalls = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const authorization = new Headers(init?.headers).get("authorization");
    if (authorization === "Bearer fixture-token") {
      oldTokenCalls += 1;
      if (oldTokenCalls === 2) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return new Response('{"error":{"message":"expired fixture"}}', {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return response();
  });
  const refreshAuth = vi.fn(async () => ({
    ...auth,
    tokens: { ...auth.tokens, access_token: "cached-refresh-fixture" },
  }));
  const backend = new CodexResponsesBackend({
    loadAuth: async () => auth,
    refreshAuth,
    fetchImpl,
  });
  await Promise.all([
    backend.generate({ prompt: "first staggered expired" }),
    backend.generate({ prompt: "second staggered expired" }),
  ]);
  expect(oldTokenCalls).toBe(2);
  expect(refreshAuth).toHaveBeenCalledTimes(1);
  await backend.generate({ prompt: "later independent request" });
  expect(refreshAuth).toHaveBeenCalledTimes(2);
});

it("propagates cancellation to an in-flight transport request", async () => {
  let requestSignal: AbortSignal | undefined;
  const fetchImpl = vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        requestSignal = init?.signal ?? undefined;
        requestSignal?.addEventListener(
          "abort",
          () => reject(new DOMException("fixture aborted", "AbortError")),
          { once: true },
        );
      }),
  );
  const controller = new AbortController();
  const backend = new CodexResponsesBackend({
    loadAuth: async () => auth,
    fetchImpl,
  });
  const pending = backend.generate({
    prompt: "cancel in flight",
    abortSignal: controller.signal,
  });
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
  const rejection = expect(pending).rejects.toMatchObject({
    name: "AbortError",
  });
  controller.abort();
  await rejection;
  expect(requestSignal?.aborted).toBe(true);
});

it("cancels a queued independent request without dispatching it", async () => {
  let releaseFirst: ((value: Response) => void) | undefined;
  const fetchImpl = vi.fn<typeof fetch>(
    () =>
      new Promise<Response>((resolve) => {
        releaseFirst ??= resolve;
      }),
  );
  const backend = new CodexResponsesBackend({
    maxConcurrentRequests: 1,
    loadAuth: async () => auth,
    fetchImpl,
  });
  const first = backend.generate({ prompt: "occupies the only slot" });
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
  const controller = new AbortController();
  const queued = backend.generate({
    prompt: "cancel while queued",
    abortSignal: controller.signal,
  });
  const rejection = expect(queued).rejects.toMatchObject({
    name: "AbortError",
  });
  controller.abort();
  await rejection;
  releaseFirst?.(response());
  await expect(first).resolves.toMatchObject({ text: "Verified" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("applies reactive retry-after throttling only after a rate-limit signal", async () => {
  vi.useFakeTimers();
  let fetchCount = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (_url, _init) => {
    fetchCount += 1;
    return fetchCount === 1
      ? new Response('{"error":{"message":"rate limited fixture"}}', {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "0.05",
          },
        })
      : response();
  });
  try {
    const backend = new CodexResponsesBackend({
      loadAuth: async () => auth,
      fetchImpl,
    });
    await expect(backend.generate({ prompt: "limited" })).rejects.toThrow(
      "HTTP 429",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const second = backend.generate({ prompt: "throttled successor" });
    await vi.advanceTimersByTimeAsync(49);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(second).resolves.toMatchObject({ text: "Verified" });
  } finally {
    vi.useRealTimers();
  }
});

it("streams only typed HANDLE_RESPONSE argument bytes for approved structured envelopes", async () => {
  const firstDelta = '{"shouldRespond":"RESPOND","replyText":"Hel';
  const secondDelta = 'lo there","facts":[]}';
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    handleResponseArgumentStream(
      [firstDelta, secondDelta],
      [
        {
          type: "function_call",
          call_id: "call-handle-response",
          name: "HANDLE_RESPONSE",
          arguments: `${firstDelta}${secondDelta}`,
        },
      ],
    ),
  );
  const deltas: string[] = [];
  const backend = new CodexResponsesBackend({
    loadAuth: async () => auth,
    fetchImpl,
  });
  const result = await backend.generate({
    prompt: "stream a structured reply",
    streamStructured: true,
    responseSkeleton: {
      spans: [{ kind: "literal" }, { kind: "free-string", key: "replyText" }],
    },
    onTextDelta: (delta) => deltas.push(delta),
  } as Parameters<CodexResponsesBackend["generate"]>[0]);
  expect(deltas).toEqual([firstDelta, secondDelta]);
  expect(deltas.join("")).not.toContain("private-fixture");
  expect(deltas.join("")).not.toContain("private reasoning");
  expect(result.toolCalls[0]?.name).toBe("HANDLE_RESPONSE");
});

it("keeps function arguments sealed without the typed structured envelope contract", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    handleResponseArgumentStream(['{"replyText":"hidden"}']),
  );
  const deltas: string[] = [];
  await new CodexResponsesBackend({
    loadAuth: async () => auth,
    fetchImpl,
  }).generate({
    prompt: "unstructured compatibility call",
    onTextDelta: (delta) => deltas.push(delta),
  });
  expect(deltas).toEqual([]);
});

it("counts serialized request bytes and retries only for opted-in measurements", async () => {
  const bodies: string[] = [];
  const backend = new CodexResponsesBackend({
    loadAuth: async () => auth,
    refreshAuth: async () => auth,
    fetchImpl: vi.fn<typeof fetch>(async (_, init) => {
      bodies.push(String(init?.body));
      return bodies.length === 1
        ? new Response("{}", { status: 401 })
        : response();
    }),
  });
  try {
    vi.stubEnv("DOOLITTLE_EVAL_CAPTURE_MODEL_USAGE", "true");
    const result = await backend.generate({ prompt: "Données privées" });
    expect(result.transport).toEqual({
      queueMs: expect.any(Number),
      responseHeadersMs: expect.any(Number),
      requests: 2,
      requestBodyBytes: Buffer.byteLength(bodies.join("")),
    });
    vi.stubEnv("DOOLITTLE_EVAL_CAPTURE_MODEL_USAGE", "false");
    expect(await backend.generate({ prompt: "unmeasured" })).not.toHaveProperty(
      "transport",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it("isolates overlapping refreshes across account changes", async () => {
  const accounts = ["first", "second"];
  const seen = new Set<string>();
  const backend = new CodexResponsesBackend({
    loadAuth: async () => ({
      ...auth,
      tokens: { ...auth.tokens, account_id: accounts.shift() ?? "" },
    }),
    refreshAuth: async (current) => {
      const id = current.tokens.account_id;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        ...current,
        tokens: { ...current.tokens, access_token: `renewed-${id}` },
      };
    },
    fetchImpl: vi.fn<typeof fetch>(async (_, init) => {
      const headers = new Headers(init?.headers);
      const id = headers.get("chatgpt-account-id");
      if (id && headers.get("authorization") === `Bearer renewed-${id}`) {
        seen.add(id);
        return response();
      }
      return new Response("{}", { status: 401 });
    }),
  });
  await Promise.all([
    backend.generate({ prompt: "A" }),
    backend.generate({ prompt: "B" }),
  ]);
  expect(seen).toEqual(new Set(["first", "second"]));
});
