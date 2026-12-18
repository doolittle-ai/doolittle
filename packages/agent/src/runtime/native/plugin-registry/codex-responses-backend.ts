import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { GenerateTextParams } from "@elizaos/core";
import type { CodexAuth } from "@elizaos/plugin-codex-cli";
import {
  defaultAuthPath,
  loadCodexAuth,
  refreshCodexAuth,
  toOpenAITools,
} from "@elizaos/plugin-codex-cli";
import type {
  CodexBackendConfig,
  CodexGenerateParams,
  CodexGenerateResult,
} from "@elizaos/plugin-codex-cli/src/codex-backend";
import type {
  Response,
  ResponseCreateParamsStreaming,
} from "openai/resources/responses/responses";
import { bindCodexCacheKey } from "../../prompt-cache/codex";
import { codexMessageText, codexResponsesInput } from "./codex-responses-input";
import { normalizeCodexToolArguments } from "./codex-tool-arguments";
import type { CodexTransportMetric } from "./eval-model-metrics";

const DEFAULT_MAX_CONCURRENT_REQUESTS = 4;
const MAX_ADAPTIVE_THROTTLE_MS = 60_000;
const DEFAULT_RATE_LIMIT_THROTTLE_MS = 1_000;

type CodexBackendOptions = CodexBackendConfig & {
  reasoningEffort?: () => string | undefined;
  maxConcurrentRequests?: number;
};
type StructuredGenerateParams = CodexGenerateParams & {
  streamStructured?: boolean;
  responseSkeleton?: {
    spans?: Array<{ kind?: string; key?: string }>;
  };
};

type ResponsesParams = CodexGenerateParams &
  Pick<GenerateTextParams, "providerOptions">;
type MeasuredResult = CodexGenerateResult & {
  transport?: CodexTransportMetric;
  usage?: { cacheReadInputTokens?: number };
};
type AuthGroup = { users: number; refresh?: Promise<CodexAuth> };

type QueuedRequest = {
  signal?: AbortSignal;
  start: () => void;
  fail: (error: unknown) => void;
  onAbort: () => void;
  settled: boolean;
};

function codexUsage(
  usage: NonNullable<Response["usage"]>,
): NonNullable<MeasuredResult["usage"]> {
  const tokens: NonNullable<MeasuredResult["usage"]> = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.total_tokens,
  };
  // A missing or malformed sample is not evidence of a cache miss.
  const cached = usage.input_tokens_details?.cached_tokens;
  if (
    Number.isSafeInteger(cached) &&
    Number.isSafeInteger(tokens.inputTokens) &&
    cached >= 0 &&
    cached <= tokens.inputTokens
  )
    tokens.cacheReadInputTokens = cached;
  return tokens;
}

function abortError(): DOMException {
  return new DOMException("Codex request aborted.", "AbortError");
}

function boundedConcurrency(value: number | undefined): number {
  return Number.isInteger(value) && value !== undefined
    ? Math.min(Math.max(value, 1), 16)
    : DEFAULT_MAX_CONCURRENT_REQUESTS;
}

function parseHttpDurationMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed))
    return Number.parseFloat(trimmed) * 1_000;
  let total = 0;
  let matched = false;
  for (const match of trimmed.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h)\b/giu)) {
    matched = true;
    const amount = Number.parseFloat(match[1] ?? "0");
    const unit = (match[2] ?? "").toLowerCase();
    total +=
      amount *
      (unit === "ms"
        ? 1
        : unit === "s"
          ? 1_000
          : unit === "m"
            ? 60_000
            : 3_600_000);
  }
  return matched ? total : undefined;
}

function parseMillisecondsHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) return Number.parseFloat(trimmed);
  return parseHttpDurationMs(value);
}

function rateLimitDelayMs(headers: Headers | undefined): number {
  if (!headers) return DEFAULT_RATE_LIMIT_THROTTLE_MS;
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
    const epochMs = Date.parse(retryAfter);
    if (Number.isFinite(epochMs)) return Math.max(0, epochMs - Date.now());
  }
  const signaledDelay = Math.max(
    parseMillisecondsHeader(headers.get("retry-after-ms")) ?? 0,
    parseHttpDurationMs(headers.get("x-ratelimit-reset-requests")) ?? 0,
    parseHttpDurationMs(headers.get("x-ratelimit-reset-tokens")) ?? 0,
  );
  return signaledDelay > 0 ? signaledDelay : DEFAULT_RATE_LIMIT_THROTTLE_MS;
}

function streamsApprovedHandleResponse(
  params: StructuredGenerateParams,
): boolean {
  return (
    params.streamStructured === true &&
    Array.isArray(params.responseSkeleton?.spans) &&
    params.responseSkeleton.spans.some(
      (span) => span?.kind === "free-string" && span?.key === "replyText",
    )
  );
}

export class CodexResponsesBackend {
  private activeRequests = 0;
  private readonly queuedRequests: QueuedRequest[] = [];
  private throttledUntil = 0;
  private throttleTimer: NodeJS.Timeout | undefined;
  private readonly authGroups = new Map<string, AuthGroup>();
  private readonly maxConcurrentRequests: number;
  private readonly cacheNonce = randomUUID();

  constructor(private readonly options: CodexBackendOptions = {}) {
    this.options = { ...options };
    let url: URL;
    try {
      url = new URL(options.baseUrl ?? "https://chatgpt.com/backend-api/codex");
    } catch {
      throw new Error("Invalid Codex base URL.");
    }
    const allowed =
      (url.hostname === "chatgpt.com" && url.protocol === "https:") ||
      (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
        ["http:", "https:"].includes(url.protocol));
    if (!allowed || url.username || url.password || url.search || url.hash)
      throw new Error(
        "Codex base URL must target ChatGPT or a local test server.",
      );
    this.maxConcurrentRequests = boundedConcurrency(
      options.maxConcurrentRequests,
    );
  }

  async generate(params: ResponsesParams): Promise<MeasuredResult> {
    const start =
      process.env.DOOLITTLE_EVAL_CAPTURE_MODEL_USAGE === "true"
        ? performance.now()
        : undefined;
    // A stream can outlive the initiating workspace scope while queued.
    const cacheKey = bindCodexCacheKey(this.cacheNonce, params.providerOptions);
    await this.acquireRequestSlot(params.abortSignal);
    try {
      const transport =
        start === undefined
          ? undefined
          : {
              queueMs: Math.round(performance.now() - start),
              requestBodyBytes: 0,
              responseHeadersMs: 0,
              requests: 0,
            };
      return await this.generateInner(params, cacheKey, transport);
    } finally {
      this.activeRequests--;
      this.pumpRequestQueue();
    }
  }

  private canStartRequest(): boolean {
    return (
      this.queuedRequests.length === 0 &&
      this.activeRequests < this.maxConcurrentRequests &&
      this.throttledUntil <= Date.now()
    );
  }

  private acquireRequestSlot(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.canStartRequest()) {
      this.activeRequests += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry: QueuedRequest = {
        signal,
        settled: false,
        onAbort: () => undefined,
        start: () => {
          if (entry.settled) return;
          entry.settled = true;
          signal?.removeEventListener("abort", entry.onAbort);
          this.activeRequests += 1;
          resolve();
        },
        fail: (error) => {
          if (entry.settled) return;
          entry.settled = true;
          signal?.removeEventListener("abort", entry.onAbort);
          reject(error);
        },
      };
      entry.onAbort = () => {
        const index = this.queuedRequests.indexOf(entry);
        if (index >= 0) this.queuedRequests.splice(index, 1);
        entry.fail(abortError());
        this.pumpRequestQueue();
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.queuedRequests.push(entry);
      this.pumpRequestQueue();
    });
  }

  private pumpRequestQueue(): void {
    while (
      this.queuedRequests.length > 0 &&
      this.activeRequests < this.maxConcurrentRequests &&
      this.throttledUntil <= Date.now()
    ) {
      const entry = this.queuedRequests.shift();
      if (!entry) break;
      if (entry.signal?.aborted) {
        entry.fail(abortError());
        continue;
      }
      entry.start();
    }
    if (!this.queuedRequests.length && this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = undefined;
    }
    const waitMs = this.throttledUntil - Date.now();
    if (this.queuedRequests.length > 0 && waitMs > 0 && !this.throttleTimer) {
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = undefined;
        this.pumpRequestQueue();
      }, Math.ceil(waitMs));
    }
  }

  private noteRateLimit(headers: Headers | undefined): void {
    const waitMs = Math.min(
      MAX_ADAPTIVE_THROTTLE_MS,
      rateLimitDelayMs(headers),
    );
    if (waitMs <= 0) return;
    this.throttledUntil = Math.max(
      this.throttledUntil,
      Date.now() + Math.ceil(waitMs),
    );
  }

  private async generateInner(
    params: ResponsesParams,
    cacheKey: ReturnType<typeof bindCodexCacheKey>,
    transport?: CodexTransportMetric,
  ): Promise<MeasuredResult> {
    const jitter = this.options.jitterMaxMs ?? 0;
    if (jitter > 0)
      await delay(Math.random() * jitter, undefined, {
        signal: params.abortSignal,
      });
    const input = await codexResponsesInput(params.messages, params.prompt);
    const system =
      params.system ??
      params.messages
        ?.filter(
          (message) =>
            message.role === "system" || message.role === "developer",
        )
        .map((message) => codexMessageText(message.content))
        .filter(Boolean)
        .join("\n\n") ??
      "";
    const effort = this.options.reasoningEffort?.();
    const format =
      typeof params.responseFormat === "object"
        ? params.responseFormat
        : { type: params.responseFormat };
    const toolChoice = params.toolChoice;
    const body: ResponseCreateParamsStreaming = {
      model: params.model ?? this.options.model ?? "gpt-6-luna",
      instructions: system,
      input,
      store: false,
      stream: true,
      ...(params.tools?.length
        ? {
            tools: toOpenAITools(
              params.tools,
            ) as ResponseCreateParamsStreaming["tools"],
          }
        : {}),
      ...(toolChoice
        ? {
            tool_choice:
              typeof toolChoice === "string"
                ? toolChoice
                : {
                    type: "function",
                    name:
                      "name" in toolChoice
                        ? toolChoice.name
                        : toolChoice.function.name,
                  },
          }
        : {}),
      ...(effort
        ? {
            reasoning: {
              effort: effort as NonNullable<
                ResponseCreateParamsStreaming["reasoning"]
              >["effort"],
            },
          }
        : {}),
      ...(format.type === "json_object"
        ? { text: { format: { type: "json_object" } } }
        : format.type === "json_schema" && "schema" in format
          ? {
              text: {
                format: {
                  type: "json_schema",
                  name: "response",
                  schema: format.schema,
                  // Eliza's planner schemas contain optional fields. Keep that
                  // contract instead of requesting OpenAI's all-fields-required mode.
                  strict: false,
                },
              },
            }
          : {}),
    };
    const { default: OpenAI } = await import("openai");
    params.abortSignal?.throwIfAborted();
    const path = this.options.authPath ?? defaultAuthPath();
    let auth = await (this.options.loadAuth ?? loadCodexAuth)(path);
    // A slow 401 may arrive after another request has rotated the credentials.
    // Share one refresh only while calls using the identical credentials overlap.
    const key = JSON.stringify([
      auth.tokens.account_id,
      auth.tokens.access_token,
      auth.tokens.refresh_token,
    ]);
    const group: AuthGroup = this.authGroups.get(key) ?? { users: 0 };
    group.users++;
    this.authGroups.set(key, group);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        params.abortSignal?.throwIfAborted();
        // Refresh can change account identity. Bind the hint at dispatch.
        body.prompt_cache_key = cacheKey?.(body.model, auth.tokens.account_id);
        const client = new OpenAI({
          apiKey: auth.tokens.access_token,
          baseURL:
            this.options.baseUrl ?? "https://chatgpt.com/backend-api/codex",
          organization: null,
          project: null,
          maxRetries: 0,
          logLevel: "off",
          fetch: transport
            ? async (url, init) => {
                const sentAt = performance.now();
                transport.requests++;
                if (typeof init?.body === "string")
                  transport.requestBodyBytes += Buffer.byteLength(init.body);
                const response = await (
                  this.options.fetchImpl ?? globalThis.fetch
                )(url, init);
                transport.responseHeadersMs += Math.round(
                  performance.now() - sentAt,
                );
                return response;
              }
            : this.options.fetchImpl,
          fetchOptions: { redirect: "error" },
          defaultHeaders: {
            "chatgpt-account-id": auth.tokens.account_id,
            originator: this.options.originator ?? "codex_cli_rs",
            "User-Agent": this.options.userAgent ?? "doolittle",
            "OpenAI-Beta": "responses=v1",
          },
        });
        try {
          const stream = await client.responses.create(body, {
            signal: params.abortSignal,
          });
          let completed: Response | undefined;
          const structuredHandleResponse = streamsApprovedHandleResponse(
            params as StructuredGenerateParams,
          );
          const handleResponseItems = new Map<number, string>();
          for await (const event of stream) {
            if (event.type === "response.output_item.added") {
              const item = event.item;
              handleResponseItems.delete(event.output_index);
              if (
                structuredHandleResponse &&
                item.type === "function_call" &&
                item.name === "HANDLE_RESPONSE"
              ) {
                if (item.id && Number.isSafeInteger(event.output_index))
                  handleResponseItems.set(event.output_index, item.id);
              }
            }
            if (event.type === "response.output_text.delta")
              params.onTextDelta?.(event.delta);
            if (
              event.type === "response.function_call_arguments.delta" &&
              event.item_id &&
              handleResponseItems.get(event.output_index) === event.item_id
            )
              params.onTextDelta?.(event.delta);
            if (
              event.type === "response.output_item.done" &&
              event.item.type === "function_call"
            ) {
              handleResponseItems.delete(event.output_index);
            }
            if (event.type === "response.completed") completed = event.response;
            if (
              event.type === "error" ||
              event.type === "response.failed" ||
              event.type === "response.incomplete"
            )
              throw new Error("Codex response did not complete.");
          }
          if (!completed)
            throw new Error("Codex stream ended before completion.");
          const schemas = new Map(
            params.tools?.map(({ name, parameters }) => [name, parameters]),
          );
          const toolCalls = completed.output.flatMap((item) =>
            item.type === "function_call"
              ? [
                  {
                    id: item.call_id,
                    name: item.name,
                    arguments: normalizeCodexToolArguments(
                      item.arguments,
                      schemas.get(item.name),
                    ),
                  },
                ]
              : [],
          );
          return {
            ...(transport ? { transport } : {}),
            text: completed.output
              .flatMap((item) =>
                item.type === "message"
                  ? item.content.flatMap((part) =>
                      part.type === "output_text" ? [part.text] : [],
                    )
                  : [],
              )
              .join(""),
            toolCalls,
            finishReason: toolCalls.length ? "tool_calls" : "stop",
            ...(completed.usage ? { usage: codexUsage(completed.usage) } : {}),
          };
        } catch (error) {
          if (params.abortSignal?.aborted)
            throw new DOMException("Codex request aborted.", "AbortError");
          if (error instanceof OpenAI.APIError) {
            if (error.status === 401 && attempt === 0) {
              try {
                group.refresh ??= (
                  this.options.refreshAuth ?? refreshCodexAuth
                )(auth, path);
                auth = await group.refresh;
              } catch {
                throw new Error("Codex authentication refresh failed.");
              }
              continue;
            }
            if (error.status === 429) this.noteRateLimit(error.headers);
            // Provider response bodies can contain echoed prompts/images. Keep
            // diagnostics bounded to status and never expose SDK request objects.
            throw new Error(
              `Codex request failed (HTTP ${error.status ?? "unavailable"}).`,
            );
          }
          throw new Error("Codex response stream did not complete.");
        }
      }
      throw new Error("Codex authentication could not be refreshed.");
    } finally {
      if (--group.users === 0) this.authGroups.delete(key);
    }
  }
}
