import {
  isTransientRunUpdate,
  RUN_ACTIVITY_REPLAY_LIMIT,
} from "@doolittle/contracts/run";
import type { AppContext } from "../../../runtime/bootstrap/index";
import { isRecord } from "../../../utils/records";
import { inventoryJson, json } from "../../responses";
export function runIdFromPath(encoded: string | undefined): string | null {
  if (!encoded || !/^(?:[a-zA-Z0-9:_-]|%3A){1,130}$/iu.test(encoded))
    return null;
  const id = encoded.replace(/%3A/giu, ":");
  return /^[a-zA-Z0-9:_-]{1,128}$/u.test(id) ? id : null;
}

function runActivityHistory(
  context: Pick<AppContext, "services">,
  runId: string,
  byteBudget = 240_000,
): unknown[] {
  const history: unknown[] = [];
  let remainingBytes = byteBudget;
  for (const event of context.services.runController.recentActivity(runId)) {
    if (!isRecord(event.data) || isTransientRunUpdate(event.data.type))
      continue;
    const bytes = Buffer.byteLength(JSON.stringify(event.data));
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    history.push(event.data);
    if (history.length >= RUN_ACTIVITY_REPLAY_LIMIT) break;
  }
  return history.reverse();
}

export function readRunReceipt(
  context: Pick<AppContext, "services">,
  request: Request,
  url: URL,
  botId: string,
): Response | null {
  const includeUpdates = url.searchParams.get("include_updates") === "true";
  const view = url.searchParams.get("view");
  const receipt = url.pathname.match(/^\/chat\/runs\/([^/]+)$/u);
  const receiptRunId = runIdFromPath(receipt?.[1]);
  if (receiptRunId) {
    if (!includeUpdates && view === "status") {
      const run = context.services.runController.getReceiptStatus(receiptRunId);
      return run
        ? json({ run: { ...run, botId } })
        : json({ error: "run not found" }, 404);
    }
    const run = context.services.runController.getByRunId(receiptRunId);
    return run
      ? new Response(
          JSON.stringify({
            run: { ...run, botId },
            ...(includeUpdates
              ? { updates: runActivityHistory(context, receiptRunId) }
              : {}),
          }),
          { headers: { "content-type": "application/json; charset=utf-8" } },
        )
      : new Response(JSON.stringify({ error: "run not found" }), {
          status: 404,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
  }
  if (url.pathname === "/chat/runs") {
    const requestedLimit = Number(url.searchParams.get("limit") ?? "30");
    const activeOnly = !includeUpdates && view === "active";
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(
          1,
          Math.min(activeOnly ? 1_024 : 100, Math.floor(requestedLimit)),
        )
      : 30;
    if (!includeUpdates && (view === "inventory" || view === "active")) {
      const runs = context.services.runController
        .listReceiptStatuses(activeOnly ? 0 : limit)
        .map((run) => ({ ...run, botId }));
      if (activeOnly) return json({ runs: runs.slice(0, limit) });
      // The native UI host observes titles and statuses together. Keep the
      // same 200-session window as its legacy /sessions read.
      return inventoryJson(request, {
        botId,
        sessions: context.services.sessions.listSessionTitles(200),
        runs,
      });
    }
    const runs = context.services.runController
      .listReceipts(limit)
      .map((run) => ({ ...run, botId }));
    // Leave space for the run summaries within the desktop IPC response cap.
    const activityBudget = Math.floor(1_000_000 / Math.max(runs.length, 1));
    return new Response(
      JSON.stringify({
        runs,
        ...(includeUpdates
          ? {
              updates: Object.fromEntries(
                runs.map((run) => [
                  run.runId,
                  runActivityHistory(context, run.runId, activityBudget),
                ]),
              ),
            }
          : {}),
      }),
      { headers: { "content-type": "application/json; charset=utf-8" } },
    );
  }
  return null;
}
