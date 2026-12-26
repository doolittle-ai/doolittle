import { createHash } from "node:crypto";
import * as workers from "node:worker_threads";

// The lead and named bots run in different isolates. A worker lock schedules
// access to one local model server without giving it another bot's credentials,
// prompts or vectors. Ollama owns the resident weights. Separate short embedding
// work from generation so streaming a reply cannot starve memory retrieval.
export async function localInference<T>(
  endpoint: string,
  kind: "text" | "embedding",
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const url = new URL(endpoint);
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    !workers.locks
  )
    return run();
  const key = createHash("sha256")
    .update([url.protocol, url.port, kind].join("/"))
    .digest("hex");
  return workers.locks.request(
    `doolittle.ollama.${key}`,
    signal ? { signal } : {},
    async () => {
      signal?.throwIfAborted();
      return run();
    },
  );
}
