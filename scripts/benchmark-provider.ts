#!/usr/bin/env nub
// nub scripts/benchmark-provider.ts [checkout]
// Synthetic local SSE and auth. Timings exclude provider inference and network I/O.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { createProviderStreamState } from "../packages/agent/src/runtime/chat-turn/provider-streaming";
import type { createDoolittleCodexReasoningPlugin } from "../packages/agent/src/runtime/native/plugin-registry/codex-reasoning";
import type { CodexResponsesBackend } from "../packages/agent/src/runtime/native/plugin-registry/codex-responses-backend";
import type { executeAgentTurnWithProgress } from "../packages/agent/src/runtime/turn-stream";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { check: { type: "boolean" } },
});
assert.ok(positionals.length <= 1, "Expected at most one checkout");
const project = realpathSync(positionals[0] ?? ".");
const runtime = resolve(project, "packages/agent/src/runtime");
const url = (file: string) => pathToFileURL(resolve(runtime, file)).href;
const sdk = createRequire(resolve(runtime, "index.ts"));
const { ResponseSkeletonStreamExtractor }: typeof import("@elizaos/core") =
  await import(url(sdk.resolve("@elizaos/core")));
const { resolveStreamingUpdate } = await import(
  url(sdk.resolve("@elizaos/shared/utils/streaming-text"))
);
const { extractCompatTextContent } = await import(url("chat-turn/state.ts"));
const createState: typeof createProviderStreamState = (
  await import(url("chat-turn/provider-streaming.ts"))
).createProviderStreamState;
const registry = "native/plugin-registry";
const Backend: typeof CodexResponsesBackend = (
  await import(url(`${registry}/codex-responses-backend.ts`))
).CodexResponsesBackend;
const plugin: typeof createDoolittleCodexReasoningPlugin = (
  await import(url(`${registry}/codex-reasoning.ts`))
).createDoolittleCodexReasoningPlugin;

// Replace only the agent execution step with our synthetic producer. Both
// checkouts still use their own turn publisher, frame logic and provider state.
async function loadPublisher(): Promise<typeof executeAgentTurnWithProgress> {
  const entry = url("turn-stream.ts");
  const stub =
    "export const handleAgentTurn = (_, context, hooks) => context.feed(hooks)";
  let replaced = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === entry && specifier === "./chat") {
        replaced = true;
        return {
          shortCircuit: true,
          url: `data:text/javascript,${encodeURIComponent(stub)}`,
        };
      }
      return next(specifier, context);
    },
  });
  try {
    const publisher = await import(entry);
    assert.ok(replaced, "Failed to isolate synthetic chat execution.");
    return publisher.executeAgentTurnWithProgress;
  } finally {
    hooks.deregister();
  }
}

const publish = await loadPublisher();
const trials = 31;
function stats(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  return {
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

function localBackend(chunks: string[]) {
  const text = chunks.join("");
  const events = [
    ...chunks.map((delta) => ({ type: "response.output_text.delta", delta })),
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text }] }],
      },
    },
  ];
  const body = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  const requests: Array<{ at: number; bytes: number }> = [];
  const backend = new Backend({
    baseUrl: "http://127.0.0.1:1/local-benchmark",
    authPath: "unused-fixture-path",
    loadAuth: async () => ({
      OPENAI_API_KEY: null,
      auth_mode: "chatgpt",
      last_refresh: "2026-01-01T00:00:00Z",
      tokens: {
        id_token: "",
        access_token: "fixture",
        refresh_token: "fixture",
        account_id: "fixture",
      },
    }),
    refreshAuth: async () => {
      throw new Error("Unexpected credential refresh");
    },
    fetchImpl: async (_, init) => {
      assert.equal(typeof init?.body, "string");
      requests.push({
        at: performance.now(),
        bytes: Buffer.byteLength(String(init?.body)),
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { backend, requests, sseBytes: Buffer.byteLength(body) };
}

const prompt = "Review the changed modules and report the result.";
async function measureBackend() {
  const { backend, requests, sseBytes } = localBackend(["Verified"]);
  const call = async () => {
    const start = performance.now();
    const result = await backend.generate({ prompt });
    const wallMs = performance.now() - start;
    assert.equal(result.text, "Verified");
    return wallMs;
  };
  await call();
  requests.length = 0;
  const warm = [];
  for (let i = 0; i < trials; i++) warm.push(await call());
  const start = performance.now();
  const queued = await Promise.all(Array.from({ length: trials }, call));
  assert.equal(requests.length, trials * 2);
  const bytes = requests.map((request) => request.bytes);
  assert.equal(new Set(bytes).size, 1);
  return {
    requestBodyBytes: bytes[0],
    sseBytes,
    warmMs: stats(warm),
    queuedToFetchMs: stats(
      requests.slice(trials).map((request) => request.at - start),
    ),
    queuedCompletionMs: stats(queued),
  };
}

// Distinct 40-character ASCII lines avoid the legacy overlapping snapshot heuristic.
function chunks(bytes: number) {
  return Array.from({ length: Math.ceil(bytes / 40) }, (_, i) =>
    `${i ? "*" : ">"} Verified src/module-${String(i).padStart(5, "0")}.ts. Passed.`
      .padEnd(40)
      .slice(0, bytes - i * 40),
  );
}

type Push = (
  chunk: string,
  id?: string,
  accumulated?: string,
  revision?: number,
) => Promise<void>;
type Producer = (push: Push) => Promise<void>;
async function measurePublishing(expected: string, produce: Producer) {
  const times = [];
  let eligible = 0;
  let frames = 0;
  for (let i = 0; i <= trials; i++) {
    const deltas: string[] = [];
    eligible = 0;
    const context = {
      services: { runController: { onUpdate: () => () => {} } },
      async feed(hooks: {
        onResponseProgress: (event: unknown) => Promise<void>;
      }) {
        const state = createState({
          resolveStreamingUpdate,
          extractCompatTextContent,
          onResponseProgress: (event) => {
            if (
              "deltaProvenance" in event &&
              event.deltaProvenance === "typed-delta"
            )
              eligible++;
            return hooks.onResponseProgress(event);
          },
        });
        await produce(state.onStreamChunk);
        return state.getResponse();
      },
    };
    const cpu = process.cpuUsage();
    const start = performance.now();
    const result = await publish(
      { userId: "benchmark", message: prompt },
      context as unknown as Parameters<typeof publish>[1],
      {
        onProgress: ({ delta }) => {
          deltas.push(delta);
        },
      },
    );
    const wallMs = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    if (i) times.push({ wallMs, cpuMs: (user + system) / 1_000 });
    frames = deltas.length;
    assert.equal(result.response, expected);
    assert.equal(deltas.join(""), expected);
  }
  return {
    bytes: Buffer.byteLength(expected),
    frames,
    typedDeltas: eligible,
    wallMs: stats(times.map((t) => t.wallMs)),
    cpuMs: stats(times.map((t) => t.cpuMs)),
  };
}

async function unusedBackend(): Promise<never> {
  throw new Error("Unexpected legacy backend");
}

async function measureRouted() {
  const reply = chunks(7000);
  const head = '{"action":"REPLY","replyText":"'.padStart(40);
  const { backend, requests, sseBytes } = localBackend([head, ...reply, '"}']);
  const handler = plugin(
    {
      name: "codex-cli",
      description: "Local benchmark",
      models: {
        TEXT_LARGE: unusedBackend,
      },
    },
    { createBackend: () => backend },
  ).models?.TEXT_LARGE;
  assert.ok(handler);
  const host = { getSetting: () => "fixture-model" } as unknown as Parameters<
    typeof handler
  >[0];
  const expected = reply.join("");
  let eligible = 0;
  const metrics = await measurePublishing(expected, async (push) => {
    let previousLength = 0;
    eligible = 0;
    const result = (await handler(host, { prompt, stream: true })) as {
      textStream: AsyncIterable<string>;
      text: Promise<string>;
    };
    let delivery = Promise.resolve();
    const extractor = new ResponseSkeletonStreamExtractor({
      skeleton: { spans: [{ kind: "free-string", key: "replyText" }] },
      unordered: true,
      streamFields: ["replyText"],
      gate: (fields) => fields?.action === "REPLY",
      onChunk: (chunk, _field, accumulated, revision) => {
        previousLength += chunk.length;
        if (accumulated?.length === previousLength) eligible++;
        delivery = delivery.then(() =>
          push(chunk, "benchmark", accumulated, revision),
        );
      },
    });
    for await (const chunk of result.textStream) extractor.push(chunk);
    extractor.flush();
    await delivery;
    assert.equal(JSON.parse(await result.text).replyText, expected);
  });
  assert.equal(requests.length, trials + 1);
  return {
    ...metrics,
    eligibleSdkDeltas: eligible,
    requestBodyBytes: requests[0].bytes,
    sseBytes,
  };
}

const backend = await measureBackend();
const routed = await measureRouted();
const append = [];
for (const bytes of [4096, 16384, 65536]) {
  const parts = chunks(bytes);
  const expected = parts.join("");
  assert.equal(expected.length, bytes);
  append.push(
    await measurePublishing(expected, async (push) => {
      let accumulated = "";
      for (const chunk of parts) {
        accumulated += chunk;
        await push(chunk, "benchmark", accumulated, 0);
      }
    }),
  );
}
if (values.check) {
  assert.equal(routed.eligibleSdkDeltas, 175);
  for (const sample of [routed, ...append]) {
    assert.equal(sample.frames, Math.ceil(sample.bytes / 40));
    assert.equal(sample.typedDeltas, sample.frames);
  }
}
console.log(
  JSON.stringify({ project, trials, backend, routed, append }, null, 2),
);
