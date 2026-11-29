import type { BlockingRpcOperationKind } from "@t3tools/client-runtime/rpc";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { trackBlockingOperation } from "~/rpc/blockingOperationState";

export interface DockyardUser {
  readonly userId: string;
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
}

export interface DockyardOrgSummary {
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly isPersonal?: boolean;
  readonly role: "admin" | "member";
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
  readonly user: DockyardUser;
  readonly activeOrg: DockyardOrgSummary;
  readonly orgs: ReadonlyArray<DockyardOrgSummary>;
  readonly providers?: ReadonlyArray<DockyardProviderStatus>;
}

export interface DockyardGitHubRepo {
  readonly fullName: string;
  readonly name: string;
  readonly owner: string;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly description: string | null;
}

export interface DockyardThreadSharing {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly visibility: "private" | "org" | "members";
  readonly granteeUserIds: ReadonlyArray<string>;
}

export type DockyardApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly status?: number };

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
      error: err instanceof Error ? err.message : m(msg("Network request failed")),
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

export function createDockyardOrg(
  name: string,
): Promise<DockyardApiResult<{ readonly org: DockyardOrgSummary; readonly redirectUrl?: string }>> {
  return fetchJson(
    "/api/dockyard/orgs",
    {
      method: "POST",
      body: JSON.stringify({ name }),
    },
    "org.create",
  );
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

export function createDockyardOrgInvite(
  role: "admin" | "member" = "member",
): Promise<DockyardApiResult<{ readonly code: string; readonly expiresAt: number }>> {
  return fetchJson(
    "/api/dockyard/orgs/invites",
    {
      method: "POST",
      body: JSON.stringify({ role }),
    },
    "share.create",
  );
}

export function joinDockyardOrg(code: string): Promise<
  DockyardApiResult<{
    readonly org: DockyardOrgSummary;
    readonly role: string;
    readonly redirectUrl?: string;
  }>
> {
  return fetchJson(
    "/api/dockyard/orgs/join",
    {
      method: "POST",
      body: JSON.stringify({ code }),
    },
    "org.join",
  );
}

export function listDockyardGitHubRepos(): Promise<
  DockyardApiResult<{
    readonly repos: ReadonlyArray<DockyardGitHubRepo>;
    readonly connected: boolean;
  }>
> {
  return fetchJson("/api/dockyard/github/repos");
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

export function getDockyardThreadSharing(
  threadId: string,
): Promise<DockyardApiResult<DockyardThreadSharing>> {
  return fetchJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/sharing`);
}

export function updateDockyardThreadSharing(
  threadId: string,
  visibility: "private" | "org",
): Promise<DockyardApiResult<DockyardThreadSharing>> {
  return fetchJson(
    `/api/dockyard/threads/${encodeURIComponent(threadId)}/sharing`,
    {
      method: "PUT",
      body: JSON.stringify({ visibility }),
    },
    "share.create",
  );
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
): Promise<DockyardApiResult<{ readonly threadId: string }>> {
  return fetchJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/fork`, {
    method: "POST",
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
        const req = indexedDB.deleteDatabase("t3code:connection-runtime");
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

export async function reloadDockyardWorkspace(redirectOrigin?: string): Promise<void> {
  if (redirectOrigin && redirectOrigin !== window.location.origin) {
    window.location.assign(`${redirectOrigin}/`);
    return;
  }
  await clearDockyardBrowserCache();
  window.location.assign("/");
}

export async function logoutDockyardSession(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(
    () => undefined,
  );
  await clearDockyardBrowserCache();
  window.location.assign("/api/auth/login");
}
