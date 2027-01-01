import { cloudMemoriesStorage } from "@t3tools/client-runtime/cloud-memories-cache";
import { cloudProjectsStorage } from "@t3tools/client-runtime/cloud-projects-cache";
import { DOCKYARD_ORIGIN } from "@t3tools/client-runtime/dockyard-references";
import {
  evictStaleDockyardQueryCaches,
  purgeAllDockyardQueryCaches,
  workstreamStorage,
} from "@t3tools/client-runtime/workstream-cache";
import { connectionDatabaseName, dockyardRelay } from "../cloud/publicConfig";
import type { BlockingRpcOperationKind } from "@t3tools/client-runtime/rpc";
import {
  type OpenAiLiveSession,
  type OrbCallInput,
  RealtimeVoiceError,
} from "@t3tools/contracts/realtimeVoice";
import type { FlamingoIdentity } from "@t3tools/shared/flamingoEmbed";
import { ORB_CALL_PATH } from "@t3tools/shared/orbOpenAi";
import { getMessages, msg } from "gt-react";
import { trackBlockingOperation } from "~/rpc/blockingOperationState";
import { fetchDockyard } from "./dockyardTransport";

export type DockyardForgeKind = "github" | "gitlab" | "gitea";

export interface DockyardForgeInfo {
  readonly kind: DockyardForgeKind;
  readonly displayName: string;
  readonly host: string;
  readonly orgUrl: string;
  readonly membersUrl: string;
  readonly teamsUrl: string;
}

export interface DockyardOrgSummary {
  readonly orgId: string;
  readonly slug: string;
  readonly login: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly htmlUrl: string;
  readonly isPersonal: boolean;
  readonly role: string;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly isAdmin: boolean;
}

export interface DockyardOrgMember {
  readonly userId: string;
  readonly login: string;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly profileUrl: string;
  readonly role: string;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly status: "active" | "inactive" | "removed";
  readonly teamIds: ReadonlyArray<string>;
  readonly teamSlugs: ReadonlyArray<string>;
}

export interface DockyardTeam {
  readonly teamId: string;
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly privacy: "closed" | "secret" | "visible";
  readonly permission: string | null;
  readonly htmlUrl: string;
  readonly memberCount: number;
  readonly repoCount: number;
  readonly isMember: boolean;
  readonly memberUserIds: ReadonlyArray<string>;
  readonly memberLogins: ReadonlyArray<string>;
}

export interface DockyardContext {
  readonly forge: DockyardForgeInfo;
  readonly user: {
    readonly userId: string;
    readonly login: string;
    readonly username: string;
    readonly githubLogin: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
    readonly profileUrl: string;
    readonly githubConnected: boolean;
    readonly myTeamIds: ReadonlyArray<string>;
    readonly myTeamSlugs: ReadonlyArray<string>;
  };
  readonly activeOrg: DockyardOrgSummary;
  readonly orgs: ReadonlyArray<DockyardOrgSummary>;
  readonly members: ReadonlyArray<DockyardOrgMember>;
  readonly teams: ReadonlyArray<DockyardTeam>;
}

export interface DockyardGitHubRepo {
  readonly fullName: string;
  readonly name: string;
  readonly owner: string;
  readonly isPrivate: boolean;
  readonly defaultBranch: string;
  readonly description: string | null;
}

export interface DockyardTeamDetail {
  readonly team: DockyardTeam;
  readonly members: ReadonlyArray<DockyardOrgMember>;
  readonly repos: ReadonlyArray<DockyardGitHubRepo>;
}

export interface DockyardProfileUpdateResult {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
}

export type DockyardApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly error: string;
      readonly status?: number;
      readonly code?: string;
    };

export { DOCKYARD_ORIGIN };

let cachedContext: DockyardContext | null = null;
let contextError: string | null = null;
let signedOut = false;
let loadInFlight = false;
let nonDockyardHost = false;
let retryCount = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

async function fetchJson<T>(
  input: string,
  init?: RequestInit,
  blockingKind?: BlockingRpcOperationKind,
): Promise<DockyardApiResult<T>> {
  const finishBlocking = blockingKind
    ? trackBlockingOperation({
        kind: blockingKind,
        environmentLabel: cachedContext?.activeOrg.name ?? "",
      })
    : null;
  try {
    const headers = new Headers(init?.headers);
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetchDockyard(input, { ...init, headers });
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return { ok: false, error: `HTTP ${res.status}`, status: res.status };
    }
    const body = (await res.json()) as T & { error?: string; code?: string; reason?: string };
    if (!res.ok) {
      return {
        ok: false,
        error: body.error ?? `HTTP ${res.status}`,
        status: res.status,
        ...((body.code ?? body.reason) ? { code: body.code ?? body.reason } : {}),
      };
    }
    return { ok: true, data: body };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : (await getMessages())(msg("Network request failed")),
    };
  } finally {
    finishBlocking?.();
  }
}

async function refreshDockyardContext(): Promise<DockyardContext | null> {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  loadInFlight = true;
  try {
    const result = await fetchJson<DockyardContext>("/api/dockyard/context");
    signedOut = !result.ok && result.status === 401;
    if (result.ok) {
      cachedContext = result.data;
      contextError = null;
      nonDockyardHost = false;
      retryCount = 0;
      const activeUserId = result.data.user.userId;
      const allowedOrgIds = new Set<string>([
        result.data.activeOrg.orgId,
        ...result.data.orgs.map((org) => org.orgId),
      ]);
      void evictStaleDockyardQueryCaches({
        activeUserId,
        allowedOrgIds,
        storages: [
          workstreamStorage(activeUserId),
          cloudProjectsStorage(activeUserId),
          cloudMemoriesStorage(activeUserId),
        ],
      });
      notifyListeners();
      return cachedContext;
    }
    // Unauthenticated or revoked hosts return 401/403; purge all cached org query databases.
    if (result.status === 401 || result.status === 403) {
      void clearWorkstreamStorage();
      cachedContext = null;
      contextError = result.status === 403 ? result.error : null;
      retryCount = 0;
      notifyListeners();
      return null;
    }
    // Non-Dockyard deployments return 404 or SPA HTML (200 text/html); stop retrying there.
    if (result.status === 404 || result.status === 200) {
      nonDockyardHost = true;
      contextError = null;
      void clearWorkstreamStorage();
      cachedContext = null;
      notifyListeners();
      return null;
    }
    contextError = result.error;
    notifyListeners();
    if (listeners.size > 0 && retryCount < 6) {
      const delayMs = Math.min(30_000, 1_500 * 2 ** retryCount);
      retryCount += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (listeners.size > 0 && !loadInFlight) {
          void refreshDockyardContext();
        }
      }, delayMs);
    }
    return cachedContext;
  } finally {
    loadInFlight = false;
  }
}

export function subscribeDockyardContext(listener: () => void): () => void {
  listeners.add(listener);
  if (!cachedContext && !loadInFlight && !nonDockyardHost) {
    void refreshDockyardContext();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
}

export function getDockyardContextSnapshot(): DockyardContext | null {
  return cachedContext;
}

/** Dockyard 7 is there, but this server has no account on it. False until that is known. */
export function getDockyardSignedOutSnapshot(): boolean {
  return signedOut;
}

export function getDockyardContextError(): string | null {
  return contextError;
}

export function switchDockyardOrg(orgId: string): Promise<
  DockyardApiResult<{
    readonly org: DockyardOrgSummary;
    readonly redirectUrl?: string | null;
  }>
> {
  return fetchJson(
    "/api/dockyard/orgs/switch",
    {
      method: "POST",
      body: JSON.stringify({ orgId }),
    },
    "org.switch",
  );
}

export function syncDockyardOrg(): Promise<
  DockyardApiResult<{
    readonly synced?: boolean;
    readonly orgs?: ReadonlyArray<DockyardOrgSummary>;
    readonly teams?: ReadonlyArray<DockyardTeam>;
    readonly members?: ReadonlyArray<DockyardOrgMember>;
  }>
> {
  return fetchJson("/api/dockyard/orgs/sync", { method: "POST" });
}

/** Has Dockyard 7 vouch for the viewer to the Flamingo that serves `pageUrl`. */
export async function identifyToFlamingo(
  pageUrl: string,
  organization: string,
): Promise<FlamingoIdentity> {
  const result = await fetchJson<{ readonly assertion?: string }>("/api/dockyard/flamingo/panel", {
    method: "POST",
    body: JSON.stringify({ flamingo: pageUrl, organization }),
  });
  if (result.ok) {
    const { assertion } = result.data;
    return assertion ? { ok: true, assertion } : { ok: false, reason: "unavailable" };
  }
  if (result.code === "not-member") return { ok: false, reason: "not-member" };
  // A guest's session on this server says nothing about who they are in Dockyard 7.
  const signedOut = result.status === 401 || result.status === 403;
  return { ok: false, reason: signedOut ? "signed-out" : "unavailable" };
}

/** Starts an orb call that needs no machine, on Dockyard 7's own OpenAI key. */
export async function startDockyardOrbCall(input: OrbCallInput): Promise<OpenAiLiveSession> {
  const result = await fetchJson<OpenAiLiveSession>(ORB_CALL_PATH, {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (result.ok) return result.data;
  const { code } = result;
  // The person here cannot fix Dockyard 7's key, so every other refusal reads as an outage.
  throw new RealtimeVoiceError({
    provider: "openai",
    reason:
      code === "rate-limit" || code === "model-unavailable" || code === "invalid-sdp"
        ? code
        : "unavailable",
  });
}

export function listDockyardTeams(): Promise<
  DockyardApiResult<{ readonly teams: ReadonlyArray<DockyardTeam> }>
> {
  return fetchJson("/api/dockyard/teams");
}

export function getDockyardTeamDetail(
  teamSlug: string,
): Promise<DockyardApiResult<DockyardTeamDetail>> {
  return fetchJson(`/api/dockyard/teams/${encodeURIComponent(teamSlug)}`);
}

export async function updateDockyardProfile(
  displayName: string,
): Promise<DockyardApiResult<DockyardProfileUpdateResult>> {
  const result = await fetchJson<DockyardProfileUpdateResult>("/api/dockyard/profile", {
    method: "PATCH",
    body: JSON.stringify({ displayName }),
  });
  if (result.ok && cachedContext && cachedContext.user.userId === result.data.userId) {
    cachedContext = {
      ...cachedContext,
      user: {
        ...cachedContext.user,
        displayName: result.data.displayName,
        avatarUrl: result.data.avatarUrl,
      },
      members: cachedContext.members.map((member) =>
        member.userId === result.data.userId
          ? {
              ...member,
              displayName: result.data.displayName,
              avatarUrl: result.data.avatarUrl,
            }
          : member,
      ),
    };
    notifyListeners();
  }
  return result;
}

function clearWorkstreamStorage() {
  const userId = cachedContext?.user.userId;
  return Promise.all([
    ...(userId
      ? [
          workstreamStorage(userId)
            ?.clear()
            .catch(() => {}),
          cloudProjectsStorage(userId)
            ?.clear()
            .catch(() => {}),
          cloudMemoriesStorage(userId)
            ?.clear()
            .catch(() => {}),
        ]
      : []),
    purgeAllDockyardQueryCaches(userId ? [userId] : []).catch(() => {}),
  ]);
}

export function clearDockyardContext(): void {
  void resetDockyardSession();
}

function resetDockyardSession() {
  const cleared = clearWorkstreamStorage();
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  cachedContext = null;
  signedOut = true;
  contextError = null;
  nonDockyardHost = false;
  retryCount = 0;
  notifyListeners();
  return cleared;
}

export async function refreshDockyardContextNow(): Promise<DockyardContext | null> {
  nonDockyardHost = false;
  return refreshDockyardContext();
}

async function clearDockyardBrowserCache(): Promise<void> {
  try {
    localStorage.removeItem("t3code:composer-drafts:v1");
    localStorage.removeItem("t3code:last-used-project:v1");
  } catch {
    // ignore storage errors
  }
  if (typeof indexedDB !== "undefined") {
    await new Promise<void>((resolve) => {
      try {
        const req = indexedDB.deleteDatabase(connectionDatabaseName());
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
        setTimeout(resolve, 250);
      } catch {
        resolve();
      }
    });
  }
}

export async function reloadDockyardWorkspace(redirectUrl?: string): Promise<void> {
  await clearDockyardBrowserCache();
  if (redirectUrl) {
    try {
      const target = new URL(redirectUrl, window.location.origin);
      window.location.assign(target.toString());
      return;
    } catch {
      // fall through to root reload
    }
  }
  window.location.assign("/");
}

export async function logoutDockyardSession(): Promise<void> {
  if (dockyardRelay()) {
    const { stopDockyardRelay } = await import("../cloud/dockyardRelay");
    await stopDockyardRelay().catch((error: unknown) =>
      console.error("Relay cleanup failed", error),
    );
  }
  await Promise.all([resetDockyardSession(), clearDockyardBrowserCache()]);
  // Top-level navigation clears the server session cookie and returns to Dockyard's sign-in page.
  window.location.assign("/api/auth/logout");
}
