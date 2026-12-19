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

const EMPTY_SHARED_THREADS: ReadonlyMap<string, DockyardSharedThreadEntry> = new Map();
const EMPTY_THREAD_SHARING: ReadonlyMap<string, DockyardThreadSharing> = new Map();

let sharedThreadsById: ReadonlyMap<string, DockyardSharedThreadEntry> = EMPTY_SHARED_THREADS;
let threadSharingById: ReadonlyMap<string, DockyardThreadSharing> = EMPTY_THREAD_SHARING;
let sharedThreadsHydrated = false;
let sharedThreadsInFlight: Promise<void> | null = null;
const threadSharingInFlightById = new Map<string, Promise<DockyardThreadSharing | null>>();
let activeOrgId: string | null = null;

const storeListeners = new Set<() => void>();
let unsubscribeContext: (() => void) | null = null;

function notifyStoreListeners(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

function resetStoreForOrgChange(nextOrgId: string | null): void {
  activeOrgId = nextOrgId;
  sharedThreadsHydrated = false;
  sharedThreadsInFlight = null;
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

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  if (unsubscribeContext === null) {
    unsubscribeContext = subscribeDockyardContext(syncWithDockyardContext);
  }
  syncWithDockyardContext();
  return () => {
    storeListeners.delete(listener);
    if (storeListeners.size === 0 && unsubscribeContext !== null) {
      unsubscribeContext();
      unsubscribeContext = null;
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

export async function refreshDockyardSharedThreads(): Promise<void> {
  const context = getDockyardContextSnapshot();
  if (context === null) return;
  if (sharedThreadsInFlight !== null) {
    await sharedThreadsInFlight;
    return;
  }
  const requestOrgId = context.activeOrg.orgId;
  const pending = listDockyardSharedThreads().then((result) => {
    sharedThreadsInFlight = null;
    if (
      activeOrgId !== requestOrgId &&
      getDockyardContextSnapshot()?.activeOrg.orgId !== requestOrgId
    ) {
      return;
    }
    sharedThreadsHydrated = true;
    if (!result.ok) return;
    const nextMap = new Map<string, DockyardSharedThreadEntry>();
    for (const entry of result.data.threads) {
      nextMap.set(entry.threadId, entry);
    }
    sharedThreadsById = nextMap;
    notifyStoreListeners();
  });
  sharedThreadsInFlight = pending;
  await pending;
}

async function refreshDockyardThreadSharing(
  threadId: string,
): Promise<DockyardThreadSharing | null> {
  const context = getDockyardContextSnapshot();
  if (context === null) return null;
  const existingRequest = threadSharingInFlightById.get(threadId);
  if (existingRequest !== undefined) {
    return existingRequest;
  }
  const requestOrgId = context.activeOrg.orgId;
  const pending = getDockyardThreadSharing(threadId).then((result) => {
    threadSharingInFlightById.delete(threadId);
    if (getDockyardContextSnapshot()?.activeOrg.orgId !== requestOrgId) {
      return null;
    }
    if (!result.ok) {
      if (threadSharingById.has(threadId)) {
        const nextMap = new Map(threadSharingById);
        nextMap.delete(threadId);
        threadSharingById = nextMap;
        notifyStoreListeners();
      }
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
  void refreshDockyardSharedThreads();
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
  const displayName = owner.ownerDisplayName?.trim();
  if (displayName) return displayName;
  const login = owner.ownerGithubLogin?.trim();
  if (login) return `@${login}`;
  return owner.ownerUserId.slice(0, 14);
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
