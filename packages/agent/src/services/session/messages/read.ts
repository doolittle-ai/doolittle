import { EventEmitter } from "node:events";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { NodeSessionDatabase } from "../database";
import {
  SessionMessageStore,
  SessionRunBoundaryUnavailableError,
} from "./store";

export { SessionRunBoundaryUnavailableError };

/** One read-only snapshot, with the same paging, origins, attachment projection
 * and run boundaries as the live runtime. Never migrate a stopped bot here. */
export function readStoredTranscriptPage(
  dataDir: string,
  sessionId: string,
  limit: number,
  offset: number,
  throughRunId: string | null,
) {
  const path = join(dataDir, "state.db");
  if (!existsSync(path)) {
    if (throughRunId !== null) throw new SessionRunBoundaryUnavailableError();
    return {
      messages: [],
      hasEarlier: false,
      nextOffset: offset,
      totalMessages: 0,
    };
  }
  if (!lstatSync(path).isFile() || !lstatSync(dataDir).isDirectory()) {
    throw new Error("The saved conversation store is invalid.");
  }
  const database = new NodeSessionDatabase(path, {
    readOnly: true,
    timeout: 250,
  });
  try {
    database.exec("BEGIN");
    if (
      throughRunId === null &&
      database
        .query("SELECT 1 FROM pragma_user_version WHERE user_version = 0")
        .get()
    ) {
      // Named profiles predate the v1 activity index. This connection-local
      // view lets the shared pager count just the requested transcript.
      database.exec(`
        CREATE TEMP VIEW session_message_activity AS
          SELECT session_id, count(*) AS message_count
          FROM main.messages GROUP BY session_id
      `);
    }
    const messages = new SessionMessageStore(database, new EventEmitter());
    return throughRunId === null
      ? messages.messagesPage(sessionId, limit, offset)
      : {
          ...messages.messagesThroughRun(
            throughRunId,
            sessionId,
            limit,
            offset,
          ),
          throughRunId,
        };
  } finally {
    // Closing the read-only connection releases the snapshot, also on failure.
    database.close();
  }
}
