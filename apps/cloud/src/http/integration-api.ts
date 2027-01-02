import type { DeliveryPolicy } from "@t3tools/contracts/dockyardProtocol";
import { BouncerError, verifyWorkloadToken } from "@bouncer/client";
import type { OrgRecord } from "../durable-objects/org-registry-do.ts";
import { orgRegistryStub, orgStub, userProfileStub, type AppEnv } from "../env.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import { buildOrgOrigin, type ParsedRequestOrgHost } from "../lib/org-host.ts";
import { readSessionFromRequest } from "../lib/session.ts";
import { resolveTarget } from "../threads/IntegrationTarget.ts";
import { integrationSpec } from "./integration-spec.ts";

const issuer = "https://bouncer.semistrict.com";
const clientId = "https://hotbed.semistrict.com";
const linkPattern = /^link_[a-f0-9-]{36}$/;
const CONFIRMATION_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateConfirmationCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let raw = "";
  for (const byte of bytes) {
    raw += CONFIRMATION_ALPHABET[byte % CONFIRMATION_ALPHABET.length]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function normalizeConfirmationCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

function sanitizeDisplayLabel(value: unknown, maxLen = 120): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const errors = {
  400: "Invalid request",
  401: "Invalid workload proof",
  403: "Access denied",
  404: "Not found",
  405: "Method not allowed",
  409: "Conflicting request, address or delivery state",
  413: "Message too large",
  503: "Service unavailable",
};
const error = (status: keyof typeof errors) => json({ error: errors[status] }, status);

async function approval(
  request: Request,
  env: AppEnv,
  url: URL,
  hostOrg: OrgRecord | null,
  id: string,
) {
  if (request.method !== "GET" && request.method !== "POST") return error(405);
  const session = await readSessionFromRequest(request, env, hostOrg);
  if (!session) {
    if (request.method !== "GET") return error(403);
    const login = new URL("/api/auth/login", url);
    login.searchParams.set("returnTo", url.pathname + url.search);
    return Response.redirect(login.href, 302);
  }
  const link = env.INTEGRATION_DO.getByName(id);
  const code = url.searchParams.get("code") ?? "";
  const proof = await sha256Hex(code);
  const info = await link.info(proof);
  if (!info) return error(404);
  if (info.organizationId && info.organizationId !== session.orgId) return error(403);
  const admin = session.isAdmin;
  let approvalError: string | null = null;
  if (request.method === "POST") {
    if (
      !admin ||
      request.headers.get("Origin") !== url.origin ||
      url.searchParams.get("org") !== session.orgId ||
      url.searchParams.get("user") !== session.userId
    )
      return error(403);
    const action = url.searchParams.get("action");
    if ((action === "notifications" || action === "launches") && info.status === "active") {
      if (!(await link.enable({ owner: session.userId, orgId: session.orgId }, action)))
        return error(403);
      return Response.redirect(new URL(url.pathname, url).href, 303);
    } else if (action === "disconnect" && info.status === "active") {
      await link.revoke();
      return Response.redirect(new URL(url.pathname, url).href, 303);
    } else if (action === "approve" && info.status === "pending" && code) {
      const formData = await request.formData().catch(() => null);
      const rawConfirm = formData?.get("confirm");
      const confirmText = typeof rawConfirm === "string" ? rawConfirm.trim() : "";
      const confirmCodeHash = confirmText
        ? await sha256Hex(normalizeConfirmationCode(confirmText))
        : null;
      const outcome = await link.approve(
        proof,
        { orgId: session.orgId, owner: session.userId },
        { confirmText, confirmCodeHash },
      );
      if (outcome === "approved") {
        return Response.redirect(new URL(url.pathname, url).href, 303);
      }
      if (outcome === "conflict") return error(409);
      approvalError = info.requireConfirmation
        ? "Confirmation code did not match. Enter the code shown in your Hotbed session."
        : "Confirmation did not match. Enter the confirmation code from your Hotbed session or the exact Hotbed organization ID shown above.";
    } else return error(409);
  }
  const profile = userProfileStub(env, session.userId);
  const registry = orgRegistryStub(env);
  const org = await registry.getOrg(session.orgId);
  if (!org) return error(403);
  const choices =
    info.status === "pending"
      ? await Promise.all(
          (await profile.listCachedOrgs())
            .filter((o) => o.orgId !== org.orgId)
            .map(async (o) => {
              const other = await orgRegistryStub(env).getOrg(o.orgId);
              return other
                ? {
                    name: other.name,
                    personal: other.isPersonal,
                    href: buildOrgOrigin(url, env, other.slug) + url.pathname + url.search,
                  }
                : null;
            }),
        )
      : [];
  const action = new URL(url);
  action.searchParams.set("org", session.orgId);
  action.searchParams.set("user", session.userId);
  action.searchParams.set("action", info.status === "active" ? "disconnect" : "approve");
  const { renderLinkApproval } = await import("../lib/link-approval.tsx");
  const rendered = renderLinkApproval({
    source: info.source,
    sourceName: info.sourceName,
    requestedBy: info.requestedBy,
    requireConfirmation: info.requireConfirmation,
    error: approvalError,
    organization: org.name,
    login: session.githubLogin,
    personal: org.isPersonal,
    status: info.status,
    choices: choices.filter((o) => o !== null),
    action: admin ? action.href : "",
    notifications: info.notifications,
    launches: info.launches,
    canEnable: admin && session.userId === info.owner,
  });
  return approvalError
    ? new Response(rendered.body, { status: 400, headers: rendered.headers })
    : rendered;
}

const identifier = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 1024 &&
  value.trim() === value &&
  value !== "." &&
  value !== "..";
function noticePolicy(body: Record<string, unknown>): DeliveryPolicy | 400 | undefined {
  const { event, wake, runId, expiresAt } = body;
  const n = Object.keys(body).length;
  if (body.kind !== "notice" || body.mode !== "queue") return 400;
  switch (event) {
    case undefined:
      return n === 4 && wake === "always" ? undefined : 400;
    case "question":
    case "intervention":
      return n === 5 && wake === "idle" ? { event } : 400;
    case "agent_message":
      return n === 5 && wake === "always" ? { event } : 400;
    case "memory":
    case "agent":
      return n === 6 && wake === "running" && identifier(runId) ? { event, runId } : 400;
    case "ci_failure": {
      const pr = body.pullRequest as Record<string, unknown> | null;
      if (
        n !== 7 ||
        wake !== "always" ||
        !pr ||
        Object.keys(pr).length !== 2 ||
        !identifier(pr.url) ||
        !/^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+$/.test(pr.url) ||
        typeof pr.headSha !== "string" ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(pr.headSha) ||
        typeof expiresAt !== "number" ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= 0
      )
        return 400;
      return { event, expiresAt, pullRequest: { url: pr.url, headSha: pr.headSha } };
    }
    default:
      return 400;
  }
}
function launchRequest(body: Record<string, unknown>) {
  const { threadId, environmentId, title, base } = body;
  if (
    Object.keys(body).length !== 5 ||
    !identifier(threadId) ||
    !identifier(environmentId) ||
    !identifier(title) ||
    title.length > 200 ||
    /[\r\n]/.test(title) ||
    typeof base !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_./-]{0,199}$/.test(base) ||
    base.includes("..") ||
    base.includes("//") ||
    base.endsWith("/") ||
    base.endsWith(".") ||
    base.endsWith(".lock")
  )
    return null;
  return {
    address: { threadId, environmentId },
    policy: { event: "launch", base, title } satisfies DeliveryPolicy,
  };
}
async function readNotice(request: Request) {
  if (
    !request.body ||
    request.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/json"
  )
    return 400;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > 400_000) {
      await reader.cancel();
      return 413;
    }
    raw += decoder.decode(chunk.value, { stream: true });
  }
  try {
    const body = JSON.parse(raw + decoder.decode()) as Record<string, unknown>;
    if (typeof body?.text !== "string" || !body.text.trim()) return 400;
    return new TextEncoder().encode(body.text).length > 65536 ? 413 : { body, text: body.text };
  } catch {
    return 400;
  }
}

export async function integrationApi(
  request: Request,
  env: AppEnv,
  host: ParsedRequestOrgHost,
  hostOrg: OrgRecord | null,
) {
  const url = new URL(request.url);
  const { pathname, origin } = url;
  const method = request.method;
  if (host.kind === "other") return error(404);
  const manage = /^\/api\/v1\/links\/(link_[a-f0-9-]{36})\/approve$/.exec(pathname);
  if (manage) return approval(request, env, url, hostOrg, manage[1]!);
  if (host.kind !== "apex") return error(404);
  const resource = "https://d7.semistrict.com/api/v1";
  if (origin + "/api/v1" !== resource) return error(404);
  if (pathname === "/api/v1/openapi.json" && method === "GET")
    return json(integrationSpec(resource));
  const bearer = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!bearer) return error(401);
  const claims = await verifyWorkloadToken(bearer, { issuer, resource, clientId }).catch(
    (cause: unknown) =>
      error(cause instanceof BouncerError && cause.code !== "jwks_failed" ? 401 : 503),
  );
  if (claims instanceof Response) return claims;
  const source = claims.org_id;
  if (pathname === "/api/v1/workload") {
    if (method !== "GET") return error(405);
    return json({ clientId: claims.client_id, organizationId: source });
  }
  if (pathname === "/api/v1/links") {
    if (method !== "POST") return error(405);
    const claimsRecord = claims as unknown as Record<string, unknown>;
    const body =
      request.headers.get("Content-Type")?.split(";")[0]?.trim() === "application/json"
        ? ((await request.json().catch(() => null)) as Record<string, unknown> | null)
        : null;
    const sourceName =
      sanitizeDisplayLabel(claimsRecord.org_name) ?? sanitizeDisplayLabel(body?.organizationName);
    const requestedBy =
      sanitizeDisplayLabel(claimsRecord.actor) ??
      sanitizeDisplayLabel(claimsRecord.sub) ??
      sanitizeDisplayLabel(body?.requestedBy);
    const requireConfirmation = body?.requireConfirmation === true;
    const id = "link_" + crypto.randomUUID();
    const code = randomToken();
    const confirmationCode = generateConfirmationCode();
    const confirmationCodeHash = await sha256Hex(normalizeConfirmationCode(confirmationCode));
    const link = env.INTEGRATION_DO.getByName(id);
    if (
      !(await link.propose(id, source, await sha256Hex(code), {
        sourceName,
        requestedBy,
        confirmationCodeHash,
        requireConfirmation,
      }))
    )
      return error(409);
    return json(
      {
        id,
        status: "pending",
        approvalUrl: `${resource}/links/${id}/approve?code=${code}`,
        confirmationCode,
      },
      201,
    );
  }
  const byId = /^\/api\/v1\/links\/([^/]+)$/.exec(pathname);
  const id = byId?.[1] ?? request.headers.get("D7-Link-Id");
  if (!id || !linkPattern.test(id)) return error(403);
  const link = env.INTEGRATION_DO.getByName(id);
  const info = await link.info();
  if (!info || info.source !== source) return error(403);
  if (byId) {
    if (method === "DELETE") {
      await link.revoke();
      return json({ id, status: "revoked" });
    }
    if (method !== "GET") return error(405);
    const org =
      info.status === "active" && info.organizationId
        ? await orgRegistryStub(env).getOrg(info.organizationId)
        : null;
    return json({
      id,
      ...(org ? { managementUrl: buildOrgOrigin(url, env, org.slug) + pathname + "/approve" } : {}),
      status: info.status,
      notifications: info.notifications,
      launches: info.launches,
      ...(info.organizationId ? { organizationId: info.organizationId } : {}),
    });
  }
  if (info.status !== "active" || !info.organizationId || !info.owner) return error(403);
  const dest = { orgId: info.organizationId, owner: info.owner };
  const member = await orgStub(env, dest.orgId).getActiveMemberAccess(dest.owner);
  if (!member?.isAdmin) return error(403);
  const delivery = /^\/api\/v1\/deliveries\/([^/]+)(\/validate)?$/.exec(pathname);
  if (delivery) {
    if (delivery[2]) {
      if (method !== "POST") return error(405);
      const result = await link.validate(delivery[1]!);
      return typeof result === "number" ? error(result) : json(result);
    }
    if (method !== "GET" && method !== "DELETE") return error(405);
    const result = await link.delivery(delivery[1]!, method === "DELETE");
    return typeof result === "number" ? error(result) : json(result);
  }
  const key = request.headers.get("Idempotency-Key");
  if (pathname === "/api/v1/threads") {
    if (method !== "POST") return error(405);
    if (!info.launches) return error(403);
    if (!key || !/^[!-~]{1,512}$/.test(key)) return error(400);
    const notice = await readNotice(request);
    if (typeof notice === "number") return error(notice);
    const launch = launchRequest(notice.body);
    if (!launch) return error(400);
    const result = await link.submit(key, launch.address, notice.text, launch.policy);
    return typeof result === "number" ? error(result) : json(result, 202);
  }
  const thread = /^\/api\/v1\/threads\/([^/]+)(\/messages)?$/.exec(pathname);
  if (!thread) return error(404);
  let threadId: string;
  try {
    threadId = decodeURIComponent(thread[1]!);
  } catch {
    return error(400);
  }
  if (!threadId.trim() || threadId.length > 1024 || threadId === "." || threadId === "..")
    return error(400);
  const environmentId = url.searchParams.get("environmentId");
  const address = { threadId, ...(environmentId ? { environmentId } : {}) };
  if (!thread[2]) {
    if (method !== "GET") return error(405);
    const result = await resolveTarget(env, dest, address);
    if (typeof result === "number") return error(result);
    const { target, slug } = result;
    return json({
      id: target.threadId,
      environmentId: target.environmentId,
      ...(info.notifications && target.activeRunId ? { activeRunId: target.activeRunId } : {}),
      url: `${buildOrgOrigin(url, env, slug)}/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(target.threadId)}`,
    });
  }
  if (method !== "POST") return error(405);
  if (!key || !/^[!-~]{1,512}$/.test(key)) return error(400);
  const notice = await readNotice(request);
  if (typeof notice === "number") return error(notice);
  const policy = noticePolicy(notice.body);
  if (policy === 400) return error(400);
  const result = await link.submit(key, address, notice.text, policy);
  return typeof result === "number" ? error(result) : json(result, 202);
}
