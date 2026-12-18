import type { ProviderCachePolicy } from "./types";

/**
 * Map a Doolittle provider id (resolved from settings `model.provider`) to its
 * prompt-caching capability.
 *
 * IMPORTANT: only providers whose plugin actually *consumes* `promptSegments`
 * are classified `explicit`. The installed SDK plugins `@elizaos/plugin-anthropic`
 * and `@elizaos/plugin-openai` do (Anthropic → `cache_control: ephemeral`,
 * OpenAI → prefix caching). Linked Claude OAuth now routes through the same
 * official Anthropic handler. Codex Responses separately accepts SDK-issued
 * routing keys in bound conversations (see codex.ts). It does not consume
 * direct prompt segments. Ollama reuses identical prefixes implicitly.
 *
 * Substring matching keeps unknown providers degrading safely to `none`.
 */
export function resolveProviderCachePolicy(
  provider: string | undefined,
): ProviderCachePolicy {
  const id = (provider ?? "").toLowerCase();

  // @elizaos/plugin-anthropic — explicit cache_control breakpoints (up to 4).
  // Explicit Claude CLI fallback receives the same lossless prompt and simply
  // ignores the optional segment hints.
  if (id.includes("anthropic") || id.includes("claude-code")) {
    return {
      mode: "explicit",
      maxStableBreakpoints: 4,
      emitsPromptCacheKey: false,
    };
  }

  // @elizaos/plugin-openai — automatic prefix caching keyed by promptCacheKey.
  if (id.includes("openai")) {
    return {
      mode: "explicit",
      maxStableBreakpoints: 1,
      emitsPromptCacheKey: true,
    };
  }

  // ollama / local llama.cpp — implicit prefix-KV reuse, no explicit hints.
  if (id.includes("ollama") || id.includes("local")) {
    return {
      mode: "implicit",
      maxStableBreakpoints: 1,
      emitsPromptCacheKey: false,
    };
  }

  // No segment hints for other direct calls, including Codex and Eliza Cloud.
  return { mode: "none", maxStableBreakpoints: 0, emitsPromptCacheKey: false };
}
