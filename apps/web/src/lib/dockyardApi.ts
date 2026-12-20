import { connectionDatabaseName, dockyardRelay, isDockyardCloud } from "../cloud/publicConfig";
import type { BlockingRpcOperationKind } from "@t3tools/client-runtime/rpc";
import { getMessages, msg } from "gt-react";
import { trackBlockingOperation } from "~/rpc/blockingOperationState";

export function isDockyardCloudMode(): boolean {
  return isDockyardCloud();
}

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

export interface DockyardProject {
  readonly id: string;
  readonly orgId: string;
  readonly title: string;
  readonly repoFullName: string | null;
  readonly defaultBranch: string;
  readonly workspaceRoot: string;
  readonly scriptsJson: string;
  readonly baseSnapshotId: string | null;
  readonly baseSnapshotAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
}

export interface DockyardGitCredential {
  readonly name: string;
  readonly host: string;
  readonly repos: ReadonlyArray<string>;
  readonly username: string;
  readonly refreshable: boolean;
  readonly expiresAt: number;
  readonly updatedAt: number;
}

export interface DockyardOrgSandboxConfig {
  readonly backend: string;
  readonly source: "org" | "system-allowlist" | "default";
  readonly hotbedUrl: string | null;
  readonly hasHotbedToken: boolean;
  readonly hotbedProject: string | null;
  readonly hotbedArch: string | null;
  readonly syncHotbedProjects: boolean;
  readonly updatedAt: number | null;
}

export type DockyardAuthDriver = "claudeAgent" | "codex" | "antigravity";

export interface DockyardProviderStatus {
  readonly instanceId: string;
  readonly driver: DockyardAuthDriver | "opencode";
  readonly connected: boolean;
  readonly accountLabel: string | null;
  readonly authType: string | null;
  readonly updatedAt: number;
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
  readonly projects: ReadonlyArray<DockyardProject>;
  readonly gitCredentials: ReadonlyArray<DockyardGitCredential>;
  readonly providers: ReadonlyArray<DockyardProviderStatus>;
  readonly sandbox?: DockyardOrgSandboxConfig;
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
  | { readonly ok: false; readonly error: string; readonly status?: number };

export function hasDockyardOrgPermission(
  org: Pick<DockyardOrgSummary, "role" | "roles" | "permissions" | "isAdmin">,
  permission: string,
): boolean {
  if (
    org.isAdmin ||
    org.role === "admin" ||
    org.role === "owner" ||
    org.roles?.includes("admin") ||
    org.roles?.includes("owner")
  ) {
    return true;
  }
  if (org.permissions?.includes("org:manage")) return true;
  return Boolean(org.permissions?.includes(permission));
}

let cachedContext: DockyardContext | null = null;
let contextError: string | null = null;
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
    const res = await fetch(input, {
      credentials: "same-origin",
      ...init,
      headers,
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return { ok: false, error: `HTTP ${res.status}`, status: res.status };
    }
    const body = (await res.json()) as T & { error?: string };
    if (!res.ok) {
      return { ok: false, error: body.error ?? `HTTP ${res.status}`, status: res.status };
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
    if (result.ok) {
      cachedContext = result.data;
      contextError = null;
      nonDockyardHost = false;
      retryCount = 0;
      notifyListeners();
      return cachedContext;
    }
    // Non-Dockyard deployments return 404 or SPA HTML (200 text/html); stop retrying there.
    if (result.status === 404 || result.status === 200) {
      nonDockyardHost = true;
      contextError = null;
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

export function getDockyardContextError(): string | null {
  return contextError;
}

export function switchDockyardOrg(
  orgId: string,
): Promise<DockyardApiResult<{ readonly org: DockyardOrgSummary; readonly redirectUrl?: string }>> {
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

export function listDockyardGitHubRepos(teamSlug?: string): Promise<
  DockyardApiResult<{
    readonly repos: ReadonlyArray<DockyardGitHubRepo>;
    readonly connected: boolean;
  }>
> {
  const qs = teamSlug ? `?team=${encodeURIComponent(teamSlug)}` : "";
  return fetchJson(`/api/dockyard/github/repos${qs}`);
}

export function addDockyardProject(input: {
  readonly repoFullName: string;
  readonly defaultBranch?: string;
}): Promise<
  DockyardApiResult<{ readonly project: { readonly id: string; readonly title: string } }>
> {
  return fetchJson(
    "/api/dockyard/projects",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    "project.create",
  );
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

export function startDockyardProviderOAuth(
  driver: DockyardAuthDriver,
): Promise<DockyardApiResult<{ readonly stateId: string; readonly authorizeUrl: string }>> {
  return fetchJson(
    `/api/dockyard/providers/${driver}/oauth/start`,
    { method: "POST" },
    "provider.auth",
  );
}

export function completeDockyardProviderOAuth(
  driver: DockyardAuthDriver,
  input: { readonly stateId: string; readonly code: string },
): Promise<DockyardApiResult<{ readonly provider: DockyardProviderStatus }>> {
  return fetchJson(
    `/api/dockyard/providers/${driver}/oauth/complete`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    "provider.auth",
  );
}

export function startDockyardCodexDeviceLogin(): Promise<
  DockyardApiResult<{
    readonly stateId: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly intervalSeconds: number;
  }>
> {
  return fetchJson(
    "/api/dockyard/providers/codex/device/start",
    { method: "POST" },
    "provider.auth",
  );
}

export function pollDockyardCodexDeviceLogin(
  stateId: string,
): Promise<
  DockyardApiResult<
    | { readonly status: "pending" }
    | { readonly status: "expired" }
    | { readonly status: "connected"; readonly provider: DockyardProviderStatus }
  >
> {
  return fetchJson("/api/dockyard/providers/codex/device/poll", {
    method: "POST",
    body: JSON.stringify({ stateId }),
  });
}

export function saveDockyardProviderToken(
  driver: DockyardAuthDriver,
  input: { readonly token: string; readonly authType?: "oauth" | "api-key" },
): Promise<DockyardApiResult<{ readonly provider: DockyardProviderStatus }>> {
  return fetchJson(
    `/api/dockyard/providers/${driver}/token`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    "provider.auth",
  );
}

export function disconnectDockyardProvider(
  driver: DockyardAuthDriver,
): Promise<DockyardApiResult<{ readonly removed: boolean }>> {
  return fetchJson(`/api/dockyard/providers/${driver}`, { method: "DELETE" }, "provider.auth");
}

export async function refreshDockyardContextNow(): Promise<DockyardContext | null> {
  return refreshDockyardContext();
}

export function forkDockyardThread(
  threadId: string,
  options?: { readonly preserveWorkstream?: boolean },
): Promise<DockyardApiResult<{ readonly threadId: string }>> {
  return fetchJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/fork`, {
    method: "POST",
    ...(options?.preserveWorkstream !== undefined
      ? { body: JSON.stringify({ preserveWorkstream: options.preserveWorkstream }) }
      : {}),
  });
}

export function prewarmDockyardDraftThread(input: {
  readonly threadId: string;
  readonly projectId: string;
}): Promise<
  DockyardApiResult<{ readonly sandboxId: string; readonly alreadyRegistered: boolean }>
> {
  return fetchJson("/api/dockyard/threads/prewarm", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export interface DockyardPairingToken {
  readonly id: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

export function createDockyardPairingToken(
  label?: string,
): Promise<DockyardApiResult<DockyardPairingToken>> {
  return fetchJson(
    "/api/auth/pairing-token",
    {
      method: "POST",
      body: JSON.stringify(label ? { label } : {}),
    },
    "environment.link",
  );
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
  await clearDockyardBrowserCache();
  // Top-level navigation clears the server session cookie and returns to Dockyard's sign-in page.
  window.location.assign("/api/auth/logout");
}
