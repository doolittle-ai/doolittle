import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type {
  BotCatalogResponse,
  BotDefinition,
  BotSummary,
  CreateBotInput,
  UpdateBotInput,
} from "@doolittle/contracts/bots";
import { isActiveRunStatus } from "@doolittle/contracts/run";
import type { invokeClaudeCodeCliPrint } from "@doolittle/plugin-claude-code";
import type {
  BackendLaunchTarget,
  BackendManager,
  BackendManagerOptions,
} from "./backend";
import {
  BotAcpSessionLedger,
  type BoundAcpSession,
} from "./bot-acp-session-ledger";
import {
  type AutomationNativeConsent,
  BotAutomationBroker,
} from "./bot-automation-broker";
import { BotCatalog } from "./bot-catalog";
import {
  BotConsultationBroker,
  effectivePermissions,
} from "./bot-consultation-broker";
import {
  BotConversationLedger,
  type BoundConversation,
} from "./bot-conversation-ledger";
import { BotKnowledgeBroker } from "./bot-knowledge-broker";
import { createWorkerHostBridge } from "./bot-process/host-bridge";
import {
  resolveBotProviderGrant,
  type SubscriptionStatusReader,
  type TokenResolver,
} from "./bot-process/provider-connections";
import { buildBotWorkerEnvironment } from "./bot-process/worker-environment";
import { createWorkerProviderAccess } from "./bot-process/worker-provider-access";
import {
  BotProjectAccessStore,
  permissionsFingerprint,
} from "./bot-project-access";
import { BotTeamCatalog } from "./bot-team-catalog";
import { EngineBotBackend } from "./engine-bot-backend";
import type { DesktopExecutionAdmission } from "./execution-admission";
import { readBoundedResponseText } from "./ipc/runtime-http";
import type { RuntimeEndpoint } from "./runtime-endpoint";

export interface BotProcessRegistryOptions {
  confirmAutomation?: (request: AutomationNativeConsent) => Promise<boolean>;
  admission?: DesktopExecutionAdmission;
  tokenResolver?: TokenResolver;
  subscriptionStatus?: SubscriptionStatusReader;
  invokeClaudeCli?: typeof invokeClaudeCodeCliPrint;
  runtimeFetch?: typeof fetch;
  createBackend?: (
    target: BackendLaunchTarget,
    dataDir: string,
    workspacePath: string,
    runtimeFetch: typeof fetch,
    options: BackendManagerOptions,
  ) => RuntimeEndpoint;
  /** Quiescent named workers are retired after this much host-observed idle time. */
  idleTimeoutMs?: number;
  /** Idle workers are evicted oldest-first beyond this warm fleet bound. */
  maxWarmNamedBots?: number;
}

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_MAX_WARM_NAMED_BOTS = 1;

export class BotActivationCancelledError extends Error {
  constructor() {
    super(
      "Bot activation was cancelled or its approved configuration changed.",
    );
    this.name = "BotActivationCancelledError";
  }
}

/** Shared engine lifecycle; each named SDK runtime retains an isolated context. */
export class BotProcessRegistry {
  readonly catalog: BotCatalog;
  readonly projectAccess: BotProjectAccessStore;
  readonly conversations: BotConversationLedger;
  readonly acpSessions: BotAcpSessionLedger;
  readonly consultations: BotConsultationBroker;
  readonly knowledge: BotKnowledgeBroker;
  readonly automations: BotAutomationBroker;
  readonly teams: BotTeamCatalog;
  private readonly backends = new Map<string, RuntimeEndpoint>();
  private readonly activeRuns = new Map<string, Set<string>>();
  private runsRefresh: Promise<void> | null = null;
  private leadReceiptCheck?: {
    url: string;
    botId: string;
    result: Promise<Map<string, string>>;
  };

  private readonly activationGeneration = new Map<string, number>();
  private readonly activations = new Map<string, Promise<BotSummary>>();
  private readonly archiving = new Set<string>();
  private readonly stops = new Map<string, Promise<BotSummary>>();
  private fleetStop: Promise<void> | null = null;
  private executionStop: Promise<void> | null = null;
  // Grant checks precede runtime creation. Expose their real lifecycle without
  // persisting startup failures or manufacturing a ready backend.
  private readonly activationStates = new Map<string, "starting" | "error">();
  private readonly activityLeases = new Map<string, Set<symbol>>();
  private readonly lastActivity = new Map<string, number>();
  private activitySequence = 0;
  private readonly idleRetirementTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly retirements = new Map<string, AbortController>();
  private readonly idleTimeoutMs: number;
  private readonly maxWarmNamedBots: number;
  private readonly tokenResolver: TokenResolver;
  private readonly subscriptionStatus: SubscriptionStatusReader;
  private readonly invokeClaudeCli: BotProcessRegistryOptions["invokeClaudeCli"];
  private readonly runtimeFetch: typeof fetch;
  private readonly admission?: DesktopExecutionAdmission;
  private readonly usesSharedEngine: boolean;
  private readonly createBackend: NonNullable<
    BotProcessRegistryOptions["createBackend"]
  >;

  constructor(
    private readonly target: BackendLaunchTarget,
    private readonly dataDir: string,
    private readonly defaultBackend: BackendManager,
    defaultWorkspacePath: string,
    options: BotProcessRegistryOptions = {},
  ) {
    this.catalog = new BotCatalog(
      dataDir,
      defaultBackend,
      defaultWorkspacePath,
    );
    this.projectAccess = new BotProjectAccessStore(dataDir);
    this.conversations = new BotConversationLedger(dataDir);
    this.acpSessions = new BotAcpSessionLedger(dataDir);
    this.teams = new BotTeamCatalog(dataDir, (id) => this.get(id));
    this.knowledge = new BotKnowledgeBroker(
      this,
      target,
      dataDir,
      options.runtimeFetch ?? fetch,
    );
    this.consultations = new BotConsultationBroker(
      this,
      dataDir,
      options.runtimeFetch ?? fetch,
    );
    this.automations = new BotAutomationBroker(
      this,
      dataDir,
      options.runtimeFetch ?? fetch,
      options.confirmAutomation,
    );
    this.tokenResolver =
      options.tokenResolver ??
      (async (provider, accountId) => {
        const { getAccessToken } = await import(
          "@elizaos/auth/auth/credentials"
        );
        return getAccessToken(provider, accountId);
      });
    this.subscriptionStatus =
      options.subscriptionStatus ??
      (async () => {
        const { getSubscriptionStatus } = await import(
          "@elizaos/auth/auth/credentials"
        );
        return getSubscriptionStatus();
      });
    this.invokeClaudeCli = options.invokeClaudeCli;
    this.runtimeFetch = options.runtimeFetch ?? fetch;
    this.admission = options.admission;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxWarmNamedBots =
      options.maxWarmNamedBots ?? DEFAULT_MAX_WARM_NAMED_BOTS;
    if (
      !Number.isSafeInteger(this.idleTimeoutMs) ||
      this.idleTimeoutMs > 2_147_483_647 ||
      this.idleTimeoutMs < 0 ||
      !Number.isSafeInteger(this.maxWarmNamedBots) ||
      this.maxWarmNamedBots < 1
    )
      throw new Error("Named worker idle retirement limits are invalid.");
    this.usesSharedEngine = !options.createBackend;
    this.createBackend =
      options.createBackend ??
      ((
        launchTarget,
        botDataDir,
        workspacePath,
        runtimeFetch,
        managerOptions,
      ) =>
        new EngineBotBackend(
          launchTarget.repoRoot,
          botDataDir,
          workspacePath,
          runtimeFetch,
          managerOptions,
          () => this.defaultBackend.getEngineClient(),
        ));
  }

  get(botId?: string): BotDefinition {
    const id = botId ?? "default";
    const definition = this.catalog.get(id);
    if (!definition || definition.archivedAt) {
      throw new Error("Bot not found or archived.");
    }
    return definition;
  }

  dataDirectory(botId?: string): string {
    const definition = this.get(botId);
    return definition.isDefault
      ? this.dataDir
      : resolve(this.dataDir, "bots", definition.id);
  }

  bindConversation(
    botId: string,
    sessionId: string,
    projectId?: string,
  ): BoundConversation {
    const bot = this.get(botId);
    const canonicalId = bot.isDefault
      ? this.catalog.stableDefaultBotId()
      : bot.id;
    if (!bot.isDefault) {
      const existing = this.conversations.get(sessionId);
      if (!existing && projectId)
        throw new Error(
          "Project access requires a confirmed conversation grant.",
        );
      if (!existing) return this.bindConversationWorkspace(botId, sessionId);
    }
    return this.conversations.bind(canonicalId, sessionId, projectId);
  }

  private scratchWorkspace(botId: string): string {
    const dataRoot = realpathSync(this.dataDir);
    const path = resolve(dataRoot, "bot-workspaces", botId);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const canonical = realpathSync(path);
    const part = relative(dataRoot, canonical);
    if (canonical !== path || part.startsWith("..") || isAbsolute(part))
      throw new Error("Private bot workspace is unavailable.");
    return canonical;
  }

  /** Host-owned startup/job root; legacy catalog paths confer no chat access. */
  privateBotWorkspace(botId: string): string {
    const bot = this.get(botId);
    if (bot.isDefault)
      throw new Error("The lead does not use a named-bot scratch root.");
    return this.scratchWorkspace(bot.id);
  }

  /** Read only the lead-owned project, never copy it into a worker store. */
  async readLeadProject(projectId: string): Promise<{
    id: string;
    name: string;
    description?: string;
    instructions?: string;
    workspacePath: string;
  }> {
    if (!/^[a-zA-Z0-9:_-]{1,128}$/u.test(projectId))
      throw new Error("Project ID is invalid.");
    // Native project consent is client-owned state, independent of a busy
    // engine's HTTP listener. Read the same committed store without writing it.
    const { readStoredProject } = await import(
      "@doolittle/agent/services/session/project-reader"
    );
    if (this.defaultBackend.getState().phase !== "ready")
      throw new Error("The lead runtime is not ready.");
    const project = readStoredProject(
      this.defaultBackend.getRuntimeDataDirectory(),
      projectId,
    );
    if (
      !project ||
      project.id !== projectId ||
      typeof project.name !== "string" ||
      !project.name.trim() ||
      project.name.length > 1_200 ||
      typeof project.primaryPath !== "string" ||
      !isAbsolute(project.primaryPath) ||
      Array.from(project.primaryPath).some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) ||
      project.archivedAt ||
      (project.description !== undefined &&
        (typeof project.description !== "string" ||
          project.description.length > 1_200)) ||
      (project.instructions !== undefined &&
        (typeof project.instructions !== "string" ||
          project.instructions.length > 1_200))
    )
      throw new Error("Selected project has no available canonical root.");
    const workspacePath = realpathSync(project.primaryPath);
    if (!statSync(workspacePath).isDirectory())
      throw new Error("Selected project root must be a directory.");
    return {
      id: projectId,
      name: project.name,
      ...(project.description
        ? { description: project.description as string }
        : {}),
      ...(project.instructions
        ? { instructions: project.instructions as string }
        : {}),
      workspacePath,
    };
  }

  /** Called only after main-process native confirmation for project grants. */
  bindConversationWorkspace(
    botId: string,
    sessionId: string,
    project?: Awaited<ReturnType<BotProcessRegistry["readLeadProject"]>>,
  ): BoundConversation {
    return this.bindConversationWorkspaceLifecycle(
      botId,
      sessionId,
      project,
      false,
    );
  }

  /** Confirmed scope for an unsent draft; promoted only by its first run. */
  bindProvisionalConversationWorkspace(
    botId: string,
    sessionId: string,
    project?: Awaited<ReturnType<BotProcessRegistry["readLeadProject"]>>,
  ): BoundConversation {
    return this.bindConversationWorkspaceLifecycle(
      botId,
      sessionId,
      project,
      true,
    );
  }

  private bindConversationWorkspaceLifecycle(
    botId: string,
    sessionId: string,
    project:
      | Awaited<ReturnType<BotProcessRegistry["readLeadProject"]>>
      | undefined,
    provisional: boolean,
  ): BoundConversation {
    const bot = this.get(botId);
    const root = project?.workspacePath ?? this.scratchWorkspace(bot.id);
    if (!statSync(root).isDirectory() || realpathSync(root) !== root)
      throw new Error("Selected project root changed.");
    return this.conversations.bind(
      bot.id,
      sessionId,
      project?.id,
      root,
      project
        ? {
            name: project.name,
            ...(project.description
              ? { description: project.description }
              : {}),
            ...(project.instructions
              ? { instructions: project.instructions }
              : {}),
          }
        : undefined,
      { provisional },
    );
  }

  /** A dispatch-only child receives the origin chat root, never catalog membership. */
  async bindConsultationConversation(
    botId: string,
    sessionId: string,
    origin: BoundConversation & { workspacePath: string },
  ): Promise<BoundConversation> {
    const verified = await this.resolveVerifiedConversationWorkspace(
      origin.botId,
      origin.sessionId,
    );
    if (
      verified.workspacePath !== origin.workspacePath ||
      verified.projectId !== origin.projectId
    )
      throw new Error("Consultation origin workspace changed.");
    return this.conversations.bind(
      this.get(botId).id,
      sessionId,
      origin.projectId,
      origin.workspacePath,
      origin.projectContext,
    );
  }

  forkConversationWorkspace(
    botId: string,
    sourceSessionId: string,
    targetSessionId: string,
  ): BoundConversation {
    if (
      sourceSessionId.startsWith("consult:") ||
      sourceSessionId.startsWith("automation:")
    )
      throw new Error(
        "Transient execution scopes cannot be forked into ordinary chats.",
      );
    const source = this.assertConversationOwner(botId, sourceSessionId);
    return this.conversations.bind(
      source.botId,
      targetSessionId,
      source.projectId,
      source.workspacePath,
      source.projectContext,
    );
  }

  /** A historical root cannot be reconstructed from today's mutable catalog. */
  resolveConversationWorkspace(
    botId: string,
    sessionId: string,
  ): BoundConversation & { workspacePath: string } {
    const owner = this.assertConversationOwner(botId, sessionId);
    const workspace = owner.workspacePath;
    if (!workspace)
      throw new Error(
        "This historical chat has no verified workspace. Start a new chat with explicit project access.",
      );
    if (
      !existsSync(workspace) ||
      realpathSync(workspace) !== workspace ||
      !statSync(workspace).isDirectory()
    )
      throw new Error("Conversation workspace is unavailable or changed.");
    return { ...owner, workspacePath: workspace };
  }

  async resolveVerifiedConversationWorkspace(
    botId: string,
    sessionId: string,
  ): Promise<BoundConversation & { workspacePath: string }> {
    const owner = this.resolveConversationWorkspace(botId, sessionId);
    if (sessionId.startsWith("consult:")) {
      const grant = this.consultations.ledger.get(
        sessionId.slice("consult:".length),
      );
      if (
        !grant ||
        grant.targetSessionId !== sessionId ||
        grant.targetBotId !== owner.botId ||
        grant.workspacePath !== owner.workspacePath ||
        grant.origin.projectId !== owner.projectId ||
        !["prepared", "accepted"].includes(grant.status) ||
        Date.parse(grant.deadline) <= Date.now()
      )
        throw new Error("Consultation workspace grant expired or was revoked.");
      const source = await this.resolveVerifiedConversationWorkspace(
        grant.origin.botId,
        grant.origin.sessionId,
      );
      if (
        source.workspacePath !== owner.workspacePath ||
        source.projectId !== owner.projectId
      )
        throw new Error("Consultation source workspace changed.");
      const originBot = this.get(grant.origin.botId);
      if (
        !originBot.permissions.allowDelegation ||
        JSON.stringify(
          effectivePermissions(
            originBot,
            this.get(owner.botId),
            owner.workspacePath,
          ),
        ) !== JSON.stringify(grant.permissions)
      )
        throw new Error("Consultation capability grant changed.");
    }
    if (sessionId.startsWith("automation:") && !this.get(botId).isDefault) {
      const fire = this.automations.ledger
        .list()
        .find((row) => row.sessionId === sessionId);
      const approval =
        fire && this.automations.ledger.approval(fire.approvalId);
      if (
        !fire ||
        !approval?.workspacePath ||
        fire.targetBotId !== owner.botId ||
        approval.workspacePath !== owner.workspacePath ||
        owner.projectId ||
        !["prepared", "accepted"].includes(fire.status)
      )
        throw new Error(
          "Named automation workspace grant expired or was revoked.",
        );
    }
    if (owner.projectId) {
      const project = await this.readLeadProject(owner.projectId);
      if (project.workspacePath !== owner.workspacePath)
        throw new Error(
          "Conversation project root changed; repair is required.",
        );
    }
    return owner;
  }

  /** Legacy lead scheduler room: verify its live SDK job before first binding. */
  async ensureDefaultAutomationConversation(sessionId: string): Promise<void> {
    const match = /^automation:([0-9a-f-]{36})$/iu.exec(sessionId);
    if (!match) throw new Error("Automation room identity is invalid.");
    const state = this.defaultBackend.getState();
    if (state.phase !== "ready" || !state.url)
      throw new Error("The application scheduler is unavailable.");
    const response = await this.runtimeFetch(`${state.url}/cron/jobs`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error("The application scheduler is unavailable.");
    const raw = await readBoundedResponseText(
      response,
      2_000_000,
      AbortSignal.timeout(10_000),
    );
    const jobs = (
      JSON.parse(raw) as { jobs?: Array<{ id?: string; targetBotId?: string }> }
    ).jobs;
    if (
      !Array.isArray(jobs) ||
      jobs.length > 5_000 ||
      !jobs.some(
        (job) =>
          job?.id === match[1] &&
          (job.targetBotId === undefined || job.targetBotId === "default"),
      )
    )
      throw new Error("Automation room has no live default scheduler job.");
    if (!this.conversations.get(sessionId))
      this.bindConversationWorkspace("default", sessionId);
    await this.resolveVerifiedConversationWorkspace("default", sessionId);
  }

  resolveSavedConversationOwner(sessionId: string): BoundConversation | null {
    return this.conversations.get(sessionId);
  }

  assertConversationOwner(
    botId: string,
    sessionId: string,
    projectId?: string,
  ): BoundConversation {
    const bot = this.get(botId);
    const canonicalId = bot.isDefault
      ? this.catalog.stableDefaultBotId()
      : bot.id;
    const owner = this.conversations.get(sessionId);
    if (!owner) {
      throw new Error(
        "This conversation is not bound to its bot. Restore or create its owner first.",
      );
    }
    if (
      owner.botId !== canonicalId ||
      (projectId !== undefined && owner.projectId !== projectId)
    ) {
      throw new Error("Conversation belongs to a different bot or project.");
    }
    return owner;
  }

  async ensureConversationOwner(
    botId: string,
    sessionId: string,
  ): Promise<BoundConversation> {
    const existing = this.conversations.get(sessionId);
    if (existing) return this.assertConversationOwner(botId, sessionId);
    const bot = this.get(botId);
    if (!bot.isDefault)
      throw new Error("This named conversation is not bound to its bot.");
    const summary = await this.readLeadSessionSummary(sessionId);
    if (summary.messageCount === 0 && !summary.projectId && !summary.title) {
      throw new Error("Conversation is not present in the lead runtime.");
    }
    return this.bindConversation("default", sessionId, summary.projectId);
  }

  /** Legacy transcript IDs can be read from the lead without granting a scope. */
  async assertLegacyLeadTranscript(
    botId: string,
    sessionId: string,
  ): Promise<void> {
    if (!this.get(botId).isDefault)
      throw new Error("This named conversation is not bound to its bot.");
    this.catalog.stableDefaultBotId();
    const summary = await this.readLeadSessionSummary(sessionId);
    if (summary.messageCount === 0 && !summary.projectId && !summary.title)
      throw new Error("Conversation is not present in the lead runtime.");
  }

  private async readLeadSessionSummary(sessionId: string): Promise<{
    sessionId: string;
    projectId?: string;
    title?: string;
    messageCount: number;
  }> {
    const state = this.defaultBackend.getState();
    if (state.phase !== "ready" || !state.url)
      throw new Error("The lead runtime is not ready.");
    const response = await this.runtimeFetch(
      `${state.url}/sessions/summary?sessionId=${encodeURIComponent(sessionId)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok)
      throw new Error("Conversation is unavailable in the lead runtime.");
    const body = await response.text();
    if (body.length > 2_000_000)
      throw new Error("Conversation summary is invalid.");
    const parsed = JSON.parse(body) as {
      summary?: {
        sessionId?: unknown;
        projectId?: unknown;
        title?: unknown;
        messageCount?: unknown;
      };
    };
    if (
      parsed.summary?.sessionId !== sessionId ||
      (parsed.summary.projectId !== undefined &&
        typeof parsed.summary.projectId !== "string") ||
      (parsed.summary.title !== undefined &&
        typeof parsed.summary.title !== "string") ||
      typeof parsed.summary.messageCount !== "number" ||
      !Number.isSafeInteger(parsed.summary.messageCount) ||
      parsed.summary.messageCount < 0
    ) {
      throw new Error("Conversation summary is invalid.");
    }
    return parsed.summary as {
      sessionId: string;
      projectId?: string;
      title?: string;
      messageCount: number;
    };
  }

  bindProject(botId: string, projectId: string): void {
    const bot = this.get(botId);
    if (bot.projectId && bot.projectId !== projectId) {
      throw new Error("Project does not match this bot's approved project.");
    }
    const canonicalId = bot.isDefault
      ? this.catalog.stableDefaultBotId()
      : bot.id;
    this.conversations.bindProject(canonicalId, projectId);
  }

  assertProjectOwner(botId: string, projectId: string): void {
    const bot = this.get(botId);
    if (bot.projectId && bot.projectId !== projectId) {
      throw new Error("Project does not match this bot's approved project.");
    }
    const canonicalId = bot.isDefault
      ? this.catalog.stableDefaultBotId()
      : bot.id;
    const owner = this.conversations.getProject(projectId);
    if (!owner || owner.botId !== canonicalId) {
      throw new Error("Project is not owned by this bot.");
    }
  }

  async ensureProjectOwner(botId: string, projectId: string): Promise<void> {
    const owner = this.conversations.getProject(projectId);
    if (owner) return this.assertProjectOwner(botId, projectId);
    const bot = this.get(botId);
    if (!bot.isDefault) throw new Error("Project is not owned by this bot.");
    const state = this.defaultBackend.getState();
    if (state.phase !== "ready" || !state.url)
      throw new Error("The lead runtime is not ready.");
    const response = await this.runtimeFetch(
      `${state.url}/projects/${encodeURIComponent(projectId)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok)
      throw new Error("Project is unavailable in the lead runtime.");
    const body = await response.text();
    if (body.length > 2_000_000) throw new Error("Project receipt is invalid.");
    const payload = JSON.parse(body) as {
      project?: { id?: unknown; resources?: unknown };
    };
    if (payload.project?.id !== projectId)
      throw new Error("Project receipt is invalid.");
    this.bindProject("default", projectId);
    if (Array.isArray(payload.project.resources)) {
      for (const entry of payload.project.resources) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as { id?: unknown }).id === "string"
        ) {
          this.bindResource("default", projectId, (entry as { id: string }).id);
        }
      }
    }
  }

  bindResource(botId: string, projectId: string, resourceId: string): void {
    const bot = this.get(botId);
    const canonicalId = bot.isDefault
      ? this.catalog.stableDefaultBotId()
      : bot.id;
    this.assertProjectOwner(botId, projectId);
    this.conversations.bindResource(canonicalId, projectId, resourceId);
  }

  async ensureResourceOwner(
    botId: string,
    projectId: string,
    resourceId: string,
  ): Promise<void> {
    await this.ensureProjectOwner(botId, projectId);
    const owner = this.conversations.getResource(resourceId);
    if (owner) {
      const bot = this.get(botId);
      const canonicalId = bot.isDefault
        ? this.catalog.stableDefaultBotId()
        : bot.id;
      if (owner.botId !== canonicalId || owner.projectId !== projectId) {
        throw new Error("Resource belongs to a different bot or project.");
      }
      return;
    }
    const bot = this.get(botId);
    if (!bot.isDefault) throw new Error("Resource is not owned by this bot.");
    const state = this.defaultBackend.getState();
    if (state.phase !== "ready" || !state.url)
      throw new Error("The lead runtime is not ready.");
    const response = await this.runtimeFetch(
      `${state.url}/projects/${encodeURIComponent(projectId)}/resources`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok)
      throw new Error("Resource is unavailable in the lead runtime.");
    const body = await response.text();
    if (body.length > 2_000_000) throw new Error("Resource list is invalid.");
    const payload = JSON.parse(body) as { resources?: unknown };
    if (
      !Array.isArray(payload.resources) ||
      !payload.resources.some(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          (entry as { id?: unknown }).id === resourceId &&
          (entry as { projectId?: unknown }).projectId === projectId,
      )
    ) {
      throw new Error("Resource is not present in the lead project.");
    }
    this.bindResource("default", projectId, resourceId);
  }

  listConversations(botId: string): BoundConversation[] {
    const bot = this.get(botId);
    return this.conversations.list(
      bot.isDefault ? this.catalog.defaultBot().id : bot.id,
    );
  }

  bindRun(botId: string, sessionId: string, runId: string): void {
    const owner = this.assertConversationOwner(botId, sessionId);
    this.conversations.bindRun(owner.botId, sessionId, runId, { touch: true });
  }

  assertAcpWorkspace(botId: string, workspacePath: string): string {
    const bot = this.get(botId);
    if (typeof workspacePath !== "string" || !workspacePath)
      throw new Error("ACP workspace is required.");
    const actual = realpathSync(workspacePath);
    const approved = realpathSync(bot.workspacePath);
    if (actual !== approved)
      throw new Error(
        "ACP workspace does not match this bot's approved workspace.",
      );
    return actual;
  }

  assertConversationWorkspace(
    botId: string,
    sessionId: string,
    requestedPath: string,
  ): string {
    if (typeof requestedPath !== "string" || !requestedPath)
      throw new Error("Conversation workspace is required.");
    const owner = this.resolveConversationWorkspace(botId, sessionId);
    if (
      realpathSync(requestedPath) !== owner.workspacePath ||
      requestedPath !== owner.workspacePath
    )
      throw new Error(
        "Requested workspace does not belong to this conversation.",
      );
    return owner.workspacePath;
  }

  bindAcpSession(
    botId: string,
    originConversationId: string,
    workspacePath: string,
    sessionId: string,
  ): BoundAcpSession {
    const owner = this.assertConversationOwner(botId, originConversationId);
    const actual = this.assertConversationWorkspace(
      botId,
      originConversationId,
      workspacePath,
    );
    return this.acpSessions.bind({
      botId: owner.botId,
      originConversationId,
      workspacePath: actual,
      sessionId,
    });
  }

  assertAcpSessionOwner(botId: string, sessionId: string): BoundAcpSession {
    const owner = this.acpSessions.assert(this.get(botId).id, sessionId);
    this.assertConversationOwner(botId, owner.originConversationId);
    this.assertConversationWorkspace(
      botId,
      owner.originConversationId,
      owner.workspacePath,
    );
    return owner;
  }

  /** Recheck a full history page against one independent, current status
   * projection. Only concurrent reads of this exact lead share the request. */
  private async leadReceiptSessions(
    url: string,
    botId: string,
  ): Promise<Map<string, string>> {
    const current = this.leadReceiptCheck;
    if (current?.url === url && current.botId === botId) return current.result;
    const read = async () => {
      const response = await this.runtimeFetch(
        `${url}/chat/runs?limit=100&view=inventory`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (!response.ok) throw new Error("Lead run inventory is unavailable.");
      const inventory = JSON.parse(
        await readBoundedResponseText(response, 4 * 1024 * 1024),
      ) as { botId?: unknown; runs?: unknown };
      const sessions = new Map<string, string>();
      // Older runtimes ignore view=inventory. Keep their per-receipt checks.
      if (inventory.botId === undefined) return sessions;
      if (inventory.botId !== botId || !Array.isArray(inventory.runs))
        throw new Error("Lead run inventory is invalid.");
      for (const row of inventory.runs) {
        if (
          !row ||
          row.botId !== botId ||
          typeof row.runId !== "string" ||
          typeof row.sessionId !== "string" ||
          sessions.has(row.runId)
        )
          throw new Error("Lead run inventory is invalid.");
        sessions.set(row.runId, row.sessionId);
      }
      return sessions;
    };
    const result = read();
    this.leadReceiptCheck = { url, botId, result };
    try {
      return await result;
    } finally {
      if (this.leadReceiptCheck?.result === result)
        this.leadReceiptCheck = undefined;
    }
  }

  async restoreLeadRunOwners(
    botId: string,
    receipts: readonly { runId: string; sessionId: string }[],
  ): Promise<void> {
    if (!this.get(botId).isDefault) return;
    const canonicalId = this.catalog.stableDefaultBotId();
    const missing = receipts.filter(({ runId, sessionId }) => {
      const saved = this.conversations.getRun(runId);
      if (
        saved &&
        (saved.botId !== canonicalId || saved.sessionId !== sessionId)
      ) {
        throw new Error("Run belongs to a different bot or conversation.");
      }
      return !saved;
    });
    if (!missing.length) return;
    const state = this.defaultBackend.getState();
    const url = state.url;
    if (state.phase !== "ready" || !url)
      throw new Error("The lead runtime is not ready.");
    const [sessions, { readStoredSessionProjects }] = await Promise.all([
      this.leadReceiptSessions(url, canonicalId),
      import("@doolittle/agent/services/session/project-reader"),
    ]);
    const current = this.defaultBackend.getState();
    if (
      current.phase !== "ready" ||
      current.url !== url ||
      this.catalog.stableDefaultBotId() !== canonicalId
    )
      throw new Error("Lead run inventory source changed.");
    // A run may have aged out of the list. The caller still invokes
    // assertRunOwner for every row, including these individual lookups.
    const verified = missing.filter(({ runId, sessionId }) => {
      if (!sessions.has(runId) || this.conversations.getRun(runId))
        return false;
      if (sessions.get(runId) !== sessionId)
        throw new Error("Run belongs to a different conversation.");
      return true;
    });
    if (!verified.length) return;
    const projects = readStoredSessionProjects(
      this.defaultBackend.getRuntimeDataDirectory(),
      verified.map((row) => row.sessionId),
    );
    for (const { sessionId } of verified) {
      if (this.conversations.get(sessionId))
        this.assertConversationOwner(
          "default",
          sessionId,
          projects.get(sessionId),
        );
    }
    for (const { sessionId, runId } of verified) {
      if (!this.conversations.get(sessionId))
        this.bindConversation("default", sessionId, projects.get(sessionId));
      this.conversations.bindRun(canonicalId, sessionId, runId);
    }
  }

  async assertRunOwner(botId: string, runId: string): Promise<void> {
    const bot = this.get(botId);
    const canonicalId = bot.isDefault
      ? this.catalog.stableDefaultBotId()
      : bot.id;
    const run = this.conversations.getRun(runId);
    if (!run) {
      if (!bot.isDefault)
        throw new Error("This named run is not bound to its bot.");
      const state = this.defaultBackend.getState();
      if (state.phase !== "ready" || !state.url)
        throw new Error("The lead runtime is not ready.");
      const receiptResponse = await this.runtimeFetch(
        `${state.url}/chat/runs/${encodeURIComponent(runId)}?view=status`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (!receiptResponse.ok)
        throw new Error("Run not found in the lead runtime.");
      const receiptText = await receiptResponse.text();
      if (receiptText.length > 2_000_000)
        throw new Error("Run receipt is invalid.");
      const receipt = JSON.parse(receiptText) as {
        run?: { runId?: unknown; sessionId?: unknown };
      };
      if (
        receipt.run?.runId !== runId ||
        typeof receipt.run.sessionId !== "string"
      ) {
        throw new Error("Run receipt is invalid.");
      }
      const sessionId = receipt.run.sessionId;
      const summary = await this.readLeadSessionSummary(sessionId);
      if (this.conversations.get(sessionId)) {
        this.assertConversationOwner("default", sessionId, summary.projectId);
      } else {
        this.bindConversation("default", sessionId, summary.projectId);
      }
      this.conversations.bindRun(canonicalId, sessionId, runId);
      return;
    }
    if (run.botId !== canonicalId)
      throw new Error("Run belongs to a different bot.");
  }

  list(): BotCatalogResponse {
    const catalog = this.catalog.list(this.backends);
    return {
      ...catalog,
      bots: catalog.bots.map((bot) => {
        const activeRunCount = this.activeRuns.get(bot.id)?.size ?? 0;
        const state =
          bot.state === "archived" || bot.state === "ready"
            ? bot.state
            : (this.activationStates.get(bot.id) ?? bot.state);
        return {
          ...bot,
          activeRunCount,
          state:
            activeRunCount > 0 && state === "ready" ? ("busy" as const) : state,
          error:
            state === "error"
              ? (bot.error ??
                "This bot could not start. Check its connection and retry.")
              : undefined,
        };
      }),
    };
  }

  /** Reconcile display counts from runtime receipts, never renderer subscriptions. */
  refreshActiveRuns(): Promise<void> {
    if (this.runsRefresh) return this.runsRefresh;
    const refresh = this.refreshRunReceipts().finally(() => {
      if (this.runsRefresh === refresh) this.runsRefresh = null;
    });
    this.runsRefresh = refresh;
    return refresh;
  }

  private async refreshRunReceipts(): Promise<void> {
    const bots = this.catalog.list(this.backends).bots;
    const receipts = new Map<string, Set<string>>();
    let next = 0;
    const poll = async () => {
      while (next < bots.length) {
        const bot = bots[next++];
        if (!bot) continue;
        const backend = bot.isDefault
          ? this.defaultBackend
          : this.backends.get(bot.id);
        const state = backend?.getState();
        if (state?.phase !== "ready" || !state.url) {
          receipts.set(bot.id, new Set());
          continue;
        }
        try {
          const response = await this.runtimeFetch(
            `${state.url}/chat/runs?limit=1024&view=active`,
            { signal: AbortSignal.timeout(5_000) },
          );
          if (!response.ok) continue;
          const payload: unknown = await response.json();
          if (
            !payload ||
            typeof payload !== "object" ||
            !Array.isArray((payload as { runs?: unknown }).runs)
          )
            continue;
          const active = new Set<string>();
          for (const row of (payload as { runs: unknown[] }).runs) {
            if (!row || typeof row !== "object")
              throw new Error("Bot run status is invalid.");
            const run = row as { runId?: unknown; status?: unknown };
            if (typeof run.runId !== "string" || typeof run.status !== "string")
              throw new Error("Bot run status is invalid.");
            if (isActiveRunStatus(run.status)) active.add(run.runId);
          }
          // Do not reintroduce a stopped or replaced runtime's stale receipts.
          const current = backend?.getState();
          receipts.set(
            bot.id,
            current?.phase === "ready" && current.url === state.url
              ? active
              : new Set(),
          );
        } catch {
          // Run counts are advisory. Keep the last known count for this bot
          // and continue reconciling the rest of the roster.
        }
      }
    };
    // Bound fleet polling independently of execution slots.
    await Promise.all(Array.from({ length: Math.min(8, bots.length) }, poll));
    for (const [botId, active] of receipts) {
      if (active.size > 0) this.activeRuns.set(botId, active);
      else if (this.activeRuns.delete(botId) && this.backends.has(botId))
        this.noteNamedActivity(botId);
    }
  }

  /** A release from a stopped worker must never affect its replacement. */
  retainNamedActivity(botId: string): () => void {
    const definition = this.get(botId);
    if (definition.isDefault) return () => undefined;
    const id = definition.id;
    const leases = this.activityLeases.get(id) ?? new Set<symbol>();
    const token = Symbol();
    leases.add(token);
    this.activityLeases.set(id, leases);
    this.clearIdleRetirementTimer(id);
    return () => {
      if (
        !leases.delete(token) ||
        leases.size ||
        this.activityLeases.get(id) !== leases
      )
        return;
      this.activityLeases.delete(id);
      this.noteNamedActivity(id);
      this.enforceWarmWorkerBound();
    };
  }

  private noteNamedActivity(id: string): void {
    if (this.backends.get(id)?.getState().phase !== "ready") return;
    this.lastActivity.set(id, ++this.activitySequence);
    this.scheduleIdleRetirement(id);
  }

  private clearIdleRetirementTimer(botId: string): void {
    const timer = this.idleRetirementTimers.get(botId);
    if (timer) clearTimeout(timer);
    this.idleRetirementTimers.delete(botId);
    this.retirements.get(botId)?.abort();
    this.retirements.delete(botId);
  }

  private hasBrokerActivity(botId: string): boolean {
    try {
      if (
        this.automations.ledger
          .list()
          .some(
            (fire) =>
              fire.targetBotId === botId &&
              !["complete", "cancelled", "error"].includes(fire.status),
          )
      )
        return true;
    } catch {
      // A ledger recovery failure is not proof of quiescence.
      return true;
    }
    try {
      return this.consultations.ledger.activeForBot(botId).length > 0;
    } catch {
      return true;
    }
  }

  private hasAdmissionActivity(botId: string): boolean {
    const status = this.admission?.snapshot().bots[botId];
    return Boolean(status && (status.active > 0 || status.pending > 0));
  }

  private isQuiescentNamedWorker(botId: string): boolean {
    const backend = this.backends.get(botId);
    if (backend?.getState().phase !== "ready") return false;
    return (
      (this.activeRuns.get(botId)?.size ?? 0) === 0 &&
      !this.activityLeases.has(botId) &&
      !this.fleetStop &&
      !this.executionStop &&
      !this.activations.has(botId) &&
      !this.hasBrokerActivity(botId) &&
      !this.hasAdmissionActivity(botId) &&
      !this.stops.has(botId)
    );
  }

  private scheduleIdleRetirement(botId: string): void {
    this.clearIdleRetirementTimer(botId);
    if (
      this.idleTimeoutMs === 0 ||
      this.fleetStop ||
      this.stops.has(botId) ||
      this.backends.get(botId)?.getState().phase !== "ready" ||
      this.activityLeases.has(botId)
    )
      return;
    // Broker work or admission may end without another foreground callback.
    // Keep a retry scheduled even when they currently block retirement.
    const timer = setTimeout(() => {
      if (this.idleRetirementTimers.get(botId) !== timer) return;
      this.idleRetirementTimers.delete(botId);
      void this.retireIdleBot(botId);
    }, this.idleTimeoutMs);
    timer.unref?.();
    this.idleRetirementTimers.set(botId, timer);
  }

  // A provider grant can be in flight before the engine has a worker. Also
  // cover requests waiting for a retiring generation to release its slot.
  hasPendingWorkerActivity(): boolean {
    return (
      this.activations.size > 0 ||
      this.activityLeases.size > 0 ||
      this.stops.size > 0
    );
  }

  /** At the hide deadline there is no benefit to retaining a warm spare.
   * Keep the same host and worker vetoes as ordinary idle retirement. */
  async retireIdleWorkers(stillHidden: () => boolean): Promise<void> {
    if (!this.idleTimeoutMs || !stillHidden()) return;
    await Promise.all(
      [...this.backends.keys()].map((id) =>
        this.retireIdleBot(id, stillHidden),
      ),
    );
  }

  private async retireIdleBot(
    botId: string,
    stillHidden?: () => boolean,
  ): Promise<void> {
    if (this.retirements.has(botId)) return;
    const backend = this.backends.get(botId);
    const url = backend?.getState().url;
    if (!backend || !url || !this.isQuiescentNamedWorker(botId)) {
      if (!stillHidden) this.scheduleIdleRetirement(botId);
      return;
    }
    // A cancelled or inconclusive hide probe must not postpone the worker's
    // regular idle deadline. Fresh activity still aborts either kind of probe.
    if (!stillHidden) this.clearIdleRetirementTimer(botId);
    const controller = new AbortController();
    this.retirements.set(botId, controller);
    try {
      // Local counts can lag detached runs, approvals and worker-owned PTYs.
      // A failed or obsolete poll never authorizes retiring the runtime.
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(5_000),
      ]);
      const response = await this.runtimeFetch(
        `${url}/runtime/status?view=idle`,
        { signal },
      );
      if (!response.ok) return;
      const payload: unknown = JSON.parse(
        await readBoundedResponseText(response, 1_024, signal),
      );
      if (
        !payload ||
        typeof payload !== "object" ||
        !("idle" in payload) ||
        payload.idle !== true ||
        signal.aborted ||
        this.backends.get(botId) !== backend ||
        backend.getState().url !== url ||
        (stillHidden && !stillHidden()) ||
        !this.isQuiescentNamedWorker(botId)
      )
        return;
      await this.stopNamedBot(this.get(botId), "idle");
    } catch {
      // Failed checks retry on the next idle interval.
    } finally {
      if (this.retirements.get(botId) === controller) {
        this.retirements.delete(botId);
        if (!this.idleRetirementTimers.has(botId))
          this.scheduleIdleRetirement(botId);
      }
    }
  }

  private enforceWarmWorkerBound(): void {
    if (
      this.backends.size <= this.maxWarmNamedBots ||
      this.fleetStop ||
      this.executionStop
    )
      return;
    const idle = [...this.backends.keys()].filter(
      (id) => !this.retirements.has(id) && this.isQuiescentNamedWorker(id),
    );
    let excess = idle.length - this.maxWarmNamedBots;
    if (excess <= 0) return;
    idle.sort(
      (left, right) =>
        (this.lastActivity.get(left) ?? 0) -
        (this.lastActivity.get(right) ?? 0),
    );
    for (const id of idle) {
      if (excess <= 0) break;
      void this.retireIdleBot(id);
      excess--;
    }
  }

  beginRun(botId: string, runId: string): void {
    const bot = this.get(botId);
    const active = this.activeRuns.get(bot.id) ?? new Set<string>();
    active.add(runId);
    this.activeRuns.set(bot.id, active);
    if (!bot.isDefault) {
      this.lastActivity.set(bot.id, ++this.activitySequence);
      this.clearIdleRetirementTimer(bot.id);
    }
  }

  endRun(botId: string, runId: string): void {
    const id = this.catalog.get(botId)?.id ?? botId;
    const active = this.activeRuns.get(id);
    active?.delete(runId);
    if (active?.size === 0) this.activeRuns.delete(id);
    if (this.catalog.get(id)?.isDefault === false) {
      this.noteNamedActivity(id);
      this.enforceWarmWorkerBound();
    }
  }

  summary(botId: string): BotSummary {
    const id = botId === "default" ? this.catalog.defaultBot().id : botId;
    const summary = this.list().bots.find((bot) => bot.id === id);
    if (!summary) throw new Error("Bot not found.");
    return summary;
  }

  create(input: CreateBotInput): BotSummary {
    return this.summary(this.catalog.create(input).id);
  }

  async update(id: string, input: UpdateBotInput): Promise<BotSummary> {
    const existing = this.get(id);
    const ownedBackend = this.backends.get(existing.id);
    const running = ownedBackend?.getState().phase;
    if (
      !existing.isDefault &&
      (ownedBackend?.hasLiveRuntime?.() ||
        (running && running !== "stopped" && running !== "degraded"))
    ) {
      throw new Error(
        "Stop this bot before editing its configuration. The current turn will not be interrupted.",
      );
    }
    const definition = this.catalog.update(id, input, (next) => {
      // Revocation must commit before any new capabilities are published.
      if (
        permissionsFingerprint(existing.permissions) !==
        permissionsFingerprint(next.permissions)
      )
        this.projectAccess.forgetBot(next.id);
    });
    this.invalidateActivation(definition.id);
    // An obsolete asynchronous grant may still be pending. A new Start must
    // create its own promise instead of inheriting that stale grant.
    this.activations.delete(definition.id);
    return this.summary(definition.id);
  }

  async archive(id: string): Promise<BotSummary> {
    const botId = this.get(id).id;
    this.archiving.add(botId);
    this.invalidateActivation(botId);
    try {
      await this.stop(botId);
      this.projectAccess.forgetBot(botId);
      this.catalog.archive(botId);
      this.invalidateActivation(botId);
      return this.summary(botId);
    } finally {
      this.archiving.delete(botId);
    }
  }

  activate(botId: string): Promise<BotSummary> {
    const definition = this.get(botId);
    const id = definition.id;
    if (this.archiving.has(id))
      return Promise.reject(new BotActivationCancelledError());
    const generation = this.activationGeneration.get(id) ?? 0;
    const stopping = this.fleetStop ?? this.executionStop ?? this.stops.get(id);
    if (stopping)
      return stopping.then(() => {
        if (generation !== (this.activationGeneration.get(id) ?? 0))
          throw new BotActivationCancelledError();
        return this.activate(id);
      });
    const pending = this.activations.get(id);
    if (pending) return pending;
    if (!definition.isDefault) this.activationStates.set(id, "starting");
    const releaseActivity = definition.isDefault
      ? () => undefined
      : this.retainNamedActivity(id);
    const activation = this.activateRuntime(id)
      .then((summary) => {
        if (generation !== (this.activationGeneration.get(id) ?? 0))
          throw new BotActivationCancelledError();
        this.activationStates.delete(id);
        return summary;
      })
      .catch((error: unknown) => {
        const current = this.catalog.get(id);
        if (
          generation !== (this.activationGeneration.get(id) ?? 0) ||
          current?.updatedAt !== definition.updatedAt ||
          current.archivedAt
        ) {
          if (generation === (this.activationGeneration.get(id) ?? 0))
            this.activationStates.delete(id);
          throw new BotActivationCancelledError();
        }
        if (!definition.isDefault) this.activationStates.set(id, "error");
        throw error;
      })
      .finally(() => {
        if (this.activations.get(id) === activation)
          this.activations.delete(id);
        releaseActivity();
      });
    this.activations.set(id, activation);
    return activation;
  }

  private async activateRuntime(botId: string): Promise<BotSummary> {
    const definition = this.get(botId);
    const generation = this.activationGeneration.get(definition.id) ?? 0;
    if (definition.isDefault) {
      await this.defaultBackend.start();
      return this.summary(botId);
    }
    const existing = this.backends.get(botId);
    if (existing?.getState().phase === "ready") return this.summary(botId);
    if (existing) {
      await existing.stop();
      if (this.backends.get(botId) === existing) this.backends.delete(botId);
    }

    if (this.usesSharedEngine) {
      const engineState = await this.defaultBackend.start();
      if (engineState.phase !== "ready") {
        throw new Error("The shared agent engine is not ready.");
      }
    }

    const grant = await resolveBotProviderGrant(
      definition,
      this.tokenResolver,
      this.subscriptionStatus,
    );
    if (
      generation !== (this.activationGeneration.get(definition.id) ?? 0) ||
      this.get(definition.id).updatedAt !== definition.updatedAt
    )
      throw new BotActivationCancelledError();
    // Bootstrap never loads a legacy project's skills or instructions. Actual
    // file access is supplied exclusively by the host's conversation grants.
    const workspacePath = this.scratchWorkspace(definition.id);

    const botDataDir = resolve(this.dataDir, "bots", definition.id);
    mkdirSync(botDataDir, { recursive: true, mode: 0o700 });
    const environment = buildBotWorkerEnvironment(
      definition,
      botDataDir,
      grant,
      this.target.environment,
    );
    const backend = this.createBackend(
      this.target,
      botDataDir,
      workspacePath,
      this.runtimeFetch,
      {
        isolatedEnvironment: environment,
        expectedBotId: definition.id,
        expectedAgentId: definition.agentId,
        ...createWorkerHostBridge({
          getRegistry: () => this,
          admission: this.admission,
          botId,
          worker: createWorkerProviderAccess({
            definition,
            grant,
            generation,
            getCurrentDefinition: () => this.catalog.get(definition.id),
            getCurrentGeneration: () =>
              this.activationGeneration.get(definition.id) ?? 0,
            tokenResolver: this.tokenResolver,
            subscriptionStatus: this.subscriptionStatus,
            invokeClaudeCli: this.invokeClaudeCli,
          }),
        }),
      },
    );
    this.backends.set(botId, backend);
    const state = await backend.start();
    if (generation !== (this.activationGeneration.get(definition.id) ?? 0)) {
      // A completed Stop already drained and detached this backend. Its late
      // startup result must not stop or detach a replacement generation.
      if (this.backends.get(botId) === backend) {
        await backend.stop();
        if (this.backends.get(botId) === backend) this.backends.delete(botId);
      }
      throw new BotActivationCancelledError();
    }
    if (state.phase !== "ready") {
      throw new Error(
        state.detail ?? "The named bot runtime could not become ready.",
      );
    }
    return this.summary(botId);
  }

  async backendFor(botId?: string): Promise<RuntimeEndpoint> {
    const definition = this.get(botId);
    if (definition.isDefault) {
      await this.defaultBackend.waitForRetirement?.();
      return this.defaultBackend;
    }
    if (
      this.stops.has(definition.id) ||
      this.fleetStop ||
      this.executionStop ||
      this.backends.get(definition.id)?.getState().phase !== "ready"
    ) {
      await this.activate(definition.id);
    }
    const backend = this.backends.get(definition.id);
    if (backend?.getState().phase !== "ready")
      throw new Error("The named bot could not become ready.");
    this.noteNamedActivity(definition.id);
    return backend;
  }

  /** Inspect an already-running bot without activating a stopped worker. */
  readyBackendFor(botId?: string): RuntimeEndpoint | null {
    const definition = this.get(botId);
    if (
      !definition.isDefault &&
      (this.fleetStop || this.stops.has(definition.id))
    )
      return null;
    const backend = definition.isDefault
      ? this.defaultBackend
      : this.backends.get(definition.id);
    return backend?.getState().phase === "ready" ? backend : null;
  }

  async stop(id: string): Promise<BotSummary> {
    const definition = this.get(id);
    if (definition.isDefault) {
      // A bot-card stop is not allowed to tear down the legacy desktop host.
      throw new Error("The lead runtime stays owned by the desktop host.");
    }
    return this.stopNamedBot(definition);
  }

  private stopNamedBot(
    definition: BotDefinition,
    reason?: "idle",
  ): Promise<BotSummary> {
    this.invalidateActivation(definition.id);
    this.clearIdleRetirementTimer(definition.id);
    const pending = this.stops.get(definition.id);
    if (pending) return pending;
    // Detach the stopping generation now. A request arriving during shutdown
    // can retain a lease while it waits for the replacement worker.
    this.activityLeases.delete(definition.id);
    const stopping = this.stopRuntime(definition, reason).finally(() => {
      if (this.stops.get(definition.id) === stopping)
        this.stops.delete(definition.id);
    });
    this.stops.set(definition.id, stopping);
    return stopping;
  }

  private async stopRuntime(
    definition: BotDefinition,
    reason?: "idle",
  ): Promise<BotSummary> {
    try {
      // Idle retirement must never cancel pending work. New intent arriving
      // during worker exit waits for the next generation in activate().
      if (reason !== "idle") await this.cancelBrokerWork(definition.id);
    } finally {
      const backend = this.backends.get(definition.id);
      if (backend) {
        if (reason === "idle") await backend.stop(reason);
        else await backend.stop();
        if (this.backends.get(definition.id) === backend)
          this.backends.delete(definition.id);
      }
      // A grant lookup can outlive a confirmed Stop. Release its old intent
      // once the backend is gone, even when broker bookkeeping failed.
      this.activations.delete(definition.id);
      this.activeRuns.delete(definition.id);
      this.lastActivity.delete(definition.id);
      this.clearIdleRetirementTimer(definition.id);
    }
    return this.summary(definition.id);
  }

  private invalidateActivation(botId: string): void {
    this.activationGeneration.set(
      botId,
      (this.activationGeneration.get(botId) ?? 0) + 1,
    );
    this.activationStates.delete(botId);
  }

  async stopAll(): Promise<void> {
    for (const bot of this.catalog.list(this.backends).bots) {
      this.invalidateActivation(bot.id);
      this.clearIdleRetirementTimer(bot.id);
    }
    if (this.fleetStop) return this.fleetStop;
    this.activityLeases.clear();
    const stopping = this.stopAllRuntimes().finally(() => {
      this.activations.clear();
      if (this.fleetStop === stopping) this.fleetStop = null;
    });
    this.fleetStop = stopping;
    return stopping;
  }

  private async stopAllRuntimes(): Promise<void> {
    try {
      await this.cancelBrokerWork();
    } finally {
      await Promise.all(
        [...this.backends.values()]
          .map((backend) => backend.stop())
          .concat(this.knowledge.stop()),
      );
      this.backends.clear();
      this.activeRuns.clear();
      this.lastActivity.clear();
      for (const check of this.retirements.values()) check.abort();
      this.retirements.clear();
      for (const timer of this.idleRetirementTimers.values())
        clearTimeout(timer);
      this.idleRetirementTimers.clear();
    }
  }

  private async cancelBrokerWork(botId?: string): Promise<void> {
    // Both brokers revoke their own grants before sending cancellation to live
    // workers. Wait for both transports before releasing worker ownership.
    const outcomes = await Promise.allSettled(
      botId
        ? [
            this.automations.cancelForBot(botId),
            this.consultations.cancelForBot(botId),
          ]
        : [this.automations.cancelAll(), this.consultations.cancelAll()],
    );
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
  }

  /** Host emergency action across the lead and every running worker. */
  async stopAllOwnedExecutions(): Promise<void> {
    for (const bot of this.catalog.list(this.backends).bots)
      this.invalidateActivation(bot.id);
    if (this.executionStop) return this.executionStop;
    const stopping = this.stopOwnedExecutions().finally(() => {
      this.activations.clear();
      if (this.executionStop === stopping) this.executionStop = null;
    });
    this.executionStop = stopping;
    return stopping;
  }

  private async stopOwnedExecutions(): Promise<void> {
    const bookkeeping = await Promise.allSettled([
      this.automations.cancelAll(),
      this.consultations.cancelAll(),
    ]);
    const owned = [this.defaultBackend, ...this.backends.values()].filter(
      (backend) =>
        backend.hasLiveRuntime?.() || backend.getState().phase === "ready",
    );
    const outcomes = await Promise.allSettled(
      owned.map((backend) => backend.stopAllOwnedExecutions()),
    );
    if (outcomes.some((outcome) => outcome.status === "rejected"))
      throw new Error("Some runtime execution stops could not be confirmed.");
    for (const outcome of bookkeeping) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
  }

  /** Fresh application-owned connection check; credentials never enter receipts. */
  async validateAutomationConnection(botId: string): Promise<void> {
    const definition = this.get(botId);
    await resolveBotProviderGrant(
      definition,
      this.tokenResolver,
      this.subscriptionStatus,
    );
    if (this.get(botId).updatedAt !== definition.updatedAt)
      throw new Error("The automation bot's connection grant changed.");
  }
}
