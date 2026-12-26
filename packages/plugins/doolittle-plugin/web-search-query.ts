import type { IAgentRuntime, Service } from "@elizaos/core";

// An empty shortcut needs a usage hint. Non-search messages, including
// browser commands, must never become a shortcut's provider query.
export function explicitWebSearchQuery(text: string): string | undefined {
  const command = text.trim();
  const match = /^([/!]web)(?:\s+|:|$)/iu.exec(command);
  if (!match) return undefined;
  const query = command.slice(match[0].length).trim();
  if (
    command.startsWith("/") &&
    /^(fetch|inspect|snapshot)(?:\s|$)/iu.test(query)
  )
    return undefined;
  return query;
}

type GlobalScope = {
  level: "global";
  agentId: IAgentRuntime["agentId"];
  requesterId: IAgentRuntime["agentId"];
};

type SecretService = Service & {
  exists(key: string, scope: GlobalScope): Promise<boolean>;
  getGlobal(key: string): Promise<string | null>;
  delete(key: string, scope: GlobalScope): Promise<boolean>;
};

function scope(runtime: IAgentRuntime): GlobalScope {
  return {
    level: "global",
    agentId: runtime.agentId,
    requesterId: runtime.agentId,
  };
}

// Do not copy vault credentials to process.env or let isolated workers
// inherit an integration through a host's profile.
function secrets(runtime: IAgentRuntime) {
  if (process.env.DOOLITTLE_BOT_RUNTIME === "worker") return;
  return runtime.getService?.<SecretService>("SECRETS");
}
export function exaEnvironmentKey() {
  return process.env.DOOLITTLE_BOT_RUNTIME === "worker"
    ? undefined
    : process.env.EXA_API_KEY?.trim() || undefined;
}

// Routing needs only metadata. Resolve the current value just before dispatch
// so rotations and removals take effect without restarting the lead.
export async function hasExaKey(runtime: IAgentRuntime) {
  return (
    !!exaEnvironmentKey() ||
    !!(await secrets(runtime)?.exists("EXA_API_KEY", scope(runtime)))
  );
}

export async function readExaKey(runtime: IAgentRuntime) {
  return (
    exaEnvironmentKey() ??
    (await secrets(runtime)?.getGlobal("EXA_API_KEY"))?.trim()
  );
}

export async function removeStoredExaKey(runtime: IAgentRuntime) {
  return secrets(runtime)?.delete("EXA_API_KEY", scope(runtime));
}
