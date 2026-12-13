import { filterTraceRecords, recentRecords } from "./filters";
import type {
  GatewayAttachmentRecord,
  GatewayHistoryFilter,
  GatewayHistoryViewData,
  GatewayHistoryWindow,
  GatewayInboxRecord,
  GatewayOutboxRecord,
  GatewayTraceRecord,
} from "./types";
import {
  buildRecentWindow,
  resolveRecentDeliveries,
  resolveRecentSessions,
} from "./window";

export type {
  GatewayAttachmentRecord,
  GatewayHistoryFilter,
  GatewayHistoryWindow,
  GatewayInboxRecord,
  GatewayOutboxRecord,
  GatewayTraceKind,
  GatewayTraceRecord,
} from "./types";

export function sanitizeGatewayOutboxRecord(
  record: GatewayOutboxRecord,
): GatewayOutboxRecord {
  const { outbound: _, ...publicRecord } = record;
  return publicRecord;
}

export class GatewayHistoryView {
  constructor(private readonly data: GatewayHistoryViewData) {}

  trace(limit = 20, filters?: GatewayHistoryFilter): GatewayTraceRecord[] {
    return recentRecords(this.data.traceLog, limit, filters);
  }

  inbox(limit = 20, filters?: GatewayHistoryFilter): GatewayInboxRecord[] {
    return recentRecords(this.data.inboxLog, limit, filters);
  }

  outbox(limit = 20, filters?: GatewayHistoryFilter): GatewayOutboxRecord[] {
    return recentRecords(this.data.outboxLog, limit, filters).map(
      sanitizeGatewayOutboxRecord,
    );
  }

  attachments(
    limit = 20,
    filters?: GatewayHistoryFilter,
  ): GatewayAttachmentRecord[] {
    return recentRecords(this.data.attachmentLog, limit, filters);
  }

  snapshotWindow(
    limit = 20,
    filters?: GatewayHistoryFilter,
  ): GatewayHistoryWindow {
    // Only trace totals use the complete matching history. Bound the other
    // windows before sanitizing outbound payloads or copying records.
    const allTraces = filterTraceRecords(this.data.traceLog, filters);
    return {
      allTraces,
      traces: buildRecentWindow(allTraces, limit),
      inbox: this.inbox(limit, filters),
      outbox: this.outbox(limit, filters),
      attachments: this.attachments(limit, filters),
      deliveries: resolveRecentDeliveries(
        this.data.recentDeliveries,
        limit,
        filters?.platform,
      ),
      sessions: resolveRecentSessions(
        this.data.listSessions(),
        limit,
        filters?.platform,
      ),
    };
  }
}
