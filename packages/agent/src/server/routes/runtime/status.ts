import { timingSafeEqual } from "node:crypto";
import type { AppContext } from "../../../runtime/bootstrap/index";
import {
  getCommandCatalogEntries,
  normalizeSlashCommandSyntax,
} from "../../../runtime/command-catalog/index";
import { AGENT_REGISTRY_INSTALL_FAILURE } from "../../../runtime/native/agent-sdk";
import {
  getNativePluginCatalog,
  groupNativePluginCatalog,
} from "../../../runtime/native/plugin-catalog/index";
import { currentConversationWorkspace } from "../../../runtime/workspace-scope";
import { hasAsciiControlCharacters } from "../../../utils/text-validation";
import { json } from "../../responses";
import { resolveOwnership } from "./shared";

export async function handleRuntimeStatusRoutes(
  context: AppContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const local = await handleLocalControl(context, request, url);
  if (local) return local;
  if (request.method === "GET" && url.pathname === "/runtime/status") {
    if (url.searchParams.get("view") === "activation")
      return json({ ready: true });
    if (url.searchParams.get("view") === "idle") {
      // Only named workers can be retired. The lead owns connectors and
      // scheduling. Keep run details, terminal output and approvals local.
      const {
        runController,
        terminal,
        acp,
        executionApprovals,
        inputRequests,
      } = context.services;
      const quiet = () =>
        process.env.DOOLITTLE_BOT_RUNTIME === "worker" &&
        runController.listReceiptStatuses(0).length === 0 &&
        !terminal.hasLiveWork() &&
        !acp.hasProtocolSessions() &&
        executionApprovals.list("pending").length === 0 &&
        inputRequests.list("pending").length === 0;
      if (!quiet()) return json({ idle: false });
      // Detached orchestration can outlive its chat receipt. As for the
      // lead, only a successful inventory with no pending work permits exit.
      try {
        const { nextWake } = await import("../../desktop-wake");
        const wake = await nextWake(context.runtime, true);
        return json({ idle: wake === null && quiet() });
      } catch {
        return json({ idle: false });
      }
    }
    const catalog = getNativePluginCatalog(context.config);
    if (url.searchParams.get("view") === "workspace")
      return json(workspaceStatus(context, catalog));
    const ownership = resolveOwnership(context);
    return json({
      ...workspaceStatus(context, catalog),
      native: {
        catalog,
        grouped: groupNativePluginCatalog(catalog),
        serviceRegistry: context.services.nativeRegistry,
        transportInventory: ownership.transportControl.transportInventory,
        transportControl: ownership.transportControl.totals,
        messagingBridge: ownership.transportControl.messagingBridge,
        ownership: {
          serviceResolution: ownership.serviceResolution,
          pluginManager: ownership.pluginManager,
          identity: ownership.identity,
        },
      },
    });
  }

  if (request.method === "GET" && url.pathname === "/runtime/plugins") {
    const catalog = getNativePluginCatalog(context.config);
    const views = url.searchParams.getAll("view");
    if (
      [...url.searchParams.keys()].some((key) => key !== "view") ||
      views.length > 1 ||
      (views.length === 1 && views[0] !== "catalog")
    ) {
      return json({ error: "Unsupported plugin catalog query." }, 400);
    }
    if (views[0] === "catalog") return json({ catalog });
    const ownership = resolveOwnership(context);
    return json({
      catalog,
      grouped: groupNativePluginCatalog(catalog),
      serviceRegistry: context.services.nativeRegistry,
      pluginManager: ownership.pluginManager,
      ownership: {
        serviceResolution: ownership.serviceResolution,
        identity: ownership.identity,
      },
    });
  }

  if (request.method === "GET" && url.pathname === "/runtime/compatibility") {
    return json(await context.services.agentSdk.compatibility());
  }

  if (request.method === "GET" && url.pathname === "/runtime/registry") {
    if (
      [...url.searchParams.keys()].some(
        (key) => key !== "query" && key !== "refresh",
      ) ||
      url.searchParams.getAll("query").length > 1 ||
      url.searchParams.getAll("refresh").length > 1
    ) {
      return json({ error: "Unsupported registry query." }, 400);
    }
    const rawQuery = url.searchParams.get("query");
    const query = rawQuery?.trim();
    if (
      (rawQuery !== null &&
        (!query || query.length > 128 || hasAsciiControlCharacters(query))) ||
      (url.searchParams.has("refresh") &&
        !["true", "false", "1", "0"].includes(
          url.searchParams.get("refresh") ?? "",
        ))
    ) {
      return json({ error: "Invalid registry query." }, 400);
    }
    const refresh =
      url.searchParams.get("refresh") === "true" ||
      url.searchParams.get("refresh") === "1";
    if (query && refresh) await context.services.agentSdk.registry(true);
    return json(
      query
        ? await context.services.agentSdk.searchRegistry(query)
        : await context.services.agentSdk.registry(refresh),
    );
  }

  if (
    request.method === "POST" &&
    url.pathname === "/runtime/registry/install"
  ) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: "a valid JSON body is required" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "a JSON object is required" }, 400);
    }
    const record = body as Record<string, unknown>;
    const unknownField = Object.keys(record).find(
      (field) =>
        !["name", "packageName", "version", "approved"].includes(field),
    );
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const packageName =
      typeof record.packageName === "string" ? record.packageName.trim() : "";
    const version =
      typeof record.version === "string" ? record.version.trim() : "";
    if (
      unknownField ||
      !name ||
      name.length > 214 ||
      !packageName ||
      packageName.length > 214 ||
      !version ||
      version.length > 128 ||
      /[\r\n\0]/u.test(`${name}${packageName}${version}`) ||
      record.approved !== true
    ) {
      return json(
        {
          error:
            "name, packageName, version, and explicit approved=true are required",
        },
        400,
      );
    }
    try {
      const result = await context.services.agentSdk.installRegistryExtension({
        name,
        packageName,
        version,
        approved: true,
      });
      return json(
        !result.ok && result.status === 422
          ? { ...result, error: AGENT_REGISTRY_INSTALL_FAILURE }
          : result,
        result.status,
      );
    } catch {
      return json({ error: AGENT_REGISTRY_INSTALL_FAILURE }, 422);
    }
  }

  return null;
}

export async function handleLocalControl(
  context: Pick<AppContext, "config" | "services"> &
    Partial<Pick<AppContext, "runtime">>,
  request: Request,
  url: URL,
): Promise<Response | null> {
  if (
    request.method === "POST" &&
    (url.pathname === "/runtime/executions/stop-all" ||
      url.pathname === "/runtime/handoff")
  ) {
    const expected = process.env.DOOLITTLE_DESKTOP_CONTROL_TOKEN;
    const supplied = request.headers.get("x-doolittle-desktop-control-token");
    if (
      process.env.DOOLITTLE_DESKTOP_RUNTIME !== "1" ||
      !expected ||
      !supplied ||
      Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
    ) {
      return json({ error: "Desktop execution control is unavailable." }, 403);
    }
    if (url.pathname === "/runtime/handoff") {
      if (!context.runtime) return json({ error: "Runtime unavailable" }, 503);
      return (await import("./handoff")).handleHandoff(
        context.runtime,
        request,
      );
    }
    const chatRuns = await context.services.runController.cancelAllActiveRuns();
    const protocolPrompts = context.services.acp.cancelAllProtocolSessions();
    context.services.terminal.disposeInteractiveSessions();
    const admitted = context.runtime?.getService("ACP_SUBPROCESS_SERVICE") as
      | { stopAllAdmittedSessions?: () => Promise<number> }
      | undefined;
    const automaticAcpSessions = admitted?.stopAllAdmittedSessions
      ? await admitted.stopAllAdmittedSessions()
      : 0;
    return json({
      stopped: true,
      chatRuns,
      protocolPrompts,
      automaticAcpSessions,
    });
  }
  if (request.method === "GET" && url.pathname === "/commands/catalog") {
    return json({
      commands: getCommandCatalogEntries(
        currentConversationWorkspace()?.workspacePath ??
          context.config.workspaceDir,
      ).map((entry) => {
        const normalized = normalizeSlashCommandSyntax(entry.command);
        return {
          ...entry,
          aliases:
            normalized === entry.command
              ? entry.aliases
              : [...(entry.aliases ?? []), normalized],
        };
      }),
    });
  }

  return null;
}

export function workspaceStatus(
  context: Pick<AppContext, "config" | "services">,
  catalog = getNativePluginCatalog(context.config),
) {
  const settings = context.services.settings.get();
  const catalogEnabled = (id: string): boolean =>
    catalog.find((entry) => entry.id === id)?.enabled ?? false;
  return {
    provider: settings.model.provider,
    model: settings.model.model,
    ...(settings.model.reasoningEffort
      ? { reasoningEffort: settings.model.reasoningEffort }
      : {}),
    startup: context.services.startupState.getSnapshot(),
    fallback: {
      offlineBootstrapMode: context.config.offlineBootstrapMode,
    },
    plugins: {
      openai: Boolean(context.config.openAiApiKey?.trim()),
      anthropic: Boolean(context.config.anthropicApiKey?.trim()),
      pdf: true,
      browser: true,
      telegram: catalogEnabled("messaging.telegram"),
      discord: Boolean(context.config.discordBotToken),
      slack: Boolean(
        context.config.slackBotToken && context.config.slackAppToken,
      ),
      whatsapp: catalogEnabled("messaging.whatsapp"),
      signal: Boolean(context.config.signalAccountNumber),
    },
    gateway: context.services.gatewayConfig,
  };
}
