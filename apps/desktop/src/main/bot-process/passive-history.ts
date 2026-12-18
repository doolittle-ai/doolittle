import {
  readStoredTranscriptPage,
  SessionRunBoundaryUnavailableError,
} from "@doolittle/agent/services/session/transcript-reader";
import type { AgentTransportResponse } from "../../shared/contracts";
import type { BotProcessRegistry } from "../bot-process-registry";

const MAX_PASSIVE_HISTORY_BYTES = 1_900_000;
const headers = { "content-type": "application/json; charset=utf-8" };

/** Called only after assertBotSessionRequest checks both conversation and run. */
export function readPassiveSessionMessagesPage(
  bots: BotProcessRegistry,
  botId: string,
  params: URLSearchParams,
): AgentTransportResponse {
  const sessionId = params.get("sessionId") ?? "";
  const owner = bots.assertConversationOwner(botId, sessionId);
  const limitRaw = Number(params.get("limit") ?? 200);
  const limit =
    Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 200;
  const offsetRaw = Number(params.get("offset") ?? 0);
  const offset =
    Number.isInteger(offsetRaw) && offsetRaw >= 0
      ? Math.min(offsetRaw, 1_000_000_000)
      : 0;
  try {
    const page = readStoredTranscriptPage(
      bots.dataDirectory(botId),
      sessionId,
      limit,
      offset,
      params.get("throughRunId"),
    );
    const messages = page.messages.map((message) => {
      if (
        message.sessionId !== sessionId ||
        typeof message.id !== "string" ||
        typeof message.roomId !== "string" ||
        typeof message.entityId !== "string" ||
        !["user", "assistant", "system"].includes(message.role) ||
        typeof message.text !== "string" ||
        typeof message.createdAt !== "string" ||
        (message.originMessageId !== undefined &&
          typeof message.originMessageId !== "string")
      ) {
        throw new Error("The saved conversation history is invalid.");
      }
      return { ...message, botId: owner.botId };
    });
    const body = JSON.stringify({ ...page, messages });
    if (Buffer.byteLength(body) > MAX_PASSIVE_HISTORY_BYTES)
      throw new Error("The saved conversation history page is too large.");
    return { status: 200, statusText: "OK", headers, body };
  } catch (error) {
    if (!(error instanceof SessionRunBoundaryUnavailableError)) throw error;
    return {
      status: 410,
      statusText: "Gone",
      headers,
      body: JSON.stringify({
        error: error.message,
        code: "run_transcript_boundary_unavailable",
      }),
    };
  }
}
