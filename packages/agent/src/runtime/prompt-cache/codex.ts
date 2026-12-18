import type { GenerateTextParams } from "@elizaos/core";
import { currentConversationWorkspace } from "../workspace-scope";
import { hashParts } from "./digest";

/**
 * Eliza's planner and evaluator supply an OpenAI prefix key. Bind that
 * routing hint to this backend's lifetime and the host-approved workspace.
 * Never forward provider options, user content or local identifiers verbatim.
 */
export function bindCodexCacheKey(
  nonce: string,
  options: GenerateTextParams["providerOptions"],
) {
  const openai = options?.openai;
  if (!openai || typeof openai !== "object" || !("promptCacheKey" in openai))
    return;
  const prefix = openai.promptCacheKey;
  if (
    typeof prefix !== "string" ||
    prefix.length > 64 ||
    !prefix.trim() ||
    prefix === "v5:no-context-segments"
  )
    return;
  const scope = currentConversationWorkspace();
  if (!scope) return;
  const scopedPrefix = hashParts([
    nonce,
    JSON.stringify([
      scope.botId,
      scope.projectId,
      scope.workspacePath,
      scope.sessionId,
      prefix,
    ]),
  ]);
  return (model: string | undefined, accountId: string) => {
    if (!model || !accountId?.trim()) return;
    const routing = JSON.stringify([model, accountId]);
    return hashParts([scopedPrefix, routing]).slice(0, 32);
  };
}
