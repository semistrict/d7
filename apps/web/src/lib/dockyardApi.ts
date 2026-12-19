import { connectionDatabaseName, dockyardRelay } from "../cloud/publicConfig";
import type { BlockingRpcOperationKind } from "@t3tools/client-runtime/rpc";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { trackBlockingOperation } from "~/rpc/blockingOperationState";

export interface DockyardUser {
  /** Pairwise Bouncer subject (`usr_...`). Bouncer never exposes raw user emails. */
  readonly userId: string;
  /** Optional connected GitHub handle for repository integration (empty if not linked). */
  readonly githubLogin: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly githubConnected?: boolean;
}

export interface DockyardOrgSummary {
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly isPersonal?: boolean;
  readonly role: string;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly isAdmin: boolean;
  readonly domains?: ReadonlyArray<string>;
  readonly autoJoinDomains?: boolean;
}

export interface DockyardOrgMember {
  readonly object: "organization_membership";
  readonly id: string;
  readonly organization_id: string;
  /** Pairwise anonymous subject (`usr_...`), or null if invited user hasn't signed up yet. */
  readonly user_sub: string | null;
  readonly displayName?: string;
  readonly githubLogin?: string;
  readonly avatarUrl?: string | null;
  readonly status: "active" | "inactive" | "pending";
  readonly role: { readonly slug: string };
  readonly roles: ReadonlyArray<{ readonly slug: string }>;
  readonly permissions: ReadonlyArray<string>;
  readonly custom_attributes: Record<string, string | number | boolean | null>;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface DockyardOrgRole {
  readonly object: "role";
  readonly slug: string;
  readonly name: string;
  readonly description?: string | null;
  readonly type: "environment" | "organization";
  readonly is_default?: boolean;
  readonly permissions: ReadonlyArray<string>;
}

export interface DockyardOrgRolesList {
  readonly default_role: string;
  readonly multiple_roles: boolean;
  readonly roles: ReadonlyArray<DockyardOrgRole>;
}

export interface DockyardOrgInvitation {
  readonly object: "invitation";
  readonly id: string;
  readonly organization_id: string;
  /** Privacy-preserving masked email hint (e.g. `a***@acme.com`). */
  readonly invited_hint: string;
  readonly role_slug: string;
  readonly role_slugs: ReadonlyArray<string>;
  readonly state: "pending" | "accepted" | "revoked" | "expired";
  readonly accept_invitation_url?: string;
  readonly expires_at: number;
  readonly created_at: number;
  readonly accepted_at: number | null;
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
  readonly members?: ReadonlyArray<DockyardOrgMember>;
  readonly roles?: DockyardOrgRolesList;
  readonly invitations?: ReadonlyArray<DockyardOrgInvitation>;
  readonly availablePermissions?: ReadonlyArray<string>;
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

export type DockyardThreadRole = "owner" | "collaborate" | "view" | "none";
export type DockyardThreadOrgRole = "none" | "view" | "collaborate";
export type DockyardThreadGrantRole = "view" | "collaborate";

export interface DockyardThreadGrant {
  readonly userId: string;
  readonly role: DockyardThreadGrantRole;
}

export interface DockyardThreadSharing {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName?: string;
  readonly ownerAvatarUrl?: string | null;
  readonly visibility: "private" | "org" | "members";
  readonly orgRole: DockyardThreadOrgRole;
  readonly myRole: DockyardThreadRole;
  readonly granteeUserIds: ReadonlyArray<string>;
  readonly grants: ReadonlyArray<DockyardThreadGrant>;
}

export interface UpdateDockyardThreadSharingInput {
  readonly orgRole: DockyardThreadOrgRole;
  readonly grants: ReadonlyArray<DockyardThreadGrant>;
  readonly visibility: "private" | "org" | "members";
  readonly granteeUserIds: ReadonlyArray<string>;
}

export interface DockyardSharedThreadEntry {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName: string;
  readonly ownerAvatarUrl: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly orgRole: DockyardThreadOrgRole;
  readonly myRole: "owner" | "collaborate" | "view";
  readonly visibility: "org" | "members";
  readonly liveStatus: string;
  readonly grantCount: number;
  readonly updatedAt: number;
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
  if (org.isAdmin || org.role === "admin" || org.roles?.includes("admin")) return true;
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
  options?: { readonly domains?: ReadonlyArray<string>; readonly autoJoinDomains?: boolean },
): Promise<DockyardApiResult<{ readonly org: DockyardOrgSummary; readonly redirectUrl?: string }>> {
  return fetchJson(
    "/api/dockyard/orgs",
    {
      method: "POST",
      body: JSON.stringify({
        name,
        ...(options?.domains && options.domains.length > 0 ? { domains: options.domains } : {}),
        ...(options?.autoJoinDomains !== undefined
          ? { autoJoinDomains: options.autoJoinDomains }
          : {}),
      }),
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

export function deleteDockyardCurrentOrg(): Promise<
  DockyardApiResult<{ readonly deleted: true; readonly redirectUrl?: string }>
> {
  return fetchJson("/api/dockyard/orgs/current", { method: "DELETE" }, "org.switch");
}

export function listDockyardOrgMembers(): Promise<
  DockyardApiResult<{ readonly members: ReadonlyArray<DockyardOrgMember> }>
> {
  return fetchJson("/api/dockyard/orgs/members");
}

export function updateDockyardOrgMember(
  memberId: string,
  input: {
    readonly roleSlug?: string;
    readonly roleSlugs?: ReadonlyArray<string>;
    readonly status?: "active" | "inactive" | "pending";
  },
): Promise<DockyardApiResult<{ readonly member: DockyardOrgMember }>> {
  return fetchJson(`/api/dockyard/orgs/members/${encodeURIComponent(memberId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function removeDockyardOrgMember(
  memberId: string,
  userSub?: string | null,
): Promise<DockyardApiResult<{ readonly deleted: true; readonly id: string }>> {
  const qs = userSub ? `?userSub=${encodeURIComponent(userSub)}` : "";
  return fetchJson(`/api/dockyard/orgs/members/${encodeURIComponent(memberId)}${qs}`, {
    method: "DELETE",
  });
}

export function listDockyardOrgRoles(): Promise<DockyardApiResult<DockyardOrgRolesList>> {
  return fetchJson("/api/dockyard/orgs/roles");
}

export function upsertDockyardOrgRole(input: {
  readonly slug: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly permissions: ReadonlyArray<string>;
}): Promise<DockyardApiResult<{ readonly role: DockyardOrgRole }>> {
  return fetchJson("/api/dockyard/orgs/roles", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function deleteDockyardOrgRole(
  slug: string,
): Promise<DockyardApiResult<{ readonly deleted: true; readonly slug: string }>> {
  return fetchJson(`/api/dockyard/orgs/roles/${encodeURIComponent(slug)}`, {
    method: "DELETE",
  });
}

export function listDockyardOrgInvitations(): Promise<
  DockyardApiResult<{ readonly invitations: ReadonlyArray<DockyardOrgInvitation> }>
> {
  return fetchJson("/api/dockyard/orgs/invitations");
}

export function createDockyardOrgInvitation(input: {
  readonly email: string;
  readonly roleSlugs?: ReadonlyArray<string>;
  readonly roleSlug?: string;
  readonly expiresInDays?: number;
  readonly sendEmail?: boolean;
}): Promise<DockyardApiResult<{ readonly invitation: DockyardOrgInvitation }>> {
  return fetchJson(
    "/api/dockyard/orgs/invitations",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    "share.create",
  );
}

export function revokeDockyardOrgInvitation(
  invitationId: string,
): Promise<DockyardApiResult<{ readonly revoked: true; readonly id: string }>> {
  return fetchJson(`/api/dockyard/orgs/invitations/${encodeURIComponent(invitationId)}`, {
    method: "DELETE",
  });
}

export function startDockyardGitHubDeviceLogin(): Promise<
  DockyardApiResult<{
    readonly stateId: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly intervalSeconds: number;
  }>
> {
  return fetchJson("/api/dockyard/github/device/start", { method: "POST" });
}

export function pollDockyardGitHubDeviceLogin(stateId: string): Promise<
  DockyardApiResult<
    | { readonly status: "pending"; readonly slowDown: boolean }
    | { readonly status: "expired"; readonly error?: string }
    | {
        readonly status: "connected";
        readonly githubLogin: string;
        readonly avatarUrl: string | null;
      }
  >
> {
  return fetchJson("/api/dockyard/github/device/poll", {
    method: "POST",
    body: JSON.stringify({ stateId }),
  });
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

export function listDockyardSharedThreads(): Promise<
  DockyardApiResult<{ readonly threads: ReadonlyArray<DockyardSharedThreadEntry> }>
> {
  return fetchJson("/api/dockyard/shared-threads");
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
      ...(cachedContext.members
        ? {
            members: cachedContext.members.map((member) =>
              member.user_sub === result.data.userId
                ? {
                    ...member,
                    displayName: result.data.displayName,
                    avatarUrl: result.data.avatarUrl,
                  }
                : member,
            ),
          }
        : {}),
    };
    notifyListeners();
  }
  return result;
}

export function getDockyardThreadSharing(
  threadId: string,
): Promise<DockyardApiResult<DockyardThreadSharing>> {
  return fetchJson(`/api/dockyard/threads/${encodeURIComponent(threadId)}/sharing`);
}

export function updateDockyardThreadSharing(
  threadId: string,
  input: UpdateDockyardThreadSharingInput,
): Promise<DockyardApiResult<DockyardThreadSharing>> {
  return fetchJson(
    `/api/dockyard/threads/${encodeURIComponent(threadId)}/sharing`,
    {
      method: "PUT",
      body: JSON.stringify(input),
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
  // A top-level navigation, so the chain reaches Bouncer with its own cookie and ends that
  // session too, then comes back to Dockyard's sign-in.
  window.location.assign("/api/auth/logout");
}
