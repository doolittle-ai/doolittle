import { readWorkerBotProfile } from "../../../runtime/bootstrap/bot-profile";
import type { AppContext } from "../../../runtime/bootstrap/index";
import {
  handleChatRoute,
  handleChatRunEventsRoute,
  handleChatSubmitRoute,
} from "./chat";
import { readRunReceipt, runIdFromPath } from "./receipts";
import { handleResponsesRoute } from "./responses";
import { handleChatRunSteerRoute } from "./steer";

export async function handleConversationRoutes(
  context: AppContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const botId =
    readWorkerBotProfile()?.id ?? String(context.runtime?.agentId ?? "default");
  if (request.method === "POST" && url.pathname === "/chat") {
    return handleChatRoute(context, request);
  }

  if (request.method === "POST" && url.pathname === "/chat/runs") {
    return handleChatSubmitRoute(context, request);
  }

  if (request.method === "POST") {
    const steer = url.pathname.match(/^\/chat\/runs\/([^/]+)\/steer$/u);
    const steerRunId = runIdFromPath(steer?.[1]);
    if (steerRunId) {
      return handleChatRunSteerRoute(context, request, steerRunId);
    }

    const cancellation = url.pathname.match(/^\/chat\/runs\/([^/]+)\/cancel$/u);
    const cancelRunId = runIdFromPath(cancellation?.[1]);
    if (cancelRunId) {
      const result =
        await context.services.runController.cancelRun(cancelRunId);
      if (!result.accepted) {
        return new Response(JSON.stringify({ error: "run not found" }), {
          status: 404,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      return new Response(
        JSON.stringify({ accepted: true, run: { ...result.run, botId } }),
        {
          headers: { "content-type": "application/json; charset=utf-8" },
        },
      );
    }
  }

  if (request.method === "GET") {
    const events = url.pathname.match(/^\/chat\/runs\/([^/]+)\/events$/u);
    const eventsRunId = runIdFromPath(events?.[1]);
    if (eventsRunId) {
      return handleChatRunEventsRoute(context, request, eventsRunId, url);
    }
    const receipt = readRunReceipt(context, request, url, botId);
    if (receipt) return receipt;
  }

  return handleResponsesRoute(context, request, url);
}
