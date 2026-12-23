import { webSearch } from "@elizaos/agent/runtime/actions/web-search";
import type {
  Action,
  ActionParameters,
  ActionResult,
  HandlerOptions,
  JsonValue,
  Memory,
} from "@elizaos/core";
import { getMemoryText } from "@elizaos/core";

function messageText(message: Memory): string {
  const content = message.content;
  if (typeof content === "string") return content;
  return content && typeof content === "object" ? getMemoryText(message) : "";
}

function explicitWebSearchQuery(text: string): string {
  const trimmed = text.trim();
  const normalized = trimmed.toLowerCase();
  for (const alias of ["/web", "!web"]) {
    if (normalized === alias) return "";
    if (
      normalized.startsWith(`${alias} `) ||
      normalized.startsWith(`${alias}:`)
    ) {
      const remainder = trimmed.slice(alias.length);
      return (
        remainder.startsWith(":") ? remainder.slice(1) : remainder
      ).trim();
    }
  }
  return trimmed;
}

function recordValue(
  value: HandlerOptions | Record<string, JsonValue | undefined> | undefined,
  key: string,
): unknown {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function resolveWebSearchQuery(
  message: Memory,
  options: HandlerOptions | Record<string, JsonValue | undefined> | undefined,
): string | undefined {
  const nestedParameters = recordValue(options, "parameters");
  const nestedQuery =
    nestedParameters && typeof nestedParameters === "object"
      ? (nestedParameters as Record<string, unknown>).query
      : undefined;
  const shortcutQuery = recordValue(options, "query");
  const candidate =
    typeof nestedQuery === "string"
      ? nestedQuery
      : typeof shortcutQuery === "string"
        ? shortcutQuery
        : explicitWebSearchQuery(messageText(message));
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

type WebSearchResult = {
  title?: unknown;
  url?: unknown;
  excerpt?: unknown;
  excerpts?: unknown;
  snippet?: unknown;
};

function cleanSearchText(value: string, maxChars: number): string {
  const clean = value
    .replace(/<[^>]*>/g, " ")
    .replace(/[`*_>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function safeResultUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function webSearchFallbackText(
  query: string,
  result: ActionResult,
): string | undefined {
  if (!result.success || typeof result.text !== "string") return undefined;
  let parsedResults: unknown[] | undefined;
  try {
    const parsed = JSON.parse(result.text) as { results?: unknown };
    if (Array.isArray(parsed.results)) {
      parsedResults = parsed.results;
    }
  } catch {
    // Current Eliza search providers return a complete payload. Unstructured
    // provider text belongs to the SDK's synthesis path.
    return undefined;
  }
  if (!parsedResults?.length) return undefined;
  const rows = parsedResults.slice(0, 5).flatMap((candidate, index) => {
    if (!candidate || typeof candidate !== "object") return [];
    const item = candidate as WebSearchResult;
    const url = safeResultUrl(item.url);
    const rawTitle =
      typeof item.title === "string"
        ? item.title
        : url
          ? new URL(url).hostname
          : `Result ${index + 1}`;
    const title = cleanSearchText(rawTitle, 120).replaceAll("]", "\\]");
    const rawExcerpt = Array.isArray(item.excerpts)
      ? (item.excerpts.find(
          (excerpt): excerpt is string => typeof excerpt === "string",
        ) ?? "")
      : typeof item.excerpt === "string"
        ? item.excerpt
        : typeof item.snippet === "string"
          ? item.snippet
          : "";
    const excerpt = cleanSearchText(rawExcerpt, 320);
    const heading = url
      ? `${index + 1}. [${title}](${url})`
      : `${index + 1}. ${title}`;
    return [`${heading}${excerpt ? `\n   ${excerpt}` : ""}`];
  });
  if (rows.length === 0) return undefined;
  return `### Web results for “${cleanSearchText(query, 160)}”\n\n${rows.join("\n\n")}`;
}

async function searchExa(query: string, apiKey: string): Promise<ActionResult> {
  const failure = (text: string): ActionResult => ({
    success: false,
    text,
    data: { actionName: "WEB_SEARCH", provider: "exa" },
  });
  try {
    const response = await fetch("https://api.exa.ai/search", {
      method: "POST",
      headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        type: "auto",
        numResults: 5,
        contents: { highlights: { maxCharacters: 600 } },
      }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!response.ok) {
      return failure(`Exa search failed (HTTP ${response.status}).`);
    }
    const payload: unknown = await response.json();
    if (
      !payload ||
      typeof payload !== "object" ||
      !("results" in payload) ||
      !Array.isArray(payload.results)
    ) {
      return failure("Exa returned an invalid search response.");
    }
    const results = payload.results.slice(0, 5).flatMap((item: unknown) => {
      if (!item || typeof item !== "object") return [];
      const row = item as WebSearchResult & { highlights?: unknown };
      const url = safeResultUrl(row.url);
      if (!url) return [];
      const title =
        typeof row.title === "string"
          ? cleanSearchText(row.title, 120)
          : new URL(url).hostname;
      const excerpt = Array.isArray(row.highlights)
        ? row.highlights
            .filter((value): value is string => typeof value === "string")
            .join(" ")
        : "";
      return [{ url, title, excerpt: cleanSearchText(excerpt, 600) }];
    });
    if (!results.length)
      return failure("Exa returned no usable search results.");
    const text = JSON.stringify({ results });
    return {
      success: true,
      text,
      data: { actionName: "WEB_SEARCH", query, provider: "exa" },
    };
  } catch {
    return failure(
      "Exa search is temporarily unavailable. Check your connection and API key.",
    );
  }
}

/**
 * The SDK shortcut gate supplies captured slots at the top level of
 * HandlerOptions, while planner-selected actions receive validated parameters
 * under `options.parameters`. Normalize the two official execution paths at
 * the plugin boundary so the bundled WEB_SEARCH action works unchanged in
 * both.
 */
export function createShortcutCompatibleWebSearchAction(
  sourceAction: Action = webSearch,
): Action {
  return {
    ...sourceAction,
    handler: async (runtime, message, state, options, callback, responses) => {
      const query = resolveWebSearchQuery(message, options);
      const existingParameters = recordValue(options, "parameters");
      const parameters: ActionParameters = {
        ...(existingParameters && typeof existingParameters === "object"
          ? (existingParameters as ActionParameters)
          : {}),
        ...(query ? { query } : {}),
      };
      const normalizedOptions: HandlerOptions = {
        ...(options ?? {}),
        parameters,
      };
      const exaKey = process.env.EXA_API_KEY?.trim();
      const result =
        exaKey && query
          ? await searchExa(query, exaKey)
          : await sourceAction.handler(
              runtime,
              message,
              state,
              normalizedOptions,
              callback
                ? (content) => callback(content, sourceAction.name)
                : undefined,
              responses,
            );
      if (!result || result.userFacingText) return result;
      if (exaKey && query && !result.success && result.text) {
        return {
          ...result,
          userFacingText: result.text,
          verifiedUserFacing: true,
        };
      }
      const fallback = webSearchFallbackText(
        query ?? messageText(message),
        result,
      );
      if (!fallback) return result;
      return {
        ...result,
        userFacingText: fallback,
        verifiedUserFacing: true,
      };
    },
  };
}
