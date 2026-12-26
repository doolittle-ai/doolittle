import { publicWebQuery } from "@doolittle/contracts/web-lookup";
import {
  explicitWebSearchQuery,
  hasExaKey,
} from "@doolittle/plugins/doolittle-plugin/web-search-query";
import type { IAgentRuntime } from "@elizaos/core";
import { commandShortcutAliases } from "../actions/command-action";
import { hasExplicitNoToolsIntent } from "./no-tools-intent";
import { redactSensitiveText } from "./tool-activity";

export const DOOLITTLE_COMMAND_ACTION = "DOOLITTLE_COMMAND";
export const DOOLITTLE_SHELL_SHORTCUT_ACTION = "DOOLITTLE_SHELL_SHORTCUT";

/** Match only registered client controls; execution stays behind SDK gates. */
export function matchesRegisteredCommandShortcut(
  runtime: IAgentRuntime,
  text: string,
): boolean {
  if (
    !runtime.actions.some((action) => action.name === DOOLITTLE_COMMAND_ACTION)
  )
    return false;
  const command = text.trim().split(/\s|:/u, 1)[0];
  return commandShortcutAliases().includes(command);
}

export async function resolveRegisteredClientControl(
  runtime: IAgentRuntime,
  text: string,
  source: string,
): Promise<
  string | { name: "WEB_SEARCH"; query: string; automatic?: true } | undefined
> {
  if (source === "desktop" || source === "cli") {
    const explicit = explicitWebSearchQuery(text);
    const query = explicit ?? publicWebQuery(text);
    if (
      query !== undefined &&
      (explicit !== undefined ||
        (!hasExplicitNoToolsIntent(text) &&
          redactSensitiveText(query) === query)) &&
      runtime.actions.some((action) => action.name === "WEB_SEARCH") &&
      (await hasExaKey(runtime))
    )
      return {
        name: "WEB_SEARCH",
        query,
        ...(explicit === undefined ? { automatic: true as const } : {}),
      };
  }
  if (matchesRegisteredCommandShortcut(runtime, text))
    return DOOLITTLE_COMMAND_ACTION;
  const trimmed = text.trim();
  if (
    trimmed.startsWith("!") &&
    !/^!web(?:\s|:|$)/iu.test(trimmed) &&
    runtime.actions.some(
      (action) => action.name === DOOLITTLE_SHELL_SHORTCUT_ACTION,
    )
  )
    return DOOLITTLE_SHELL_SHORTCUT_ACTION;
}
