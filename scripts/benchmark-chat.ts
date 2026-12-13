/**
 * Replay 24 seconds of 200 ms transcript checkpoints, without the idle gaps.
 * Use a disposable Chromium origin so storage writes cross the real browser
 * boundary. Measure serialized characters, not physical disk allocation.
 * Run with nub scripts/benchmark-chat.ts [transcript-cache.ts chat-workspace-store.tsx].
 * Pass both saved source files to replay a previous revision on the same fixture.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import type { DisplayMessage } from "../apps/desktop/src/renderer/chat/models";

type TranscriptCache =
  typeof import("../apps/desktop/src/renderer/chat/transcript-cache");

const file = resolve("apps/desktop/src/renderer/chat/transcript-cache.ts");
const [input = file] = process.argv.slice(2);
const { outputFiles } = await build({
  stdin: {
    contents: readFileSync(input, "utf8"),
    resolveDir: dirname(file),
    loader: "ts",
  },
  bundle: true,
  globalName: "transcriptCache",
  write: false,
});
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
try {
  console.log("Chromium", browser.version());
  await measurePanelRetention(browser);
  // Include both the visual-audit scrollback length and large coding chats
  // around the cache's 3.5M character compaction boundary.
  const code = readFileSync(resolve(dirname(file), "ChatMessage.tsx"), "utf8");
  for (const [rows, answerChars] of [
    [121, 80],
    [495, 10_000],
    [495, 20_000],
  ]) {
    const page = await browser.newPage();
    await page.route("https://benchmark.invalid/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto("https://benchmark.invalid/");
    await page.addScriptTag({ content: outputFiles[0].text });
    const metrics = await page.evaluate(
      ({ rows, answerChars, code }) => {
        const { createTranscriptCacheWriter, loadStoredChatMessages } = (
          window as unknown as { transcriptCache: TranscriptCache }
        ).transcriptCache;
        const history: DisplayMessage[] = Array.from(
          { length: rows },
          (_, i) => ({
            id: `message-${i}`,
            createdAt: new Date(1_760_000_000_000 + i * 60_000).toISOString(),
            role: i % 2 === 0 ? "user" : "assistant",
            content:
              i % 2 === 0
                ? `Please review the next file for regressions (part ${i}).`
                : code
                    .repeat(Math.ceil(answerChars / code.length))
                    .slice(0, answerChars),
          }),
        );
        const reply: DisplayMessage = {
          id: "assistant:current",
          runId: "current",
          createdAt: new Date(1_760_000_000_000 + rows * 60_000).toISOString(),
          role: "assistant",
          content: "",
          pending: true,
        };
        const results = [];
        for (let run = 0; run < 6; run++) {
          localStorage.clear();
          let chars = 0;
          const writer = createTranscriptCacheWriter(
            {
              getItem: (key: string) => localStorage.getItem(key),
              setItem(key: string, value: string) {
                localStorage.setItem(key, value);
                chars += value.length;
              },
              removeItem: (key: string) => localStorage.removeItem(key),
            },
            (ok) => {
              if (!ok) throw new Error("Transcript checkpoint failed");
            },
          );
          const save = (length: number, pending: boolean) => {
            const current = {
              ...reply,
              content: code.slice(0, length),
              pending,
            };
            writer.schedule({ live: [...history, current] }, "live");
            writer.flush();
          };
          const start = performance.now();
          save(0, true);
          const firstMs = performance.now() - start;
          const firstChars = chars;
          const streamStart = performance.now();
          for (let step = 1; step <= 120; step++) save(step * 48, true);
          const streamMs = performance.now() - streamStart;
          const streamChars = chars - firstChars;
          const check = (pending: boolean) => {
            const current = loadStoredChatMessages(localStorage).live?.at(-1);
            if (
              current?.content !== code.slice(0, 5760) ||
              current.pending !== pending
            )
              throw new Error("Transcript recovery failed");
          };
          check(true);
          const finish = performance.now();
          save(5760, false);
          const totalMs = firstMs + streamMs + performance.now() - finish;
          check(false);
          if (run > 0) results.push({ totalMs, streamMs, chars, streamChars });
        }
        return results;
      },
      { rows, answerChars, code },
    );
    const median = (key: keyof (typeof metrics)[number]) =>
      metrics.map((metric) => metric[key]).sort((a, b) => a - b)[2];
    console.log(
      JSON.stringify({
        rows,
        answerChars,
        totalMs: median("totalMs"),
        streamMs: median("streamMs"),
        chars: median("chars"),
        streamChars: median("streamChars"),
      }),
    );
    if (input === file && median("streamChars") > 1_000_000)
      throw new Error("Streaming checkpoints rewrote the transcript");
    await page.close();
  }
} finally {
  await browser.close();
}

async function measurePanelRetention(
  browser: import("@playwright/test").Browser,
) {
  const store = resolve(
    "apps/desktop/src/renderer/session-workspace/chat-workspace-store.tsx",
  );
  const { outputFiles } = await build({
    stdin: {
      contents: `${readFileSync(process.argv[3] ?? store, "utf8")}
        export { createElement } from "react";
        export { createRoot } from "react-dom/client";
        export { flushSync } from "react-dom";`,
      resolveDir: dirname(store),
      loader: "tsx",
    },
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    bundle: true,
    globalName: "panel",
    write: false,
  });
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Runtime.getHeapUsage")).usedSize;
  };
  await page.addScriptTag({ content: outputFiles[0].text });
  type Panel =
    typeof import("../apps/desktop/src/renderer/session-workspace/chat-workspace-store") &
      Pick<typeof import("react"), "createElement"> &
      Pick<typeof import("react-dom/client"), "createRoot"> &
      Pick<typeof import("react-dom"), "flushSync">;
  type Harness = { panel: Panel; replace: () => void; retained: () => boolean };
  await page.evaluate(() => {
    const harness = window as unknown as Harness;
    const {
      createElement,
      createRoot,
      flushSync,
      ChatWorkspaceProvider,
      useWorkspaceState,
    } = harness.panel;
    const root = createRoot(document.body);
    let snapshot: WeakRef<object>;
    let replace: (rows: string[]) => void;
    // biome-ignore lint/correctness/noComponentHookFactories: Playwright serializes this entire callback into a fresh page once.
    function Transcript() {
      const [rows, update] = useWorkspaceState("conversation.messages", () => {
        const data: string[] = JSON.parse(
          JSON.stringify(
            Array.from(
              { length: 495 },
              (_, index) => index + "x".repeat(5_000),
            ),
          ),
        );
        snapshot = new WeakRef(data);
        return data;
      });
      replace = update;
      return String(rows.length);
    }
    flushSync(() =>
      root.render(
        createElement(ChatWorkspaceProvider, {
          children: createElement(Transcript),
        }),
      ),
    );
    harness.retained = () => !!snapshot.deref();
    harness.replace = () => {
      // Advance past React's double-buffered previous render.
      for (let i = 0; i < 4; i++) flushSync(() => replace([String(i)]));
      if (document.body.textContent !== "1")
        throw new Error("Workspace update failed");
    };
  });
  const initialHeap = await heap();
  await page.evaluate(() => (window as unknown as Harness).replace());
  const afterHeap = await heap();
  const retained = await page.evaluate(() =>
    (window as unknown as Harness).retained(),
  );
  console.log(JSON.stringify({ initialHeap, afterHeap, retained }));
  if (retained && !process.argv[3])
    throw new Error("A mounted panel retained its replaced initial transcript");
  await page.close();
}
