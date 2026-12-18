import { type Content, getTrajectoryContext, type Memory } from "@elizaos/core";
import type { resolveStreamingUpdate } from "@elizaos/shared/utils/streaming-text";
import type { extractCompatTextContent } from "./state";

export type ProviderStreamSource = "unset" | "callback" | "onStreamChunk";

const INTERNAL_CALLBACK_EVENT_TYPES = new Set([
  "tool_call",
  "tool_result",
  "tool_error",
  "evaluation",
  "context",
  "context_event",
]);

const INTERNAL_MODEL_PURPOSES = new Set([
  "evaluation",
  "evaluate",
  "should_respond",
  "provider",
  "action",
]);

/**
 * The SDK inherits the message stream for nested model calls, including its
 * post-turn fact/relationship evaluators. Those calls can emit tokenized JSON
 * without an event envelope. Use their async-local SDK attribution, never the
 * text itself, so an assistant's legitimate JSON answer remains streamable.
 */
function isInternalModelStream(): boolean {
  const purpose = getTrajectoryContext()?.purpose;
  return typeof purpose === "string" && INTERNAL_MODEL_PURPOSES.has(purpose);
}

function isInternalCallbackEventType(value: unknown): boolean {
  return typeof value === "string" && INTERNAL_CALLBACK_EVENT_TYPES.has(value);
}

function hasInvalidVisibleControlCharacter(text: string): boolean {
  // Preserve normal whitespace and reject the rest of the C0/C1 controls.
  return /[^\t\n\r\x20-\x7e\u00a0-\u{10ffff}]/u.test(text);
}

function parseInternalCallbackEnvelope(
  text: string,
): Record<string, unknown> | null {
  // Only JSON objects can carry an event envelope. Ordinary text tokens
  // should never allocate a JSON parser exception on the streaming path.
  if (!/^\s*\{/u.test(text)) return null;
  try {
    const envelope: unknown = JSON.parse(text);
    return typeof envelope === "object" &&
      envelope !== null &&
      !Array.isArray(envelope)
      ? (envelope as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isInternalCallbackContent(
  content: Content,
  actionName?: string,
): boolean {
  if (actionName?.trim()) {
    return true;
  }

  if (isInternalCallbackEventType(content.type)) {
    return true;
  }

  if (typeof content.text !== "string") {
    return false;
  }

  const envelope = parseInternalCallbackEnvelope(content.text);
  return isInternalCallbackEventType(envelope?.type);
}

export type ProviderStreamDeltaProvenance = "typed-delta" | "reconciled";

export type ProviderModelResponseProgress = {
  chunk: string;
  response: string;
  phase: "model";
  /**
   * `typed-delta` means a trusted upstream structured extractor supplied both
   * this exact delta and its accumulated text. Consumers may append it without
   * another whole-prefix comparison. `reconciled` is compatibility output and
   * must be reconciled against the full response.
   */
  deltaProvenance?: ProviderStreamDeltaProvenance;
  previousResponse?: string;
  streamRevision?: number;
};

export type ProviderStreamProgressHandler = (
  update: ProviderModelResponseProgress,
) => void | Promise<void>;

export type ProviderModelStreamingContext = {
  resolveStreamingUpdate: typeof resolveStreamingUpdate;
  extractCompatTextContent: typeof extractCompatTextContent;
  onResponseProgress?: ProviderStreamProgressHandler;
};

export type ProviderStreamState = {
  onCallbackContent: (
    content: Content,
    actionName?: string,
  ) => Promise<Memory[]>;
  onStreamChunk: (
    chunk: string,
    messageId?: string,
    accumulated?: string,
    streamRevision?: number,
  ) => Promise<void>;
  getResponse: () => string;
  setResponse: (nextResponse: string) => void;
};

export function createProviderStreamState(
  context: ProviderModelStreamingContext,
): ProviderStreamState {
  let activeStreamSource: ProviderStreamSource = "unset";
  let response = "";
  let lastStreamRevision: number | undefined;
  let blockedRevision: number | undefined;

  /**
   * The Eliza message service may emit a response-handler acknowledgement
   * before it enters the planner/action loop. Keep that text available as a
   * compatibility fallback, but never deliver it to the client: a later tool
   * call can make it stale or explicitly supersede it with the final planner
   * response. The terminal delivery happens in post-provider/finalize.ts.
   */
  const claimStreamSource = (
    source: Exclude<ProviderStreamSource, "unset">,
  ) => {
    if (activeStreamSource === "unset") {
      activeStreamSource = source;
      return true;
    }
    return activeStreamSource === source;
  };

  const appendIncomingText = (incoming: string): void => {
    const update = context.resolveStreamingUpdate(response, incoming);
    if (update.kind === "unchanged") {
      return;
    }
    if (update.kind === "append") {
      response += update.emittedText;
      return;
    }
    if (update.nextText) response = update.nextText;
  };

  return {
    onCallbackContent: async (content: Content, actionName?: string) => {
      if (
        isInternalModelStream() ||
        isInternalCallbackContent(content, actionName)
      ) {
        return [];
      }
      const chunk = context.extractCompatTextContent(content);
      if (!chunk || !claimStreamSource("callback")) {
        return [];
      }
      appendIncomingText(chunk);
      return [];
    },
    onStreamChunk: async (
      chunk: string,
      _messageId?: string,
      accumulated?: string,
      streamRevision?: number,
    ) => {
      // Check attribution before claiming the source or accumulating text.
      // Whole-chunk JSON parsing cannot identify split evaluator tokens.
      if (isInternalModelStream()) {
        return;
      }
      // The SDK serializes tool calls, tool results, and evaluator updates
      // through onStreamChunk. They are not assistant prose. Typed structured
      // extraction emits only approved reply text; raw complete envelopes
      // remain blocked here for compatibility producers.
      if (!chunk) return;
      const typed =
        typeof accumulated === "string" &&
        typeof streamRevision === "number" &&
        Number.isSafeInteger(streamRevision);
      if (typed && blockedRevision === streamRevision) return;
      const envelope = parseInternalCallbackEnvelope(chunk);
      if (
        hasInvalidVisibleControlCharacter(chunk) ||
        isInternalCallbackEventType(envelope?.type)
      ) {
        // Later snapshots in this revision would reintroduce rejected bytes.
        if (typed) blockedRevision = streamRevision;
        return;
      }
      const previousResponse = response;
      const typedDelta =
        typed &&
        (lastStreamRevision === streamRevision ||
          (!response && accumulated === chunk)) &&
        response.length + chunk.length === accumulated.length;
      if (
        !typedDelta &&
        typeof accumulated === "string" &&
        (hasInvalidVisibleControlCharacter(accumulated) ||
          isInternalCallbackEventType(
            parseInternalCallbackEnvelope(accumulated)?.type,
          ))
      ) {
        if (typed) blockedRevision = streamRevision;
        return;
      }
      if (!claimStreamSource("onStreamChunk")) return;
      lastStreamRevision = typed ? streamRevision : undefined;
      // Within an extractor revision, only expose the validated delta. Rescanning
      // every prior byte here turns long replies into quadratic work. A new
      // revision or incompatible length reconciles against the full snapshot.
      if (typedDelta) response += chunk;
      else if (typeof accumulated === "string") response = accumulated;
      else appendIncomingText(chunk);
      if (response === previousResponse) {
        return;
      }
      const emittedChunk = typedDelta
        ? chunk
        : response.startsWith(previousResponse)
          ? response.slice(previousResponse.length)
          : response;
      await context.onResponseProgress?.({
        chunk: emittedChunk,
        response,
        phase: "model",
        ...(typedDelta
          ? { deltaProvenance: "typed-delta" as const, previousResponse }
          : {}),
        ...(typeof streamRevision === "number" ? { streamRevision } : {}),
      });
    },
    getResponse: () => response,
    setResponse: (nextResponse: string) => {
      lastStreamRevision = undefined;
      response = nextResponse;
    },
  };
}

export type StreamingOutputModel = ReturnType<typeof createProviderStreamState>;
