import { lstatSync } from "node:fs";
import { stringToUuid } from "@elizaos/core";
import character from "../character";
import type { ApplicationSession } from "../runtime/application";
import type { AppContext } from "../runtime/bootstrap";
import {
  assertPgliteRepairIdle,
  getPgliteDataDir,
} from "../runtime/bootstrap/env/pglite";
import { getNativePluginCatalog } from "../runtime/native/plugin-catalog";
import { json } from "./responses";
import {
  hasDesktopControlCapability,
  withDirectConversationWorkspace,
} from "./routes/workspace-scope";

export interface DesktopProfile
  extends Pick<AppContext, "config" | "services"> {
  readonly hasExistingStore: boolean;
  profileAgentId: string;
  phase(): ApplicationSession["phase"];
  activate(): Promise<AppContext>;
}

export type DesktopProfileBootMode = "deferred" | "eager";

/** Local PGlite profiles can expose passive data before activation. Existing
 * stores activate eagerly so owned scheduled work recovers; fresh stores stay
 * deferred. Connector, worker, non-loopback and external database runtimes use
 * the normal boot path. */
export function resolveDesktopProfileBootMode(
  session: ApplicationSession,
): DesktopProfileBootMode | null {
  const { config } = session;
  if (
    session.workerBotId ||
    config.host !== "127.0.0.1" ||
    process.env.DATABASE_URL?.trim() ||
    process.env.POSTGRES_URL?.trim()
  )
    return null;
  const path = getPgliteDataDir(config);
  assertPgliteRepairIdle(path);
  const reopened = Boolean(lstatSync(path, { throwIfNoEntry: false }));
  if (
    Object.entries(session.services.gatewayConfig.platforms).some(
      ([platform, value]) =>
        platform !== "api" && platform !== "cli" && value.enabled,
    )
  )
    return null;
  if (
    getNativePluginCatalog(config).some(
      (entry) => entry.category === "messaging" && entry.enabled,
    )
  )
    return null;
  return reopened ? "eager" : "deferred";
}

export function desktopProfile(
  session: ApplicationSession,
  mode: DesktopProfileBootMode = "deferred",
): DesktopProfile {
  const { config, services } = session;
  services.startupState.markDeferred(
    "runtime",
    "Waiting for an action that needs the agent.",
  );
  let activation: Promise<AppContext> | undefined;
  return {
    config,
    services,
    hasExistingStore: mode === "eager",
    profileAgentId: character.id ?? stringToUuid(config.agentName),
    phase: () => session.phase,
    activate() {
      if (activation) return activation;
      services.startupState.markWarming(
        "runtime",
        "Opening the agent and its database.",
      );
      activation = session
        .ensureRuntime({ startupMode: "api", eagerDeferredHydration: false })
        .then((context) => {
          session.shutdownSignal.throwIfAborted();
          try {
            context.gateway.startIngress();
          } catch (error) {
            services.logger.captureError(
              "gateway-ingress-startup-failed",
              error,
            );
          }
          void context
            .ensureDeferredHydration("desktop-api")
            .catch((error) =>
              services.logger.captureError(
                "background-deferred-hydration-failed",
                error,
              ),
            );
          return context;
        })
        .catch((error) => {
          if (mode === "deferred") activation = undefined;
          throw error;
        });
      return activation;
    },
  };
}

const commandInventory = withDirectConversationWorkspace<DesktopProfile>(
  async (context, request, url) =>
    (await import("./routes/runtime/status")).handleLocalControl(
      context,
      request,
      url,
    ),
  () => true,
);

/** Called inside the normal authenticated listener, before activating the SDK.
 * Mutable routes and unknown extensions always pass through the real runtime. */
export async function readDesktopProfile(
  profile: DesktopProfile,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const phase = profile.phase();
  if (phase === "ready" || phase === "degraded") return null;
  const path = url.pathname;
  if (request.method === "POST" && path === "/runtime/executions/stop-all") {
    return (await import("./routes/runtime/status")).handleLocalControl(
      profile,
      request,
      url,
    );
  }
  if (request.method === "POST" && path === "/runtime/workspace") {
    const { handleRuntimeWorkspaceRoutes } = await import(
      "./routes/runtime/workspace"
    );
    if (profile.phase() !== "idle") return null;
    return handleRuntimeWorkspaceRoutes(profile, request, url);
  }
  if (request.method !== "GET") return null;
  switch (path) {
    case "/health":
      return phase === "failed"
        ? json({ status: "error", runtime: "failed" }, 503)
        : json({
            status: "ok",
            runtime: phase === "idle" ? "deferred" : phase,
          });
    case "/runtime/bot-identity":
      return hasDesktopControlCapability(request)
        ? json({
            botId: profile.profileAgentId,
            agentId: profile.profileAgentId,
            name: profile.config.agentName,
            isDefault: true,
          })
        : null;
    case "/runtime/status":
      return url.searchParams.get("view") === "workspace"
        ? json(
            (await import("./routes/runtime/status")).workspaceStatus(profile),
          )
        : null;
    case "/sessions":
    case "/sessions/summary":
    case "/sessions/messages":
    case "/sessions/continuity":
    case "/sessions/usage":
      return (await import("./routes/sessions")).handleSessionRoutes(
        profile,
        request,
        url,
      );
    case "/projects":
      return (await import("./routes/projects")).handleProjectRoutes(
        profile,
        request,
        url,
      );
    case "/settings":
    case "/theme":
    case "/execution/approvals":
    case "/execution/input-requests":
      return (await import("./routes/settings-execution")).readDesktopSettings(
        profile,
        request,
        url,
      );
    case "/commands/catalog":
      return commandInventory(profile, request, url);
    case "/delegation/tasks":
      // Existing stores may own tasks that need recovery before we can answer.
      if (profile.hasExistingStore) return null;
      return url.searchParams.get("status") === "running"
        ? json({ tasks: [] })
        : null;
    default:
      if (path === "/chat/runs" || /^\/chat\/runs\/[^/]+$/u.test(path)) {
        return (await import("./routes/conversation/receipts")).readRunReceipt(
          profile,
          request,
          url,
          profile.profileAgentId,
        );
      }
      return null;
  }
}
