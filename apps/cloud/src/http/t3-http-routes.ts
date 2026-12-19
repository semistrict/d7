import {
  AuthAccessTokenType,
  AuthAccessWriteScope,
  AuthEnvironmentBootstrapTokenType,
  AuthGrantScope,
  AuthSessionState,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
  ExecutionEnvironmentDescriptor,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  authScopeRequiredResponse,
  authScopeResponse,
  type AuthEnvironmentScope,
  type DpopFailureReason,
} from "@t3tools/contracts";
import type { DpopVerificationFailureCode } from "@t3tools/shared/dpop";
import { encodeOAuthScope, parseOAuthScope } from "@t3tools/shared/oauthScope";
import * as Schema from "effect/Schema";
import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import {
  orgStub,
  threadComputeStub,
  userRegistryStub,
  workspaceHubStub,
  type AppEnv,
} from "../env.ts";
import {
  decryptJson,
  encryptJson,
  randomToken,
  sha256Hex,
  timingSafeStringEqual,
  toBase64Url,
} from "../lib/crypto.ts";
import {
  buildHubAssetResponseHeaders,
  HUB_ASSET_TOKEN_PREFIX,
  HUB_UPLOAD_TOKEN_PREFIX,
  r2AttachmentObjectKey,
  verifyHubAssetToken,
  verifyHubUploadToken,
} from "../lib/hub-attachments.ts";
import { isAllowedForeignHttpPath, isAttachmentOwnedByThread } from "../lib/multiplayer.ts";
import { emitLog, extractOtlpSpans } from "../lib/observability.ts";
import { extractThreadIdFromWorkspacePath } from "../lib/rpc-router.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import { hubIdForUserOrg, vmIdForThread } from "../lib/sandbox-runner.ts";
import {
  DPOP_ACCESS_TOKEN_TTL_MS,
  SESSION_TTL_MS,
  isSecureRequest,
  publicCloudEnvironmentId,
  sealRemoteAccessToken,
  sealSessionCookie,
  sealWebSocketTicket,
  unsealRemoteAccessToken,
  verifyRequestDpop,
  type CloudSession,
} from "../lib/session.ts";
import { parseRequestOrgHost } from "../lib/org-host.ts";
import { buildAuthSessionState } from "../lib/t3-builders.ts";
import { handleRealtimeVoiceRoutes } from "./realtime-voice-routes.ts";

const encodeDescriptor = Schema.encodeSync(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeSessionState = Schema.encodeSync(Schema.toCodecJson(AuthSessionState));
const isAuthGrantScope = Schema.is(AuthGrantScope);
const DOCKYARD_MCP_TOKEN_PREFIX = "d7m1.";
const DOCKYARD_MCP_TOKEN_TTL_MS = 60 * 60 * 1000;

function mapDpopFailureCode(code: DpopVerificationFailureCode): DpopFailureReason {
  switch (code) {
    case "time_window":
      return "time_window";
    case "key_mismatch":
      return "key_mismatch";
    case "method_mismatch":
    case "url_mismatch":
      return "request_mismatch";
    case "access_token_hash_mismatch":
      return "token_mismatch";
    case "missing_proof":
    case "malformed_proof":
    case "invalid_signature":
    case "invalid_proof":
      return "invalid_proof";
  }
}

function withCorsHeaders(request: Request, response: Response): Response {
  if (response.status === 101) return response;
  const origin = request.headers.get("Origin");
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, DPoP, X-Requested-With",
  );
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  const existingVary = headers.get("Vary");
  if (!existingVary || !existingVary.toLowerCase().includes("origin")) {
    headers.set("Vary", existingVary ? `${existingVary}, Origin` : "Origin");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function sessionScopesSet(session: CloudSession): ReadonlySet<AuthEnvironmentScope> {
  return new Set(
    session.scopes && session.scopes.length > 0 ? session.scopes : AuthStandardClientScopes,
  );
}

function normalizeDeviceType(
  raw: string | undefined,
  userAgent: string,
): "desktop" | "mobile" | "tablet" | "bot" | "unknown" {
  if (
    raw === "desktop" ||
    raw === "mobile" ||
    raw === "tablet" ||
    raw === "bot" ||
    raw === "unknown"
  ) {
    return raw;
  }
  if (/iphone|android.*mobile|mobile/i.test(userAgent)) return "mobile";
  if (/ipad|tablet/i.test(userAgent)) return "tablet";
  if (/electron|macintosh|windows|linux/i.test(userAgent)) return "desktop";
  return "unknown";
}

interface DockyardMcpOAuthClaims {
  readonly v: 1;
  readonly userId: string;
  readonly orgId: string;
  readonly scope: string;
  readonly exp: number;
}

function isAllowedOAuthRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function computePkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function isHeadlessT3Route(pathname: string): boolean {
  if (pathname.startsWith("/.well-known/t3/")) return true;
  if (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname.startsWith("/.well-known/oauth-authorization-server/") ||
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname.startsWith("/.well-known/oauth-protected-resource/")
  ) {
    return true;
  }
  if (pathname === "/ws" || pathname.startsWith("/ws/")) return true;
  if (pathname.startsWith("/attachments/")) return true;
  if (pathname === "/mcp" || pathname.startsWith("/mcp/")) return true;
  if (pathname.startsWith("/oauth/")) return true;
  if (pathname.startsWith("/api/")) {
    // Dockyard-owned edge routes are handled earlier in server.ts
    if (pathname.startsWith("/api/dockyard/")) return false;
    if (
      pathname === "/api/auth/login" ||
      pathname === "/api/auth/landing" ||
      pathname === "/api/auth/onboarding" ||
      pathname === "/api/auth/logout" ||
      pathname === "/api/auth/dev-login"
    ) {
      return false;
    }
    return true;
  }
  return false;
}

const ATTACHMENT_ID_THREAD_RE =
  /^([a-z0-9_]+(?:-[a-z0-9_]+)*)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-[a-z0-9]{1,10})?$/i;

function decodeBase64UrlJson(encoded: string): Record<string, unknown> | null {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const raw = atob(padded + "=".repeat(padLen));
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function threadIdFromAttachmentId(attachmentId: string): string | null {
  const m = ATTACHMENT_ID_THREAD_RE.exec(attachmentId.trim());
  if (!m?.[1] || m[1].toLowerCase() === "pending") return null;
  return m[1];
}

interface HttpRoutingHint {
  readonly threadId: string | null;
  readonly assetTokenPrefix: string | null;
  readonly attachmentId: string | null;
  readonly workspaceRoot: string | null;
}

function extractRoutingHintFromHttpPath(pathname: string, url: URL): HttpRoutingHint {
  const orchMatch = /^\/api\/orchestration\/threads\/([^/]+)/.exec(pathname);
  if (orchMatch?.[1]) {
    return {
      threadId: decodeURIComponent(orchMatch[1]),
      assetTokenPrefix: null,
      attachmentId: null,
      workspaceRoot: null,
    };
  }
  const attachMatch = /^\/attachments\/([^/]+)/.exec(pathname);
  if (attachMatch?.[1]) {
    const raw = decodeURIComponent(attachMatch[1]);
    const stem = raw.replace(/\.[^.]+$/, "");
    return {
      threadId: threadIdFromAttachmentId(stem),
      assetTokenPrefix: null,
      attachmentId: stem,
      workspaceRoot: null,
    };
  }
  const assetMatch = /^\/api\/(?:assets|attachments\/upload)\/([^/]+)/.exec(pathname);
  if (assetMatch?.[1]) {
    const token = decodeURIComponent(assetMatch[1]);
    const dotIdx = token.indexOf(".");
    const payloadPart = dotIdx > 0 ? token.slice(0, dotIdx) : token;
    const claims = decodeBase64UrlJson(payloadPart);
    let threadId: string | null = null;
    let attachmentId: string | null = null;
    let workspaceRoot: string | null = null;
    if (claims) {
      if (typeof claims.threadId === "string" && claims.threadId.trim().length > 0) {
        threadId = claims.threadId.trim();
      }
      if (typeof claims.attachmentId === "string" && claims.attachmentId.trim().length > 0) {
        attachmentId = claims.attachmentId.trim();
        threadId = threadId ?? threadIdFromAttachmentId(attachmentId);
      }
      if (typeof claims.workspaceRoot === "string" && claims.workspaceRoot.trim().length > 0) {
        workspaceRoot = claims.workspaceRoot.trim();
      } else if (typeof claims.cwd === "string" && claims.cwd.trim().length > 0) {
        workspaceRoot = claims.cwd.trim();
      }
      threadId = threadId ?? extractThreadIdFromWorkspacePath(workspaceRoot);
    }
    return {
      threadId,
      assetTokenPrefix: payloadPart.slice(0, 96),
      attachmentId,
      workspaceRoot,
    };
  }
  const queryThreadId = url.searchParams.get("threadId");
  if (queryThreadId && queryThreadId.trim().length > 0) {
    return {
      threadId: queryThreadId.trim(),
      assetTokenPrefix: null,
      attachmentId: null,
      workspaceRoot: null,
    };
  }
  return { threadId: null, assetTokenPrefix: null, attachmentId: null, workspaceRoot: null };
}

/**
 * Routes control-plane/WS traffic to `WorkspaceHubDO` and thread-scoped HTTP routes
 * directly to that thread's dedicated per-thread `SandboxVmDO`.
 */
export async function handleT3HttpRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
  hostOrg?: OrgRecord | null,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (!isHeadlessT3Route(pathname)) return null;

  if (request.method.toUpperCase() === "OPTIONS") {
    return withCorsHeaders(request, new Response(null, { status: 204 }));
  }

  const res = await handleT3HttpRoutesInner(request, url, env, session, hostOrg ?? null, ctx);
  return res ? withCorsHeaders(request, res) : null;
}

const MAX_OTLP_BODY_BYTES = 256 * 1024;

async function ingestClientOtlpTraces(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
  hostOrg: OrgRecord | null,
): Promise<void> {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_OTLP_BODY_BYTES) return;
  const raw = await request.text().catch(() => "");
  if (!raw || raw.length > MAX_OTLP_BODY_BYTES) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const spans = extractOtlpSpans(parsed);
  if (spans.length === 0) return;

  const orgId = session?.orgId ?? hostOrg?.orgId ?? null;
  const orgSlug = session?.orgSlug ?? hostOrg?.slug ?? null;
  const userId = session?.userId ?? null;
  const hub =
    session?.orgId && session?.userId
      ? workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId))
      : null;

  for (const span of spans) {
    const errorMsg =
      span.exceptionMessage ??
      span.statusMessage ??
      (typeof span.attributes["error.message"] === "string"
        ? span.attributes["error.message"]
        : null) ??
      (span.isError ? `Client span failed: ${span.name}` : null);
    const threadId =
      typeof span.attributes["t3code.thread_id"] === "string"
        ? span.attributes["t3code.thread_id"]
        : typeof span.attributes["threadId"] === "string"
          ? span.attributes["threadId"]
          : null;
    const eventName = span.isError ? "dockyard.client.error" : "dockyard.client.span";
    emitLog(span.isError ? "error" : "info", eventName, {
      orgId,
      orgSlug,
      userId,
      threadId,
      spanName: span.name,
      durationMs: span.durationMs,
      traceId: span.traceId,
      spanId: span.spanId,
      ...(span.exceptionType ? { exceptionType: span.exceptionType } : {}),
      ...(errorMsg ? { error: errorMsg } : {}),
      ...(Object.keys(span.attributes).length > 0 ? { attributes: span.attributes } : {}),
    });
    if (hub && span.isError) {
      await hub
        .recordExternalActivity({
          level: "error",
          event: eventName,
          ok: false,
          threadId,
          durationMs: span.durationMs,
          error: errorMsg,
          detailJson: JSON.stringify({
            spanName: span.name,
            ...(span.exceptionType ? { exceptionType: span.exceptionType } : {}),
            ...(Object.keys(span.attributes).length > 0 ? { attributes: span.attributes } : {}),
          }),
        })
        .catch(() => {});
    }
  }
}

async function handleT3HttpRoutesInner(
  request: Request,
  url: URL,
  env: AppEnv,
  session: CloudSession | null,
  hostOrg: OrgRecord | null,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const { pathname } = url;
  const method = request.method.toUpperCase();

  // Browser telemetry traces are inspected at the edge for errors/slow spans without waking sleeping containers.
  if (pathname === "/api/observability/v1/traces" && method === "POST") {
    const ingest = ingestClientOtlpTraces(request, env, session, hostOrg).catch(() => {});
    if (ctx) {
      ctx.waitUntil(ingest);
    } else {
      await ingest;
    }
    return new Response(null, { status: 204 });
  }

  // RFC 8414 & RFC 9728 OAuth / MCP discovery endpoints (0 containers woken)
  if (
    (pathname === "/.well-known/oauth-protected-resource" ||
      pathname.startsWith("/.well-known/oauth-protected-resource/")) &&
    method === "GET"
  ) {
    return json({
      resource: `${url.origin}/mcp`,
      authorization_servers: [url.origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["orchestration:read", "orchestration:operate"],
    });
  }
  if (
    (pathname === "/.well-known/oauth-authorization-server" ||
      pathname.startsWith("/.well-known/oauth-authorization-server/")) &&
    method === "GET"
  ) {
    return json({
      issuer: url.origin,
      authorization_endpoint: `${url.origin}/oauth/authorize`,
      token_endpoint: `${url.origin}/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }

  // OAuth 2.1 Authorization Code + PKCE S256 for external MCP clients
  if (pathname === "/oauth/authorize" && method === "GET") {
    const responseType = url.searchParams.get("response_type");
    const clientId = url.searchParams.get("client_id")?.trim() ?? "";
    const redirectUri = url.searchParams.get("redirect_uri")?.trim() ?? "";
    const codeChallenge = url.searchParams.get("code_challenge")?.trim() ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method")?.trim() ?? "";
    const scope =
      url.searchParams.get("scope")?.trim() || "orchestration:read orchestration:operate";
    const state = url.searchParams.get("state");
    if (
      responseType !== "code" ||
      !clientId ||
      !redirectUri ||
      !isAllowedOAuthRedirectUri(redirectUri) ||
      !codeChallenge ||
      codeChallengeMethod !== "S256"
    ) {
      return json(
        { error: "invalid_request", error_description: "Invalid OAuth PKCE parameters." },
        400,
      );
    }
    if (!session) {
      const returnTo = encodeURIComponent(`${url.pathname}${url.search}`);
      return Response.redirect(`${url.origin}/api/auth/login?returnTo=${returnTo}`, 302);
    }
    const rawCode = `d7c_${randomToken(24)}`;
    const codeHash = await sha256Hex(rawCode);
    await userRegistryStub(env).storeOAuthCode({
      codeHash,
      userId: session.userId,
      orgId: session.orgId,
      clientId,
      redirectUri,
      codeChallenge,
      scope,
      expiresAt: Date.now() + 5 * 60_000,
    });
    const dest = new URL(redirectUri);
    dest.searchParams.set("code", rawCode);
    if (state !== null) dest.searchParams.set("state", state);
    return Response.redirect(dest.toString(), 302);
  }

  if (pathname === "/oauth/token" && method === "POST") {
    const ct = request.headers.get("Content-Type") ?? "";
    const params: Record<string, string> = {};
    if (ct.includes("application/json")) {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      for (const [k, v] of Object.entries(body)) {
        if (typeof v === "string") params[k] = v;
      }
    } else {
      const form = new URLSearchParams(await request.text());
      for (const [k, v] of form.entries()) {
        params[k] = v;
      }
    }
    const grantType = params.grant_type ?? "";

    // RFC 8693 Token Exchange for T3 Code Mobile / Desktop / remote web pairing & DPoP renewal
    if (grantType === AuthTokenExchangeGrantType) {
      const subjectToken = (params.subject_token ?? "").trim();
      const subjectTokenType = (params.subject_token_type ?? "").trim();
      const requestedTokenType = (params.requested_token_type ?? "").trim();
      const requestedScopeRaw = params.scope?.trim();
      const traceId = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
      const hasDpopHeader = Boolean(request.headers.get("DPoP")?.trim());

      const authInvalid = (reason: string, dpopFailureReason?: DpopFailureReason) => {
        const headers = new Headers({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          Pragma: "no-cache",
        });
        if (hasDpopHeader) {
          headers.set("WWW-Authenticate", "DPoP");
        }
        return new Response(
          JSON.stringify({
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason,
            ...(dpopFailureReason ? { dpopFailureReason } : {}),
            traceId,
          }),
          { status: 401, headers },
        );
      };

      const invalidReq = (reason: string) =>
        json(
          { _tag: "EnvironmentRequestInvalidError", code: "invalid_request", reason, traceId },
          400,
        );

      if (!subjectToken || requestedTokenType !== AuthAccessTokenType) {
        return invalidReq("invalid_payload");
      }

      let requestedScopes: ReadonlyArray<AuthEnvironmentScope> | undefined;
      if (requestedScopeRaw !== undefined && requestedScopeRaw.length > 0) {
        const parsedScopes = parseOAuthScope(requestedScopeRaw);
        const valid = parsedScopes?.filter(isAuthGrantScope) ?? [];
        if (!parsedScopes || valid.length === 0) {
          return invalidReq("invalid_scope");
        }
        requestedScopes = valid;
      }

      let proofThumbprint: string | undefined;
      if (hasDpopHeader) {
        const dpopResult = verifyRequestDpop(request);
        if (!dpopResult.ok) {
          return authInvalid("invalid_credential", mapDpopFailureCode(dpopResult.code));
        }
        proofThumbprint = dpopResult.thumbprint;
      }

      // DPoP in-place session renewal (`subject_token_type = access_token`)
      if (subjectTokenType === AuthAccessTokenType) {
        if (requestedScopes !== undefined) {
          return invalidReq("invalid_scope");
        }
        if (!proofThumbprint) {
          return authInvalid("invalid_credential");
        }
        const existing = await unsealRemoteAccessToken(env, subjectToken);
        if (!existing || !existing.proofKeyThumbprint) {
          return authInvalid("invalid_credential");
        }
        if (hostOrg && existing.orgId !== hostOrg.orgId) {
          return authInvalid("invalid_credential");
        }
        if (!(await timingSafeStringEqual(existing.proofKeyThumbprint, proofThumbprint))) {
          return authInvalid("invalid_credential", "key_mismatch");
        }
        const org = orgStub(env, existing.orgId);
        const check = await org.validateActiveSession({
          sessionId: existing.sessionId,
          userId: existing.userId,
        });
        if (!check.valid) {
          return authInvalid("session_revoked");
        }
        const now = Date.now();
        const expiresAt = now + DPOP_ACCESS_TOKEN_TTL_MS;
        const renewed = await org.renewPairedSession({
          sessionId: existing.sessionId,
          userId: existing.userId,
          expiresAt,
        });
        if (!renewed) {
          return authInvalid("session_revoked");
        }
        const scopes =
          existing.scopes && existing.scopes.length > 0
            ? existing.scopes
            : AuthStandardClientScopes;
        const nextSession: CloudSession = {
          ...existing,
          role: check.role,
          roles: check.roles,
          permissions: check.permissions,
          isAdmin: check.isAdmin,
          expiresAt,
          sessionMethod: "dpop-access-token",
          scopes,
          overrideEnvironmentId:
            existing.overrideEnvironmentId ?? publicCloudEnvironmentId(url.origin),
        };
        const accessToken = await sealRemoteAccessToken(env, nextSession);
        return new Response(
          JSON.stringify({
            access_token: accessToken,
            issued_token_type: AuthAccessTokenType,
            token_type: "DPoP",
            expires_in: Math.floor(DPOP_ACCESS_TOKEN_TTL_MS / 1000),
            scope: encodeOAuthScope(scopes),
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              Pragma: "no-cache",
            },
          },
        );
      }

      if (subjectTokenType !== AuthEnvironmentBootstrapTokenType) {
        return invalidReq("invalid_payload");
      }

      // Exchange one-time pairing credential directly inside the subdomain's OrgDO
      const targetOrgId = hostOrg?.orgId ?? null;
      if (!targetOrgId) {
        return authInvalid("invalid_credential");
      }
      const codeHash = await sha256Hex(subjectToken);
      const org = orgStub(env, targetOrgId);
      const link = await org.consumePairingLink(codeHash);
      if (!link) {
        return authInvalid("invalid_credential");
      }
      const memberAccess = await org.getActiveMemberAccess(link.userId);
      if (!memberAccess) {
        return authInvalid("session_revoked");
      }
      const grantedScopes = (
        link.scopes.length > 0 ? link.scopes : [...AuthStandardClientScopes]
      ).filter(isAuthGrantScope);
      const finalScopes =
        requestedScopes === undefined
          ? grantedScopes
          : grantedScopes.filter((s) => requestedScopes.includes(s));
      if (finalScopes.length === 0) {
        return invalidReq("invalid_scope");
      }

      const now = Date.now();
      const ttlMs = proofThumbprint ? DPOP_ACCESS_TOKEN_TTL_MS : SESSION_TTL_MS;
      const expiresAt = now + ttlMs;
      const sessionId = `ses_${randomToken(12)}`;
      const sessionMethod = proofThumbprint ? "dpop-access-token" : "bearer-access-token";
      const userAgent = request.headers.get("User-Agent")?.trim() || null;
      const deviceType = normalizeDeviceType(params.client_device_type?.trim(), userAgent ?? "");
      const clientLabel = params.client_label?.trim() || link.label || null;
      const clientOs = params.client_os?.trim() || null;

      await org.recordPairedSession({
        sessionId,
        userId: link.userId,
        orgId: link.orgId,
        method: sessionMethod,
        scopes: finalScopes,
        proofKeyThumbprint: proofThumbprint ?? null,
        clientLabel,
        clientDeviceType: deviceType,
        clientOs,
        clientBrowser: null,
        userAgent,
        issuedAt: now,
        expiresAt,
      });

      const remoteSession: CloudSession = {
        sessionId,
        userId: link.userId,
        orgId: link.orgId,
        orgSlug: link.orgSlug,
        orgName: link.orgName,
        role: memberAccess.role,
        roles: memberAccess.roles,
        permissions: memberAccess.permissions,
        isAdmin: memberAccess.isAdmin,
        githubLogin: link.githubLogin,
        displayName: link.displayName,
        avatarUrl: link.avatarUrl,
        email: link.email,
        issuedAt: now,
        expiresAt,
        sessionMethod,
        scopes: finalScopes,
        ...(proofThumbprint ? { proofKeyThumbprint: proofThumbprint } : {}),
        overrideEnvironmentId: publicCloudEnvironmentId(url.origin),
      };
      const accessToken = await sealRemoteAccessToken(env, remoteSession);

      await workspaceHubStub(env, hubIdForUserOrg(link.orgId, link.userId))
        .notifyAuthAccessChanged()
        .catch(() => {});

      return new Response(
        JSON.stringify({
          access_token: accessToken,
          issued_token_type: AuthAccessTokenType,
          token_type: proofThumbprint ? "DPoP" : "Bearer",
          expires_in: Math.floor(ttlMs / 1000),
          scope: encodeOAuthScope(finalScopes),
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            Pragma: "no-cache",
          },
        },
      );
    }

    // OAuth 2.1 PKCE Authorization Code exchange for external MCP clients
    const code = params.code ?? "";
    const redirectUri = params.redirect_uri ?? "";
    const clientId = params.client_id ?? "";
    const codeVerifier = params.code_verifier ?? "";
    if (grantType !== "authorization_code" || !code || !redirectUri || !clientId || !codeVerifier) {
      return json({ error: "invalid_request" }, 400);
    }
    const stored = await userRegistryStub(env).consumeOAuthCode(await sha256Hex(code));
    if (!stored || stored.clientId !== clientId || stored.redirectUri !== redirectUri) {
      return json({ error: "invalid_grant" }, 400);
    }
    const derivedChallenge = await computePkceS256Challenge(codeVerifier);
    if (!(await timingSafeStringEqual(derivedChallenge, stored.codeChallenge))) {
      return json({ error: "invalid_grant" }, 400);
    }
    const memberAccess = await orgStub(env, stored.orgId).getActiveMemberAccess(stored.userId);
    if (!memberAccess) {
      return json({ error: "access_denied" }, 403);
    }
    const claims: DockyardMcpOAuthClaims = {
      v: 1,
      userId: stored.userId,
      orgId: stored.orgId,
      scope: stored.scope,
      exp: Date.now() + DOCKYARD_MCP_TOKEN_TTL_MS,
    };
    const sealed = await encryptJson(env.SESSION_SECRET, "dockyard7-mcp-oauth", claims);
    return json({
      access_token: `${DOCKYARD_MCP_TOKEN_PREFIX}${sealed}`,
      token_type: "Bearer",
      expires_in: Math.floor(DOCKYARD_MCP_TOKEN_TTL_MS / 1000),
      scope: stored.scope,
    });
  }

  // Browser cookie bootstrap from a one-time pairing credential (`POST /api/auth/browser-session`)
  if (pathname === "/api/auth/browser-session" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { credential?: string };
    const credential = typeof body.credential === "string" ? body.credential.trim() : "";
    const traceId = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    if (!credential) {
      return json(
        {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId,
        },
        401,
      );
    }
    const targetOrgId = hostOrg?.orgId ?? null;
    if (!targetOrgId) {
      return json(
        {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId,
        },
        401,
      );
    }
    const codeHash = await sha256Hex(credential);
    const org = orgStub(env, targetOrgId);
    const link = await org.consumePairingLink(codeHash);
    if (!link) {
      return json(
        {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId,
        },
        401,
      );
    }
    const memberAccess = await org.getActiveMemberAccess(link.userId);
    if (!memberAccess) {
      return json(
        {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "session_revoked",
          traceId,
        },
        401,
      );
    }
    const scopes = (link.scopes.length > 0 ? link.scopes : [...AuthStandardClientScopes]).filter(
      isAuthGrantScope,
    );
    const hostInfo = parseRequestOrgHost(url, env);
    const { cookie, session: sealedSession } = await sealSessionCookie(
      env,
      {
        sessionId: `ses_${randomToken(12)}`,
        userId: link.userId,
        orgId: link.orgId,
        orgSlug: link.orgSlug,
        orgName: link.orgName,
        role: memberAccess.role,
        roles: memberAccess.roles,
        permissions: memberAccess.permissions,
        githubLogin: link.githubLogin,
        displayName: link.displayName,
        avatarUrl: link.avatarUrl,
        email: link.email,
        sessionMethod: "browser-session-cookie",
        scopes,
      },
      isSecureRequest(request),
      hostInfo.cookieDomain,
    );
    await workspaceHubStub(env, hubIdForUserOrg(link.orgId, link.userId))
      .notifyAuthAccessChanged()
      .catch(() => {});
    return new Response(
      JSON.stringify({
        authenticated: true,
        ...authScopeResponse(scopes),
        sessionMethod: "browser-session-cookie",
        expiresAt: new Date(sealedSession.expiresAt).toISOString(),
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          Pragma: "no-cache",
          "Set-Cookie": cookie,
        },
      },
    );
  }

  // Resolve validated external MCP OAuth bearer token when no browser session cookie is present.
  let effectiveSession: CloudSession | null = session;
  let validatedExternalMcp = false;
  if (!effectiveSession && (pathname === "/mcp" || pathname.startsWith("/mcp/"))) {
    const authHeader = request.headers.get("Authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (bearer.startsWith(DOCKYARD_MCP_TOKEN_PREFIX)) {
      const claims = await decryptJson<DockyardMcpOAuthClaims>(
        env.SESSION_SECRET,
        "dockyard7-mcp-oauth",
        bearer.slice(DOCKYARD_MCP_TOKEN_PREFIX.length),
      );
      if (claims && claims.v === 1 && claims.exp > Date.now() && claims.userId && claims.orgId) {
        const memberAccess = await orgStub(env, claims.orgId).getActiveMemberAccess(claims.userId);
        if (memberAccess) {
          effectiveSession = {
            sessionId: "mcp-oauth",
            userId: claims.userId,
            orgId: claims.orgId,
            orgSlug: claims.orgId,
            orgName: claims.orgId,
            role: memberAccess.role,
            roles: memberAccess.roles,
            permissions: memberAccess.permissions,
            isAdmin: memberAccess.isAdmin,
            githubLogin: "",
            displayName: "",
            avatarUrl: null,
            email: null,
            issuedAt: Date.now(),
            expiresAt: claims.exp,
          };
          validatedExternalMcp = true;
        }
      }
    }
  }

  // Control-plane signed R2 asset download (`GET /api/assets/d7a1.*/*`) — signed token itself is a bearer credential
  const earlyHubAssetMatch = /^\/api\/assets\/([^/]+)\/[^/]+$/.exec(pathname);
  if (earlyHubAssetMatch?.[1] && (method === "GET" || method === "HEAD")) {
    const token = decodeURIComponent(earlyHubAssetMatch[1]);
    if (token.startsWith(HUB_ASSET_TOKEN_PREFIX)) {
      const claims = await verifyHubAssetToken(env.SESSION_SECRET, token);
      if (
        !claims ||
        (effectiveSession &&
          (claims.orgId !== effectiveSession.orgId || claims.userId !== effectiveSession.userId))
      ) {
        return json({ error: "Invalid or expired asset token." }, 403);
      }
      if (!env.BACKUPS) {
        return json({ error: "Attachment storage bucket is not configured." }, 503);
      }
      const obj = await env.BACKUPS.get(claims.r2Key);
      if (!obj) {
        return json({ error: "Attachment not found." }, 404);
      }
      const headers = buildHubAssetResponseHeaders({
        fileName: claims.fileName,
        mimeType: claims.mimeType,
        disposition: claims.disposition,
      });
      headers.set("Content-Length", String(obj.size));
      return new Response(method === "HEAD" ? null : obj.body, { status: 200, headers });
    }
  }

  // Unauthenticated probes before GitHub sign-in or mobile pairing
  if (!effectiveSession) {
    if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
      return new Response(
        JSON.stringify({
          error: "invalid_token",
          error_description: "Bearer token required for MCP access.",
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "WWW-Authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        },
      );
    }
    if (pathname === "/.well-known/t3/environment" && method === "GET") {
      return json(
        encodeDescriptor({
          environmentId: publicCloudEnvironmentId(
            url.origin,
          ) as ExecutionEnvironmentDescriptor["environmentId"],
          label: hostOrg
            ? `${env.APP_DISPLAY_NAME ?? "dockyard 7"} · ${hostOrg.name}`
            : (env.APP_DISPLAY_NAME ?? "dockyard 7"),
          platform: { os: "linux", arch: "x64", machine: "cloud" },
          serverVersion: "0.1.12-dockyard7",
          orchestrationProtocolVersion: 2,
          capabilities: {
            repositoryIdentity: true,
            connectionProbe: true,
            accessTokenRenewal: true,
            attachmentUploads: true,
          },
        }),
      );
    }
    if (pathname === "/api/auth/session" && method === "GET") {
      return json(encodeSessionState(buildAuthSessionState(null)));
    }
    const usesDpop = /^DPoP\s+/i.test(request.headers.get("Authorization") ?? "");
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    if (usesDpop) {
      headers.set("WWW-Authenticate", "DPoP");
    }
    return new Response(
      JSON.stringify({
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),
      }),
      { status: 401, headers },
    );
  }

  const activeSession = effectiveSession;
  const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
  const hubId = hubIdForUserOrg(activeSession.orgId, activeSession.userId);
  const hub = workspaceHubStub(env, hubId);

  // Authenticated WebSocket ticket issuance (`POST /api/auth/websocket-ticket` & `/:use`)
  if (
    method === "POST" &&
    (pathname === "/api/auth/websocket-ticket" ||
      pathname === "/api/auth/websocket-ticket/rpc" ||
      pathname === "/api/auth/websocket-ticket/media")
  ) {
    const use: "rpc" | "media" | "any" = pathname.endsWith("/rpc")
      ? "rpc"
      : pathname.endsWith("/media")
        ? "media"
        : "any";
    const issued = await sealWebSocketTicket(env, { session: activeSession, use });
    return new Response(
      JSON.stringify({
        ticket: issued.ticket,
        expiresAt: new Date(issued.expiresAt).toISOString(),
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          Pragma: "no-cache",
        },
      },
    );
  }

  // Mint one-time pairing credential (`POST /api/auth/pairing-token`)
  if (pathname === "/api/auth/pairing-token" && method === "POST") {
    const callerScopes = sessionScopesSet(activeSession);
    const traceId = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    if (!callerScopes.has(AuthAccessWriteScope)) {
      return json(
        {
          _tag: "EnvironmentScopeRequiredError",
          code: "insufficient_scope",
          ...authScopeRequiredResponse(AuthAccessWriteScope),
          traceId,
        },
        403,
      );
    }
    const body = (await request.json().catch(() => ({}))) as {
      label?: string;
      scopes?: ReadonlyArray<string>;
    };
    const requestedScopes = Array.isArray(body.scopes)
      ? body.scopes.filter(isAuthGrantScope)
      : [...AuthStandardClientScopes];
    if (requestedScopes.length === 0) {
      return json(
        {
          _tag: "EnvironmentRequestInvalidError",
          code: "invalid_request",
          reason: "invalid_scope",
          traceId,
        },
        400,
      );
    }
    for (const s of requestedScopes) {
      if (!callerScopes.has(s)) {
        return json(
          {
            _tag: "EnvironmentScopeRequiredError",
            code: "insufficient_scope",
            ...authScopeRequiredResponse(s),
            traceId,
          },
          403,
        );
      }
    }
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : null;
    const { link, credential } = await orgStub(env, activeSession.orgId).createPairingLink({
      userId: activeSession.userId,
      orgId: activeSession.orgId,
      orgSlug: activeSession.orgSlug,
      orgName: activeSession.orgName,
      githubLogin: activeSession.githubLogin,
      displayName: activeSession.displayName,
      avatarUrl: activeSession.avatarUrl,
      email: activeSession.email,
      label,
      scopes: requestedScopes,
    });
    await hub.notifyAuthAccessChanged().catch(() => {});
    return new Response(
      JSON.stringify({
        id: link.id,
        credential,
        ...(link.label ? { label: link.label } : {}),
        expiresAt: new Date(link.expiresAt).toISOString(),
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          Pragma: "no-cache",
        },
      },
    );
  }

  // Revoke pending pairing link (`POST /api/auth/pairing-links/revoke`)
  if (pathname === "/api/auth/pairing-links/revoke" && method === "POST") {
    const callerScopes = sessionScopesSet(activeSession);
    const traceId = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    if (!callerScopes.has(AuthAccessWriteScope)) {
      return json(
        {
          _tag: "EnvironmentScopeRequiredError",
          code: "insufficient_scope",
          ...authScopeRequiredResponse(AuthAccessWriteScope),
          traceId,
        },
        403,
      );
    }
    const body = (await request.json().catch(() => ({}))) as { id?: string };
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) {
      return json(
        {
          _tag: "EnvironmentRequestInvalidError",
          code: "invalid_request",
          reason: "invalid_payload",
          traceId,
        },
        400,
      );
    }
    const { revoked } = await orgStub(env, activeSession.orgId).revokePairingLink(
      id,
      activeSession.userId,
    );
    if (revoked) {
      await hub.notifyAuthAccessChanged().catch(() => {});
    }
    return json({ revoked }, 200);
  }

  // Revoke paired client session (`POST /api/auth/clients/revoke`)
  if (pathname === "/api/auth/clients/revoke" && method === "POST") {
    const callerScopes = sessionScopesSet(activeSession);
    const traceId = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    if (!callerScopes.has(AuthAccessWriteScope)) {
      return json(
        {
          _tag: "EnvironmentScopeRequiredError",
          code: "insufficient_scope",
          ...authScopeRequiredResponse(AuthAccessWriteScope),
          traceId,
        },
        403,
      );
    }
    const body = (await request.json().catch(() => ({}))) as { sessionId?: string };
    const targetSessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!targetSessionId) {
      return json(
        {
          _tag: "EnvironmentRequestInvalidError",
          code: "invalid_request",
          reason: "invalid_payload",
          traceId,
        },
        400,
      );
    }
    if (targetSessionId === activeSession.sessionId) {
      return json(
        {
          _tag: "EnvironmentOperationForbiddenError",
          code: "operation_forbidden",
          reason: "current_session_revoke_not_allowed",
          traceId,
        },
        403,
      );
    }
    const revoked = await orgStub(env, activeSession.orgId).revokePairedSession(
      targetSessionId,
      activeSession.userId,
    );
    if (revoked) {
      await hub.closeClientSessions(targetSessionId).catch(() => {});
      await hub.notifyAuthAccessChanged().catch(() => {});
    }
    return json({ revoked }, 200);
  }

  // Revoke all other paired client sessions (`POST /api/auth/clients/revoke-others`)
  if (pathname === "/api/auth/clients/revoke-others" && method === "POST") {
    const callerScopes = sessionScopesSet(activeSession);
    const traceId = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    if (!callerScopes.has(AuthAccessWriteScope)) {
      return json(
        {
          _tag: "EnvironmentScopeRequiredError",
          code: "insufficient_scope",
          ...authScopeRequiredResponse(AuthAccessWriteScope),
          traceId,
        },
        403,
      );
    }
    const revokedIds = await orgStub(env, activeSession.orgId).revokeOtherPairedSessions(
      activeSession.sessionId,
      activeSession.userId,
    );
    for (const sid of revokedIds) {
      await hub.closeClientSessions(sid).catch(() => {});
    }
    if (revokedIds.length > 0) {
      await hub.notifyAuthAccessChanged().catch(() => {});
    }
    return json({ revokedCount: revokedIds.length }, 200);
  }

  const isWs = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  const isRpcWs = isWs && (pathname === "/ws" || pathname.startsWith("/ws/"));
  const hasBody = !isWs && method !== "GET" && method !== "HEAD" && request.body !== null;

  // 1a. Control-plane R2 attachment upload (`PUT /api/attachments/upload/d7u1.*`) — 0 containers woken
  const hubUploadMatch = /^\/api\/attachments\/upload\/([^/]+)$/.exec(pathname);
  if (hubUploadMatch?.[1] && (method === "PUT" || method === "POST")) {
    const token = decodeURIComponent(hubUploadMatch[1]);
    if (token.startsWith(HUB_UPLOAD_TOKEN_PREFIX)) {
      const claims = await verifyHubUploadToken(env.SESSION_SECRET, token);
      if (
        !claims ||
        claims.orgId !== activeSession.orgId ||
        claims.userId !== activeSession.userId
      ) {
        return json({ error: "Invalid or expired upload token." }, 403);
      }
      const maxAllowedBytes =
        claims.type === "image"
          ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
          : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
      if (claims.sizeBytes <= 0 || claims.sizeBytes > maxAllowedBytes) {
        return json({ error: "Attachment exceeds maximum allowed size." }, 413);
      }
      const declaredLen = request.headers.get("Content-Length");
      if (declaredLen !== null) {
        const parsedLen = Number(declaredLen);
        if (!Number.isFinite(parsedLen) || parsedLen !== claims.sizeBytes) {
          return json(
            { error: `Content-Length ${declaredLen} does not match expected ${claims.sizeBytes}.` },
            parsedLen > maxAllowedBytes ? 413 : 400,
          );
        }
      }
      if (!env.BACKUPS) {
        return json({ error: "Attachment storage bucket is not configured." }, 503);
      }
      if (!request.body) {
        return json({ error: "Missing upload body." }, 400);
      }
      const r2Key = r2AttachmentObjectKey(claims.orgId, claims.userId, claims.attachmentId);
      const bounded = new FixedLengthStream(claims.sizeBytes);
      const pipePromise = request.body.pipeTo(bounded.writable);
      const putPromise = env.BACKUPS.put(r2Key, bounded.readable, {
        httpMetadata: { contentType: claims.mimeType },
      });
      try {
        await Promise.all([pipePromise, putPromise]);
      } catch {
        await env.BACKUPS.delete(r2Key).catch(() => {});
        return json(
          { error: `Upload body size did not match expected ${claims.sizeBytes} bytes.` },
          400,
        );
      }
      await hub.markHubAttachmentUploaded({
        attachmentId: claims.attachmentId,
        r2Key,
        sizeBytes: claims.sizeBytes,
      });
      return new Response(null, { status: 204 });
    }
  }

  // 1b. Legacy direct `/attachments/<id>` check against R2 control plane before waking any sandbox
  const directAttachMatch = /^\/attachments\/([^/]+)$/.exec(pathname);
  if (directAttachMatch?.[1] && (method === "GET" || method === "HEAD") && env.BACKUPS) {
    const rawName = decodeURIComponent(directAttachMatch[1]);
    const stem = rawName.replace(/\.[^.]+$/, "");
    let record = await hub.lookupHubAttachment(stem);
    if (!record) {
      const attThreadId = threadIdFromAttachmentId(stem);
      if (attThreadId) {
        const access = await orgStub(env, activeSession.orgId)
          .getThreadAccess(attThreadId, activeSession.userId)
          .catch(() => null);
        if (
          access &&
          (access.role === "view" || access.role === "collaborate") &&
          access.ownerUserId !== activeSession.userId
        ) {
          const ownerRec = await workspaceHubStub(
            env,
            hubIdForUserOrg(activeSession.orgId, access.ownerUserId),
          )
            .lookupHubAttachment(stem)
            .catch(() => null);
          if (ownerRec && isAttachmentOwnedByThread(ownerRec, attThreadId, stem)) {
            record = ownerRec;
          }
        }
      }
    }
    if (record) {
      const obj = await env.BACKUPS.get(record.r2Key);
      if (obj) {
        const headers = buildHubAssetResponseHeaders({
          fileName: record.fileName,
          mimeType: record.mimeType,
          disposition: record.kind === "image" ? "inline" : "attachment",
        });
        headers.set("Content-Length", String(obj.size));
        return new Response(method === "HEAD" ? null : obj.body, { status: 200, headers });
      }
    }
  }

  // 1c. Realtime voice (Orb / Gemini 4 Live) -> edge + WorkspaceHubDO (zero containers woken)
  const realtimeVoiceRes = await handleRealtimeVoiceRoutes({
    request,
    pathname,
    env,
    session: activeSession,
    hub,
    brokerOrigin,
  });
  if (realtimeVoiceRes) {
    return realtimeVoiceRes;
  }

  // 1. Control-plane & multiplexed RPC WebSocket routes -> WorkspaceHubDO (zero containers woken)
  if (
    isRpcWs ||
    pathname === "/.well-known/t3/environment" ||
    pathname === "/api/auth/session" ||
    pathname === "/api/orchestration/shell"
  ) {
    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.set("x-dockyard-org-id", activeSession.orgId);
    forwardHeaders.set("x-dockyard-user-id", activeSession.userId);
    forwardHeaders.set("x-dockyard-org-name", activeSession.orgName);
    forwardHeaders.set("x-dockyard-session-id", activeSession.sessionId);
    forwardHeaders.set("x-dockyard-broker-origin", brokerOrigin);
    forwardHeaders.set("x-dockyard-session-json", JSON.stringify(activeSession));
    if (activeSession.overrideEnvironmentId) {
      forwardHeaders.set("x-dockyard-override-environment-id", activeSession.overrideEnvironmentId);
    }

    const forwarded = new Request(request.url, {
      method: request.method,
      headers: forwardHeaders,
      ...(hasBody ? { body: request.body } : {}),
    });
    return hub.fetch(forwarded);
  }

  // 2. Thread-scoped & asset/preview-stream HTTP/WS routes -> dedicated per-thread SandboxVmDO
  const hint = extractRoutingHintFromHttpPath(pathname, url);
  let resolved = await hub.resolveHttpSandboxTarget({
    orgId: activeSession.orgId,
    threadId: hint.threadId,
    assetTokenPrefix: hint.assetTokenPrefix,
    attachmentId: hint.attachmentId,
    workspaceRoot: hint.workspaceRoot,
  });
  let targetOwnerUserId = activeSession.userId;
  let targetHub = hub;
  if (!resolved && hint.threadId) {
    const access = await orgStub(env, activeSession.orgId)
      .getThreadAccess(hint.threadId, activeSession.userId)
      .catch(() => null);
    if (
      access &&
      (access.role === "view" || access.role === "collaborate") &&
      access.ownerUserId !== activeSession.userId
    ) {
      // Strictly read-only HTTP GET/HEAD for foreign shared-thread assets/attachments only.
      if (isWs || (method !== "GET" && method !== "HEAD") || !isAllowedForeignHttpPath(pathname)) {
        return json({ error: "Forbidden: HTTP route is not permitted for shared threads" }, 403);
      }
      const ownerHub = workspaceHubStub(
        env,
        hubIdForUserOrg(activeSession.orgId, access.ownerUserId),
      );
      const foreignResolved = await ownerHub.resolveHttpSandboxTarget({
        orgId: activeSession.orgId,
        threadId: hint.threadId,
        assetTokenPrefix: hint.assetTokenPrefix,
        attachmentId: hint.attachmentId,
        workspaceRoot: null,
      });
      if (foreignResolved && foreignResolved.threadId === hint.threadId) {
        resolved = foreignResolved;
        targetOwnerUserId = access.ownerUserId;
        targetHub = ownerHub;
      }
    }
  }
  if (!resolved) {
    return json({ error: "No active thread sandbox for this route" }, 404);
  }

  const [environmentId, brokerToken] = await Promise.all([
    targetHub.getEnvironmentId(),
    mintSandboxBrokerToken(env, {
      orgId: activeSession.orgId,
      userId: targetOwnerUserId,
      threadId: resolved.threadId,
      repoFullName: null,
    }),
  ]);
  const forwardHeaders = new Headers(request.headers);
  if (validatedExternalMcp) {
    forwardHeaders.delete("authorization");
  }
  forwardHeaders.set("x-dockyard-org-id", activeSession.orgId);
  forwardHeaders.set("x-dockyard-user-id", targetOwnerUserId);
  forwardHeaders.set("x-dockyard-org-name", activeSession.orgName);
  forwardHeaders.set("x-dockyard-environment-id", environmentId);
  forwardHeaders.set("x-dockyard-thread-id", resolved.threadId);
  forwardHeaders.set("x-dockyard-broker-origin", brokerOrigin);
  forwardHeaders.set("x-dockyard-broker-token", brokerToken);

  const forwarded = new Request(request.url, {
    method: request.method,
    headers: forwardHeaders,
    ...(hasBody ? { body: request.body } : {}),
  });
  return threadComputeStub(
    env,
    resolved.sandboxId || vmIdForThread(activeSession.orgId, targetOwnerUserId, resolved.threadId),
  ).fetch(forwarded);
}
