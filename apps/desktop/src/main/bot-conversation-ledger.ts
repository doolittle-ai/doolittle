import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isBotId } from "@doolittle/contracts/identifiers";
import { readRegularFileSync } from "@doolittle/storage";
import {
  ConversationLedgerStore,
  type LegacyConversationLedgerSnapshot,
} from "./bot-conversation-ledger-store";

const SESSION_ID = /^[a-zA-Z0-9:_-]{1,128}$/u;
const PROJECT_ID = /^[a-zA-Z0-9:_-]{1,128}$/u;
// The legacy import remains bounded, but the compact-copy ceiling no longer
// constrains the durable SQLite ledger itself.
const MAX_LEGACY_IMPORT_BYTES = 4_000_000;

function invalidControl(value: string, multiline = false): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return (
      code === 127 || (code < 32 && (!multiline || ![9, 10, 13].includes(code)))
    );
  });
}

function validWorkspacePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4_096 &&
    isAbsolute(value) &&
    resolve(value) === value &&
    !invalidControl(value)
  );
}

function validProjectContext(
  value: unknown,
): value is NonNullable<BoundConversation["projectContext"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const context = value as Record<string, unknown>;
  if (
    Object.keys(context).some(
      (key) => !["name", "description", "instructions"].includes(key),
    )
  )
    return false;
  const bounded = (field: unknown) =>
    typeof field === "string" &&
    field.length <= 1_200 &&
    !invalidControl(field, true);
  return (
    bounded(context.name) &&
    !/[\t\r\n]/u.test(context.name as string) &&
    Boolean((context.name as string).trim()) &&
    (context.description === undefined || bounded(context.description)) &&
    (context.instructions === undefined || bounded(context.instructions))
  );
}

export interface BoundConversation {
  sessionId: string;
  botId: string;
  projectId?: string;
  /** Canonical, immutable execution root. Missing on pre-scope legacy records. */
  workspacePath?: string;
  /** Bounded read-only context from the project's owner, not a worker project. */
  projectContext?: {
    name: string;
    description?: string;
    instructions?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface BoundRun {
  runId: string;
  sessionId: string;
  botId: string;
  projectId?: string;
  createdAt: string;
}

export interface BoundProject {
  projectId: string;
  botId: string;
  createdAt: string;
}

export interface BoundResource {
  resourceId: string;
  projectId: string;
  botId: string;
  createdAt: string;
}

interface StoredLedger {
  version: 1;
  conversations: BoundConversation[];
  runs?: BoundRun[];
  projects?: BoundProject[];
  resources?: BoundResource[];
}

function validProject(value: unknown): value is BoundProject {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<BoundProject>;
  return (
    typeof item.projectId === "string" &&
    PROJECT_ID.test(item.projectId) &&
    typeof item.botId === "string" &&
    isBotId(item.botId) &&
    typeof item.createdAt === "string" &&
    !Number.isNaN(Date.parse(item.createdAt))
  );
}

function validResource(value: unknown): value is BoundResource {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<BoundResource>;
  return (
    typeof item.resourceId === "string" &&
    PROJECT_ID.test(item.resourceId) &&
    typeof item.projectId === "string" &&
    PROJECT_ID.test(item.projectId) &&
    typeof item.botId === "string" &&
    isBotId(item.botId) &&
    typeof item.createdAt === "string" &&
    !Number.isNaN(Date.parse(item.createdAt))
  );
}

function validRun(value: unknown): value is BoundRun {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<BoundRun>;
  return (
    typeof item.runId === "string" &&
    SESSION_ID.test(item.runId) &&
    typeof item.sessionId === "string" &&
    SESSION_ID.test(item.sessionId) &&
    typeof item.botId === "string" &&
    isBotId(item.botId) &&
    (item.projectId === undefined ||
      (typeof item.projectId === "string" &&
        PROJECT_ID.test(item.projectId))) &&
    typeof item.createdAt === "string" &&
    !Number.isNaN(Date.parse(item.createdAt))
  );
}

function validConversation(value: unknown): value is BoundConversation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<BoundConversation>;
  return (
    typeof item.sessionId === "string" &&
    SESSION_ID.test(item.sessionId) &&
    typeof item.botId === "string" &&
    isBotId(item.botId) &&
    (item.projectId === undefined ||
      (typeof item.projectId === "string" &&
        PROJECT_ID.test(item.projectId))) &&
    (item.workspacePath === undefined ||
      validWorkspacePath(item.workspacePath)) &&
    (item.projectContext === undefined ||
      validProjectContext(item.projectContext)) &&
    typeof item.createdAt === "string" &&
    !Number.isNaN(Date.parse(item.createdAt)) &&
    typeof item.updatedAt === "string" &&
    !Number.isNaN(Date.parse(item.updatedAt))
  );
}

function readLedgerCopy(path: string): { present: boolean; bytes?: Buffer } {
  if (!lstatSync(path, { throwIfNoEntry: false })) return { present: false };
  try {
    return {
      present: true,
      bytes: readRegularFileSync(path, MAX_LEGACY_IMPORT_BYTES, {
        singleLink: true,
      }),
    };
  } catch {
    return { present: true };
  }
}

function parseLedger(bytes: Buffer | undefined): StoredLedger | null {
  if (!bytes) return null;
  let value: Partial<StoredLedger> | null;
  try {
    value = JSON.parse(bytes.toString("utf8")) as Partial<StoredLedger> | null;
  } catch {
    return null;
  }
  if (
    value?.version !== 1 ||
    !Array.isArray(value.conversations) ||
    value.conversations.some((item) => !validConversation(item)) ||
    (value.runs !== undefined &&
      (!Array.isArray(value.runs) ||
        value.runs.some((item) => !validRun(item)) ||
        new Set(value.runs.map((item) => item.runId)).size !==
          value.runs.length)) ||
    (value.projects !== undefined &&
      (!Array.isArray(value.projects) ||
        value.projects.some((item) => !validProject(item)) ||
        new Set(value.projects.map((item) => item.projectId)).size !==
          value.projects.length)) ||
    (value.resources !== undefined &&
      (!Array.isArray(value.resources) ||
        value.resources.some((item) => !validResource(item)) ||
        new Set(value.resources.map((item) => item.resourceId)).size !==
          value.resources.length)) ||
    new Set(value.conversations.map((item) => item.sessionId)).size !==
      value.conversations.length
  ) {
    return null;
  }
  return value as StoredLedger;
}

interface MergedLegacyLedger {
  conversations: Map<string, BoundConversation>;
  runs: Map<string, BoundRun>;
  projects: Map<string, BoundProject>;
  resources: Map<string, BoundResource>;
}

function emptyMergedLegacy(): MergedLegacyLedger {
  return {
    conversations: new Map(),
    runs: new Map(),
    projects: new Map(),
    resources: new Map(),
  };
}

function mergeLegacyCopy(
  merged: MergedLegacyLedger,
  ledger: StoredLedger,
): void {
  for (const record of ledger.conversations) {
    const existing = merged.conversations.get(record.sessionId);
    if (
      existing &&
      (existing.botId !== record.botId ||
        existing.projectId !== record.projectId ||
        (existing.workspacePath !== undefined &&
          record.workspacePath !== undefined &&
          existing.workspacePath !== record.workspacePath) ||
        (existing.projectContext !== undefined &&
          record.projectContext !== undefined &&
          JSON.stringify(existing.projectContext) !==
            JSON.stringify(record.projectContext)))
    ) {
      throw new Error(
        "Conversation ownership copies disagree. Repair is required.",
      );
    }
    // An interrupted atomic dual-copy save can leave one older legacy
    // record. Never erase an already persisted workspace grant in recovery.
    merged.conversations.set(
      record.sessionId,
      existing?.workspacePath && !record.workspacePath ? existing : record,
    );
  }
  for (const run of ledger.runs ?? []) {
    const existing = merged.runs.get(run.runId);
    if (
      existing &&
      (existing.botId !== run.botId ||
        existing.sessionId !== run.sessionId ||
        existing.projectId !== run.projectId)
    ) {
      throw new Error("Run ownership copies disagree. Repair is required.");
    }
    merged.runs.set(run.runId, run);
  }
  for (const project of ledger.projects ?? []) {
    const existing = merged.projects.get(project.projectId);
    if (existing && existing.botId !== project.botId)
      throw new Error("Project ownership copies disagree. Repair is required.");
    merged.projects.set(project.projectId, project);
  }
  for (const resource of ledger.resources ?? []) {
    const existing = merged.resources.get(resource.resourceId);
    if (
      existing &&
      (existing.botId !== resource.botId ||
        existing.projectId !== resource.projectId)
    )
      throw new Error(
        "Resource ownership copies disagree. Repair is required.",
      );
    merged.resources.set(resource.resourceId, resource);
  }
}

function loadLegacySnapshot(
  primaryPath: string,
  backupPath: string,
): LegacyConversationLedgerSnapshot | null {
  const primaryCopy = readLedgerCopy(primaryPath);
  const backupCopy = readLedgerCopy(backupPath);
  if (!primaryCopy.present && !backupCopy.present) return null;
  const primary = parseLedger(primaryCopy.bytes);
  // Normal legacy saves published identical bytes to both paths. Read each
  // copy through bounded regular-file checks, then validate identical data once.
  const backup =
    primaryCopy.bytes && backupCopy.bytes?.equals(primaryCopy.bytes)
      ? primary
      : parseLedger(backupCopy.bytes);
  if (!primary && !backup) {
    throw new Error(
      "Conversation ownership could not be recovered. Repair is required.",
    );
  }
  const merged = emptyMergedLegacy();
  if (backup) mergeLegacyCopy(merged, backup);
  if (primary && primary !== backup) mergeLegacyCopy(merged, primary);
  for (const run of merged.runs.values()) {
    const owner = merged.conversations.get(run.sessionId);
    if (
      !owner ||
      owner.botId !== run.botId ||
      owner.projectId !== run.projectId
    )
      throw new Error(
        "Run and conversation ownership disagree. Repair is required.",
      );
  }
  for (const resource of merged.resources.values()) {
    if (merged.projects.get(resource.projectId)?.botId !== resource.botId)
      throw new Error(
        "Resource and project ownership disagree. Repair is required.",
      );
  }
  return {
    conversations: [...merged.conversations.values()],
    runs: [...merged.runs.values()],
    projects: [...merged.projects.values()],
    resources: [...merged.resources.values()],
  };
}

function invalidDatabase(): Error {
  return new Error(
    "Conversation ownership database is invalid. Repair is required.",
  );
}

function assertCompatibleConversation(
  existing: BoundConversation,
  botId: string,
  projectId: string | undefined,
  workspacePath: string | undefined,
): void {
  if (
    existing.botId !== botId ||
    existing.projectId !== projectId ||
    (workspacePath !== undefined && existing.workspacePath !== workspacePath)
  ) {
    throw new Error("Conversation belongs to a different bot or project.");
  }
}

/** Main-process authority for persistent session ownership; workers never edit it. */
export class BotConversationLedger {
  private readonly store: ConversationLedgerStore;
  /** Host-confirmed drafts are authoritative in memory but never inventory. */
  private readonly provisionalConversations = new Map<
    string,
    BoundConversation
  >();

  constructor(runtimeDataDir: string) {
    const botsDir = resolve(runtimeDataDir, "bots");
    const primaryPath = resolve(botsDir, "conversation-owners.json");
    const backupPath = resolve(botsDir, "conversation-owners.backup.json");
    this.store = new ConversationLedgerStore(
      resolve(botsDir, "conversation-owners.sqlite"),
      () => loadLegacySnapshot(primaryPath, backupPath),
    );
  }

  close(): void {
    this.provisionalConversations.clear();
    this.store.close();
  }

  // Validate records at the point of use, so reopening never materializes
  // historical runs or builds duplicate sets of primary keys.
  private durableConversation(sessionId: string): BoundConversation | null {
    const record = this.store.getConversation(sessionId);
    if (!record) return null;
    if (!validConversation(record)) throw invalidDatabase();
    return record;
  }

  private durableRun(runId: string): BoundRun | null {
    const record = this.store.getRun(runId);
    if (!record) return null;
    const owner = this.durableConversation(record.sessionId);
    if (
      !validRun(record) ||
      !owner ||
      owner.botId !== record.botId ||
      owner.projectId !== record.projectId
    )
      throw invalidDatabase();
    return record;
  }

  private durableProject(projectId: string): BoundProject | null {
    const record = this.store.getProject(projectId);
    if (!record) return null;
    if (!validProject(record)) throw invalidDatabase();
    return record;
  }

  private durableResource(resourceId: string): BoundResource | null {
    const record = this.store.getResource(resourceId);
    if (!record) return null;
    if (
      !validResource(record) ||
      this.durableProject(record.projectId)?.botId !== record.botId
    )
      throw invalidDatabase();
    return record;
  }

  get(sessionId: string): BoundConversation | null {
    if (!SESSION_ID.test(sessionId))
      throw new Error("Conversation ID is invalid.");
    return (
      this.durableConversation(sessionId) ??
      this.provisionalConversations.get(sessionId) ??
      null
    );
  }

  isProvisional(sessionId: string): boolean {
    if (!SESSION_ID.test(sessionId))
      throw new Error("Conversation ID is invalid.");
    return (
      this.provisionalConversations.has(sessionId) &&
      !this.durableConversation(sessionId)
    );
  }

  /** Inventory contains durable conversations only; drafts stay ephemeral. */
  list(botId: string): BoundConversation[] {
    if (!isBotId(botId)) throw new Error("Bot ID is invalid.");
    return this.store.listConversations(botId).map((record) => {
      if (!validConversation(record)) throw invalidDatabase();
      return record;
    });
  }

  bind(
    botId: string,
    sessionId: string,
    projectId?: string,
    workspacePath?: string,
    projectContext?: BoundConversation["projectContext"],
    options: { provisional?: boolean } = {},
  ): BoundConversation {
    if (
      !isBotId(botId) ||
      !SESSION_ID.test(sessionId) ||
      (projectId !== undefined && !PROJECT_ID.test(projectId)) ||
      (workspacePath !== undefined && !validWorkspacePath(workspacePath)) ||
      (projectContext !== undefined && !validProjectContext(projectContext))
    ) {
      throw new Error("Conversation owner input is invalid.");
    }
    const provisional = this.provisionalConversations.get(sessionId);
    const existing = this.durableConversation(sessionId) ?? provisional;
    if (existing) {
      assertCompatibleConversation(existing, botId, projectId, workspacePath);
      if (!provisional || options.provisional) return existing;
      const promoted = {
        ...existing,
        updatedAt: new Date().toISOString(),
      };
      const stored = this.store.transaction(() => {
        const durable = this.durableConversation(sessionId);
        if (durable) {
          assertCompatibleConversation(
            durable,
            botId,
            projectId,
            workspacePath,
          );
          return durable;
        }
        this.store.insertConversation(promoted);
        return promoted;
      });
      this.provisionalConversations.delete(sessionId);
      return stored;
    }
    const now = new Date().toISOString();
    const created: BoundConversation = {
      sessionId,
      botId,
      ...(projectId ? { projectId } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      ...(projectContext ? { projectContext } : {}),
      createdAt: now,
      updatedAt: now,
    };
    if (options.provisional) {
      this.provisionalConversations.set(sessionId, created);
      return created;
    }
    return this.store.transaction(() => {
      const durable = this.durableConversation(sessionId);
      if (durable) {
        assertCompatibleConversation(durable, botId, projectId, workspacePath);
        return durable;
      }
      this.store.insertConversation(created);
      return created;
    });
  }

  /** One-way legacy repair; never reassigns an established root. */
  bindLegacyWorkspace(
    botId: string,
    sessionId: string,
    workspacePath: string,
  ): BoundConversation {
    if (!SESSION_ID.test(sessionId))
      throw new Error("Conversation ID is invalid.");
    if (!validWorkspacePath(workspacePath))
      throw new Error("Conversation workspace is invalid.");
    const provisional = this.provisionalConversations.get(sessionId);
    if (provisional && !this.durableConversation(sessionId)) {
      if (provisional.botId !== botId || provisional.workspacePath)
        throw new Error("Conversation workspace cannot be reassigned.");
      const updated = { ...provisional, workspacePath };
      this.provisionalConversations.set(sessionId, updated);
      return updated;
    }
    return this.store.transaction(() => {
      const current = this.durableConversation(sessionId);
      if (!current || current.botId !== botId || current.workspacePath) {
        throw new Error("Conversation workspace cannot be reassigned.");
      }
      const updated = { ...current, workspacePath };
      this.store.bindWorkspace(sessionId, workspacePath);
      return updated;
    });
  }

  touch(botId: string, sessionId: string): BoundConversation {
    if (!SESSION_ID.test(sessionId))
      throw new Error("Conversation ID is invalid.");
    const provisional = this.provisionalConversations.get(sessionId);
    if (provisional && !this.durableConversation(sessionId)) {
      if (provisional.botId !== botId)
        throw new Error("Conversation belongs to a different bot.");
      const updated = { ...provisional, updatedAt: new Date().toISOString() };
      this.provisionalConversations.set(sessionId, updated);
      return updated;
    }
    return this.store.transaction(() => {
      const current = this.durableConversation(sessionId);
      if (!current || current.botId !== botId)
        throw new Error("Conversation belongs to a different bot.");
      const updated = { ...current, updatedAt: new Date().toISOString() };
      this.store.touchConversation(sessionId, updated.updatedAt);
      return updated;
    });
  }

  getRun(runId: string): BoundRun | null {
    if (!SESSION_ID.test(runId)) throw new Error("Run ID is invalid.");
    return this.durableRun(runId);
  }

  bindRun(
    botId: string,
    sessionId: string,
    runId: string,
    options: { touch?: boolean } = {},
  ): BoundRun {
    if (!SESSION_ID.test(runId)) throw new Error("Run ID is invalid.");
    if (!SESSION_ID.test(sessionId))
      throw new Error("Conversation ID is invalid.");
    const result = this.store.transaction(() => {
      const durable = this.durableConversation(sessionId);
      const provisional = this.provisionalConversations.get(sessionId);
      if (durable && provisional)
        assertCompatibleConversation(
          durable,
          provisional.botId,
          provisional.projectId,
          provisional.workspacePath,
        );
      const conversation = durable ?? provisional;
      if (!conversation || conversation.botId !== botId) {
        throw new Error("Run conversation belongs to a different bot.");
      }
      const existing = this.durableRun(runId);
      if (
        existing &&
        (existing.botId !== botId ||
          existing.sessionId !== sessionId ||
          existing.projectId !== conversation.projectId)
      ) {
        throw new Error(
          "Run belongs to a different bot, conversation, or project.",
        );
      }
      const now = new Date().toISOString();
      // Live submissions update inventory in the same commit as the run.
      // Backfilling historical ownership must preserve the last activity time.
      if (!durable) {
        this.store.insertConversation(
          options.touch ? { ...conversation, updatedAt: now } : conversation,
        );
      } else if (options.touch) {
        this.store.touchConversation(sessionId, now);
      }
      if (existing) return existing;
      const created = {
        runId,
        sessionId,
        botId,
        ...(conversation.projectId
          ? { projectId: conversation.projectId }
          : {}),
        createdAt: now,
      };
      this.store.insertRun(created);
      return created;
    });
    this.provisionalConversations.delete(sessionId);
    return result;
  }

  getProject(projectId: string): BoundProject | null {
    if (!PROJECT_ID.test(projectId)) throw new Error("Project ID is invalid.");
    return this.durableProject(projectId);
  }

  bindProject(botId: string, projectId: string): BoundProject {
    if (!isBotId(botId) || !PROJECT_ID.test(projectId))
      throw new Error("Project owner input is invalid.");
    return this.store.transaction(() => {
      const existing = this.durableProject(projectId);
      if (existing) {
        if (existing.botId !== botId)
          throw new Error("Project belongs to a different bot.");
        return existing;
      }
      const created = { botId, projectId, createdAt: new Date().toISOString() };
      this.store.insertProject(created);
      return created;
    });
  }

  getResource(resourceId: string): BoundResource | null {
    if (!PROJECT_ID.test(resourceId))
      throw new Error("Resource ID is invalid.");
    return this.durableResource(resourceId);
  }

  bindResource(
    botId: string,
    projectId: string,
    resourceId: string,
  ): BoundResource {
    if (!PROJECT_ID.test(resourceId))
      throw new Error("Resource ID is invalid.");
    if (!PROJECT_ID.test(projectId)) throw new Error("Project ID is invalid.");
    return this.store.transaction(() => {
      const project = this.durableProject(projectId);
      if (!project || project.botId !== botId)
        throw new Error("Resource project belongs to a different bot.");
      const existing = this.durableResource(resourceId);
      if (existing) {
        if (existing.botId !== botId || existing.projectId !== projectId)
          throw new Error("Resource belongs to a different bot or project.");
        return existing;
      }
      const created = {
        botId,
        projectId,
        resourceId,
        createdAt: new Date().toISOString(),
      };
      this.store.insertResource(created);
      return created;
    });
  }
}
