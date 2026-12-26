// macOS live smoke. Only use a dedicated test home with local ACP launchers.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { sampleTree } from "../tests/support/desktop-resources";
import { isolatedRuntimeEnvironment } from "../tests/support/isolated-runtime-environment";

const home = process.env.DOOLITTLE_HANDOFF_TEST_HOME;
const port = Number(process.env.DOOLITTLE_HANDOFF_OLLAMA_PORT ?? 11434);
if (
  process.platform !== "darwin" ||
  !home ||
  !/^\/[a-zA-Z0-9_./-]+$/.test(home) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
)
  throw Error(
    "Set a dedicated DOOLITTLE_HANDOFF_TEST_HOME and local Ollama port on macOS.",
  );
const baseUrl = `http://127.0.0.1:${port}`;
const exe = resolve("apps/gpui/target/release/doolittle-gpui");
const trials = Number(process.argv[2] ?? 3);
if (!Number.isInteger(trials) || trials < 1)
  throw Error("Expected a positive number of trials");
async function measure(root: string, mode: "idle" | "send" | "recall") {
  const start = performance.now();
  const child = spawn(exe, [], {
    env: {
      ...isolatedRuntimeEnvironment(root),
      OLLAMA_API_ENDPOINT: `${baseUrl}/api`,
      OLLAMA_EMBEDDING_MODEL:
        process.env.DOOLITTLE_HANDOFF_EMBEDDING ?? "nomic-embed-text:latest",
      DOOLITTLE_GPUI_TEST: mode === "idle" ? undefined : mode,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const closed = once(child, "close");
  const timeout = setTimeout(
    () => child.kill("SIGKILL"),
    mode === "idle" ? 15000 : 180000,
  );
  const lock = join(root, ".doolittle-gpui/pglite/eliza-pglite.lock");
  try {
    let readyMs = 0;
    let complete = false;
    for await (const line of createInterface({ input: child.stderr })) {
      const ms = Math.round(performance.now() - start);
      if (line === "Doolittle window ready") readyMs = ms;
      if (!readyMs || (mode !== "idle" && line !== "Journey complete"))
        continue;
      await delay(450);
      console.log(
        JSON.stringify({
          mode,
          readyMs,
          elapsedMs: ms,
          ...(mode === "send" ? {} : sampleTree(child.pid, true)),
        }),
      );
      complete = true;
      break;
    }
    if (!complete) throw Error(`GPUI failed during ${mode}`);
  } finally {
    child.kill();
    await closed;
    clearTimeout(timeout);
    for (let i = 0; i < 100 && existsSync(lock); i++) await delay(100);
  }
  if (existsSync(lock)) throw Error("Host did not release its profile.");
}
for (let i = 0; i < trials; i++) {
  const root = mkdtempSync("/tmp/dool-gpui.");
  const profile = join(root, ".doolittle-gpui");
  const bin = join(root, ".local/bin");
  try {
    mkdirSync(profile);
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(profile, "settings.json"),
      JSON.stringify({
        model: {
          provider: "ollama",
          model: process.env.DOOLITTLE_HANDOFF_MODEL ?? "qwen2.5:3b",
          baseUrl,
          temperature: 0,
          maxTokens: 512,
        },
      }),
    );
    for (const agent of [
      "hermes",
      "openclaw",
      "hermes-text",
      "openclaw-text",
    ]) {
      if (!existsSync(join(home, ".local/bin", agent))) {
        if (agent.endsWith("-text")) continue;
        throw Error(`Missing test launcher for ${agent}`);
      }
      writeFileSync(
        join(bin, agent),
        `#!/bin/sh\nexport HOME="${home}"\nexport PATH="$HOME/.local/bin:$PATH"\nexec "$HOME/.local/bin/${agent}" "$@"\n`,
        { mode: 0o700 },
      );
    }
    await measure(root, "idle");
    await measure(root, "send");
    rmSync(bin, { recursive: true });
    await measure(root, "recall");
  } finally {
    if (!existsSync(join(profile, "pglite/eliza-pglite.lock")))
      rmSync(root, { recursive: true, force: true });
  }
}
