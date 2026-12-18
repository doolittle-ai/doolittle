import { ResponseSkeletonStreamExtractor } from "@elizaos/core";
import { resolveStreamingUpdate } from "@elizaos/shared/utils/streaming-text";
import { expect, it, vi } from "vitest";
import { createProviderStreamState } from "../../packages/agent/src/runtime/chat-turn/provider-streaming";
import { extractCompatTextContent } from "../../packages/agent/src/runtime/chat-turn/state";

it("filters internal envelopes without dropping plain text or JSON answers", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });

  await stream.onStreamChunk('\n  {"type":"tool_call"}');
  await stream.onCallbackContent({ text: '{"type":"tool_result"}' });
  await stream.onStreamChunk("Answer: ");
  const json = '{"answer":42}';
  await stream.onStreamChunk(json);
  await stream.onCallbackContent({ text: "Duplicated callback" });

  expect(stream.getResponse()).toBe(`Answer: ${json}`);
  expect(onResponseProgress.mock.calls).toEqual([
    [{ chunk: "Answer: ", phase: "model", response: "Answer: " }],
    [{ chunk: json, phase: "model", response: `Answer: ${json}` }],
  ]);
});

it("emits each concurrent token with the response as of that token", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });
  await Promise.all([
    stream.onStreamChunk("first"),
    stream.onStreamChunk(" second"),
  ]);
  expect(onResponseProgress.mock.calls).toEqual([
    [{ chunk: "first", phase: "model", response: "first" }],
    [{ chunk: " second", phase: "model", response: "first second" }],
  ]);
});

it("uses typed accumulated provenance as exact deltas and tolerates repeated chunks", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });

  await stream.onStreamChunk("Hel", "message", "Hel", 7);
  await stream.onStreamChunk("lo", "message", "Hello", 7);
  await stream.onStreamChunk("lo", "message", "Hello", 7);

  expect(stream.getResponse()).toBe("Hello");
  expect(onResponseProgress.mock.calls).toEqual([
    [
      {
        chunk: "Hel",
        phase: "model",
        response: "Hel",
        previousResponse: "",
        deltaProvenance: "typed-delta",
        streamRevision: 7,
      },
    ],
    [
      {
        chunk: "lo",
        phase: "model",
        response: "Hello",
        previousResponse: "Hel",
        deltaProvenance: "typed-delta",
        streamRevision: 7,
      },
    ],
  ]);
});

it("treats a changed typed stream revision as a correction rather than a blind append", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });

  await stream.onStreamChunk("wrong", "message", "wrong", 1);
  await stream.onStreamChunk("r", "message", "right", 2);

  expect(stream.getResponse()).toBe("right");
  expect(onResponseProgress.mock.calls.at(-1)?.[0]).toEqual({
    chunk: "right",
    phase: "model",
    response: "right",
    streamRevision: 2,
  });
  expect(
    onResponseProgress.mock.calls.at(-1)?.[0].deltaProvenance,
  ).toBeUndefined();
});

it("keeps unknown delta, snapshot and repeated-chunk compatibility without provenance", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });

  await stream.onStreamChunk("a");
  await stream.onStreamChunk("ab");
  await stream.onStreamChunk("b");
  await stream.onStreamChunk("b");

  expect(stream.getResponse()).toBe("abbb");
  expect(onResponseProgress.mock.calls.map(([update]) => update.chunk)).toEqual(
    ["a", "b", "b", "b"],
  );
});

it("does not expose complete tool, evaluator, or reasoning envelopes as assistant prose", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });

  await stream.onStreamChunk(
    JSON.stringify({
      type: "tool_call",
      toolCall: { name: "WRITE_FILE", args: { path: "private" } },
    }),
  );
  await stream.onStreamChunk(
    JSON.stringify({ type: "evaluation", thought: "private evaluator" }),
  );
  await stream.onStreamChunk(
    JSON.stringify({ type: "context_event", event: "private reasoning" }),
  );
  await stream.onStreamChunk("bad\u0001control");
  await stream.onStreamChunk("visible");

  expect(stream.getResponse()).toBe("visible");
  expect(onResponseProgress).toHaveBeenCalledTimes(1);
  expect(onResponseProgress.mock.calls[0]?.[0].response).toBe("visible");
});

it("does not reintroduce a filtered envelope through subsequent typed snapshots", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });
  const internal = JSON.stringify({ type: "tool_result", data: "private" });
  await stream.onStreamChunk(internal, "msg", internal, 5);
  await stream.onStreamChunk("more", "msg", `${internal}more`, 5);
  expect(onResponseProgress).not.toHaveBeenCalled();
  await stream.onStreamChunk("safe", "msg", "safe", 6);
  expect(stream.getResponse()).toBe("safe");
});

it("redacts structured envelope control bytes through the SDK extractor before provenance streaming", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });
  const extractor = new ResponseSkeletonStreamExtractor({
    skeleton: { spans: [{ kind: "free-string", key: "replyText" }] },
    streamFields: ["replyText"],
    unordered: true,
    gate: (preceding) =>
      (preceding as { shouldRespond?: string } | null)?.shouldRespond ===
      "RESPOND",
    onChunk: (chunk, _field, accumulated, streamRevision) => {
      void stream.onStreamChunk(chunk, "message", accumulated, streamRevision);
    },
  });
  const envelope = JSON.stringify({
    shouldRespond: "RESPOND",
    thought: "private reasoning fixture",
    actions: ["WRITE_FILE"],
    replyText: "Visible approved reply",
    facts: ["private fact"],
  });
  for (let index = 0; index < envelope.length; index += 7) {
    extractor.push(envelope.slice(index, index + 7));
  }
  extractor.flush();
  await vi.waitFor(() =>
    expect(stream.getResponse()).toBe("Visible approved reply"),
  );

  expect(onResponseProgress.mock.calls.length).toBeGreaterThan(0);
  const emitted = onResponseProgress.mock.calls
    .map(([update]) => update.chunk)
    .join("");
  expect(emitted).toBe("Visible approved reply");
  expect(emitted).not.toContain("private reasoning");
  expect(emitted).not.toContain("WRITE_FILE");
  expect(emitted).not.toContain("private fact");
  expect(
    onResponseProgress.mock.calls.every(
      ([update]) =>
        update.deltaProvenance === "typed-delta" &&
        typeof update.streamRevision === "number",
    ),
  ).toBe(true);
});

it("holds a structured reply when the SDK direct-answer gate denies it", async () => {
  const onResponseProgress = vi.fn();
  const stream = createProviderStreamState({
    resolveStreamingUpdate,
    extractCompatTextContent,
    onResponseProgress,
  });
  const extractor = new ResponseSkeletonStreamExtractor({
    skeleton: { spans: [{ kind: "free-string", key: "replyText" }] },
    streamFields: ["replyText"],
    unordered: true,
    gate: () => false,
    onChunk: (chunk, _field, accumulated, streamRevision) => {
      void stream.onStreamChunk(chunk, "message", accumulated, streamRevision);
    },
  });
  extractor.push(
    JSON.stringify({
      shouldRespond: "ACT",
      actions: ["WRITE_FILE"],
      replyText: "premature acknowledgement",
    }),
  );
  extractor.flush();
  await Promise.resolve();

  expect(stream.getResponse()).toBe("");
  expect(onResponseProgress).not.toHaveBeenCalled();
});
