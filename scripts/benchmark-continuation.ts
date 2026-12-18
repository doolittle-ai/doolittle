#!/usr/bin/env nub
// Serialize actual continuation messages. This excludes provider envelopes,
// tokens, inference, and network I/O. No profile or credentials are used.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ActionResult, Memory } from "@elizaos/core";
import type { continuationMemory } from "../packages/agent/src/runtime/chat-turn/workspace-continuation";
import type { workspaceNoopRequirements } from "../packages/agent/src/runtime/chat-turn/workspace-noop-completion";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { check: { type: "boolean" } },
});
assert.ok(positionals.length <= 1);
const source = (name: string) =>
  pathToFileURL(
    resolve(
      positionals[0] ?? ".",
      "packages/agent/src/runtime/chat-turn",
      name,
    ),
  ).href;
const continuation: typeof continuationMemory = (
  await import(source("workspace-continuation.ts"))
).continuationMemory;
const requirements: typeof workspaceNoopRequirements = (
  await import(source("workspace-noop-completion.ts"))
).workspaceNoopRequirements;
const request =
  "Fix these failing tests in this workspace. Confirm the correction.";
const memory = { content: { text: request } } as Memory;
const trial = (repeated: boolean) => {
  const entries: ActionResult[] = [];
  let bytes = 0;
  const samples = [];
  for (let pass = 0; pass < 6; pass++) {
    const marker = `failure-${repeated ? 0 : pass}`;
    entries.push({
      success: false,
      text: `${marker} ${"test output ".repeat(83)}`,
      data: { actionName: "SHELL" },
    });
    const result = continuation(
      memory,
      request,
      entries,
      "One test still fails.",
      requirements(request),
    );
    const text = String(result.content.text);
    assert.ok(
      text.includes(request) && text.includes("previous_tool_evidence"),
    );
    if (values.check) {
      assert.ok(text.includes(marker));
      if (repeated) assert.equal(text.split(marker).length - 1, 1);
    }
    const size = Buffer.byteLength(JSON.stringify(result.content));
    bytes += size;
    samples.push(size);
  }
  return { samples, bytes };
};
const repeated = trial(true);
const unique = trial(false);
if (values.check) assert.ok(repeated.bytes < unique.bytes * 0.75);
console.log(JSON.stringify({ repeated, unique }));
