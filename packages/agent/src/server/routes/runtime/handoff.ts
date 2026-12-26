import { isUuid } from "@doolittle/contracts/identifiers";
import type { IAgentRuntime } from "@elizaos/core";
import { requestWorkerHost } from "../../../runtime/bootstrap/worker-host-rpc";
import { updateHandoff } from "../../../runtime/handoff-memory";
import { readJsonObjectBody } from "../../request-body";
import { json } from "../../responses";

export async function handleHandoff(runtime: IAgentRuntime, request: Request) {
  const parsed = await readJsonObjectBody(request);
  if (!parsed.ok) return json({ error: "Invalid handoff" }, 400);
  const { action, id, projectId, agent, ticket } = parsed.value;
  if (
    typeof id !== "string" ||
    !isUuid(id) ||
    (projectId !== undefined && (typeof projectId !== "string" || !projectId))
  )
    return json({ error: "Invalid handoff scope" }, 400);
  if (action === "delete")
    return json({ memory: await updateHandoff(runtime, projectId, id) });
  if (
    action !== "send" ||
    (agent !== "hermes" && agent !== "openclaw") ||
    typeof ticket !== "string" ||
    !isUuid(ticket)
  )
    return json({ error: "Invalid handoff" }, 400);
  const { query, sessionId } = parsed.value;
  let evidence:
    | import("@doolittle/contracts/web-lookup").WebEvidence
    | undefined;
  if (query !== undefined) {
    if (
      typeof query !== "string" ||
      !query.trim() ||
      query.length > 180 ||
      typeof sessionId !== "string" ||
      !sessionId.trim()
    )
      return json({ error: "Invalid handoff query" }, 400);
    const { handoffWebEvidence } = await import("../../../runtime/web-lookup");
    evidence = await handoffWebEvidence(
      runtime,
      sessionId,
      query,
      request.signal,
    );
  }
  request.signal.throwIfAborted();
  const reply = await requestWorkerHost(
    "handoff.dispatch",
    { ticket, agent, id, projectId, ...(evidence ? { evidence } : {}) },
    { signal: request.signal, timeoutMs: 130000 },
  );
  if (
    typeof reply !== "string" ||
    !reply ||
    reply.length > 128000 ||
    request.signal.aborted
  )
    return json({ memory: "skipped" });
  try {
    return json({
      memory: await updateHandoff(runtime, projectId, id, { agent, reply }),
    });
  } catch {
    return json({ memory: "unavailable" });
  }
}
