// Private child of the native window. No HTTP listener or renderer-controlled paths.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { accessBranch } from "../desktop/src/main/agent-branch";
import { closeBranchConnection } from "../desktop/src/main/branch-client";

const dir = join(homedir(), ".doolittle-gpui");
const workspace = join(dir, "workspace");
mkdirSync(workspace, { recursive: true, mode: 0o700 });
Object.assign(process.env, {
  DOOLITTLE_DATA_DIR: dir,
  DOOLITTLE_WORKSPACE_DIR: workspace,
  DOOLITTLE_GATEWAY_DATA_DIR: join(dir, "gateway"),
  DOOLITTLE_HOOKS_DIR: join(dir, "hooks"),
  ELIZA_HOME: dir,
  ELIZA_STATE_DIR: dir,
  ELIZA_CONFIG_PATH: join(dir, "eliza.json"),
  ELIZA_ACP_STATE_DIR: join(dir, "plugin-acp"),
});
const controller = new AbortController();
const owner = {
  botId: "default",
  sessionId: randomUUID(),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
const { getApplicationSession, getAppContext } = await import(
  "../../packages/agent/src/runtime/bootstrap/index"
);
const { handleChatRoute } = await import(
  "../../packages/agent/src/server/routes/conversation/chat"
);
const { updateHandoff } = await import(
  "../../packages/agent/src/runtime/handoff-memory"
);

async function answer(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    !("agent" in input) ||
    !("text" in input)
  )
    throw Error();
  const { agent, text } = input;
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 16000 ||
    text.includes("\0")
  )
    throw Error();
  const { signal } = controller;
  const context = await getAppContext({
    startupMode: "api",
    eagerDeferredHydration: true,
  });
  signal.throwIfAborted();
  if (agent === "doolittle") {
    await context.ensureDeferredHydration("desktop-api");
    await context.ensureTurnPlugins(signal);
    const { runWithConversationWorkspace } = await import(
      "../../packages/agent/src/runtime/workspace-scope"
    );
    const response = await runWithConversationWorkspace(
      { ...owner, workspacePath: workspace },
      () =>
        handleChatRoute(
          context,
          new Request("http://localhost/chat", {
            method: "POST",
            signal,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              message: text,
              source: "desktop",
              roomId: owner.sessionId,
            }),
          }),
        ),
    );
    if (!response.ok) throw Error();
    return ((await response.json()) as { response: string }).response;
  }
  if (
    (agent !== "hermes" && agent !== "openclaw") ||
    !("approved" in input) ||
    input.approved !== true
  )
    throw Error();
  const [row] = await accessBranch(
    {
      botId: owner.botId,
      sessionId: owner.sessionId,
      action: "send",
      agent,
      profile: "auto",
      text,
      requestId: randomUUID(),
    },
    {
      dir,
      signal,
      canDelegate: () => !signal.aborted,
      // This process owns exactly one private, unscoped conversation.
      bots: {
        assertConversationOwner(botId, sessionId) {
          if (botId !== owner.botId || sessionId !== owner.sessionId)
            throw Error();
          return owner;
        },
        async resolveVerifiedConversationWorkspace() {
          throw Error("No project grants");
        },
      },
      confirm: async () => input.approved === true,
      emit: () => {},
      coordinate: async (job, dispatch) => {
        if (!dispatch || job.agent !== agent || job.action !== "send")
          throw Error();
        const reply = await dispatch(signal);
        return reply
          ? updateHandoff(context.runtime, undefined, job.id, { agent, reply })
          : "skipped";
      },
    },
  );
  if (row?.status !== "complete") throw Error();
  return `${row.reply}\n\nElizaOS memory · ${row.memory}`;
}

const lines = createInterface({ input: process.stdin });
lines.once("close", () => {
  controller.abort();
  closeBranchConnection();
});
try {
  for await (const line of lines) {
    let reply: string;
    try {
      reply = await answer(JSON.parse(line));
    } catch {
      reply = "Request failed. Check your local model and agent installation.";
    }
    process.stdout.write(`\nDOOLITTLE_RESULT ${JSON.stringify({ reply })}\n`);
  }
} finally {
  closeBranchConnection();
  await getApplicationSession().dispose("Window closed", { fast: true });
}

process.exit(0);
