import type {
  GatewayAttachmentRecord,
  GatewayHistoryFilter,
  GatewayInboxRecord,
  GatewayOutboxRecord,
  GatewayTraceRecord,
} from "./types";

export function filterTraceRecords(
  traceLog: readonly GatewayTraceRecord[],
  filters?: GatewayHistoryFilter,
): GatewayTraceRecord[] {
  return traceLog.filter((trace) => matchHistoryFilter(trace, filters));
}

type GatewayHistoryRecord =
  | GatewayTraceRecord
  | GatewayInboxRecord
  | GatewayOutboxRecord
  | GatewayAttachmentRecord;

export function recentRecords<T extends GatewayHistoryRecord>(
  records: readonly T[],
  limit: number,
  filters?: GatewayHistoryFilter,
): T[] {
  if (
    !filters?.platform &&
    !filters?.sessionId &&
    filters?.kind === undefined
  ) {
    return records.slice(-limit).reverse();
  }
  // Preserve slice semantics for nonstandard CLI limits.
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    return records
      .filter((record) => matchHistoryFilter(record, filters))
      .slice(-limit)
      .reverse();
  }
  const result: T[] = [];
  for (let i = records.length - 1; i >= 0 && result.length < limit; i--) {
    if (matchHistoryFilter(records[i], filters)) result.push(records[i]);
  }
  return result;
}

function matchHistoryFilter(
  entry:
    | Pick<GatewayTraceRecord, "platform" | "sessionId" | "kind">
    | Pick<GatewayInboxRecord, "platform" | "sessionId">
    | Pick<GatewayOutboxRecord, "platform" | "sessionId">
    | Pick<GatewayAttachmentRecord, "platform" | "sessionId">,
  filters?: GatewayHistoryFilter,
): boolean {
  if (!filters) {
    return true;
  }

  if (filters.platform && entry.platform !== filters.platform) {
    return false;
  }

  if (filters.sessionId && entry.sessionId !== filters.sessionId) {
    return false;
  }

  if (
    filters.kind !== undefined &&
    "kind" in entry &&
    entry.kind !== filters.kind
  ) {
    return false;
  }

  return true;
}
