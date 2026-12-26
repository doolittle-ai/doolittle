import { randomUUID } from "node:crypto";
import {
  approvedWebEvidence,
  type WebEvidence,
} from "@doolittle/contracts/web-lookup";
import type { Branch, BranchScope } from "../shared/agent-branch";
import type { BotProcessRegistry } from "./bot-process-registry";

type Dispatch = (
  signal: AbortSignal,
  evidence?: WebEvidence,
) => Promise<string>;
type Job = {
  action: "send" | "delete";
  id: string;
  agent: Branch["agent"];
  projectId?: string;
  query?: string;
};
export type Coordinator = (
  job: Job,
  dispatch?: Dispatch,
) => Promise<"saved" | "removed" | "skipped" | "unavailable">;
const pending = new Map<
  string,
  { botId: string; job: Job; dispatch: Dispatch }
>();

// Redeem a desktop approval once. Only the reviewed task can receive matching, bounded evidence.
export function dispatchApproved(
  botId: string,
  payload: unknown,
  signal: AbortSignal,
) {
  const input = payload as Partial<Job> & {
    ticket?: string;
    evidence?: unknown;
  };
  const approval = input?.ticket && pending.get(input.ticket);
  if (
    !input?.ticket ||
    !approval ||
    approval.botId !== botId ||
    approval.job.id !== input.id ||
    approval.job.agent !== input.agent ||
    approval.job.projectId !== input.projectId
  )
    throw new Error("No matching handoff approval.");
  pending.delete(input.ticket);
  signal.throwIfAborted();
  return approval.dispatch(
    signal,
    approvedWebEvidence(input.evidence, approval.job.query),
  );
}

export async function coordinate(
  bots: BotProcessRegistry,
  scope: BranchScope,
  signal: AbortSignal,
  job: Job,
  dispatch?: Dispatch,
) {
  const bot = bots.get(scope.botId);
  const botId = bot.isDefault ? "default" : bot.id;
  const release = bot.isDefault ? undefined : bots.retainNamedActivity(botId);
  const ticket = randomUUID();
  try {
    const backend = await bots.backendFor(botId);
    signal.throwIfAborted();
    if (dispatch) pending.set(ticket, { botId, job, dispatch });
    return await backend.handoff(
      { ...job, ticket, ...(job.query ? { sessionId: scope.sessionId } : {}) },
      signal,
    );
  } finally {
    pending.delete(ticket);
    release?.();
  }
}
