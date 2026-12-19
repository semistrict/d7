import { useEffect, useSyncExternalStore } from "react";
import {
  getDockyardContextSnapshot,
  getDockyardThreadSharing,
  listDockyardSharedThreads,
  subscribeDockyardContext,
  type DockyardSharedThreadEntry,
  type DockyardThreadGrant,
  type DockyardThreadOrgRole,
  type DockyardThreadRole,
  type DockyardThreadSharing,
  type UpdateDockyardThreadSharingInput,
} from "~/lib/dockyardApi";
import { formatDockyardMemberLabel } from "./DockyardMemberAvatar";

const EMPTY_SHARED_THREADS: ReadonlyMap<string, DockyardSharedThreadEntry> = new Map();
const EMPTY_THREAD_SHARING: ReadonlyMap<string, DockyardThreadSharing> = new Map();
const FOCUS_REFRESH_THROTTLE_MS = 3_000;
const DOCKYARD_ACCESS_ERROR_RE =
  /forbidden:|view-only|read-only|access revoked|not permitted for collaborators|not permitted on a shared thread|no access to shared thread/i;

let sharedThreadsById: ReadonlyMap<string, DockyardSharedThreadEntry> = EMPTY_SHARED_THREADS;
let threadSharingById: ReadonlyMap<string, DockyardThreadSharing> = EMPTY_THREAD_SHARING;
let sharedThreadsHydrated = false;
let sharedThreadsInFlight: Promise<void> | null = null;
let sharedThreadsForceQueued = false;
let lastSharedThreadsRefreshAt = 0;
const threadSharingInFlightById = new Map<string, Promise<DockyardThreadSharing | null>>();
let activeOrgId: string | null = null;

const storeListeners = new Set<() => void>();
let unsubscribeContext: (() => void) | null = null;
let unsubscribeWindowListeners: (() => void) | null = null;

function notifyStoreListeners(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

function resetStoreForOrgChange(nextOrgId: string | null): void {
  activeOrgId = nextOrgId;
  sharedThreadsHydrated = false;
  sharedThreadsInFlight = null;
  sharedThreadsForceQueued = false;
  lastSharedThreadsRefreshAt = 0;
  threadSharingInFlightById.clear();
  if (sharedThreadsById.size > 0 || threadSharingById.size > 0) {
    sharedThreadsById = EMPTY_SHARED_THREADS;
    threadSharingById = EMPTY_THREAD_SHARING;
    notifyStoreListeners();
  }
}

function syncWithDockyardContext(): void {
  const context = getDockyardContextSnapshot();
  const nextOrgId = context?.activeOrg.orgId ?? null;
  if (nextOrgId !== activeOrgId) {
    resetStoreForOrgChange(nextOrgId);
  }
  if (context !== null && !sharedThreadsHydrated && sharedThreadsInFlight === null) {
    void refreshDockyardSharedThreads();
  }
}

function attachWindowRefreshListeners(): () => void {
  if (typeof window === "undefined") return () => {};
  const onFocus = () => {
    void refreshDockyardSharedThreads({ minIntervalMs: FOCUS_REFRESH_THROTTLE_MS });
  };
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      void refreshDockyardSharedThreads({ minIntervalMs: FOCUS_REFRESH_THROTTLE_MS });
    }
  };
  window.addEventListener("focus", onFocus);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  return () => {
    window.removeEventListener("focus", onFocus);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  if (unsubscribeContext === null) {
    unsubscribeContext = subscribeDockyardContext(syncWithDockyardContext);
  }
  if (unsubscribeWindowListeners === null) {
    unsubscribeWindowListeners = attachWindowRefreshListeners();
  }
  syncWithDockyardContext();
  return () => {
    storeListeners.delete(listener);
    if (storeListeners.size === 0) {
      if (unsubscribeContext !== null) {
        unsubscribeContext();
        unsubscribeContext = null;
      }
      if (unsubscribeWindowListeners !== null) {
        unsubscribeWindowListeners();
        unsubscribeWindowListeners = null;
      }
    }
  };
}

function getSharedThreadsSnapshot(): ReadonlyMap<string, DockyardSharedThreadEntry> {
  return sharedThreadsById;
}

function getThreadSharingMapSnapshot(): ReadonlyMap<string, DockyardThreadSharing> {
  return threadSharingById;
}

function getServerSharedThreadsSnapshot(): ReadonlyMap<string, DockyardSharedThreadEntry> {
  return EMPTY_SHARED_THREADS;
}

function getServerThreadSharingMapSnapshot(): ReadonlyMap<string, DockyardThreadSharing> {
  return EMPTY_THREAD_SHARING;
}

export function reconcileDockyardThreadSharingMap(input: {
  readonly currentThreadSharingById: ReadonlyMap<string, DockyardThreadSharing>;
  readonly previousSharedThreadsById: ReadonlyMap<string, DockyardSharedThreadEntry>;
  readonly nextSharedThreadsById: ReadonlyMap<string, DockyardSharedThreadEntry>;
  readonly currentUserId: string | null;
}): {
  readonly nextThreadSharingById: ReadonlyMap<string, DockyardThreadSharing>;
  readonly changed: boolean;
  readonly refetchThreadIds: ReadonlyArray<string>;
} {
  const {
    currentThreadSharingById,
    previousSharedThreadsById,
    nextSharedThreadsById,
    currentUserId,
  } = input;
  if (currentThreadSharingById.size === 0) {
    return {
      nextThreadSharingById: currentThreadSharingById,
      changed: false,
      refetchThreadIds: [],
    };
  }
  let changed = false;
  const nextThreadSharingById = new Map(currentThreadSharingById);
  const refetchThreadIds: string[] = [];

  for (const [threadId, cached] of currentThreadSharingById) {
    const refreshed = nextSharedThreadsById.get(threadId);
    if (refreshed !== undefined) {
      const roleOrVisibilityChanged =
        cached.myRole !== refreshed.myRole ||
        cached.orgRole !== refreshed.orgRole ||
        cached.visibility !== refreshed.visibility;
      const ownerChanged =
        cached.ownerDisplayName !== refreshed.ownerDisplayName ||
        cached.ownerGithubLogin !== refreshed.ownerGithubLogin ||
        cached.ownerAvatarUrl !== refreshed.ownerAvatarUrl;
      const grantCountChanged = cached.grants.length !== refreshed.grantCount;
      const prevUpdatedAt = previousSharedThreadsById.get(threadId)?.updatedAt;
      const entryUpdated = prevUpdatedAt !== undefined && prevUpdatedAt !== refreshed.updatedAt;

      if (roleOrVisibilityChanged || ownerChanged) {
        nextThreadSharingById.set(threadId, {
          ...cached,
          myRole: refreshed.myRole,
          orgRole: refreshed.orgRole,
          visibility: refreshed.visibility,
          ownerDisplayName: refreshed.ownerDisplayName,
          ownerGithubLogin: refreshed.ownerGithubLogin,
          ownerAvatarUrl: refreshed.ownerAvatarUrl,
        });
        changed = true;
      }
      if (roleOrVisibilityChanged || grantCountChanged || entryUpdated) {
        refetchThreadIds.push(threadId);
      }
      continue;
    }

    const isOwner =
      cached.myRole === "owner" || (currentUserId !== null && cached.ownerUserId === currentUserId);
    if (!isOwner) {
      if (cached.myRole !== "none") {
        nextThreadSharingById.set(threadId, {
          ...cached,
          myRole: "none",
          visibility: "private",
          orgRole: "none",
          grants: [],
          granteeUserIds: [],
        });
        changed = true;
      }
      continue;
    }
    if (cached.visibility !== "private" || cached.orgRole !== "none" || cached.grants.length > 0) {
      nextThreadSharingById.set(threadId, {
        ...cached,
        visibility: "private",
        orgRole: "none",
        grants: [],
        granteeUserIds: [],
      });
      changed = true;
    }
  }

  return {
    nextThreadSharingById: changed ? nextThreadSharingById : currentThreadSharingById,
    changed,
    refetchThreadIds,
  };
}

export async function refreshDockyardSharedThreads(options?: {
  readonly minIntervalMs?: number;
  readonly force?: boolean;
}): Promise<void> {
  const context = getDockyardContextSnapshot();
  if (context === null) return;
  const now = Date.now();
  if (
    !options?.force &&
    options?.minIntervalMs !== undefined &&
    now - lastSharedThreadsRefreshAt < options.minIntervalMs
  ) {
    return;
  }
  if (sharedThreadsInFlight !== null) {
    if (options?.force) {
      sharedThreadsForceQueued = true;
    }
    await sharedThreadsInFlight;
    return;
  }
  const requestOrgId = context.activeOrg.orgId;
  lastSharedThreadsRefreshAt = now;
  const pending = listDockyardSharedThreads().then((result) => {
    sharedThreadsInFlight = null;
    if (
      activeOrgId !== requestOrgId &&
      getDockyardContextSnapshot()?.activeOrg.orgId !== requestOrgId
    ) {
      return;
    }
    sharedThreadsHydrated = true;
    if (result.ok) {
      const nextMap = new Map<string, DockyardSharedThreadEntry>();
      for (const entry of result.data.threads) {
        nextMap.set(entry.threadId, entry);
      }
      const reconciled = reconcileDockyardThreadSharingMap({
        currentThreadSharingById: threadSharingById,
        previousSharedThreadsById: sharedThreadsById,
        nextSharedThreadsById: nextMap,
        currentUserId: getDockyardContextSnapshot()?.user.userId ?? null,
      });
      sharedThreadsById = nextMap;
      if (reconciled.changed) {
        threadSharingById = reconciled.nextThreadSharingById;
      }
      notifyStoreListeners();
      for (const threadId of reconciled.refetchThreadIds) {
        void refreshDockyardThreadSharing(threadId, { force: true });
      }
    }
    if (sharedThreadsForceQueued) {
      sharedThreadsForceQueued = false;
      void refreshDockyardSharedThreads({ force: true });
    }
  });
  sharedThreadsInFlight = pending;
  await pending;
}

async function refreshDockyardThreadSharing(
  threadId: string,
  options?: { readonly force?: boolean },
): Promise<DockyardThreadSharing | null> {
  const context = getDockyardContextSnapshot();
  if (context === null) return null;
  const existingRequest = threadSharingInFlightById.get(threadId);
  if (existingRequest !== undefined) {
    if (!options?.force) {
      return existingRequest;
    }
    await existingRequest;
  }
  const requestOrgId = context.activeOrg.orgId;
  const pending = getDockyardThreadSharing(threadId).then((result) => {
    if (threadSharingInFlightById.get(threadId) === pending) {
      threadSharingInFlightById.delete(threadId);
    }
    const latestContext = getDockyardContextSnapshot();
    if (latestContext?.activeOrg.orgId !== requestOrgId) {
      return null;
    }
    if (!result.ok) {
      let changed = false;
      const cached = threadSharingById.get(threadId);
      if (cached !== undefined) {
        const isOwner =
          cached.myRole === "owner" || cached.ownerUserId === latestContext.user.userId;
        const nextMap = new Map(threadSharingById);
        if (!isOwner && (result.status === 403 || result.status === 404)) {
          if (cached.myRole !== "none") {
            nextMap.set(threadId, {
              ...cached,
              myRole: "none",
              visibility: "private",
              orgRole: "none",
              grants: [],
              granteeUserIds: [],
            });
            threadSharingById = nextMap;
            changed = true;
          }
        } else {
          nextMap.delete(threadId);
          threadSharingById = nextMap;
          changed = true;
        }
      }
      if ((result.status === 403 || result.status === 404) && sharedThreadsById.has(threadId)) {
        const nextShared = new Map(sharedThreadsById);
        nextShared.delete(threadId);
        sharedThreadsById = nextShared;
        changed = true;
      }
      if (changed) notifyStoreListeners();
      return null;
    }
    const nextMap = new Map(threadSharingById);
    nextMap.set(threadId, result.data);
    threadSharingById = nextMap;
    notifyStoreListeners();
    return result.data;
  });
  threadSharingInFlightById.set(threadId, pending);
  return pending;
}

export function invalidateDockyardThreadSharing(
  threadId: string,
): Promise<DockyardThreadSharing | null> {
  void refreshDockyardSharedThreads({ force: true });
  return refreshDockyardThreadSharing(threadId, { force: true });
}

export function applyDockyardThreadSharingUpdate(sharing: DockyardThreadSharing): void {
  const nextSharingMap = new Map(threadSharingById);
  nextSharingMap.set(sharing.threadId, sharing);
  threadSharingById = nextSharingMap;

  if (sharing.visibility === "private" && sharedThreadsById.has(sharing.threadId)) {
    const nextShared = new Map(sharedThreadsById);
    nextShared.delete(sharing.threadId);
    sharedThreadsById = nextShared;
  } else if (sharing.visibility !== "private") {
    const existing = sharedThreadsById.get(sharing.threadId);
    if (existing !== undefined) {
      const nextShared = new Map(sharedThreadsById);
      nextShared.set(sharing.threadId, {
        ...existing,
        orgRole: sharing.orgRole,
        visibility: sharing.visibility,
        grantCount: sharing.grants.length,
        updatedAt: Date.now(),
      });
      sharedThreadsById = nextShared;
    }
  }

  notifyStoreListeners();
  void refreshDockyardSharedThreads({ force: true });
}

export function buildDockyardSharingPayload(
  orgRole: DockyardThreadOrgRole,
  grants: ReadonlyArray<DockyardThreadGrant>,
): UpdateDockyardThreadSharingInput {
  const visibility = orgRole !== "none" ? "org" : grants.length > 0 ? "members" : "private";
  return {
    orgRole,
    grants,
    visibility,
    granteeUserIds: grants.map((grant) => grant.userId),
  };
}

export function formatDockyardOwnerLabel(owner: {
  readonly ownerDisplayName?: string | null | undefined;
  readonly ownerGithubLogin?: string | null | undefined;
  readonly ownerUserId: string;
}): string {
  return formatDockyardMemberLabel({
    displayName: owner.ownerDisplayName,
    githubLogin: owner.ownerGithubLogin,
    userId: owner.ownerUserId,
  });
}

export function isDockyardNonOwnerRole(role: DockyardThreadRole | null): boolean {
  return role === "view" || role === "collaborate" || role === "none";
}

export function isDockyardAccessErrorMessage(error: string | null | undefined): boolean {
  return typeof error === "string" && DOCKYARD_ACCESS_ERROR_RE.test(error);
}

export function useDockyardSharedThreadsMap(): ReadonlyMap<string, DockyardSharedThreadEntry> {
  return useSyncExternalStore(
    subscribeStore,
    getSharedThreadsSnapshot,
    getServerSharedThreadsSnapshot,
  );
}

export function useDockyardThreadSharing(threadId: string | null): DockyardThreadSharing | null {
  const context = useSyncExternalStore(
    subscribeDockyardContext,
    getDockyardContextSnapshot,
    () => null,
  );
  const map = useSyncExternalStore(
    subscribeStore,
    getThreadSharingMapSnapshot,
    getServerThreadSharingMapSnapshot,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads per-thread Dockyard sharing metadata from the cloud API when the active thread changes
  useEffect(() => {
    if (!context || !threadId) return;
    void refreshDockyardThreadSharing(threadId);
  }, [context, threadId]);

  if (!context || !threadId) return null;
  return map.get(threadId) ?? null;
}

export function useDockyardThreadRole(threadId: string | null): DockyardThreadRole | null {
  const context = useSyncExternalStore(
    subscribeDockyardContext,
    getDockyardContextSnapshot,
    () => null,
  );
  const sharing = useDockyardThreadSharing(threadId);
  const sharedThreads = useDockyardSharedThreadsMap();

  if (!context || !threadId) return null;
  if (sharing !== null) return sharing.myRole;
  const sharedEntry = sharedThreads.get(threadId);
  if (sharedEntry !== undefined) return sharedEntry.myRole;
  return null;
}
