import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";
import type { BranchAgent, BranchProfile } from "../shared/agent-branch";

// Never search the active repository or accept a renderer-supplied executable.
const bins = [
  join(homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];
export function prefersTextProfile(text: string) {
  return (
    text.length <= 2000 &&
    /^(?:summarize|paraphrase|rewrite|translate|rephrase|proofread)\b|\b(?:do not use (?:any )?tools|no tools)\b/i.test(
      text.trim(),
    ) &&
    !/\b(?:run|execute|browse|deploy|install|download|search|commit|test|fetch|open)\b/i.test(
      text,
    )
  );
}

export function agentExecutable(
  agent: BranchAgent,
  profile: BranchProfile = "full",
  text = "",
) {
  if (agent !== "hermes" && agent !== "openclaw")
    throw new Error("Unknown agent.");
  if (profile === "text" || (profile === "auto" && prefersTextProfile(text))) {
    const launcher = join(bins[0], `${agent}-text`);
    try {
      const path = realpathSync(launcher);
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (profile === "text")
      throw new Error(`Configure ${launcher} for text tasks first.`);
  }
  for (const bin of bins) {
    try {
      const path = realpathSync(join(bin, agent));
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {}
  }
  throw new Error(
    `Install and configure ${agent} in ~/.local/bin, /opt/homebrew/bin or /usr/local/bin first.`,
  );
}

type Turn = {
  sessionId?: string;
  signal: AbortSignal;
  emit: (text: string) => void;
  length: number;
  denied: boolean;
};
let warm: ReturnType<typeof launch> | undefined;
export function closeBranchConnection() {
  warm?.close();
}
function launch(key: string, executable: string) {
  const dir = mkdtempSync(join(tmpdir(), "doolittle-acp-"));
  const child = spawn(executable, ["acp"], {
    cwd: dir,
    stdio: ["pipe", "pipe", "ignore"],
    env: { HOME: homedir(), PATH: bins.join(":"), LANG: "en_US.UTF-8" },
  });
  let turn: Turn | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const sessions = new Set<string>();
  const connection = client({ name: "doolittle" })
    .onRequest(methods.client.session.requestPermission, () => {
      if (turn) turn.denied = true;
      return { outcome: { outcome: "cancelled" as const } };
    })
    .onNotification(methods.client.session.update, ({ params }) => {
      const update = params.update;
      if (
        !turn?.sessionId ||
        params.sessionId !== turn.sessionId ||
        turn.signal.aborted ||
        update.sessionUpdate !== "agent_message_chunk" ||
        update.content.type !== "text"
      )
        return;
      turn.length += update.content.text.length;
      if (turn.length > 128000) {
        close();
        return;
      }
      turn.emit(update.content.text);
    })
    .connect(
      ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        { maxMessageBytes: 1048576 },
      ),
    );
  function close() {
    if (closed) return;
    closed = true;
    if (warm?.close === close) warm = undefined;
    clearTimeout(idle);
    connection.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      }, 1000).unref();
    }
    rmSync(dir, { recursive: true, force: true });
  }
  child.once("error", close);
  child.stdin.on("error", close);
  child.once("exit", close);
  return {
    key,
    close,
    async send(
      agent: BranchAgent,
      cwd: string,
      text: string,
      signal: AbortSignal,
      emit: Turn["emit"],
    ) {
      if (turn || closed) throw new Error("Agent unavailable");
      clearTimeout(idle);
      const current: Turn = { signal, emit, length: 0, denied: false };
      turn = current;
      const cancel = () => {
        if (current.sessionId)
          void connection.agent
            .notify(methods.agent.session.cancel, {
              sessionId: current.sessionId,
            })
            .catch(() => {});
        setTimeout(close, 200).unref();
      };
      signal.addEventListener("abort", cancel, { once: true });
      const timeout = setTimeout(close, 120000);
      let complete = false;
      try {
        if (!sessions.size) {
          const hello = await connection.agent.request(
            methods.agent.initialize,
            { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} },
          );
          if (hello.protocolVersion !== PROTOCOL_VERSION)
            throw new Error("Unsupported ACP version");
        }
        signal.throwIfAborted();
        // A process-wide --session would silently share OpenClaw gateway history.
        const session = await connection.agent.request(
          methods.agent.session.new,
          {
            cwd,
            mcpServers: [],
            ...(agent === "openclaw"
              ? {
                  _meta: { sessionKey: `agent:main:doolittle-${randomUUID()}` },
                }
              : {}),
          },
        );
        if (!session.sessionId || sessions.has(session.sessionId))
          throw new Error("Agent reused an ACP session");
        sessions.add(session.sessionId);
        current.sessionId = session.sessionId;
        signal.throwIfAborted();
        const result = await connection.agent.request(
          methods.agent.session.prompt,
          { sessionId: current.sessionId, prompt: [{ type: "text", text }] },
        );
        complete =
          !closed &&
          !signal.aborted &&
          !current.denied &&
          current.length > 0 &&
          current.length <= 128000 &&
          result.stopReason === "end_turn";
        return complete;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        turn = undefined;
        if (!complete || sessions.size >= 8) close();
        else idle = setTimeout(close, 30000).unref();
      }
    },
  };
}
export async function runBranch(
  executable: string,
  agent: BranchAgent,
  cwd: string,
  text: string,
  signal: AbortSignal,
  emit: Turn["emit"],
  scope: string,
) {
  signal.throwIfAborted();
  const file = statSync(executable, { bigint: true });
  const key = JSON.stringify([
    scope,
    agent,
    executable,
    String(file.ino),
    String(file.ctimeNs),
  ]);
  if (warm?.key !== key) {
    closeBranchConnection();
    warm = launch(key, executable);
  }
  return warm.send(agent, cwd, text, signal, emit);
}
