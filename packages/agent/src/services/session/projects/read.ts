import { join } from "node:path";
import { NodeSessionDatabase } from "../database";
import { ProjectStore } from "./store";

/** Fresh client metadata from the runtime's store; no migrations, cache or writes. */
export function readStoredProject(dataDir: string, projectId: string) {
  const database = new NodeSessionDatabase(join(dataDir, "state.db"), {
    readOnly: true,
    timeout: 1_000,
  });
  try {
    return new ProjectStore(database).get(projectId);
  } finally {
    database.close();
  }
}

/** Project ownership can predate the first message, so a transcript list is insufficient. */
export function readStoredSessionProjects(
  dataDir: string,
  sessionIds: readonly string[],
): Map<string, string> {
  const projects = new Map<string, string>();
  if (!sessionIds.length) return projects;
  const database = new NodeSessionDatabase(join(dataDir, "state.db"), {
    readOnly: true,
    timeout: 1_000,
  });
  try {
    // Validate the same metadata as the lead summary endpoint without
    // materializing titles or message previews in the desktop process.
    const rows = database
      .query(`
        SELECT requested.value AS sessionId, project.project_id AS projectId,
               typeof(metadata.title) AS titleType,
               coalesce(activity.message_count, 0) AS messageCount
        FROM json_each(?1) requested
        LEFT JOIN session_projects project ON project.session_id = requested.value
        LEFT JOIN session_metadata metadata ON metadata.session_id = requested.value
        LEFT JOIN session_message_activity activity ON activity.session_id = requested.value
      `)
      .all(JSON.stringify(sessionIds)) as Array<{
      sessionId: string;
      projectId: unknown;
      titleType: string;
      messageCount: number;
    }>;
    for (const { sessionId, projectId, titleType, messageCount } of rows) {
      if (
        (projectId !== null && typeof projectId !== "string") ||
        (titleType !== "null" && titleType !== "text") ||
        !Number.isSafeInteger(messageCount) ||
        messageCount < 0
      ) {
        throw new Error("Stored conversation summary is invalid.");
      }
      if (projectId !== null) projects.set(sessionId, projectId);
    }
    return projects;
  } finally {
    database.close();
  }
}
