// Run explicitly after nub run sdk:split. Each sample has a fresh ESM cache.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { splitServiceEntries } from "../../packages/agent/src/runtime/application/eliza-services.ts";

const mode = process.argv[2];
if (!mode) {
  const samples = [];
  for (const variant of ["published", "split"]) {
    const result = execFileSync(
      process.execPath,
      ["--expose-gc", fileURLToPath(import.meta.url), variant],
      { encoding: "utf8" },
    );
    const { names, ...metrics } = JSON.parse(result);
    if (samples.length) assert.deepEqual(names, samples[0].names);
    samples.push({ names, ...metrics });
    console.log(variant, metrics);
  }
  assert.ok(
    samples[1].bytes < samples[0].bytes * 0.52,
    "Assistant and orchestration activation exceeded the split bundle budget",
  );
} else {
  const entries = splitServiceEntries();
  assert.equal(entries.size, 3, "Run nub run sdk:split first");
  const loaded = new Set();
  const observer = registerHooks({
    load(url, context, next) {
      loaded.add(url);
      return next(url, context);
    },
  });
  const startup = registerHooks({
    load(url, context, next) {
      return next(mode === "split" ? (entries.get(url) ?? url) : url, context);
    },
  });
  const start = performance.now();
  const [assistant, orchestrator] = await Promise.all([
    import("@elizaos/plugin-assistant"),
    import("@elizaos/plugin-agent-orchestrator"),
  ]);
  const ms = performance.now() - start;
  startup.deregister();
  global.gc();
  const heap = process.memoryUsage().heapUsed;
  const files = [...loaded].filter((url) =>
    /\/@elizaos\/plugin-(assistant|agent-orchestrator)\/dist\//.test(url),
  );
  const bytes = files.reduce(
    (sum, url) => sum + statSync(new URL(url)).size,
    0,
  );
  if (mode === "split") {
    assert.equal(
      files.length,
      5,
      "Expected two entries, two activation modules and the shared template renderer",
    );
    assert.ok(
      ![...loaded].some((url) =>
        /\/@octokit\/|\/doolittle-(pipeline|planner-loop|evaluator|.*-routes|smithers-task-)/.test(
          url,
        ),
      ),
    );
    assert.ok(![...loaded].some((url) => url.includes("/handlebars/")));
    const { compileTemplate } = await import(
      "@elizaos/plugin-assistant/text/template-rendering"
    );
    assert.equal(
      compileTemplate("{{#if ok}}{{name}}{{/if}}")({ ok: true, name: "A&B" }),
      "A&amp;B",
    );
    assert.ok([...loaded].some((url) => url.includes("/handlebars/")));
    assert.equal(await import("@elizaos/plugin-assistant"), assistant);
    assert.equal(
      await import("@elizaos/plugin-agent-orchestrator"),
      orchestrator,
    );
  }
  const first = performance.now();
  const turn = () =>
    assistant.runV5MessageRuntimeStage1({
      runtime: {},
      message: {},
      codingActionProfile: { kind: "pi" },
    });
  await Promise.all(
    [turn(), turn()].map((call) => assert.rejects(call, /requires codingMode/)),
  );
  const firstMessageMs = performance.now() - first;
  if (mode === "split")
    assert.equal(
      [...loaded].filter((url) => url.includes("/doolittle-pipeline-")).length,
      1,
    );
  const count = (module) =>
    [...loaded].filter((url) => url.includes("/doolittle-" + module + "-"))
      .length;
  if (mode === "split") {
    assert.equal(count("planner-loop"), 0);
    assert.equal(count("evaluator"), 0);
  }
  // Real planner and evaluator with deterministic local model and tool responses.
  const toolStart = performance.now();
  const models = [];
  let reads = 0;
  const answer = "The record is green.";
  const result = await assistant.runPlannerLoop({
    context: {
      id: "check",
      events: [
        {
          id: "request",
          type: "message_handler",
          metadata: { plan: { intents: ["Read a local record."] } },
        },
      ],
    },
    tools: [
      {
        name: "LOOKUP",
        description: "Read a local record.",
        parameters: { type: "object", properties: {} },
      },
    ],
    runtime: {
      useModel: async (model) => {
        models.push(model);
        if (model === "ACTION_PLANNER") {
          if (mode === "split") assert.equal(count("evaluator"), 0);
          return {
            text: "",
            toolCalls: [{ id: "read", name: "LOOKUP", arguments: {} }],
          };
        }
        return JSON.stringify({
          decision: "FINISH",
          success: true,
          thought: "Read succeeded.",
          messageToUser: answer,
          replyEffectStatus: "none",
        });
      },
    },
    executeToolCall: async () => {
      reads++;
      return { success: true, text: answer };
    },
  });
  const firstToolMs = performance.now() - toolStart;
  assert.deepEqual(models, ["ACTION_PLANNER", "RESPONSE_HANDLER"]);
  assert.equal(reads, 1);
  assert.equal(result.finalMessage, answer);
  assert.equal(result.trajectory.evaluatorOutputs.length, 1);
  if (mode === "split") {
    assert.equal(count("planner-loop"), 1);
    assert.equal(count("evaluator"), 1);
  }
  let status;
  const response = {
    writeHead(code) {
      status = code;
    },
    end() {},
  };
  assert.equal(
    await orchestrator.handleCodingAgentRoutes(
      { method: "GET" },
      response,
      "/api/task-agents/preflight",
      {},
    ),
    true,
  );
  assert.equal(status, 503);
  if (mode === "split") {
    assert.ok(
      [...loaded].some((url) => url.includes("/doolittle-agent-routes-")),
    );
    assert.ok(
      ![...loaded].some((url) => url.includes("/doolittle-issue-routes-")),
    );
  }
  observer.deregister();
  console.log(
    JSON.stringify({
      names: [Object.keys(assistant), Object.keys(orchestrator)],
      bytes,
      ms,
      heap,
      firstMessageMs,
      firstToolMs,
    }),
  );
}
