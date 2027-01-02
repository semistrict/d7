import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  normalizeCloudProjectRepoKey,
  normalizeCloudProjectRepoSlug,
} from "@t3tools/contracts/cloudProjects";
import {
  CloudCall,
  DOCKYARD_CALL_PATH,
  DOCKYARD_PEERS_PATH,
  DOCKYARD_THREADS_PATH,
  DOCKYARD_THREAD_TOOLS_PATH,
} from "@t3tools/contracts/dockyardProtocol";
import { DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import {
  RelayAccessTokenType,
  RelayWebClientId,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
} from "@t3tools/contracts/relay";
import { SIDE_PANEL_PAGE_ROUTE_PREFIX } from "@t3tools/contracts/sidePanel";
import { orgRegistryStub, orgStub, threadStub, type AppEnv, userProfileStub } from "../env.ts";
import type { ActiveMemberAccess } from "../durable-objects/org-do.ts";
import {
  THREAD_DO_SNAPSHOT_MAX_BYTES,
  type ThreadOfflineHandoffRecord,
} from "../durable-objects/thread-do.ts";
import { fromOwnPage } from "../lib/auth-request.ts";
import { decryptJson, encryptJson, randomToken, sha256Hex } from "../lib/crypto.ts";
import type { ForgeOrg } from "../lib/forge/index.ts";
import { parseRequestOrgHost, resolveBaseDomain } from "../lib/org-host.ts";
import { type CloudSession, readSessionFromRequest, verifyRequestDpop } from "../lib/session.ts";
import { MACHINE_HISTORY_MAX_THREAD_BYTES } from "../lib/machine-history.ts";
import { readUploadedThreadFacts } from "../threads/WorkstreamOverviews.ts";
import {
  ADD_UNPLACED_ACTIONS,
  CREATE_WORKSTREAM_ACTIONS,
  toolCallScope,
  type ToolCallScope,
} from "../transact/scope.ts";
import {
  resolveThreadTargetOrgDecision,
  syncedShellThreadOrProjectBinding,
  syncedThreadSourceInfo,
  type OrgThreadProjectScope,
  type ThreadProjectRepoBinding,
} from "../lib/synced-shell.ts";

const MACHINE_PROXY_BLOCKED_PATHS = new Set([
  "/api/dockyard/machines",
  "/api/dockyard/relay-session",
  "/api/dockyard/history",
  "/api/dockyard/preferences",
]);

const decodeCloudCall = Schema.decodeUnknownOption(Schema.fromJsonString(CloudCall));

const CLOUD_MACHINE_ID_PREFIX = "cloud-";
const CLOUD_MACHINE_ID_PATTERN = /^cloud-[a-f0-9]{42}$/;
export const DEFAULT_CLOUD_MACHINE_LABEL = "Dockyard Cloud";

export function isCloudMachineId(id: string): boolean {
  return CLOUD_MACHINE_ID_PATTERN.test(id);
}

export function randomCloudMachineId(): string {
  const bytes = new Uint8Array(21);
  crypto.getRandomValues(bytes);
  let hex = CLOUD_MACHINE_ID_PREFIX;
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export async function defaultCloudMachineId(owner: string): Promise<string> {
  return `${CLOUD_MACHINE_ID_PREFIX}${(await sha256Hex(`cloud-do:${owner}`)).slice(0, 42)}`;
}

export function machineStub(env: AppEnv, id: string) {
  return isCloudMachineId(id) && env.CLOUD_MACHINE_DO
    ? env.CLOUD_MACHINE_DO.getByName(id)
    : env.MACHINE_DO.getByName(id);
}

/**
 * Ensures the user has an always-on `CloudMachineDO` registered on their account so both the
 * Dockyard Cloud web app and every connected desktop app see the cloud environment automatically.
 */
export async function ensureDefaultCloudMachine(
  env: AppEnv,
  owner: string,
): Promise<string | null> {
  if (!env.CLOUD_MACHINE_DO) return null;
  const profile = userProfileStub(env, owner);
  const existing = await profile.machineList().catch(() => []);
  const existingCloud = existing.find((row) => isCloudMachineId(row.id));
  if (existingCloud) return existingCloud.id;

  const prefs =
    typeof profile.clientPreferences === "function"
      ? await Promise.resolve(profile.clientPreferences({})).catch(() => null)
      : null;
  if (prefs && (prefs as Record<string, unknown>).cloud_machine_opt_out === true) {
    return null;
  }

  const id = await defaultCloudMachineId(owner);
  const stub = env.CLOUD_MACHINE_DO.getByName(id);
  const described = await Promise.resolve(stub.describe(owner)).catch(() => null);
  if (!described) {
    const enrolled = await Promise.resolve(
      stub.enroll(owner, DEFAULT_CLOUD_MACHINE_LABEL, undefined, id),
    ).catch(() => false);
    if (!enrolled) {
      const retryDesc = await Promise.resolve(stub.describe(owner)).catch(() => null);
      if (!retryDesc) return null;
    }
  }
  await profile.addMachine(id).catch(() => false);
  return id;
}

const denied = () => new Response(null, { status: 403 });
const missing = () => new Response(null, { status: 404 });
const json = (data: unknown) =>
  Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
const machineId = async (key: string) => (await sha256Hex(key)).slice(0, 48);

async function readBoundedHistoryBody(request: Request, maxBytes: number): Promise<ArrayBuffer> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    return new ArrayBuffer(0);
  }
  const stream = request.body;
  if (!stream) return new ArrayBuffer(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return new ArrayBuffer(0);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}
type Grant = { owner: string; origin: string; expires: number; proof?: string; scope?: string };
type LocalBrowserGrant = {
  id: string;
  environmentId: string;
  label: string;
  callbackUrl: string;
  nonce: string;
  mode: "existing" | "enroll";
  expires: number;
};
type LocalBrowserReceipt = {
  id: string;
  environmentId: string;
  nonce: string;
  owner: string;
  expires: number;
};

function isAllowedLocalBrowserCallbackUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      parsed.pathname === "/api/dockyard/browser-login/callback" &&
      parsed.search.length === 0 &&
      parsed.hash.length === 0 &&
      parsed.username.length === 0 &&
      parsed.password.length === 0
    );
  } catch {
    return false;
  }
}

export async function handleLocalBrowserAuth(
  request: Request,
  env: AppEnv,
  url: URL,
): Promise<Response> {
  const method = request.method.toUpperCase();
  let token = "";
  if (method === "GET") {
    token = url.searchParams.get("token")?.trim() ?? "";
  } else if (method === "POST") {
    if (!fromOwnPage(request, false)) return denied();
    const form = await request.formData().catch(() => null);
    const raw = form?.get("token");
    token = typeof raw === "string" ? raw.trim() : "";
  } else {
    return new Response(null, { status: 405 });
  }

  const { renderLocalBrowserConnectPage, renderLocalBrowserErrorPage } =
    await import("../lib/auth-pages.tsx");
  const grant = token
    ? await decryptJson<LocalBrowserGrant>(env.SESSION_SECRET, "d7-local-browser", token)
    : null;
  const now = DateTime.nowUnsafe().epochMilliseconds;
  if (
    !grant ||
    grant.expires <= now ||
    !isAllowedLocalBrowserCallbackUrl(grant.callbackUrl) ||
    !grant.nonce
  ) {
    return renderLocalBrowserErrorPage({
      title: "Sign-in link expired",
      message: "Return to your local Dockyard 7 tab and start sign-in again.",
      status: 400,
    });
  }

  const session = await readSessionFromRequest(request, env);
  if (!session) {
    const returnTo = `/api/auth/local-browser?token=${encodeURIComponent(token)}`;
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
        "Cache-Control": "no-store",
      },
    });
  }

  const host = env.MACHINE_DO.getByName(grant.id);
  const existingOwner = await host.linkedOwner(grant.environmentId);

  const issueReceiptRedirect = async (ownerUserId: string) => {
    const receipt = await encryptJson(env.SESSION_SECRET, "d7-local-receipt", {
      id: grant.id,
      environmentId: grant.environmentId,
      nonce: grant.nonce,
      owner: ownerUserId,
      expires: DateTime.nowUnsafe().epochMilliseconds + 60_000,
    } satisfies LocalBrowserReceipt);
    const callback = new URL(grant.callbackUrl);
    callback.searchParams.set("receipt", receipt);
    callback.searchParams.set("nonce", grant.nonce);
    return new Response(null, {
      status: 302,
      headers: {
        Location: callback.toString(),
        "Cache-Control": "no-store",
      },
    });
  };

  if (existingOwner) {
    if (existingOwner !== session.userId) {
      return renderLocalBrowserErrorPage({
        title: "Account mismatch",
        message: `${grant.label} is signed in to a different Dockyard 7 account. Sign in with the owning account or sign out on that computer first.`,
        status: 403,
        returnHref: `/api/auth/login?start=1&returnTo=${encodeURIComponent(`/api/auth/local-browser?token=${encodeURIComponent(token)}`)}`,
      });
    }
    return issueReceiptRedirect(session.userId);
  }

  if (method === "GET") {
    return renderLocalBrowserConnectPage({
      label: grant.label,
      login: session.githubLogin,
      displayName: session.displayName,
      token,
    });
  }

  if (
    !(await host.enroll(session.userId, {
      environmentId: grant.environmentId,
      label: grant.label,
      machineId: grant.id,
    }))
  ) {
    return renderLocalBrowserErrorPage({
      title: "Could not connect computer",
      message: "Return to your local Dockyard 7 tab and try signing in again.",
      status: 409,
    });
  }
  const profile = userProfileStub(env, session.userId);
  if (!(await profile.addMachine(grant.id))) {
    await host.revoke(session.userId);
    return renderLocalBrowserConnectPage({
      label: grant.label,
      login: session.githubLogin,
      displayName: session.displayName,
      token,
      error:
        "Maximum linked computers reached (32). Unlink an unused computer in Connections first.",
    });
  }
  await Promise.resolve(host.announceEnrolled(session.userId, grant.id)).catch(() => undefined);
  return issueReceiptRedirect(session.userId);
}

async function machines(env: AppEnv, owner: string, requestUrl?: URL) {
  await ensureDefaultCloudMachine(env, owner);
  const rows = await userProfileStub(env, owner).machineList();
  const baseDomain = requestUrl
    ? parseRequestOrgHost(requestUrl, env).baseDomain
    : resolveBaseDomain(env);
  const isLocalHttp = baseDomain === "localhost" || requestUrl?.protocol === "http:";
  const httpScheme = isLocalHttp ? "http" : "https";
  const wsScheme = isLocalHttp ? "ws" : "wss";
  const portSuffix = isLocalHttp && requestUrl?.port ? `:${requestUrl.port}` : "";
  return Promise.all(
    rows.map(async (row) => {
      const stub = isCloudMachineId(row.id)
        ? env.CLOUD_MACHINE_DO.getByName(row.id)
        : env.MACHINE_DO.getByName(row.id);
      const machine = await stub.describe(owner);
      const host = `m-${row.id}.${baseDomain}${portSuffix}`;
      return {
        id: row.id,
        online: machine?.online ?? false,
        environmentId: machine?.environmentId,
        label: machine?.label,
        linkedAt: row.linked_at,
        lastSeenAt: machine?.lastSeenAt ?? null,
        endpoint: {
          httpBaseUrl: `${httpScheme}://${host}`,
          wsBaseUrl: `${wsScheme}://${host}`,
          providerKind: "t3_relay",
        },
      };
    }),
  );
}

type DescribedMachineEntry = Awaited<ReturnType<typeof machines>>[number];

function pickPreferredMachine(
  current: DescribedMachineEntry,
  candidate: DescribedMachineEntry,
): DescribedMachineEntry {
  if (current.online !== candidate.online) {
    return candidate.online ? candidate : current;
  }
  // Online machines report the current timestamp as lastSeenAt on every describe(), so use
  // stable linkedAt + id tie-breaking to keep /v1/environments, /status, and /connect aligned.
  if (current.online) {
    if (candidate.linkedAt !== current.linkedAt) {
      return candidate.linkedAt > current.linkedAt ? candidate : current;
    }
    return candidate.id > current.id ? candidate : current;
  }
  const currentSeen = current.lastSeenAt ?? current.linkedAt;
  const candidateSeen = candidate.lastSeenAt ?? candidate.linkedAt;
  if (candidateSeen !== currentSeen) {
    return candidateSeen > currentSeen ? candidate : current;
  }
  if (candidate.linkedAt !== current.linkedAt) {
    return candidate.linkedAt > current.linkedAt ? candidate : current;
  }
  return candidate.id > current.id ? candidate : current;
}

function selectMachineForEnvironment(
  list: ReadonlyArray<DescribedMachineEntry>,
  environmentId: string | null,
): DescribedMachineEntry | undefined {
  if (!environmentId) return undefined;
  let best: DescribedMachineEntry | undefined;
  for (const item of list) {
    if (item.environmentId !== environmentId) continue;
    best = best === undefined ? item : pickPreferredMachine(best, item);
  }
  return best;
}

function dedupeRelayEnvironments(list: ReadonlyArray<DescribedMachineEntry>) {
  const byEnvironmentId = new Map<string, DescribedMachineEntry>();
  for (const item of list) {
    if (!item.environmentId) continue;
    const existing = byEnvironmentId.get(item.environmentId);
    byEnvironmentId.set(
      item.environmentId,
      existing === undefined ? item : pickPreferredMachine(existing, item),
    );
  }
  return [...byEnvironmentId.values()].map((item) => ({
    ...item,
    environmentId: item.environmentId!,
    label: item.label?.trim() || item.environmentId!,
  }));
}

export async function machineAccount(request: Request, env: AppEnv, owner: string) {
  const url = new URL(request.url);
  if (
    !["/api/dockyard/relay-session", "/api/dockyard/machines", "/api/dockyard/history"].includes(
      url.pathname,
    )
  )
    return null;
  if (
    request.headers.get("X-D7-Account") !== owner ||
    request.method !== "POST" ||
    request.headers.get("Origin") !== url.origin
  )
    return denied();
  if (url.pathname.endsWith("/relay-session")) {
    const token = await encryptJson(env.SESSION_SECRET, "d7-relay", {
      owner,
      origin: url.origin,
      expires: DateTime.nowUnsafe().epochMilliseconds + 120000,
    });
    return new Response(token, { headers: { "Cache-Control": "private, no-store" } });
  }
  const machineStub = (id: string) =>
    isCloudMachineId(id) ? env.CLOUD_MACHINE_DO.getByName(id) : env.MACHINE_DO.getByName(id);
  const profile = userProfileStub(env, owner);
  if (url.pathname.endsWith("/history")) {
    const machine = selectMachineForEnvironment(
      await machines(env, owner, url),
      url.searchParams.get("environment"),
    );
    if (!machine) return missing();
    const thread = url.searchParams.get("thread");
    const data = thread
      ? await readMachineThreadSnapshot(env, machine.id, owner, thread)
      : await machineStub(machine.id).history(owner, "shell");
    return data
      ? new Response(data, {
          headers: { "Cache-Control": "private, no-store", "Content-Type": "application/json" },
        })
      : missing();
  }
  const action = url.searchParams.get("action");
  if (action === "inspect" || action === "approve") {
    const token = await request.text();
    const grant = await decryptJson<{
      id: string;
      environmentId?: string;
      label: string;
      expires: number;
      challenge?: string;
    }>(env.SESSION_SECRET, "d7-device", token);
    if (!grant || grant.expires <= DateTime.nowUnsafe().epochMilliseconds) return denied();
    const { id, environmentId, label, challenge } = grant;
    if (action === "inspect") return json({ label, code: (challenge ?? id).slice(0, 8) });
    const host = env.MACHINE_DO.getByName(id);
    if (challenge) return (await host.resume(owner, challenge)) ? json({ ok: true }) : denied();
    if (!(await host.enroll(owner, { environmentId, label, machineId: id }))) return denied();
    if (!(await profile.addMachine(id))) {
      await host.revoke(owner);
      return Response.json(
        {
          error:
            "Maximum linked computers reached (32). Unlink an unused computer in Connections first.",
        },
        { status: 409 },
      );
    }
    await Promise.resolve(host.announceEnrolled(owner, id)).catch(() => undefined);
    return json({ ok: true });
  }
  if (action === "create-cloud") {
    const body = (await request.json().catch(() => null)) as { label?: string } | null;
    const label = (body?.label?.trim() || DEFAULT_CLOUD_MACHINE_LABEL).slice(0, 120);
    const id = randomCloudMachineId();
    const host = env.CLOUD_MACHINE_DO.getByName(id);
    if (!(await host.enroll(owner, label, undefined, id))) return denied();
    if (!(await profile.addMachine(id))) {
      await host.revoke(owner);
      return Response.json(
        {
          error:
            "Maximum linked computers reached (32). Unlink an unused computer in Connections first.",
        },
        { status: 409 },
      );
    }
    if (typeof profile.clientPreferences === "function") {
      await Promise.resolve(profile.clientPreferences({ cloud_machine_opt_out: false })).catch(
        () => {},
      );
    }
    return json({ id, label, machines: await machines(env, owner, url) });
  }
  if (action && action !== "unlink") return denied();
  if (action === "unlink") {
    const id = url.searchParams.get("id");
    if (!id || !(await profile.machineList()).some((row) => row.id === id)) return missing();
    const isCloud = isCloudMachineId(id);
    const stub = isCloud ? env.CLOUD_MACHINE_DO.getByName(id) : env.MACHINE_DO.getByName(id);
    await stub.revoke(owner);
    await profile.removeMachine(id);
    if (isCloud && typeof profile.clientPreferences === "function") {
      await Promise.resolve(profile.clientPreferences({ cloud_machine_opt_out: true })).catch(
        () => {},
      );
    }
  }
  return json(await machines(env, owner, url));
}

export async function requestingMachineId(request: Request) {
  const key = request.headers.get("Authorization")?.match(/^D7-Machine ([\w-]{43})$/)?.[1];
  return key ? machineId(key) : null;
}

function safeDecodePathSegment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

interface MachineThreadScopeHints {
  readonly headerThreadId: string | null;
  readonly targetThreadId: string | null;
  readonly requestedWorkstreamId: string | null;
  readonly localProjectId: string | null;
  readonly fallbackRepoHint: string | null;
  readonly isCreateWorkstream: boolean;
  readonly isImplicitTaskSuggest: boolean;
  readonly isImplicitWrite: boolean;
  readonly toolCall: ToolCallScope | null;
}

async function extractMachineThreadScopeHints(
  request: Request,
  url: URL,
): Promise<MachineThreadScopeHints | null> {
  const headerThreadId = request.headers.get("X-D7-Thread-Id")?.trim() || null;
  const threadRouteMatch = /^\/api\/dockyard\/threads\/([^/]+)\/(workstream-context|access)$/.exec(
    url.pathname,
  );
  const pathThreadId = threadRouteMatch?.[1] ? safeDecodePathSegment(threadRouteMatch[1]) : null;
  const isWorkstreamContextRoute = threadRouteMatch?.[2] === "workstream-context";
  const isReviewsRoute =
    url.pathname === "/api/dockyard/reviews" ||
    url.pathname.startsWith("/api/dockyard/reviews/") ||
    /^\/api\/dockyard\/projects\/[^/]+\/reviews(?:\/|$)/.test(url.pathname);
  const isReviewGuidesRoute =
    url.pathname === "/api/dockyard/review-guides" ||
    url.pathname.startsWith("/api/dockyard/review-guides/");
  const isThreadToolsRoute = url.pathname === DOCKYARD_THREAD_TOOLS_PATH;
  if (
    !headerThreadId &&
    !isWorkstreamContextRoute &&
    !isReviewsRoute &&
    !isReviewGuidesRoute &&
    !isThreadToolsRoute
  ) {
    return null;
  }

  const queryThreadId = url.searchParams.get("threadId")?.trim() || null;
  const targetThreadId = pathThreadId ?? queryThreadId ?? headerThreadId;
  const wsPathMatch = /^\/api\/dockyard\/workstreams\/([^/]+)(?:\/|$)/.exec(url.pathname);
  let requestedWorkstreamId =
    (wsPathMatch?.[1] ? safeDecodePathSegment(wsPathMatch[1]) : null) ??
    (url.searchParams.get("workstreamId")?.trim() || null);
  const headerLocalProjectId = request.headers.get("X-D7-Local-Project-Id")?.trim() || null;
  let localProjectId =
    url.searchParams.get("projectId")?.trim() ||
    url.searchParams.get("localProjectId")?.trim() ||
    null;
  let fallbackRepoHint = url.searchParams.get("repo")?.trim() || null;
  if (!fallbackRepoHint && isReviewGuidesRoute) {
    const host = url.searchParams.get("host")?.trim();
    const repository = url.searchParams.get("repository")?.trim();
    if (host && repository) {
      fallbackRepoHint = `${host}/${repository}`;
    } else if (repository) {
      fallbackRepoHint = repository;
    }
  }
  const method = request.method.toUpperCase();
  const isCreateRoute = method === "POST" && url.pathname === "/api/dockyard/workstreams";
  let toolCall: ToolCallScope | null = null;

  if (
    (method === "POST" &&
      (isCreateRoute ||
        url.pathname === "/api/dockyard/tasks/suggest" ||
        url.pathname === "/api/dockyard/reviews" ||
        url.pathname === DOCKYARD_THREAD_TOOLS_PATH)) ||
    ((method === "PUT" || method === "POST") && isReviewGuidesRoute)
  ) {
    const body = (await request
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    if (body && typeof body === "object") {
      if (!requestedWorkstreamId && url.pathname === "/api/dockyard/tasks/suggest") {
        if (typeof body.workstreamId === "string" && body.workstreamId.trim()) {
          requestedWorkstreamId = body.workstreamId.trim();
        }
        if (!fallbackRepoHint && body.provenance && typeof body.provenance === "object") {
          const checkouts = (body.provenance as { checkouts?: unknown }).checkouts;
          if (Array.isArray(checkouts) && checkouts[0] && typeof checkouts[0] === "object") {
            const repo = (checkouts[0] as { repoFullName?: unknown }).repoFullName;
            if (typeof repo === "string" && repo.trim()) fallbackRepoHint = repo.trim();
          }
        }
      } else if (url.pathname === "/api/dockyard/reviews") {
        if (
          !requestedWorkstreamId &&
          typeof body.workstreamId === "string" &&
          body.workstreamId.trim()
        ) {
          requestedWorkstreamId = body.workstreamId.trim();
        }
        if (!fallbackRepoHint && typeof body.repo === "string" && body.repo.trim()) {
          fallbackRepoHint = body.repo.trim();
        }
        if (
          !localProjectId &&
          typeof body.localProjectId === "string" &&
          body.localProjectId.trim()
        ) {
          localProjectId = body.localProjectId.trim();
        }
      } else if (isReviewGuidesRoute) {
        const host = typeof body.host === "string" ? body.host.trim() : "";
        const repository = typeof body.repository === "string" ? body.repository.trim() : "";
        if (!fallbackRepoHint) {
          if (host && repository) {
            fallbackRepoHint = `${host}/${repository}`;
          } else if (repository) {
            fallbackRepoHint = repository;
          }
        }
        if (
          !localProjectId &&
          typeof body.localProjectId === "string" &&
          body.localProjectId.trim()
        ) {
          localProjectId = body.localProjectId.trim();
        }
      } else if (url.pathname === DOCKYARD_THREAD_TOOLS_PATH) {
        toolCall = toolCallScope(body);
        requestedWorkstreamId ??= toolCall.workstreamId;
        fallbackRepoHint ??= toolCall.repo;
        localProjectId ??= toolCall.localProjectId;
      } else if (!fallbackRepoHint && isCreateRoute && Array.isArray(body.projectRepos)) {
        const firstRepo = body.projectRepos.find(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
        );
        if (firstRepo) fallbackRepoHint = firstRepo.trim();
      }
    }
  }
  if (!localProjectId) {
    localProjectId = headerLocalProjectId;
  }

  const isCreateWorkstream = isCreateRoute || toolCall?.createsWorkstream === true;
  const isImplicitTaskSuggest =
    method === "POST" && url.pathname === "/api/dockyard/tasks/suggest" && !requestedWorkstreamId;
  const isImplicitWrite =
    isCreateWorkstream ||
    isImplicitTaskSuggest ||
    toolCall?.addsUnplaced === true ||
    (method !== "GET" &&
      method !== "HEAD" &&
      !requestedWorkstreamId &&
      (url.pathname === "/api/dockyard/memories" ||
        url.pathname === "/api/dockyard/memories/import" ||
        url.pathname === "/api/dockyard/projects" ||
        url.pathname === "/api/dockyard/reviews" ||
        url.pathname === "/api/dockyard/review-guides"));

  if (
    (isReviewsRoute || isReviewGuidesRoute) &&
    !headerThreadId &&
    !targetThreadId &&
    !requestedWorkstreamId &&
    !localProjectId &&
    !fallbackRepoHint
  ) {
    return null;
  }

  return {
    headerThreadId,
    targetThreadId,
    requestedWorkstreamId,
    localProjectId,
    fallbackRepoHint,
    isCreateWorkstream,
    isImplicitTaskSuggest,
    isImplicitWrite,
    toolCall,
  };
}

export async function authenticateMachineSession(
  request: Request,
  env: AppEnv,
): Promise<CloudSession | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/dockyard/") || MACHINE_PROXY_BLOCKED_PATHS.has(url.pathname)) {
    return null;
  }

  const id = await requestingMachineId(request);
  const environmentId = request.headers.get("X-D7-Environment-Id")?.trim();
  if (!id || !environmentId) return null;

  const machineStub = env.MACHINE_DO.getByName(id);
  const owner = await machineStub.linkedOwner(environmentId);
  if (!owner) return null;

  const profileStub = userProfileStub(env, owner);
  const [profile, cachedOrgs, threadScope] = await Promise.all([
    profileStub.getProfile().catch(() => null),
    profileStub.listCachedOrgs().catch(() => [] as Array<ForgeOrg>),
    extractMachineThreadScopeHints(request, url),
  ]);

  const orderedCandidates: ForgeOrg[] = [];
  const seenOrgIds = new Set<string>();
  const addCandidate = (org: ForgeOrg | undefined) => {
    if (!org || seenOrgIds.has(org.orgId)) return;
    seenOrgIds.add(org.orgId);
    orderedCandidates.push(org);
  };

  if (profile?.activeOrgId) {
    addCandidate(cachedOrgs.find((o) => o.orgId === profile.activeOrgId));
  }
  for (const org of cachedOrgs) {
    if (!org.isPersonal) addCandidate(org);
  }
  for (const org of cachedOrgs) {
    addCandidate(org);
  }

  let chosen: ForgeOrg | null = null;
  let chosenAccess: ActiveMemberAccess | null = null;
  let misplaced: ReadonlyArray<string> = [];

  const isReviewsRoute =
    url.pathname === "/api/dockyard/reviews" ||
    url.pathname.startsWith("/api/dockyard/reviews/") ||
    /^\/api\/dockyard\/projects\/[^/]+\/reviews(?:\/|$)/.test(url.pathname);
  const isReviewGuidesRoute =
    url.pathname === "/api/dockyard/review-guides" ||
    url.pathname.startsWith("/api/dockyard/review-guides/");
  const explicitOrgId =
    isReviewsRoute || isReviewGuidesRoute
      ? request.headers.get("X-D7-Org-Id")?.trim() || url.searchParams.get("orgId")?.trim() || null
      : null;

  if (explicitOrgId) {
    const matchedOrg = cachedOrgs.find((org) => org.orgId === explicitOrgId) ?? null;
    if (!matchedOrg) return null;
    const access = await orgStub(env, matchedOrg.orgId)
      .getActiveMemberAccess(owner)
      .catch(() => null);
    if (!access) return null;
    chosen = matchedOrg;
    chosenAccess = access;
  } else if (threadScope) {
    type MachineBindingLookupResult =
      | { readonly status: "ok"; readonly binding: ThreadProjectRepoBinding | null }
      | { readonly status: "failed" };

    const resolveBindingFromMachine = async (
      threadId: string | null,
      localProjectId: string | null,
    ): Promise<MachineBindingLookupResult> => {
      if (!threadId && !localProjectId) {
        return { status: "ok", binding: null };
      }
      if (typeof machineStub.resolveThreadProjectBinding === "function") {
        try {
          const binding = await machineStub.resolveThreadProjectBinding(owner, {
            threadId,
            localProjectId,
          });
          return { status: "ok", binding };
        } catch {
          // Fall back to older MachineDO RPCs during rolling deploys.
        }
      }
      if (typeof machineStub.history === "function") {
        try {
          const shell = await machineStub.history(owner, "shell");
          return {
            status: "ok",
            binding: shell
              ? syncedShellThreadOrProjectBinding(shell, { threadId, localProjectId })
              : null,
          };
        } catch {
          // Fall through to listThreadProjectBindings.
        }
      }
      if (threadId && typeof machineStub.listThreadProjectBindings === "function") {
        try {
          const listed = await machineStub.listThreadProjectBindings(owner);
          const match = listed?.bindings.find((entry) => entry.threadId === threadId);
          return {
            status: "ok",
            binding: match
              ? {
                  localProjectId: match.localProjectId,
                  repoCanonicalKey: match.repoCanonicalKey,
                  repoFullName: match.repoFullName,
                  // listThreadProjectBindings copies thread.projectId even when the project
                  // is missing from the shell, so require repo evidence for projectKnown.
                  projectKnown: Boolean(match.repoCanonicalKey || match.repoFullName),
                }
              : null,
          };
        } catch {
          // All MachineDO binding RPCs failed.
        }
      }
      return { status: "failed" };
    };

    const resolveBinding = async (): Promise<{
      readonly binding: ThreadProjectRepoBinding | null;
      readonly lookupFailed: boolean;
    }> => {
      const primary = await resolveBindingFromMachine(
        threadScope.targetThreadId,
        threadScope.localProjectId,
      );
      let binding = primary.status === "ok" ? primary.binding : null;
      let lookupFailed = primary.status === "failed";
      if (
        !binding &&
        threadScope.headerThreadId &&
        threadScope.headerThreadId !== threadScope.targetThreadId
      ) {
        const secondary = await resolveBindingFromMachine(
          threadScope.headerThreadId,
          threadScope.localProjectId,
        );
        if (secondary.status === "ok") {
          binding = secondary.binding;
        } else {
          lookupFailed = true;
        }
      }
      const fallbackRepoCanonicalKey = threadScope.fallbackRepoHint
        ? normalizeCloudProjectRepoKey(threadScope.fallbackRepoHint)
        : null;
      const fallbackRepoFullName = threadScope.fallbackRepoHint
        ? normalizeCloudProjectRepoSlug(threadScope.fallbackRepoHint)
        : null;
      if (
        !binding &&
        !fallbackRepoCanonicalKey &&
        !fallbackRepoFullName &&
        !threadScope.localProjectId
      ) {
        return { binding: null, lookupFailed };
      }
      return {
        binding: {
          localProjectId: binding?.localProjectId ?? threadScope.localProjectId,
          repoCanonicalKey: binding?.repoCanonicalKey ?? fallbackRepoCanonicalKey,
          repoFullName: binding?.repoFullName ?? fallbackRepoFullName,
          projectKnown:
            binding?.projectKnown ?? Boolean(fallbackRepoCanonicalKey || fallbackRepoFullName),
        },
        lookupFailed,
      };
    };

    type ActiveRoutingEntry = {
      readonly org: ForgeOrg;
      readonly access: ActiveMemberAccess;
      readonly hasWorkstream: boolean;
      readonly hasActiveThreadWorkstream: boolean;
      readonly hasNonArchivedThreadWorkstream: boolean;
      readonly isPersonal: boolean;
      readonly forgeLogin: string | null;
      readonly projectRepoKeys: ReadonlyArray<string>;
      readonly manualLocalProjectIds: ReadonlyArray<string>;
      readonly workstreamProbeUnavailable: boolean;
      readonly threadLinkProbeUnavailable: boolean;
      readonly scopeUnavailable: boolean;
    };

    type OrgProbeResult =
      | { readonly status: "active"; readonly entry: ActiveRoutingEntry }
      | { readonly status: "inactive" }
      | { readonly status: "failed" };

    const probeThreadLinksLegacy = async (
      stub: ReturnType<typeof orgStub>,
      threadId: string | null,
    ): Promise<{
      readonly hasActiveThreadWorkstream: boolean;
      readonly hasNonArchivedThreadWorkstream: boolean;
      readonly unavailable: boolean;
    }> => {
      if (!threadId) {
        return {
          hasActiveThreadWorkstream: false,
          hasNonArchivedThreadWorkstream: false,
          unavailable: false,
        };
      }
      if (typeof stub.getThreadWorkstreamContext !== "function") {
        return {
          hasActiveThreadWorkstream: false,
          hasNonArchivedThreadWorkstream: false,
          unavailable: true,
        };
      }
      try {
        const contexts = await stub.getThreadWorkstreamContext(threadId, {
          userId: owner,
          canWrite: true,
        });
        const hasActiveThreadWorkstream = contexts.some((entry) => entry.status === "active");
        // OrgDO.getThreadWorkstreamContext caps at MAX_LINKED_WORKSTREAMS_PER_THREAD (10) oldest
        // non-archived links, so a full page with no active entry cannot prove absence.
        return {
          hasActiveThreadWorkstream,
          hasNonArchivedThreadWorkstream: contexts.length > 0,
          unavailable: !hasActiveThreadWorkstream && contexts.length >= 10,
        };
      } catch {
        return {
          hasActiveThreadWorkstream: false,
          hasNonArchivedThreadWorkstream: false,
          unavailable: true,
        };
      }
    };

    const [bindingResult, probeResults] = await Promise.all([
      resolveBinding(),
      Promise.all(
        orderedCandidates.map(async (candidate): Promise<OrgProbeResult> => {
          const stub = orgStub(env, candidate.orgId);
          if (typeof stub.getMachineRoutingContext === "function") {
            try {
              const routing = await stub.getMachineRoutingContext({
                environmentId,
                ownerUserId: owner,
                threadId: threadScope.targetThreadId,
                workstreamId: threadScope.requestedWorkstreamId,
              });
              if (!routing) return { status: "inactive" };
              let hasActiveThreadWorkstream = routing.hasActiveThreadWorkstream;
              let hasNonArchivedThreadWorkstream: boolean;
              let threadLinkProbeUnavailable = false;
              if (typeof routing.hasNonArchivedThreadWorkstream === "boolean") {
                hasNonArchivedThreadWorkstream = routing.hasNonArchivedThreadWorkstream;
              } else if (!routing.hasActiveThreadWorkstream) {
                hasNonArchivedThreadWorkstream = false;
              } else {
                // Previous OrgDO reported every non-archived link in hasActiveThreadWorkstream;
                // recover exact active status via getThreadWorkstreamContext during rollout.
                const legacyLinks = await probeThreadLinksLegacy(stub, threadScope.targetThreadId);
                hasActiveThreadWorkstream = legacyLinks.hasActiveThreadWorkstream;
                hasNonArchivedThreadWorkstream = legacyLinks.unavailable
                  ? true
                  : legacyLinks.hasNonArchivedThreadWorkstream;
                threadLinkProbeUnavailable = legacyLinks.unavailable;
              }
              return {
                status: "active",
                entry: {
                  org: candidate,
                  access: routing.access,
                  hasWorkstream: routing.hasWorkstream,
                  hasActiveThreadWorkstream,
                  hasNonArchivedThreadWorkstream,
                  isPersonal: routing.isPersonal ?? candidate.isPersonal,
                  forgeLogin: (routing.forgeLogin ?? candidate.login)?.trim().toLowerCase() || null,
                  projectRepoKeys: routing.projectRepoKeys,
                  manualLocalProjectIds: routing.manualLocalProjectIds,
                  workstreamProbeUnavailable: false,
                  threadLinkProbeUnavailable,
                  scopeUnavailable: false,
                },
              };
            } catch {
              // Fall back to older OrgDO RPCs during rolling deploys or transient errors.
            }
          }

          let access: ActiveMemberAccess | null;
          try {
            access = await stub.getActiveMemberAccess(owner);
          } catch {
            return { status: "failed" };
          }
          if (!access) return { status: "inactive" };

          const [scopeResult, workstreamResult, threadLinksResult] = await Promise.all([
            (async () => {
              if (typeof stub.getMachineProjectScope !== "function") {
                return { scope: null, unavailable: true };
              }
              try {
                const scope = await stub.getMachineProjectScope(environmentId, owner);
                return { scope, unavailable: false };
              } catch {
                return { scope: null, unavailable: true };
              }
            })(),
            (async () => {
              if (!threadScope.requestedWorkstreamId) {
                return { hasWorkstream: false, unavailable: false };
              }
              if (typeof stub.getWorkstream !== "function") {
                return { hasWorkstream: false, unavailable: true };
              }
              try {
                const ws = await stub.getWorkstream(threadScope.requestedWorkstreamId);
                return { hasWorkstream: ws !== null, unavailable: false };
              } catch {
                return { hasWorkstream: false, unavailable: true };
              }
            })(),
            probeThreadLinksLegacy(stub, threadScope.targetThreadId),
          ]);
          return {
            status: "active",
            entry: {
              org: candidate,
              access,
              hasWorkstream: workstreamResult.hasWorkstream,
              hasActiveThreadWorkstream: threadLinksResult.hasActiveThreadWorkstream,
              hasNonArchivedThreadWorkstream: threadLinksResult.hasNonArchivedThreadWorkstream,
              isPersonal: scopeResult.scope?.isPersonal ?? candidate.isPersonal,
              forgeLogin:
                (scopeResult.scope?.forgeLogin ?? candidate.login)?.trim().toLowerCase() || null,
              projectRepoKeys: scopeResult.scope?.projectRepoKeys ?? [],
              manualLocalProjectIds: scopeResult.scope?.manualLocalProjectIds ?? [],
              workstreamProbeUnavailable: workstreamResult.unavailable,
              threadLinkProbeUnavailable: threadLinksResult.unavailable,
              scopeUnavailable: scopeResult.unavailable,
            },
          };
        }),
      ),
    ]);

    const effectiveBinding = bindingResult.binding;
    const bindingLookupFailed = bindingResult.lookupFailed;
    const activeEntries = probeResults
      .filter(
        (result): result is { readonly status: "active"; readonly entry: ActiveRoutingEntry } =>
          result.status === "active",
      )
      .map((result) => result.entry);
    const hadFailedScopeProbe =
      probeResults.some((result) => result.status === "failed") ||
      activeEntries.some((entry) => entry.scopeUnavailable);
    const hadFailedThreadLinkProbe =
      probeResults.some((result) => result.status === "failed") ||
      activeEntries.some((entry) => entry.threadLinkProbeUnavailable);
    const unknownWorkstreamEntries = activeEntries.filter(
      (entry) => entry.workstreamProbeUnavailable,
    );
    const activeScopes: OrgThreadProjectScope[] = activeEntries.map((entry) => ({
      orgId: entry.org.orgId,
      isPersonal: entry.isPersonal,
      forgeLogin: entry.forgeLogin,
      projectRepoKeys: new Set(entry.projectRepoKeys),
      manualLocalProjectIds: new Set(entry.manualLocalProjectIds),
    }));
    const projectDecision = effectiveBinding
      ? resolveThreadTargetOrgDecision(effectiveBinding, activeScopes)
      : { kind: "unmatched" as const };
    const projectRoutedOrgId = projectDecision.kind === "matched" ? projectDecision.orgId : null;
    const trustedProjectRoutedOrgId =
      !bindingLookupFailed && !hadFailedScopeProbe ? projectRoutedOrgId : null;
    const ambiguousOrgIds =
      projectDecision.kind === "ambiguous" ? new Set(projectDecision.orgIds) : null;

    const pickPreferred = (
      entries: ReadonlyArray<ActiveRoutingEntry>,
    ): ActiveRoutingEntry | null => {
      if (entries.length === 0) return null;
      if (projectRoutedOrgId) {
        const byProject = entries.find((entry) => entry.org.orgId === projectRoutedOrgId);
        if (byProject) return byProject;
      }
      return entries[0] ?? null;
    };

    type UniqueMatch =
      | { readonly kind: "matched"; readonly entry: ActiveRoutingEntry }
      | { readonly kind: "ambiguous" }
      | { readonly kind: "empty" };

    const pickUniquePreferred = (entries: ReadonlyArray<ActiveRoutingEntry>): UniqueMatch => {
      if (entries.length === 0) return { kind: "empty" };
      if (entries.length === 1) return { kind: "matched", entry: entries[0]! };
      if (trustedProjectRoutedOrgId) {
        const byProject = entries.find((entry) => entry.org.orgId === trustedProjectRoutedOrgId);
        if (byProject) return { kind: "matched", entry: byProject };
      }
      return { kind: "ambiguous" };
    };

    const workstreamMatches = threadScope.requestedWorkstreamId
      ? activeEntries.filter((entry) => entry.hasWorkstream)
      : [];
    const activeThreadWorkstreamMatches = activeEntries.filter(
      (entry) => entry.hasActiveThreadWorkstream,
    );
    const nonArchivedThreadWorkstreamMatches = activeEntries.filter(
      (entry) => entry.hasNonArchivedThreadWorkstream,
    );
    const projectMatch = projectRoutedOrgId
      ? (activeEntries.find((entry) => entry.org.orgId === projectRoutedOrgId) ?? null)
      : null;
    const ambiguousFallback = ambiguousOrgIds
      ? (activeEntries.find((entry) => ambiguousOrgIds.has(entry.org.orgId)) ?? null)
      : null;

    const resolveUniqueThreadWriteMatch = (
      entries: ReadonlyArray<ActiveRoutingEntry>,
    ): UniqueMatch => {
      const match = pickUniquePreferred(entries);
      if (match.kind !== "matched") return match;
      if (hadFailedThreadLinkProbe && trustedProjectRoutedOrgId !== match.entry.org.orgId) {
        return { kind: "ambiguous" };
      }
      return match;
    };

    const explicitWorkstreamMatch =
      pickPreferred(workstreamMatches) ??
      (threadScope.requestedWorkstreamId && unknownWorkstreamEntries.length > 0
        ? pickPreferred(unknownWorkstreamEntries)
        : null);

    const choose = ({
      isCreateWorkstream,
      isImplicitTaskSuggest,
      isImplicitWrite,
    }: {
      readonly isCreateWorkstream: boolean;
      readonly isImplicitTaskSuggest: boolean;
      readonly isImplicitWrite: boolean;
    }): ActiveRoutingEntry | null => {
      if (isCreateWorkstream) {
        if (hadFailedScopeProbe || bindingLookupFailed || projectDecision.kind === "ambiguous") {
          return null;
        }
        // Ahead of a workstream the same code names, which then is not found and nothing is saved.
        if (projectMatch) return projectMatch;
        if (explicitWorkstreamMatch) return explicitWorkstreamMatch;
        if (hadFailedThreadLinkProbe) return null;
        const activeMatch = pickUniquePreferred(activeThreadWorkstreamMatches);
        if (activeMatch.kind === "matched") return activeMatch.entry;
        if (activeMatch.kind === "ambiguous") return null;
        const nonArchivedMatch = pickUniquePreferred(nonArchivedThreadWorkstreamMatches);
        if (nonArchivedMatch.kind === "matched") return nonArchivedMatch.entry;
        if (nonArchivedMatch.kind === "ambiguous") return null;
        return activeEntries[0] ?? null;
      }
      if (isImplicitTaskSuggest) {
        const activeMatch = resolveUniqueThreadWriteMatch(activeThreadWorkstreamMatches);
        if (activeMatch.kind === "matched") return activeMatch.entry;
        if (
          activeMatch.kind === "ambiguous" ||
          hadFailedScopeProbe ||
          hadFailedThreadLinkProbe ||
          bindingLookupFailed ||
          projectDecision.kind === "ambiguous"
        ) {
          return null;
        }
        return projectMatch ?? activeEntries[0] ?? null;
      }
      if (isImplicitWrite) {
        const activeMatch = resolveUniqueThreadWriteMatch(activeThreadWorkstreamMatches);
        if (activeMatch.kind === "matched") return activeMatch.entry;
        // If another org's active-link probe failed, that org could hold the sole active link,
        // which takes precedence over completed/paused links and project fallback.
        if (activeMatch.kind === "ambiguous" || hadFailedThreadLinkProbe) return null;
        const nonArchivedMatch = pickUniquePreferred(nonArchivedThreadWorkstreamMatches);
        if (nonArchivedMatch.kind === "matched") return nonArchivedMatch.entry;
        if (
          nonArchivedMatch.kind === "ambiguous" ||
          hadFailedScopeProbe ||
          bindingLookupFailed ||
          projectDecision.kind === "ambiguous"
        ) {
          return null;
        }
        return projectMatch ?? explicitWorkstreamMatch ?? activeEntries[0] ?? null;
      }
      if (explicitWorkstreamMatch) return explicitWorkstreamMatch;
      return (
        pickPreferred(activeThreadWorkstreamMatches) ??
        pickPreferred(nonArchivedThreadWorkstreamMatches) ??
        projectMatch ??
        (projectDecision.kind === "ambiguous" ? ambiguousFallback : (activeEntries[0] ?? null))
      );
    };
    const chosenEntry = choose(threadScope);

    if (chosenEntry) {
      chosen = chosenEntry.org;
      chosenAccess = chosenEntry.access;
      // Code can create things its text does not show, or several that by themselves would go to
      // different organizations. What would not have come here for sure is refused when called.
      const strays = (isCreateWorkstream: boolean) =>
        choose({ isCreateWorkstream, isImplicitTaskSuggest: false, isImplicitWrite: true }) !==
        chosenEntry;
      if (threadScope.toolCall?.isCode) {
        misplaced = [
          ...(strays(true) ? CREATE_WORKSTREAM_ACTIONS : []),
          ...(strays(false) ? ADD_UNPLACED_ACTIONS : []),
        ];
      }
    }
  } else {
    for (const candidate of orderedCandidates) {
      const access = await orgStub(env, candidate.orgId)
        .getActiveMemberAccess(owner)
        .catch(() => null);
      if (access) {
        chosen = candidate;
        chosenAccess = access;
        break;
      }
    }
  }

  if (!chosen || !chosenAccess) return null;

  const orgRecord = await orgRegistryStub(env)
    .getOrg(chosen.orgId)
    .catch(() => null);
  const now = Date.now();
  return {
    sessionId: `mp_${id.slice(0, 16)}`,
    userId: owner,
    orgId: chosen.orgId,
    orgSlug: orgRecord?.slug ?? chosen.slug,
    orgName: orgRecord?.name ?? chosen.name,
    role: chosenAccess.role,
    roles: chosenAccess.roles,
    permissions: chosenAccess.permissions,
    isAdmin: chosenAccess.isAdmin,
    githubLogin: profile?.login ?? "",
    displayName: profile?.displayName ?? profile?.login ?? owner,
    avatarUrl: profile?.avatarUrl ?? null,
    email: profile?.verifiedEmails?.[0] ?? null,
    authProvider: chosen.provider,
    issuedAt: now,
    expiresAt: now + 3_600_000,
    sessionMethod: "machine-proxy",
    ...(misplaced.length > 0 ? { misplacedActions: misplaced } : {}),
  };
}

export async function resolveOwnerMachine(
  env: AppEnv,
  ownerUserId: string,
  options?: {
    readonly environmentId?: string | null;
    readonly threadId?: string | null;
  },
): Promise<{
  readonly machineId: string;
  readonly environmentId: string | null;
  readonly label: string | null;
  readonly online: boolean;
} | null> {
  const rows = await userProfileStub(env, ownerUserId).machineList();
  const cleanEnvId = options?.environmentId?.trim() || null;
  const cleanThreadId = options?.threadId?.trim() || null;

  const candidates: Array<{
    readonly machineId: string;
    readonly environmentId: string | null;
    readonly label: string | null;
    readonly online: boolean;
    readonly protocol: number | null;
  }> = [];

  const toPublic = (candidate: (typeof candidates)[number]) => ({
    machineId: candidate.machineId,
    environmentId: candidate.environmentId,
    label: candidate.label,
    online: candidate.online,
  });

  for (const row of rows) {
    const stub = isCloudMachineId(row.id)
      ? env.CLOUD_MACHINE_DO.getByName(row.id)
      : env.MACHINE_DO.getByName(row.id);
    const desc = await stub.describe(ownerUserId);
    if (!desc) continue;
    const candidate = {
      machineId: row.id,
      environmentId: desc.environmentId,
      label: desc.label,
      online: desc.online,
      protocol: "protocol" in desc && typeof desc.protocol === "number" ? desc.protocol : null,
    };
    if (cleanEnvId) {
      if (desc.environmentId === cleanEnvId) return toPublic(candidate);
      continue;
    }
    candidates.push(candidate);
  }

  if (cleanEnvId || candidates.length === 0) return null;

  if (cleanThreadId) {
    let offlineWithHistory: (typeof candidates)[number] | null = null;
    for (const candidate of candidates) {
      const data = await readMachineThreadSnapshot(
        env,
        candidate.machineId,
        ownerUserId,
        cleanThreadId,
      ).catch(() => null);
      if (data) {
        if (candidate.online) return toPublic(candidate);
        offlineWithHistory ??= candidate;
      }
    }
    if (offlineWithHistory) return toPublic(offlineWithHistory);
  }

  const picked =
    candidates.find((candidate) => candidate.online && (candidate.protocol ?? 0) >= 3) ??
    candidates.find((candidate) => candidate.online) ??
    candidates[0] ??
    null;
  return picked ? toPublic(picked) : null;
}

async function readMachineThreadSnapshot(
  env: AppEnv,
  machineId: string,
  ownerUserId: string,
  threadId: string,
): Promise<ArrayBuffer | null> {
  if (!isCloudMachineId(machineId)) {
    const sharded = threadStub(env, machineId, threadId);
    if (sharded) {
      const data = await sharded.getSnapshot(ownerUserId).catch(() => null);
      if (data) return data;
    }
  }
  const machine = isCloudMachineId(machineId)
    ? env.CLOUD_MACHINE_DO.getByName(machineId)
    : env.MACHINE_DO.getByName(machineId);
  return machine.history(ownerUserId, `thread:${threadId}`);
}

export interface ViewableThreadSource {
  readonly repository: string | null;
  readonly repositoryIdentity: ReturnType<typeof syncedThreadSourceInfo>["repositoryIdentity"];
  readonly sourceLabel: string | null;
  readonly scratch: boolean;
  readonly offlineHandoff: ThreadOfflineHandoffRecord | null;
  readonly snapshot: ArrayBuffer;
}

/** A thread's whole synced history and its repository: what a teammate's fork or offline handoff starts from. */
export async function readOwnerThreadForkSource(
  env: AppEnv,
  ownerUserId: string,
  threadId: string,
  environmentId?: string | null,
): Promise<ViewableThreadSource | null> {
  const rows = await userProfileStub(env, ownerUserId).machineList();
  const cleanEnvId = environmentId?.trim() || null;

  for (const row of rows) {
    const machine = isCloudMachineId(row.id)
      ? env.CLOUD_MACHINE_DO.getByName(row.id)
      : env.MACHINE_DO.getByName(row.id);
    const desc = await machine.describe(ownerUserId);
    if (!desc) continue;
    if (cleanEnvId && desc.environmentId !== cleanEnvId) continue;
    const snapshot = await readMachineThreadSnapshot(env, row.id, ownerUserId, threadId);
    if (snapshot) {
      const [shell, offlineHandoff] = await Promise.all([
        machine.history(ownerUserId, "shell"),
        !isCloudMachineId(row.id)
          ? Promise.resolve(
              threadStub(env, row.id, threadId)?.getOfflineHandoff(ownerUserId) ?? null,
            ).catch(() => null)
          : Promise.resolve(null),
      ]);
      const sourceInfo = syncedThreadSourceInfo(shell, threadId);
      return {
        repository: sourceInfo.repository,
        repositoryIdentity: sourceInfo.repositoryIdentity,
        sourceLabel: desc.label ?? null,
        scratch: sourceInfo.scratch,
        offlineHandoff,
        snapshot,
      };
    }
    if (cleanEnvId) return null;
  }
  return null;
}

/** Records an offline handoff on the source thread's DO so subsequent inspections know it moved. */
export async function recordOwnerOfflineHandoff(
  env: AppEnv,
  ownerUserId: string,
  input: {
    readonly sourceEnvironmentId: string;
    readonly sourceThreadId: string;
    readonly handoff: ThreadOfflineHandoffRecord;
  },
): Promise<boolean> {
  if (!env.THREAD_DO) return false;
  const rows = await userProfileStub(env, ownerUserId).machineList();
  for (const row of rows) {
    if (isCloudMachineId(row.id)) continue;
    const machine = env.MACHINE_DO.getByName(row.id);
    const desc = await machine.describe(ownerUserId);
    if (!desc || desc.environmentId !== input.sourceEnvironmentId) continue;
    const stub = threadStub(env, row.id, input.sourceThreadId);
    if (!stub) return false;
    return stub.recordOfflineHandoff({
      owner: ownerUserId,
      machineId: row.id,
      environmentId: input.sourceEnvironmentId,
      threadId: input.sourceThreadId,
      handoff: input.handoff,
    });
  }
  return false;
}

/**
 * {@link readOwnerThreadForkSource} for a thread `viewer` may read: one shared with them in `org`,
 * or one on their own machines, which needs no sharing.
 */
export async function readViewableThread(
  env: AppEnv,
  org: Pick<ReturnType<typeof orgStub>, "getThreadAccess">,
  viewer: { readonly userId: string; readonly userLogin: string; readonly canWrite: boolean },
  threadId: string,
  environmentId: string | null,
) {
  const access = await org.getThreadAccess(
    threadId,
    viewer.userId,
    viewer.canWrite,
    viewer.userLogin,
  );
  const shared = access && access.myRole !== "none" && access.ownerUserId ? access : null;
  return readOwnerThreadForkSource(
    env,
    shared?.ownerUserId ?? viewer.userId,
    threadId,
    environmentId ?? shared?.environmentId ?? null,
  );
}

const RELAY_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, dpop, traceparent, b3",
};

function withRelayCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(RELAY_CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function relay(request: Request, env: AppEnv, url: URL) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: RELAY_CORS_HEADERS });
  }
  const res = await relayInner(request, env, url);
  return withRelayCors(res);
}

async function relayInner(request: Request, env: AppEnv, url: URL) {
  const header = request.headers.get("Authorization") ?? "";
  const exchange = url.pathname === "/v1/client/dpop-token";
  const list = url.pathname === "/v1/environments";
  const form = exchange ? new URLSearchParams(await request.text()) : null;
  const token = form?.get("subject_token") ?? header.slice(header.indexOf(" ") + 1);
  const grant = await decryptJson<Grant>(env.SESSION_SECRET, "d7-relay", token);
  if (
    !grant ||
    grant.expires <= DateTime.nowUnsafe().epochMilliseconds ||
    grant.origin !== url.origin
  )
    return denied();
  if (list && request.method === "GET" && header.startsWith("Bearer ") && !grant.proof) {
    const environments = dedupeRelayEnvironments(await machines(env, grant.owner, url));
    return json({ environments });
  }
  if (request.method !== "POST") return denied();
  const proof = verifyRequestDpop(
    request,
    exchange ? {} : { expectedThumbprint: grant.proof ?? "", expectedAccessToken: token },
  );
  if (
    !proof.ok ||
    !(await userProfileStub(env, grant.owner).useRelayProof(proof.thumbprint + ":" + proof.jti))
  )
    return denied();
  if (form) {
    const scope = form.get("scope") ?? "";
    if (
      grant.proof ||
      form.get("client_id") !== RelayWebClientId ||
      form.get("resource") !== url.origin ||
      !scope
        .split(" ")
        .every((s) => s === RelayEnvironmentConnectScope || s === RelayEnvironmentStatusScope)
    )
      return denied();
    const access = await encryptJson(env.SESSION_SECRET, "d7-relay", {
      ...grant,
      scope,
      proof: proof.thumbprint,
    });
    return json({
      access_token: access,
      token_type: "DPoP",
      issued_token_type: RelayAccessTokenType,
      expires_in: Math.max(
        1,
        Math.floor((grant.expires - DateTime.nowUnsafe().epochMilliseconds) / 1000),
      ),
      scope,
    });
  }
  const match = /^\/v1\/environments\/([^/]+)\/(connect|status)$/.exec(url.pathname);
  if (
    !match ||
    !header.startsWith("DPoP ") ||
    !grant.proof ||
    !grant.scope?.split(" ").includes("environment:" + match[2])
  )
    return denied();
  const environmentId = decodeURIComponent(match[1]!);
  const machine = selectMachineForEnvironment(await machines(env, grant.owner, url), environmentId);
  if (!machine) return missing();
  const endpoint = machine.endpoint;
  if (match[2] === "status")
    return json({
      environmentId,
      endpoint,
      status: machine.online ? "online" : "offline",
      checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
    });
  const targetStub = isCloudMachineId(machine.id)
    ? env.CLOUD_MACHINE_DO.getByName(machine.id)
    : env.MACHINE_DO.getByName(machine.id);
  const reply = await targetStub.issueCredential(grant.owner, proof.thumbprint);
  if (!reply?.credential)
    return Response.json(
      {
        _tag: "RelayEnvironmentEndpointUnavailableError",
        code: "environment_endpoint_unavailable",
        reason: "endpoint_request_failed",
        endpointFailure: "tunnel_down",
        traceId: randomToken(),
      },
      { status: 502 },
    );
  return json({
    environmentId,
    endpoint,
    credential: reply.credential,
    expiresAt: reply.expiresAt,
  });
}

const PAGE_RESPONSE_HEADERS = [
  "content-type",
  "etag",
  "last-modified",
  "cache-control",
  "content-range",
  "accept-ranges",
  "content-security-policy",
  "permissions-policy",
  "referrer-policy",
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
];

/**
 * A side panel's page, served by the machine. Frames load it with no credential but the token in
 * its path, which the machine checks. Whatever the machine answers, it runs without an origin, and
 * so without this site's cookies.
 */
async function sidePanelPage(request: Request, env: AppEnv, machine: string) {
  const forwarded = new Request(request);
  for (const name of ["Cookie", "Authorization", "DPoP"]) forwarded.headers.delete(name);
  const response = await env.MACHINE_DO.getByName(machine).fetch(forwarded);
  if (response.webSocket) return response;
  const headers = new Headers({ "X-Content-Type-Options": "nosniff" });
  for (const name of PAGE_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  const location = response.headers.get("location");
  if (location?.startsWith(`${SIDE_PANEL_PAGE_ROUTE_PREFIX}/`)) headers.set("location", location);
  headers.append("Content-Security-Policy", "sandbox allow-scripts allow-forms");
  return new Response(response.body, { status: response.status, headers });
}

export async function machineTransport(request: Request, env: AppEnv, url: URL) {
  const base = url.hostname.endsWith(".localhost")
    ? "localhost"
    : parseRequestOrgHost(url, env).baseDomain;
  const id = /^m-(cloud-[a-f0-9]{42}|[a-f0-9]{48})\./.exec(url.hostname)?.[1];
  if (id && url.hostname === `m-${id}.${base}`) {
    if (url.pathname.startsWith(`${SIDE_PANEL_PAGE_ROUTE_PREFIX}/`)) {
      return sidePanelPage(request, env, id);
    }
    if (!["GET", "HEAD", "POST", "OPTIONS"].includes(request.method)) return denied();
    if (
      url.pathname !== "/.well-known/t3/environment" &&
      url.pathname !== "/oauth/token" &&
      url.pathname !== "/ws" &&
      !url.pathname.startsWith("/api/")
    )
      return missing();
    // Asset downloads and attachment uploads authenticate via HMAC-signed URL tokens because
    // browser media elements and upload XHRs cannot attach DPoP headers.
    const isSignedAsset =
      (request.method === "GET" || request.method === "HEAD") &&
      url.pathname.startsWith("/api/assets/");
    const isSignedAttachmentUpload =
      request.method === "POST" && url.pathname.startsWith("/api/attachments/upload/");
    const isSignedUrlRoute = isSignedAsset || isSignedAttachmentUpload;
    const headers = new Headers({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "authorization, content-type, content-encoding, dpop, if-none-match, if-modified-since, if-range, range, x-t3-orchestration-protocol, traceparent, b3",
      "Access-Control-Expose-Headers": "etag, content-length, content-range, accept-ranges",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (
      url.pathname === "/ws" &&
      (!url.searchParams.has("wsTicket") || !url.searchParams.has("dpop"))
    )
      return denied();
    if (
      !isSignedUrlRoute &&
      (url.pathname.startsWith("/api/") || url.pathname === "/oauth/token") &&
      !request.headers.has("DPoP")
    )
      return denied();
    if (!isSignedAsset && request.headers.get("Sec-Fetch-Mode") === "navigate") return denied();
    if (
      !isSignedUrlRoute &&
      url.pathname.startsWith("/api/") &&
      !request.headers.get("Authorization")?.startsWith("DPoP ")
    )
      return denied();
    const forwarded = new Request(request);
    forwarded.headers.delete("Cookie");
    const response = isCloudMachineId(id)
      ? await env.CLOUD_MACHINE_DO.getByName(id).fetch(forwarded)
      : await env.MACHINE_DO.getByName(id).fetch(forwarded);
    if (response.webSocket) return response;
    for (const key of [
      "content-type",
      "content-length",
      "content-disposition",
      "etag",
      "last-modified",
      "cache-control",
      "accept-ranges",
      "content-range",
      "referrer-policy",
      "vary",
      "www-authenticate",
    ]) {
      const value = response.headers.get(key);
      if (value) headers.set(key, value);
    }
    if (isSignedAsset) {
      const upstreamCsp = response.headers.get("content-security-policy");
      if (upstreamCsp && /\bsandbox\b/i.test(upstreamCsp)) {
        headers.set("Content-Security-Policy", upstreamCsp);
      }
    }
    return new Response(request.method === "HEAD" ? null : response.body, {
      status: response.status,
      headers,
    });
  }
  if (
    (url.pathname === "/_d7/browser-auth" || url.pathname === "/_d7/browser-auth/verify") &&
    url.hostname === base
  ) {
    if (request.method !== "POST") return denied();
    const key = request.headers.get("Authorization")?.match(/^Bearer ([\w-]{43})$/)?.[1];
    const environmentId = url.searchParams.get("id")?.trim();
    if (!key || !environmentId) return denied();
    const id = await machineId(key);
    const machine = env.MACHINE_DO.getByName(id);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return denied();

    if (url.pathname === "/_d7/browser-auth") {
      const callbackUrl = body.callbackUrl;
      const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
      if (
        !isAllowedLocalBrowserCallbackUrl(callbackUrl) ||
        nonce.length < 16 ||
        nonce.length > 128
      ) {
        return denied();
      }
      const label = (url.searchParams.get("label") || environmentId).slice(0, 120);
      const isLinked = await machine.linked(environmentId);
      const token = await encryptJson(env.SESSION_SECRET, "d7-local-browser", {
        id,
        environmentId,
        label,
        callbackUrl,
        nonce,
        mode: isLinked ? "existing" : "enroll",
        expires: DateTime.nowUnsafe().epochMilliseconds + 300_000,
      } satisfies LocalBrowserGrant);
      return json({
        authorizeUrl: `${url.origin}/api/auth/local-browser?token=${encodeURIComponent(token)}`,
      });
    }

    const receiptRaw = typeof body.receipt === "string" ? body.receipt.trim() : "";
    const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
    if (!receiptRaw || !nonce) return denied();
    const receipt = await decryptJson<LocalBrowserReceipt>(
      env.SESSION_SECRET,
      "d7-local-receipt",
      receiptRaw,
    );
    if (
      !receipt ||
      receipt.expires <= DateTime.nowUnsafe().epochMilliseconds ||
      receipt.id !== id ||
      receipt.environmentId !== environmentId ||
      receipt.nonce !== nonce
    ) {
      return denied();
    }
    const owner = await machine.linkedOwner(environmentId);
    if (!owner || owner !== receipt.owner) return denied();
    let profile: Awaited<ReturnType<ReturnType<typeof userProfileStub>["getProfile"]>> = null;
    try {
      profile = await userProfileStub(env, owner).getProfile();
    } catch {
      profile = null;
    }
    return json({
      ok: true,
      account: {
        userId: owner,
        ...(profile?.login ? { login: profile.login } : {}),
        ...(profile?.displayName ? { displayName: profile.displayName } : {}),
        ...(profile?.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
        ...(profile?.profileUrl ? { profileUrl: profile.profileUrl } : {}),
      },
    });
  }
  if (
    (url.pathname === DOCKYARD_PEERS_PATH || url.pathname.startsWith(`${DOCKYARD_PEERS_PATH}/`)) &&
    url.hostname === base
  ) {
    const callerMachineId = await requestingMachineId(request);
    const callerEnvironmentId = request.headers.get("X-D7-Environment-Id")?.trim();
    if (!callerMachineId || !callerEnvironmentId) return denied();
    const callerStub = env.MACHINE_DO.getByName(callerMachineId);
    const owner = await callerStub.linkedOwner(callerEnvironmentId);
    if (!owner) return denied();

    const rows = await userProfileStub(env, owner).machineList();
    if (url.pathname === DOCKYARD_PEERS_PATH) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const described = await Promise.all(
        rows
          .filter((row) => !isCloudMachineId(row.id))
          .map(async (row) => {
            const desc = await env.MACHINE_DO.getByName(row.id).describe(owner);
            return desc && desc.environmentId ? { row, desc } : null;
          }),
      );
      const byEnvironmentId = new Map<
        string,
        {
          readonly environmentId: string;
          readonly label: string;
          readonly online: boolean;
          readonly access: string;
          readonly linkedAt: string;
          readonly lastSeenAt: string | null;
        }
      >();
      for (const item of described) {
        if (!item) continue;
        const envId = item.desc.environmentId!;
        if (envId === callerEnvironmentId) continue;
        const candidate = {
          environmentId: envId,
          label: item.desc.label ?? envId,
          online: item.desc.online,
          access: item.desc.peerAccess ?? DEFAULT_CLOUD_PEER_ACCESS,
          linkedAt: item.row.linked_at,
          lastSeenAt: item.desc.lastSeenAt ?? null,
        };
        const existing = byEnvironmentId.get(envId);
        if (!existing || (!existing.online && candidate.online)) {
          byEnvironmentId.set(envId, candidate);
        }
      }
      const peers = [...byEnvironmentId.values()].toSorted(
        (left, right) =>
          left.label.localeCompare(right.label) ||
          left.environmentId.localeCompare(right.environmentId),
      );
      return json({ peers });
    }

    const match = /^\/_d7\/peers\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!match) return missing();
    const targetEnvironmentId = safeDecodePathSegment(match[1]!);
    const subpath = match[2]!;
    if (!targetEnvironmentId) return missing();
    if (targetEnvironmentId === callerEnvironmentId) {
      return Response.json({ error: "cannot_call_self" }, { status: 400 });
    }

    const [callerDesc, targetCandidates] = await Promise.all([
      callerStub.describe(owner),
      Promise.all(
        rows
          .filter((row) => !isCloudMachineId(row.id))
          .map(async (row) => {
            const desc = await env.MACHINE_DO.getByName(row.id).describe(owner);
            return desc && desc.environmentId === targetEnvironmentId
              ? { id: row.id, online: desc.online }
              : null;
          }),
      ),
    ]);
    const matchingTargets = targetCandidates.filter(
      (candidate): candidate is { readonly id: string; readonly online: boolean } =>
        candidate !== null,
    );
    const target = matchingTargets.find((candidate) => candidate.online) ?? matchingTargets[0];
    if (!target) {
      return Response.json({ error: "peer_not_found" }, { status: 404 });
    }
    if (!target.online) {
      return Response.json({ error: "peer_offline" }, { status: 503 });
    }

    const callerLabel = callerDesc?.label ?? callerEnvironmentId;
    const forwardedHeaders = new Headers(request.headers);
    forwardedHeaders.delete("Authorization");
    forwardedHeaders.delete("Cookie");
    forwardedHeaders.delete("Origin");
    forwardedHeaders.set("X-D7-Owner-User-Id", owner);
    forwardedHeaders.set("X-D7-Peer-Environment-Id", callerEnvironmentId);
    forwardedHeaders.set("X-D7-Peer-Label", encodeURIComponent(callerLabel));
    const forwardedInit: RequestInit & { duplex?: "half" } = {
      method: request.method,
      headers: forwardedHeaders,
      ...(request.method !== "GET" && request.method !== "HEAD" && request.body !== null
        ? { body: request.body, duplex: "half" as const }
        : {}),
    };
    const forwarded = new Request(`https://peer.internal${subpath}${url.search}`, forwardedInit);
    return env.MACHINE_DO.getByName(target.id).fetch(forwarded);
  }
  if (
    (url.pathname === DOCKYARD_THREADS_PATH || url.pathname === DOCKYARD_CALL_PATH) &&
    url.hostname === base
  ) {
    const key = request.headers.get("Authorization")?.match(/^Bearer ([\w-]{43})$/)?.[1];
    const environmentId = url.searchParams.get("id");
    if (!key || !environmentId) return denied();
    const id = await machineId(key);
    const machine = env.MACHINE_DO.getByName(id);
    if (url.pathname === DOCKYARD_THREADS_PATH) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return denied();
      return machine.fetch("https://threads.internal/" + url.search, {
        headers: { Upgrade: "websocket", "X-D7-Machine-Id": id },
      });
    }
    if (request.method !== "POST") return denied();
    const call = Option.getOrNull(decodeCloudCall(await request.text()));
    if (call === null) return new Response(null, { status: 400 });
    const result = await machine.callFromThread(id, environmentId, call);
    return result === null ? denied() : json(result);
  }
  if (url.pathname === "/_d7/host" && url.hostname === base) {
    const key = request.headers.get("Authorization")?.match(/^Bearer ([\w-]{43})$/)?.[1];
    const environmentId = url.searchParams.get("id");
    if (!key || !environmentId) return denied();
    const id = await machineId(key);
    const machine = env.MACHINE_DO.getByName(id);
    if (request.method === "POST") {
      const label = (url.searchParams.get("label") || environmentId).slice(0, 120);
      const challenge = (await machine.linked(environmentId)) ? randomToken() : undefined;
      const token = await encryptJson(env.SESSION_SECRET, "d7-device", {
        challenge,
        id,
        environmentId,
        label,
        expires: DateTime.nowUnsafe().epochMilliseconds + 600000,
      });
      return json({ token, challenge, code: (challenge ?? id).slice(0, 8) });
    }
    if (request.method === "DELETE") {
      await machine.disconnect(id);
      return json({ ok: true });
    }
    if (url.searchParams.has("check")) {
      const owner = await machine.linkedOwner(
        environmentId,
        request.headers.get("X-D7-Challenge") ?? undefined,
      );
      if (!owner) return json({ linked: false });
      let profile: Awaited<ReturnType<ReturnType<typeof userProfileStub>["getProfile"]>> = null;
      try {
        profile = await userProfileStub(env, owner).getProfile();
      } catch {
        profile = null;
      }
      return json({
        linked: true,
        account: {
          userId: owner,
          ...(profile?.login ? { login: profile.login } : {}),
          ...(profile?.displayName ? { displayName: profile.displayName } : {}),
          ...(profile?.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
          ...(profile?.profileUrl ? { profileUrl: profile.profileUrl } : {}),
        },
      });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return machine.fetch("https://host.internal/" + url.search, {
        headers: { Upgrade: "websocket", "X-D7-Machine-Id": id },
      });
    }
    if (request.method === "GET") return json(await machine.revisions(environmentId));
    if (request.method !== "PUT") return denied();
    const name = url.searchParams.get("name");
    if (!name || (name !== "shell" && !name.startsWith("thread:"))) return denied();
    const revision = url.searchParams.get("revision") ?? "";
    if (name.startsWith("thread:") && env.THREAD_DO) {
      const threadId = name.slice("thread:".length);
      const auth = await machine.authorizeThreadUpload(id, environmentId, threadId);
      if (!auth) return denied();
      const body = await readBoundedHistoryBody(request, THREAD_DO_SNAPSHOT_MAX_BYTES);
      const snapshotFacts = auth.needsOverviewFacts ? readUploadedThreadFacts(body) : undefined;
      const sharded = threadStub(env, id, threadId);
      const [, recorded] = await Promise.all([
        sharded
          ? sharded.putSnapshot({
              owner: auth.owner,
              machineId: id,
              environmentId,
              threadId,
              revision,
              body,
            })
          : Promise.resolve(null),
        machine.recordThreadUpload(id, environmentId, name, revision, snapshotFacts),
      ]);
      return recorded ? json({ ok: true }) : denied();
    }
    const body = name.startsWith("thread:")
      ? await readBoundedHistoryBody(request, MACHINE_HISTORY_MAX_THREAD_BYTES)
      : await request.arrayBuffer();
    const shell =
      name === "shell"
        ? (JSON.parse(new TextDecoder().decode(body)) as {
            threads: { id: string }[];
            archivedThreads: { id: string }[];
          })
        : null;
    const keep = shell
      ? [...shell.threads, ...shell.archivedThreads].map((thread) => "thread:" + thread.id)
      : undefined;
    const saved = await machine.save(environmentId, name, revision, body, keep);
    return saved ? json({ ok: true }) : denied();
  }
  if (url.pathname === "/api/dockyard/desktop-relay-session" && request.method === "POST") {
    const id = await requestingMachineId(request);
    const environmentId = request.headers.get("X-D7-Environment-Id")?.trim();
    if (!id || !environmentId) return denied();
    const owner = await env.MACHINE_DO.getByName(id).linkedOwner(environmentId);
    if (!owner) return denied();
    await ensureDefaultCloudMachine(env, owner);
    const token = await encryptJson(env.SESSION_SECRET, "d7-relay", {
      owner,
      origin: url.origin,
      expires: DateTime.nowUnsafe().epochMilliseconds + 120_000,
    });
    return json({
      relayUrl: url.origin,
      accountId: owner,
      token,
    });
  }
  if (
    url.pathname === "/v1/environments" ||
    url.pathname === "/v1/client/dpop-token" ||
    url.pathname.startsWith("/v1/environments/")
  )
    return relay(request, env, url);
  return null;
}
