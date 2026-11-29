import {
  AuthSessionState,
  ExecutionEnvironmentDescriptor,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { sandboxVmStub, userRegistryStub, workspaceHubStub, type AppEnv } from "../env.ts";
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
import { extractThreadIdFromWorkspacePath } from "../lib/rpc-router.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import { hubIdForUserOrg, vmIdForThread } from "../lib/sandbox-runner.ts";
import type { CloudSession } from "../lib/session.ts";
import { buildAuthSessionState } from "../lib/t3-builders.ts";

const encodeDescriptor = Schema.encodeSync(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeSessionState = Schema.encodeSync(Schema.toCodecJson(AuthSessionState));
const DOCKYARD_MCP_TOKEN_PREFIX = "d7m1.";
const DOCKYARD_MCP_TOKEN_TTL_MS = 60 * 60 * 1000;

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
      pathname === "/api/auth/callback" ||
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
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (!isHeadlessT3Route(pathname)) return null;

  // Browser telemetry traces are accepted at the edge without waking sleeping containers.
  if (pathname === "/api/observability/v1/traces" && method === "POST") {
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
    let grantType = "";
    let code = "";
    let redirectUri = "";
    let clientId = "";
    let codeVerifier = "";
    if (ct.includes("application/json")) {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      grantType = typeof body.grant_type === "string" ? body.grant_type : "";
      code = typeof body.code === "string" ? body.code : "";
      redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
      clientId = typeof body.client_id === "string" ? body.client_id : "";
      codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";
    } else {
      const form = new URLSearchParams(await request.text());
      grantType = form.get("grant_type") ?? "";
      code = form.get("code") ?? "";
      redirectUri = form.get("redirect_uri") ?? "";
      clientId = form.get("client_id") ?? "";
      codeVerifier = form.get("code_verifier") ?? "";
    }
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
    const memberships = await userRegistryStub(env).listUserMemberships(stored.userId);
    if (!memberships.some((m) => m.orgId === stored.orgId && m.status === "active")) {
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
        const memberships = await userRegistryStub(env).listUserMemberships(claims.userId);
        const membership = memberships.find(
          (m) => m.orgId === claims.orgId && m.status === "active",
        );
        if (membership) {
          effectiveSession = {
            sessionId: "mcp-oauth",
            userId: claims.userId,
            orgId: claims.orgId,
            orgSlug: claims.orgId,
            orgName: claims.orgId,
            role: membership.role,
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

  // Unauthenticated probes before GitHub sign-in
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
          environmentId: "dy7_unauthenticated" as ExecutionEnvironmentDescriptor["environmentId"],
          label: env.APP_DISPLAY_NAME ?? "dockyard 7",
          platform: { os: "linux", arch: "x64", machine: "cloud" },
          serverVersion: "0.1.12-dockyard7",
          orchestrationProtocolVersion: 2,
          capabilities: { repositoryIdentity: true },
        }),
      );
    }
    if (pathname === "/api/auth/session" && method === "GET") {
      return json(encodeSessionState(buildAuthSessionState(null)));
    }
    return json({ code: "auth_invalid", reason: "unauthenticated" }, 401);
  }

  const activeSession = effectiveSession;
  const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
  const hubId = hubIdForUserOrg(activeSession.orgId, activeSession.userId);
  const hub = workspaceHubStub(env, hubId);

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

  // 1b. Control-plane R2 asset download (`GET /api/assets/d7a1.*/*`) — 0 containers woken
  const hubAssetMatch = /^\/api\/assets\/([^/]+)\/[^/]+$/.exec(pathname);
  if (hubAssetMatch?.[1] && (method === "GET" || method === "HEAD")) {
    const token = decodeURIComponent(hubAssetMatch[1]);
    if (token.startsWith(HUB_ASSET_TOKEN_PREFIX)) {
      const claims = await verifyHubAssetToken(env.SESSION_SECRET, token);
      if (
        !claims ||
        claims.orgId !== activeSession.orgId ||
        claims.userId !== activeSession.userId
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

  // 1c. Legacy direct `/attachments/<id>` check against R2 control plane before waking any sandbox
  const directAttachMatch = /^\/attachments\/([^/]+)$/.exec(pathname);
  if (directAttachMatch?.[1] && (method === "GET" || method === "HEAD") && env.BACKUPS) {
    const rawName = decodeURIComponent(directAttachMatch[1]);
    const stem = rawName.replace(/\.[^.]+$/, "");
    const record = await hub.lookupHubAttachment(stem);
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

    const forwarded = new Request(request.url, {
      method: request.method,
      headers: forwardHeaders,
      ...(hasBody ? { body: request.body } : {}),
    });
    return hub.fetch(forwarded);
  }

  // 2. Thread-scoped & asset/preview-stream HTTP/WS routes -> dedicated per-thread SandboxVmDO
  const hint = extractRoutingHintFromHttpPath(pathname, url);
  const resolved = await hub.resolveHttpSandboxTarget({
    orgId: activeSession.orgId,
    threadId: hint.threadId,
    assetTokenPrefix: hint.assetTokenPrefix,
    attachmentId: hint.attachmentId,
    workspaceRoot: hint.workspaceRoot,
  });
  if (!resolved) {
    return json({ error: "No active thread sandbox for this route" }, 404);
  }

  const [environmentId, brokerToken] = await Promise.all([
    hub.getEnvironmentId(),
    mintSandboxBrokerToken(env, {
      orgId: activeSession.orgId,
      userId: activeSession.userId,
      threadId: resolved.threadId,
      repoFullName: null,
    }),
  ]);
  const forwardHeaders = new Headers(request.headers);
  if (validatedExternalMcp) {
    forwardHeaders.delete("authorization");
  }
  forwardHeaders.set("x-dockyard-org-id", activeSession.orgId);
  forwardHeaders.set("x-dockyard-user-id", activeSession.userId);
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
  return sandboxVmStub(
    env,
    resolved.sandboxId ||
      vmIdForThread(activeSession.orgId, activeSession.userId, resolved.threadId),
  ).fetch(forwarded);
}
