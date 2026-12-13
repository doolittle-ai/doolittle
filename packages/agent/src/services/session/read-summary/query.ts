import type { SessionSummary } from "../../../types/index";
import type { SessionDatabase } from "../database";
import type { SessionMessageRow, SessionMetadataResolver } from "./types";

// SQLite text substr stops at embedded NULs and counts code points. Bound
// the bytes crossing into JS first (at most four per Unicode scalar), then
// preserve the existing UTF-16 slice. V8 can retain the entire source string
// of a slice, so avoid loading a full transcript body for each preview.
export const PREVIEW_LENGTH = 200;
// An empty SQLite blob can yield NULL from substr, including attachment-only messages.
export const PREVIEW_SQL = `COALESCE(CAST(substr(CAST(text AS BLOB), 1, ${PREVIEW_LENGTH * 4}) AS TEXT), '')`;

export function loadSummaryStats(
  db: SessionDatabase,
  limit: number,
): {
  totalSessions: number;
  recentRows: { sessionId: string }[];
} {
  const total = db
    .query(
      `
        SELECT COUNT(*) as count
        FROM session_message_activity
      `,
    )
    .get() as { count: number };

  const recentRows = db
    .query(
      `
        SELECT session_id as sessionId
        FROM messages
        ORDER BY created_at DESC
        LIMIT ?1
      `,
    )
    .all(limit) as { sessionId: string }[];

  return {
    totalSessions: total.count,
    recentRows,
  };
}

export function prepareSessionMessageRows(db: SessionDatabase) {
  const statement = db.query(`
    SELECT created_at as createdAt, role, ${PREVIEW_SQL} as preview
    FROM messages
    WHERE session_id = ?1
    ORDER BY created_at ASC, rowid ASC
    LIMIT ?2
  `);
  return (sessionId: string, limit: number) =>
    statement.all(sessionId, limit) as SessionMessageRow[];
}

export function describeSessionMessages(rows: SessionMessageRow[]) {
  return {
    participants: Array.from(new Set(rows.map((row) => row.role))),
    preview: rows.map(
      (row) => `[${row.role}] ${row.preview.slice(0, PREVIEW_LENGTH)}`,
    ),
  };
}

export function loadSessionMessageCount(
  db: SessionDatabase,
  sessionId: string,
): number {
  const activity = db
    .query(
      "SELECT message_count AS count FROM session_message_activity WHERE session_id = ?1",
    )
    .get(sessionId) as { count: number } | undefined;
  return activity?.count ?? 0;
}

export function buildSessionSummary(
  db: SessionDatabase,
  metadataResolver: SessionMetadataResolver,
  sessionId: string,
  rowLimit: number,
): SessionSummary {
  const rows = prepareSessionMessageRows(db)(sessionId, rowLimit);
  const metadata = metadataResolver.metadata(sessionId);
  const projectId = metadataResolver.projectIdForSession?.(sessionId);

  if (!rows.length) {
    return {
      sessionId,
      projectId,
      title: metadata?.title,
      continuityKey: metadata?.continuityKey,
      parentSessionId: metadata?.parentSessionId,
      forkedFromMessageId: metadata?.forkedFromMessageId,
      rootSessionId: metadata?.rootSessionId,
      messageCount: 0,
      participants: [],
      preview: [],
    };
  }

  const total = loadSessionMessageCount(db, sessionId);

  return {
    sessionId,
    projectId,
    title: metadata?.title,
    continuityKey: metadata?.continuityKey,
    parentSessionId: metadata?.parentSessionId,
    forkedFromMessageId: metadata?.forkedFromMessageId,
    rootSessionId: metadata?.rootSessionId,
    messageCount: total,
    startedAt: rows[0]?.createdAt,
    endedAt: rows.at(-1)?.createdAt,
    ...describeSessionMessages(rows),
  };
}
