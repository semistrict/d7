import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  authScopeRequiredResponse,
  clampRealtimeVoiceSpeechRate,
  DEFAULT_REALTIME_VOICE_THINKING_LEVEL,
  normalizeRealtimeVoiceModel,
  normalizeRealtimeVoiceName,
  type AuthEnvironmentScope,
  type OrbSubagentCancelResult,
  type OrbSubagentPollResponse,
  type OrbSubagentStatusResult,
  type RealtimeVoiceErrorReason,
  type RealtimeVoiceKeys,
  type RealtimeVoiceModel,
  type RealtimeVoiceName,
  type RealtimeVoiceProvider,
  type RealtimeVoiceThinkingLevel,
} from "@t3tools/contracts";
import {
  ALL_REALTIME_SERVER_TOOL_NAMES,
  buildGeminiLiveSetupPayload,
  DIRECT_REALTIME_SERVER_TOOL_NAMES,
} from "@t3tools/shared/realtimeVoiceTools";
import type { WorkspaceHubDO } from "../durable-objects/workspace-hub-do.ts";
import { threadComputeStub, type AppEnv } from "../env.ts";
import { hasDockyardPermission } from "../lib/bouncer-config.ts";
import { emitLog } from "../lib/observability.ts";
import { mintSandboxBrokerToken } from "../lib/sandbox-broker.ts";
import { vmIdForThread } from "../lib/sandbox-runner.ts";
import type { CloudSession } from "../lib/session.ts";

const GOOGLE_AUTH_TOKENS_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
const GOOGLE_LIVE_CONSTRAINED_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

const CLOUD_VOICE_TOOL_SCOPES: Readonly<Record<string, AuthEnvironmentScope>> = {
  list_projects: AuthOrchestrationReadScope,
  list_threads: AuthOrchestrationReadScope,
  read_thread: AuthOrchestrationReadScope,
  create_thread: AuthOrchestrationOperateScope,
  send_to_thread: AuthOrchestrationOperateScope,
  interrupt_thread: AuthOrchestrationOperateScope,
  list_files: AuthFilesystemReadScope,
  read_file: AuthFilesystemReadScope,
  search_code: AuthFilesystemReadScope,
  git_status: AuthFilesystemReadScope,
  git_diff: AuthFilesystemReadScope,
  write_file: AuthFilesystemWriteScope,
  edit_file: AuthFilesystemWriteScope,
  run_command: AuthTerminalOperateScope,
  search_orb_history: AuthOrchestrationReadScope,
  file_system_issue: AuthOrchestrationOperateScope,
  list_system_issues: AuthOrchestrationReadScope,
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function realtimeVoiceErrorResponse(
  reason: RealtimeVoiceErrorReason,
  provider: RealtimeVoiceProvider = "google",
): Response {
  return json({ _tag: "RealtimeVoiceError", provider, reason }, 422);
}

function invalidRequestResponse(reason: string): Response {
  return json(
    {
      _tag: "EnvironmentRequestInvalidError",
      code: "invalid_request",
      reason,
      traceId: crypto.randomUUID(),
    },
    400,
  );
}

function sessionScopes(session: CloudSession): ReadonlySet<AuthEnvironmentScope> {
  return new Set(
    session.scopes && session.scopes.length > 0 ? session.scopes : AuthStandardClientScopes,
  );
}

function requireScope(session: CloudSession, scope: AuthEnvironmentScope): Response | null {
  if (sessionScopes(session).has(scope)) return null;
  const required = authScopeRequiredResponse(scope);
  return json(
    {
      _tag: "EnvironmentScopeRequiredError",
      code: "insufficient_scope",
      requiredScope: required.requiredScope,
      requiredPermission: required.requiredPermission,
      traceId: crypto.randomUUID(),
    },
    403,
  );
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseThinkingLevel(value: unknown): RealtimeVoiceThinkingLevel | undefined {
  if (value === "minimal" || value === "low" || value === "medium" || value === "high") {
    return value;
  }
  return undefined;
}

async function mintGeminiEphemeralToken(input: {
  readonly apiKey: string;
  readonly model: string;
  readonly voice: string;
  readonly setupPayload: Record<string, unknown>;
  readonly session: CloudSession;
}): Promise<
  | { readonly ok: true; readonly tokenName: string }
  | { readonly ok: false; readonly reason: RealtimeVoiceErrorReason }
> {
  const now = Date.now();
  const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();
  const setupObject =
    input.setupPayload.setup && typeof input.setupPayload.setup === "object"
      ? (input.setupPayload.setup as Record<string, unknown>)
      : null;

  const attempt = async (payload: Record<string, unknown>) =>
    fetch(GOOGLE_AUTH_TOKENS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": input.apiKey,
      },
      body: JSON.stringify(payload),
    });

  let response: Response;
  try {
    response = await attempt({
      uses: 1,
      expireTime,
      newSessionExpireTime,
      ...(setupObject ? { bidiGenerateContentSetup: setupObject } : {}),
    });
    if (response.status === 400 && setupObject) {
      const firstError = await response.text().catch(() => "");
      if (!/API_KEY_INVALID|API key not valid/i.test(firstError)) {
        emitLog("warn", "dockyard.liveVoice.authTokenConstraintFallback", {
          orgId: input.session.orgId,
          userId: input.session.userId,
          model: input.model,
          status: response.status,
          detail: firstError.slice(0, 500),
        });
        response = await attempt({
          uses: 1,
          expireTime,
          newSessionExpireTime,
        });
      } else {
        return { ok: false, reason: "rejected-key" };
      }
    }
  } catch (error) {
    emitLog("error", "dockyard.liveVoice.authTokenNetworkError", {
      orgId: input.session.orgId,
      userId: input.session.userId,
      model: input.model,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reason: "unavailable" };
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    emitLog("warn", "dockyard.liveVoice.authTokenFailed", {
      orgId: input.session.orgId,
      userId: input.session.userId,
      model: input.model,
      voice: input.voice,
      status: response.status,
      detail: errorBody.slice(0, 600),
    });
    if (response.status === 429) return { ok: false, reason: "rate-limit" };
    if (response.status === 404) return { ok: false, reason: "model-unavailable" };
    if ([400, 401, 403].includes(response.status)) return { ok: false, reason: "rejected-key" };
    return { ok: false, reason: "unavailable" };
  }

  let parsed: { readonly name?: unknown } | null = null;
  try {
    parsed = (await response.json()) as { readonly name?: unknown };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (typeof parsed?.name !== "string" || !parsed.name.trim()) {
    return { ok: false, reason: "unavailable" };
  }
  return { ok: true, tokenName: parsed.name.trim() };
}

async function forwardToSandboxTarget(input: {
  readonly request: Request;
  readonly method: string;
  readonly body: BodyInit | null;
  readonly env: AppEnv;
  readonly session: CloudSession;
  readonly hub: DurableObjectStub<WorkspaceHubDO>;
  readonly brokerOrigin: string;
  readonly target: { readonly threadId: string; readonly sandboxId: string };
}): Promise<Response> {
  const [environmentId, brokerToken] = await Promise.all([
    input.hub.getEnvironmentId(),
    mintSandboxBrokerToken(input.env, {
      orgId: input.session.orgId,
      userId: input.session.userId,
      threadId: input.target.threadId,
      repoFullName: null,
    }),
  ]);
  const forwardHeaders = new Headers(input.request.headers);
  forwardHeaders.set("x-dockyard-org-id", input.session.orgId);
  forwardHeaders.set("x-dockyard-user-id", input.session.userId);
  forwardHeaders.set("x-dockyard-org-name", input.session.orgName);
  forwardHeaders.set("x-dockyard-environment-id", environmentId);
  forwardHeaders.set("x-dockyard-thread-id", input.target.threadId);
  forwardHeaders.set("x-dockyard-broker-origin", input.brokerOrigin);
  forwardHeaders.set("x-dockyard-broker-token", brokerToken);
  const forwarded = new Request(input.request.url, {
    method: input.method,
    headers: forwardHeaders,
    ...(input.body !== null ? { body: input.body } : {}),
  });
  const sandboxId =
    input.target.sandboxId ||
    (await input.hub
      .getThreadSandboxId(input.session.orgId, input.target.threadId)
      .catch(() => null)) ||
    vmIdForThread(input.session.orgId, input.target.threadId);
  return threadComputeStub(input.env, sandboxId).fetch(forwarded);
}

async function forwardToActiveMiniOrb(input: {
  readonly request: Request;
  readonly method: string;
  readonly body: BodyInit | null;
  readonly env: AppEnv;
  readonly session: CloudSession;
  readonly hub: DurableObjectStub<WorkspaceHubDO>;
  readonly brokerOrigin: string;
}): Promise<Response | null> {
  const activeMiniOrb = await input.hub.getActiveMiniOrbSandbox().catch(() => null);
  if (!activeMiniOrb) return null;
  return forwardToSandboxTarget({ ...input, target: activeMiniOrb });
}

export async function handleRealtimeVoiceRoutes(input: {
  readonly request: Request;
  readonly pathname: string;
  readonly env: AppEnv;
  readonly session: CloudSession;
  readonly hub: DurableObjectStub<WorkspaceHubDO>;
  readonly brokerOrigin: string;
}): Promise<Response | null> {
  const { request, pathname, env, session, hub, brokerOrigin } = input;
  if (!pathname.startsWith("/api/voice/realtime/")) {
    return null;
  }

  const method = request.method.toUpperCase();
  const geminiKey = env.GEMINI_API_KEY?.trim() || "";
  const hasManagedGemini = geminiKey.length > 0;

  if (pathname === "/api/voice/realtime/keys" && method === "GET") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    const keys: RealtimeVoiceKeys = {
      openai: false,
      google: hasManagedGemini,
      googleManaged: hasManagedGemini,
    };
    return json(keys);
  }

  if (pathname === "/api/voice/realtime/google/key" && method === "POST") {
    const scopeErr = requireScope(session, AuthSettingsWriteScope);
    if (scopeErr) return scopeErr;
    return new Response(null, { status: 204 });
  }

  if (pathname === "/api/voice/realtime/session" && method === "POST") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    if (!hasManagedGemini) {
      return realtimeVoiceErrorResponse("missing-key", "google");
    }
    const body = (await readJsonBody(request)) ?? {};
    const requestedModel = asString(body.model) as RealtimeVoiceModel | undefined;
    const requestedVoice = asString(body.voice) as RealtimeVoiceName | undefined;
    const model = normalizeRealtimeVoiceModel("google", requestedModel);
    const voice = normalizeRealtimeVoiceName("google", requestedVoice);
    const speechRate = clampRealtimeVoiceSpeechRate(asNumber(body.speechRate));
    const thinkingLevel =
      parseThinkingLevel(body.thinkingLevel) ?? DEFAULT_REALTIME_VOICE_THINKING_LEVEL;
    const uiContext =
      typeof body.uiContext === "string" ? body.uiContext.slice(0, 16_000) : undefined;
    const miniOrbEnabled = body.miniOrbEnabled !== false;
    const resumptionHandle = asString(body.resumptionHandle)?.slice(0, 2048);
    const seedInitialHistory = body.seedInitialHistory === true;

    const memoryContext = await hub.buildOrbPromptMemory(session.userId).catch(() => "");
    const setupPayload = buildGeminiLiveSetupPayload({
      model,
      voice,
      speechRate,
      thinkingLevel,
      miniOrbEnabled,
      ...(memoryContext ? { memoryContext } : {}),
      ...(uiContext ? { uiContext } : {}),
      ...(resumptionHandle ? { resumptionHandle } : {}),
      ...(seedInitialHistory ? { seedInitialHistory } : {}),
    });

    const minted = await mintGeminiEphemeralToken({
      apiKey: geminiKey,
      model,
      voice,
      setupPayload,
      session,
    });
    if (!minted.ok) {
      return realtimeVoiceErrorResponse(minted.reason, "google");
    }

    emitLog("info", "dockyard.liveVoice.sessionCreated", {
      orgId: session.orgId,
      userId: session.userId,
      provider: "google",
      model,
      voice,
      speechRate,
      thinkingLevel,
      miniOrbEnabled,
      memoryChars: memoryContext.length,
      uiContextChars: uiContext?.length ?? 0,
    });

    return json({
      transport: "websocket",
      provider: "google",
      websocketUrl: `${GOOGLE_LIVE_CONSTRAINED_WS_BASE}?access_token=${encodeURIComponent(minted.tokenName)}`,
      setupPayloadJson: JSON.stringify(setupPayload),
      model,
      voice,
    });
  }

  if (pathname === "/api/voice/realtime/conversation" && method === "GET") {
    const scopeErr = requireScope(session, AuthOrchestrationReadScope);
    if (scopeErr) return scopeErr;
    const snapshot = await hub.getOrbConversationSnapshot(session.userId);
    return json(snapshot);
  }

  if (pathname === "/api/voice/realtime/conversation" && method === "POST") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    const body = await readJsonBody(request);
    const rawEntries = Array.isArray(body?.entries) ? body.entries : [];
    const entries = rawEntries
      .filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
      .map((entry) => {
        const role: "user" | "assistant" | "tool" =
          entry.role === "user" || entry.role === "assistant" || entry.role === "tool"
            ? entry.role
            : "assistant";
        const toolStatus: "done" | "error" | undefined =
          entry.toolStatus === "done" || entry.toolStatus === "error"
            ? entry.toolStatus
            : undefined;
        const provider: "openai" | "google" | undefined =
          entry.provider === "openai" || entry.provider === "google" ? entry.provider : undefined;
        return {
          id:
            typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : crypto.randomUUID(),
          role,
          text: typeof entry.text === "string" ? entry.text : "",
          ...(typeof entry.toolName === "string" ? { toolName: entry.toolName } : {}),
          ...(typeof entry.toolSummary === "string" ? { toolSummary: entry.toolSummary } : {}),
          ...(toolStatus ? { toolStatus } : {}),
          ...(typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
            ? { createdAt: entry.createdAt }
            : {}),
          ...(provider ? { provider } : {}),
        };
      });
    if (entries.length > 0) {
      await hub.appendOrbConversation(entries, session.userId);
    }
    return new Response(null, { status: 204 });
  }

  if (pathname === "/api/voice/realtime/log" && method === "POST") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    const body = await readJsonBody(request);
    const rawLevel = body?.level;
    const level = rawLevel === "error" || rawLevel === "warn" ? rawLevel : "info";
    const event = asString(body?.event) ?? "liveVoice.client";
    const detail = typeof body?.detail === "string" ? body.detail.slice(0, 2000) : undefined;
    emitLog(level, `dockyard.liveVoice.client.${event}`, {
      orgId: session.orgId,
      userId: session.userId,
      ...(detail ? { detail } : {}),
    });
    return new Response(null, { status: 204 });
  }

  if (pathname === "/api/voice/realtime/tool" && method === "POST") {
    const body = await readJsonBody(request);
    const name = asString(body?.name);
    const argumentsJson = typeof body?.argumentsJson === "string" ? body.argumentsJson : "{}";
    const miniOrbEnabled = body?.miniOrbEnabled !== false;
    const allowedToolNames = miniOrbEnabled
      ? DIRECT_REALTIME_SERVER_TOOL_NAMES
      : ALL_REALTIME_SERVER_TOOL_NAMES;
    if (!name || (name !== "read_thread" && !allowedToolNames.has(name))) {
      return invalidRequestResponse("invalid_command");
    }
    const requiredScope = CLOUD_VOICE_TOOL_SCOPES[name] ?? AuthOrchestrationOperateScope;
    const scopeErr = requireScope(session, requiredScope);
    if (scopeErr) return scopeErr;

    if (miniOrbEnabled && name === "read_thread") {
      return json({
        ok: false,
        outputJson: JSON.stringify({
          error:
            "Do not call read_thread directly. Ask the user or open the thread in the UI to inspect its full timeline.",
        }),
      });
    }

    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(argumentsJson);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      return json({
        ok: false,
        outputJson: JSON.stringify({ error: "Invalid JSON tool arguments." }),
      });
    }

    if (name === "list_projects") {
      const result = (await hub.listDistributedProjects({ orgId: session.orgId })) as {
        readonly projects: ReadonlyArray<Record<string, unknown>>;
      };
      return json({
        ok: true,
        outputJson: JSON.stringify({
          projects: result.projects.map((project) => ({
            id: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
          })),
        }),
      });
    }

    if (name === "list_threads") {
      const projectId = asString(args.projectId) ?? asString(body?.projectId) ?? null;
      const limit = Math.max(1, Math.min(40, Math.floor(asNumber(args.limit) ?? 20)));
      const result = (await hub.listDistributedThreads({
        orgId: session.orgId,
        projectId,
        viewerUserId: session.userId,
      })) as {
        readonly shells: ReadonlyArray<Record<string, unknown>>;
      };
      return json({
        ok: true,
        outputJson: JSON.stringify({
          threads: result.shells.slice(0, limit).map((shell) => ({
            id: shell.id,
            projectId: shell.projectId,
            title: shell.title,
            status: shell.status ?? null,
            branch: shell.branch ?? null,
            updatedAt: shell.updatedAt ?? null,
          })),
        }),
      });
    }

    if (name === "search_orb_history") {
      const query = typeof args.query === "string" ? args.query : "";
      const limit = asNumber(args.limit) ?? 12;
      const matches = await hub.searchOrbConversation(query, limit, session.userId);
      return json({
        ok: true,
        outputJson: JSON.stringify({ matches }),
      });
    }

    if (name === "file_system_issue") {
      const title = asString(args.title);
      const description = asString(args.description);
      if (!title || !description) {
        return json({
          ok: false,
          outputJson: JSON.stringify({ error: "title and description are required." }),
        });
      }
      const created = await hub.fileOrbSystemIssue({
        title,
        description,
        category: asString(args.category) ?? "other",
        severity: asString(args.severity) ?? "medium",
        context: asString(args.context) ?? null,
      });
      return json({
        ok: true,
        outputJson: JSON.stringify({ ok: true, issue: created }),
      });
    }

    if (name === "list_system_issues") {
      const limit = asNumber(args.limit) ?? 20;
      const category = asString(args.category) ?? null;
      const issues = await hub.listOrbSystemIssues(limit, category);
      return json({
        ok: true,
        outputJson: JSON.stringify({ issues }),
      });
    }

    if (!miniOrbEnabled) {
      const isReadOnlyTool =
        name === "read_thread" ||
        name === "list_files" ||
        name === "read_file" ||
        name === "search_code" ||
        name === "git_status" ||
        name === "git_diff";
      const canWrite = hasDockyardPermission(session, "threads:write");
      if (!isReadOnlyTool && !canWrite) {
        return json(
          {
            ok: false,
            outputJson: JSON.stringify({
              error: "Forbidden: missing required permission threads:write.",
            }),
          },
          403,
        );
      }
      const targetThreadId = asString(args.threadId) ?? asString(body?.threadId) ?? null;
      const sandboxTarget = await hub
        .resolveHttpSandboxTarget({
          orgId: session.orgId,
          threadId: targetThreadId,
          assetTokenPrefix: null,
          attachmentId: null,
          workspaceRoot: null,
          viewerUserId: session.userId,
        })
        .catch(() => null);
      if (sandboxTarget) {
        const threadRole = await hub.getThreadAccessRoleForUser(
          sandboxTarget.threadId,
          session.userId,
          canWrite,
        );
        if (threadRole === "none") {
          return json(
            {
              ok: false,
              outputJson: JSON.stringify({ error: "Thread not found." }),
            },
            404,
          );
        }
        if (!isReadOnlyTool) {
          const isCollaboratorAllowedTool =
            name === "send_to_thread" || name === "interrupt_thread" || name === "create_thread";
          const allowed = isCollaboratorAllowedTool
            ? threadRole === "owner" || threadRole === "collaborate"
            : threadRole === "owner";
          if (!allowed) {
            return json(
              {
                ok: false,
                outputJson: JSON.stringify({
                  error:
                    threadRole === "view"
                      ? "Forbidden: read-only access on this thread."
                      : "Forbidden: only the thread owner can perform this action.",
                }),
              },
              403,
            );
          }
        }
        return forwardToSandboxTarget({
          request,
          method,
          body: JSON.stringify(body),
          env,
          session,
          hub,
          brokerOrigin,
          target: sandboxTarget,
        });
      }
      return json({
        ok: false,
        outputJson: JSON.stringify({
          error: `No active workspace sandbox is available for '${name}'. Open a thread first to run workspace or thread tools directly.`,
        }),
      });
    }

    return json({
      ok: false,
      outputJson: JSON.stringify({
        error: `Tool '${name}' is not yet available from cloud edge voice sessions; use the UI composer to start or steer threads.`,
      }),
    });
  }

  if (pathname === "/api/voice/realtime/subagents/status" && method === "GET") {
    const scopeErr = requireScope(session, AuthOrchestrationReadScope);
    if (scopeErr) return scopeErr;
    const status: OrbSubagentStatusResult = {
      state: "idle",
      activeRun: null,
      lastRun: null,
      turnCount: 0,
      queuedCount: 0,
      providerName: null,
      model: null,
    };
    return json(status);
  }

  if (pathname === "/api/voice/realtime/subagents/poll" && method === "POST") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    const rawBody = await request.text();
    const proxied = await forwardToActiveMiniOrb({
      request,
      method,
      body: rawBody,
      env,
      session,
      hub,
      brokerOrigin,
    });
    if (proxied) return proxied;
    let afterSeq = 0;
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      if (typeof parsed?.afterSeq === "number" && Number.isFinite(parsed.afterSeq)) {
        afterSeq = parsed.afterSeq;
      }
    } catch {}
    const poll: OrbSubagentPollResponse = {
      latestSeq: afterSeq,
      activeRuns: [],
      events: [],
    };
    return json(poll);
  }

  if (pathname === "/api/voice/realtime/subagents/cancel" && method === "POST") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    const cancelled: OrbSubagentCancelResult = { cancelledRunIds: [] };
    return json(cancelled);
  }

  if (pathname === "/api/voice/realtime/subagents/client-tool-result" && method === "POST") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    const proxied = await forwardToActiveMiniOrb({
      request,
      method,
      body: request.body,
      env,
      session,
      hub,
      brokerOrigin,
    });
    if (proxied) return proxied;
    return new Response(null, { status: 204 });
  }

  if (pathname === "/api/voice/realtime/subagents/start" && method === "POST") {
    const scopeErr = requireScope(session, AuthOrchestrationOperateScope);
    if (scopeErr) return scopeErr;
    return realtimeVoiceErrorResponse("unavailable", "google");
  }

  return invalidRequestResponse("invalid_command");
}
