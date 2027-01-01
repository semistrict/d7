import { useSyncExternalStore } from "react";
import {
  CloudMemoriesCache,
  cloudMemoriesStorage,
} from "@t3tools/client-runtime/cloud-memories-cache";
import {
  CloudProjectsCache,
  cloudProjectsStorage,
} from "@t3tools/client-runtime/cloud-projects-cache";
import {
  CloudReviewsCache,
  cloudReviewsStorage,
} from "@t3tools/client-runtime/cloud-reviews-cache";
import { isOwnSharedThread } from "@t3tools/client-runtime/shared-threads";
import {
  isClosedWorkstreamStatus,
  resolveWorkstreamCoordinatorAvatarSeed,
} from "@t3tools/client-runtime/workstreams";
import { resolvePersistentAgentAvatarTint } from "@t3tools/shared/persistentAgentAvatar";
import type {
  CloudMemory,
  CloudMemoryCreateInput,
  CloudMemoryImportEntry,
  CloudMemoryUpdatePatch,
} from "@t3tools/contracts/cloudMemories";
import type { CloudReview } from "@t3tools/contracts/cloudReviews";
import {
  cloudProjectCheckoutId,
  type CloudProject,
  type CloudProjectCheckoutBindInput,
  type CloudProjectCreateInput,
  type CloudProjectUpdatePatch,
} from "@t3tools/contracts/cloudProjects";
import {
  WorkstreamCache,
  workstreamStorage,
  type OptimisticWorkstreamHandle,
  type WorkstreamDetailState,
} from "@t3tools/client-runtime/workstream-cache";
import { getDockyardContextSnapshot, subscribeDockyardContext } from "~/lib/dockyardApi";
import { withDockyardSocketUrl } from "~/lib/dockyardTransport";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  archiveCloudMemory,
  bindCloudProjectCheckout,
  createCloudMemory,
  createCloudProject,
  deleteCloudMemory,
  getThreadAccess,
  getWorkstreamDetail,
  importCloudMemories,
  listCloudMemories,
  listCloudProjects,
  listCloudReviews,
  listOrgMachineStatuses,
  syncWorkstreams,
  listAccessRequests,
  listMentions,
  listOrgTasks,
  listPromptSuggestions,
  listThreadPromptSuggestions,
  listWorkstreams,
  restoreCloudMemory,
  unbindCloudProjectCheckout,
  updateCloudMemory,
  updateCloudProject,
  type MultiplayerLiveClientMessage,
  type MultiplayerLiveServerEvent,
  type OrgMachineStatus,
  type OrgMentionNotification,
  type OrgPickupableTask,
  type OrgPresencePeer,
  type OrgThreadAccessRequest,
  type OrgThreadPromptSuggestion,
  type ThreadAccessMode,
  type ThreadAccessSummary,
  type ThreadLinkedWorkstreamRef,
  type WorkstreamDetail,
  type WorkstreamItemRecord,
  type WorkstreamLinkedThread,
  type WorkstreamSummary,
} from "./multiplayerApi";

export type { WorkstreamDetailState };

export interface PresenceEntry {
  readonly workstreamId?: string | null | undefined;
  readonly environmentId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
}

const EMPTY_WORKSTREAMS: ReadonlyArray<WorkstreamSummary> = [];
const EMPTY_KNOWN_WORKSTREAM_IDS: ReadonlySet<string> = new Set();
const EMPTY_WORKSTREAM_TITLES: ReadonlyMap<string, string> = new Map();
const EMPTY_CLOUD_PROJECTS: ReadonlyArray<CloudProject> = [];
const EMPTY_CLOUD_MEMORIES: ReadonlyArray<CloudMemory> = [];
const EMPTY_CLOUD_REVIEWS: ReadonlyArray<CloudReview> = [];
const EMPTY_PEERS: ReadonlyArray<OrgPresencePeer> = [];
const EMPTY_MENTIONS: ReadonlyArray<OrgMentionNotification> = [];
const EMPTY_SHARED_THREADS: ReadonlyArray<ThreadAccessSummary> = [];
const EMPTY_ACCESS_REQUESTS: ReadonlyArray<OrgThreadAccessRequest> = [];
const EMPTY_PROMPT_SUGGESTIONS: ReadonlyArray<OrgThreadPromptSuggestion> = [];
const EMPTY_ORG_TASKS: ReadonlyArray<OrgPickupableTask> = [];
const EMPTY_MACHINE_STATUSES: ReadonlyMap<string, OrgMachineStatus> = new Map();
const EMPTY_OWN_MACHINE_ONLINE: ReadonlyMap<string, boolean> = new Map();
const EMPTY_THREAD_ACCESS_MAP: ReadonlyMap<string, ThreadAccessSummary | null> = new Map();
const EMPTY_PENDING_DRAFT_WORKSTREAMS: ReadonlyMap<
  string,
  { readonly id: string; readonly title: string }
> = new Map();
const EMPTY_WORKSTREAM_DETAIL_STATE: WorkstreamDetailState = {
  detail: null,
  loading: false,
  error: null,
};
const EMPTY_WORKSTREAM_DETAILS_MAP: ReadonlyMap<string, WorkstreamDetailState> = new Map();
const EMPTY_WORKSTREAM_THREAD_IDS_MAP: ReadonlyMap<string, ReadonlySet<string>> = new Map();

const PRESENCE_COALESCE_MS = 150;
const HEARTBEAT_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 5_000;
const LONG_HIDDEN_RECONNECT_MS = 10_000;
const TYPING_TTL_MS = 4_000;
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 15_000;
const HTTP_REFRESH_INTERVAL_MS = 60_000;

interface PresenceStackFrame {
  readonly token: symbol;
  readonly workstreamId: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
}

let workstreamCache = new WorkstreamCache({
  userId: null,
  orgId: null,
  fetchDetail: getWorkstreamDetail,
  notify: notifyListeners,
});
let workstreamsFetchInFlight = false;
let cloudProjectsCache = new CloudProjectsCache({
  userId: null,
  orgId: null,
  notify: notifyListeners,
});
let cloudProjectsFetchInFlight = false;
let cloudMemoriesCache = new CloudMemoriesCache({
  userId: null,
  orgId: null,
  notify: notifyListeners,
});
let cloudMemoriesFetchInFlight = false;
let cloudReviewsCache = new CloudReviewsCache({
  userId: null,
  orgId: null,
  notify: notifyListeners,
});
let cloudReviewsFetchInFlight = false;
/** Which workstream took over from one that was merged away while this client watched. */
const mergedInto = new Map<string, string>();
let cachedKnownWorkstreamIdsList: ReadonlyArray<WorkstreamSummary> | null = null;
let cachedKnownWorkstreamIdsMergedSize = -1;
let cachedKnownWorkstreamIds: ReadonlySet<string> = EMPTY_KNOWN_WORKSTREAM_IDS;
let cachedWorkstreamTitlesList: ReadonlyArray<WorkstreamSummary> | null = null;
let cachedWorkstreamTitlesMergedSize = -1;
let cachedWorkstreamTitles: ReadonlyMap<string, string> = EMPTY_WORKSTREAM_TITLES;
let cachedWorkstreamHighlightEpoch = -1;
let cachedWorkstreamHighlightList: ReadonlyArray<WorkstreamSummary> | null = null;
let cachedWorkstreamHighlightDetails: ReadonlyMap<string, WorkstreamDetailState> | null = null;
let cachedWorkstreamHighlightByWorkstream: ReadonlyMap<string, ReadonlySet<string>> | null = null;
let cachedWorkstreamHighlightAuthoritative: boolean | null = null;
let cachedWorkstreamHighlightAccess: ReadonlyMap<string, ThreadAccessSummary | null> | null = null;
let cachedWorkstreamHighlightPendingDrafts: ReadonlyMap<
  string,
  { readonly id: string; readonly title: string }
> | null = null;
let cachedWorkstreamHighlightMergedSize = -1;
const cachedWorkstreamHighlightsByWorkstreamId = new Map<string, ActiveWorkstreamHighlight>();
const previousWorkstreamHighlightsByWorkstreamId = new Map<string, ActiveWorkstreamHighlight>();
let rawPeers: ReadonlyArray<OrgPresencePeer> = EMPTY_PEERS;
let onlineOrgPeersSnapshot: ReadonlyArray<OrgPresencePeer> = EMPTY_PEERS;
let peersByWorkstreamId = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let peersByThreadId = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let typingPeersByThreadId = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let followingPeerSnapshot: OrgPresencePeer | null = null;
let threadAccessById = new Map<string, ThreadAccessSummary | null>();
let workstreamThreadIdsByWorkstream: ReadonlyMap<
  string,
  ReadonlySet<string>
> = EMPTY_WORKSTREAM_THREAD_IDS_MAP;
let workstreamThreadIdsAuthoritative = false;
let sharedThreadsSnapshot: ReadonlyArray<ThreadAccessSummary> = EMPTY_SHARED_THREADS;
const threadAccessInFlight = new Set<string>();
let followingUserId: string | null = null;
let mentions: ReadonlyArray<OrgMentionNotification> = EMPTY_MENTIONS;
let unreadMentionCount = 0;
let mentionsHydrated = false;
let mentionsFetchInFlight = false;
let accessRequests: ReadonlyArray<OrgThreadAccessRequest> = EMPTY_ACCESS_REQUESTS;
let incomingAccessRequestsSnapshot: ReadonlyArray<OrgThreadAccessRequest> = EMPTY_ACCESS_REQUESTS;
let outgoingAccessRequestByThreadId = new Map<string, OrgThreadAccessRequest>();
let accessRequestsHydrated = false;
let accessRequestsFetchInFlight = false;
let promptSuggestions: ReadonlyArray<OrgThreadPromptSuggestion> = EMPTY_PROMPT_SUGGESTIONS;
let promptSuggestionsByThreadId = new Map<string, ReadonlyArray<OrgThreadPromptSuggestion>>();
let incomingPromptSuggestionsSnapshot: ReadonlyArray<OrgThreadPromptSuggestion> =
  EMPTY_PROMPT_SUGGESTIONS;
let promptSuggestionsHydrated = false;
let promptSuggestionsFetchInFlight = false;
const threadPromptSuggestionsInFlight = new Set<string>();
let pickupTasks: ReadonlyArray<OrgPickupableTask> = EMPTY_ORG_TASKS;
let pendingTaskSuggestions: ReadonlyArray<OrgPickupableTask> = EMPTY_ORG_TASKS;
let pendingSuggestionsBySourceThreadId = new Map<string, ReadonlyArray<OrgPickupableTask>>();
let activeClaimedTasksByThreadId = new Map<string, ReadonlyArray<OrgPickupableTask>>();
let orgTasksHydrated = false;
let orgTasksFetchInFlight = false;
let machineStatusesByKey: ReadonlyMap<string, OrgMachineStatus> = EMPTY_MACHINE_STATUSES;
let ownMachineOnlineByEnvironmentId: ReadonlyMap<string, boolean> = EMPTY_OWN_MACHINE_ONLINE;
let machineStatusesFetchInFlight = false;

const presenceStack: PresenceStackFrame[] = [];
let typingThreadId: string | null = null;
let typingClearTimer: ReturnType<typeof setTimeout> | null = null;

const listeners = new Set<() => void>();
const machineStatusListeners = new Set<() => void>();
const machineOnlineListeners = new Set<(environmentId: string) => void>();
const machineDirectoryListeners = new Set<(change: OwnOrgMachineDirectoryChange) => void>();
const mentionCreatedListeners = new Set<(mention: OrgMentionNotification) => void>();
const accessRequestCreatedListeners = new Set<(request: OrgThreadAccessRequest) => void>();
const promptSuggestionCreatedListeners = new Set<(suggestion: OrgThreadPromptSuggestion) => void>();
const taskDueListeners = new Set<(task: OrgPickupableTask) => void>();
const cloudReviewUpsertedListeners = new Set<(review: CloudReview) => void>();

export function onCloudReviewUpserted(listener: (review: CloudReview) => void): () => void {
  cloudReviewUpsertedListeners.add(listener);
  return () => {
    cloudReviewUpsertedListeners.delete(listener);
  };
}
let unsubscribeContext: (() => void) | null = null;
let unsubscribeLifecycle: (() => void) | null = null;
let activeOrgId: string | null = null;
let activeUserId: string | null = null;
let ws: WebSocket | null = null;
let pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
let hiddenAtMs: number | null = null;
/** The connection attempt still waiting for its address. */
let pendingConnect: symbol | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let lastHttpRefreshAt = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let presenceThrottleTimer: ReturnType<typeof setTimeout> | null = null;
let lastPresenceSentAt = 0;
let lastSentPresenceJson: string | null = null;
let storeEpoch = 0;
let snapshotsReceived = 0;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function notifyMachineStatusListeners(): void {
  for (const listener of machineStatusListeners) {
    listener();
  }
}

function machineStatusKey(ownerUserId: string, machineId: string): string {
  return `${ownerUserId}:${machineId}`;
}

function buildOwnMachineOnlineMap(
  statuses: ReadonlyMap<string, OrgMachineStatus>,
): ReadonlyMap<string, boolean> {
  const selfUserId = currentSelfUserId();
  if (!selfUserId) return EMPTY_OWN_MACHINE_ONLINE;
  const next = new Map<string, boolean>();
  for (const machine of statuses.values()) {
    if (machine.ownerUserId !== selfUserId) continue;
    // If multiple links exist for the same environmentId, treat it as online if any link is live.
    if (machine.online || !next.has(machine.environmentId)) {
      next.set(machine.environmentId, machine.online);
    }
  }
  return next.size === 0 ? EMPTY_OWN_MACHINE_ONLINE : next;
}

function ownMachineOnlineMapsEqual(
  left: ReadonlyMap<string, boolean>,
  right: ReadonlyMap<string, boolean>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

function commitMachineStatuses(next: ReadonlyMap<string, OrgMachineStatus>): boolean {
  const previous = machineStatusesByKey;
  const unchanged =
    previous.size === next.size &&
    Array.from(next.entries()).every(([key, value]) => {
      const prior = previous.get(key);
      return (
        prior !== undefined &&
        prior.environmentId === value.environmentId &&
        prior.online === value.online &&
        prior.label === value.label &&
        prior.ownerUserId === value.ownerUserId
      );
    });
  if (unchanged) return false;
  const previousOwn = ownMachineOnlineByEnvironmentId;
  const nextOwn = buildOwnMachineOnlineMap(next);
  machineStatusesByKey = next;
  if (!ownMachineOnlineMapsEqual(previousOwn, nextOwn)) {
    ownMachineOnlineByEnvironmentId = nextOwn;
  }
  notifyMachineStatusListeners();
  const added: string[] = [];
  const removed: string[] = [];
  for (const [environmentId, online] of nextOwn) {
    if (!previousOwn.has(environmentId)) {
      added.push(environmentId);
    } else if (online && previousOwn.get(environmentId) === false) {
      for (const cb of machineOnlineListeners) {
        cb(environmentId);
      }
    }
  }
  for (const environmentId of previousOwn.keys()) {
    if (!nextOwn.has(environmentId)) {
      removed.push(environmentId);
    }
  }
  if (added.length > 0 || removed.length > 0) {
    const change: OwnOrgMachineDirectoryChange = { added, removed };
    for (const cb of machineDirectoryListeners) {
      cb(change);
    }
  }
  return true;
}

function applyMachineStatusesSnapshot(machines: ReadonlyArray<OrgMachineStatus>): void {
  const next = new Map<string, OrgMachineStatus>();
  for (const machine of machines) {
    next.set(machineStatusKey(machine.ownerUserId, machine.machineId), machine);
  }
  commitMachineStatuses(next);
}

function applyMachineStatusUpdate(machine: OrgMachineStatus): void {
  const next = new Map(machineStatusesByKey);
  next.set(machineStatusKey(machine.ownerUserId, machine.machineId), machine);
  if (commitMachineStatuses(next)) {
    notifyListeners();
  }
}

function applyMachineRemoved(ownerUserId: string, machineId: string): void {
  const key = machineStatusKey(ownerUserId, machineId);
  if (!machineStatusesByKey.has(key)) return;
  const next = new Map(machineStatusesByKey);
  next.delete(key);
  if (commitMachineStatuses(next)) {
    notifyListeners();
  }
}

function shouldBeActive(): boolean {
  return (
    (listeners.size > 0 || machineStatusListeners.size > 0) && getDockyardContextSnapshot() !== null
  );
}

function currentSelfUserId(): string | null {
  return getDockyardContextSnapshot()?.user.userId ?? activeUserId;
}

function rebuildSharedThreadsSnapshot(): void {
  const selfUserId = currentSelfUserId();
  const visible: ThreadAccessSummary[] = [];
  for (const access of threadAccessById.values()) {
    if (!access || access.myRole === "none" || !access.environmentId) continue;
    if (isOwnSharedThread(access, selfUserId)) continue;
    visible.push(access);
  }
  if (visible.length === 0) {
    sharedThreadsSnapshot = EMPTY_SHARED_THREADS;
    return;
  }
  visible.sort((a, b) => {
    const timeDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    if (timeDiff !== 0) return timeDiff;
    return a.threadId.localeCompare(b.threadId);
  });
  sharedThreadsSnapshot = visible;
}

function rebuildAccessRequestIndexes(): void {
  const selfUserId = currentSelfUserId();
  const incoming: OrgThreadAccessRequest[] = [];
  const outgoingByThread = new Map<string, OrgThreadAccessRequest>();

  for (const request of accessRequests) {
    if (request.status !== "pending") continue;
    if (selfUserId && request.ownerUserId === selfUserId) {
      incoming.push(request);
    }
    if (selfUserId && request.requesterUserId === selfUserId) {
      const existing = outgoingByThread.get(request.threadId);
      if (!existing || request.createdAt >= existing.createdAt) {
        outgoingByThread.set(request.threadId, request);
      }
    }
  }

  incoming.sort((a, b) => b.createdAt - a.createdAt);
  incomingAccessRequestsSnapshot = incoming.length === 0 ? EMPTY_ACCESS_REQUESTS : incoming;
  outgoingAccessRequestByThreadId = outgoingByThread;
}

function dedupePromptSuggestions(
  list: ReadonlyArray<OrgThreadPromptSuggestion>,
): ReadonlyArray<OrgThreadPromptSuggestion> {
  if (list.length === 0) return EMPTY_PROMPT_SUGGESTIONS;
  const byId = new Map<string, OrgThreadPromptSuggestion>();
  for (const item of list) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

function rebuildPromptSuggestionIndexes(): void {
  const selfUserId = currentSelfUserId();
  const byThread = new Map<string, OrgThreadPromptSuggestion[]>();
  const incoming: OrgThreadPromptSuggestion[] = [];

  for (const suggestion of promptSuggestions) {
    if (suggestion.status !== "pending") continue;
    let bucket = byThread.get(suggestion.threadId);
    if (!bucket) {
      bucket = [];
      byThread.set(suggestion.threadId, bucket);
    }
    bucket.push(suggestion);
    if (selfUserId && suggestion.ownerUserId === selfUserId) {
      incoming.push(suggestion);
    }
  }

  const nextByThread = new Map<string, ReadonlyArray<OrgThreadPromptSuggestion>>();
  for (const [threadId, list] of byThread) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    nextByThread.set(threadId, list);
  }

  incoming.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  promptSuggestionsByThreadId = nextByThread;
  incomingPromptSuggestionsSnapshot = incoming.length === 0 ? EMPTY_PROMPT_SUGGESTIONS : incoming;
}

function orgTaskKey(workstreamId: string, itemId: string): string {
  return `${workstreamId}:${itemId}`;
}

function dedupeOrgTasks(list: ReadonlyArray<OrgPickupableTask>): ReadonlyArray<OrgPickupableTask> {
  if (list.length === 0) return EMPTY_ORG_TASKS;
  const byKey = new Map<string, OrgPickupableTask>();
  for (const task of list) {
    byKey.set(orgTaskKey(task.workstreamId, task.item.id), task);
  }
  return Array.from(byKey.values());
}

function parseTimestampMs(value: string | number | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function sortPickupTasks(list: ReadonlyArray<OrgPickupableTask>): ReadonlyArray<OrgPickupableTask> {
  if (list.length <= 1) return list;
  const scheduleRank = (task: OrgPickupableTask): number => {
    const state = task.item.schedule?.state ?? "none";
    if (state === "ready") return 0;
    if (state === "none") return 1;
    if (state === "scheduled") return 2;
    if (state === "waiting") return 3;
    return 4;
  };
  return list.toSorted((a, b) => {
    const rankDiff = scheduleRank(a) - scheduleRank(b);
    if (rankDiff !== 0) return rankDiff;
    const claimDiff = Number(Boolean(a.item.claim)) - Number(Boolean(b.item.claim));
    if (claimDiff !== 0) return claimDiff;
    const dueA = a.item.schedule?.dueAt ?? a.item.schedule?.scheduledAt ?? null;
    const dueB = b.item.schedule?.dueAt ?? b.item.schedule?.scheduledAt ?? null;
    if (dueA !== null && dueB !== null && dueA !== dueB) return dueA - dueB;
    const updatedDiff =
      parseTimestampMs(b.item.updatedAt ?? b.item.createdAt) -
      parseTimestampMs(a.item.updatedAt ?? a.item.createdAt);
    if (updatedDiff !== 0) return updatedDiff;
    return a.item.id.localeCompare(b.item.id);
  });
}

function rebuildTaskIndexes(): void {
  const bySourceThread = new Map<string, OrgPickupableTask[]>();
  for (const suggestion of pendingTaskSuggestions) {
    const sourceThreadId = suggestion.item.provenance?.source?.threadId;
    if (!sourceThreadId) continue;
    let bucket = bySourceThread.get(sourceThreadId);
    if (!bucket) {
      bucket = [];
      bySourceThread.set(sourceThreadId, bucket);
    }
    bucket.push(suggestion);
  }
  const nextBySourceThread = new Map<string, ReadonlyArray<OrgPickupableTask>>();
  for (const [threadId, list] of bySourceThread) {
    nextBySourceThread.set(threadId, list);
  }
  pendingSuggestionsBySourceThreadId = nextBySourceThread;

  const claimedByThread = new Map<string, OrgPickupableTask[]>();
  for (const task of pickupTasks) {
    const linkedThreadId = task.item.claim?.linkedThreadId;
    if (!linkedThreadId || task.item.status === "done") continue;
    let bucket = claimedByThread.get(linkedThreadId);
    if (!bucket) {
      bucket = [];
      claimedByThread.set(linkedThreadId, bucket);
    }
    bucket.push(task);
  }
  const nextClaimedByThread = new Map<string, ReadonlyArray<OrgPickupableTask>>();
  for (const [threadId, list] of claimedByThread) {
    nextClaimedByThread.set(threadId, list);
  }
  activeClaimedTasksByThreadId = nextClaimedByThread;
}

function upsertOrgTaskInList(
  list: ReadonlyArray<OrgPickupableTask>,
  task: OrgPickupableTask,
): ReadonlyArray<OrgPickupableTask> {
  const key = orgTaskKey(task.workstreamId, task.item.id);
  const index = list.findIndex((entry) => orgTaskKey(entry.workstreamId, entry.item.id) === key);
  if (index === -1) {
    return [task, ...list];
  }
  const copy = list.slice();
  copy[index] = task;
  return copy;
}

function removeOrgTaskFromList(
  list: ReadonlyArray<OrgPickupableTask>,
  workstreamId: string,
  itemId: string,
): ReadonlyArray<OrgPickupableTask> {
  const key = orgTaskKey(workstreamId, itemId);
  const filtered = list.filter((entry) => orgTaskKey(entry.workstreamId, entry.item.id) !== key);
  return filtered.length === list.length
    ? list
    : filtered.length === 0
      ? EMPTY_ORG_TASKS
      : filtered;
}

function rebuildPeerIndexes(): void {
  const selfUserId = currentSelfUserId();
  const allPeersBucket = new Map<string, OrgPresencePeer>();
  const wsBuckets = new Map<string, Map<string, OrgPresencePeer>>();
  const threadBuckets = new Map<string, Map<string, OrgPresencePeer>>();
  const typingBuckets = new Map<string, Map<string, OrgPresencePeer>>();
  let matchedFollowing: OrgPresencePeer | null = null;

  for (const peer of rawPeers) {
    if (selfUserId && peer.userId === selfUserId) continue;
    const existingOnline = allPeersBucket.get(peer.userId);
    if (
      !existingOnline ||
      (peer.typingThreadId && !existingOnline.typingThreadId) ||
      ((peer.threadId || peer.workstreamId) &&
        !existingOnline.threadId &&
        !existingOnline.workstreamId)
    ) {
      allPeersBucket.set(peer.userId, peer);
    }
    if (followingUserId && peer.userId === followingUserId) {
      matchedFollowing = peer;
    }
    if (peer.workstreamId) {
      let bucket = wsBuckets.get(peer.workstreamId);
      if (!bucket) {
        bucket = new Map();
        wsBuckets.set(peer.workstreamId, bucket);
      }
      bucket.set(peer.userId, peer);
    }
    if (peer.threadId) {
      let bucket = threadBuckets.get(peer.threadId);
      if (!bucket) {
        bucket = new Map();
        threadBuckets.set(peer.threadId, bucket);
      }
      bucket.set(peer.userId, peer);
    }
    if (peer.typingThreadId) {
      let bucket = typingBuckets.get(peer.typingThreadId);
      if (!bucket) {
        bucket = new Map();
        typingBuckets.set(peer.typingThreadId, bucket);
      }
      bucket.set(peer.userId, peer);
    }
  }

  const nextWsMap = new Map<string, ReadonlyArray<OrgPresencePeer>>();
  for (const [id, bucket] of wsBuckets) {
    nextWsMap.set(id, Array.from(bucket.values()));
  }
  const nextThreadMap = new Map<string, ReadonlyArray<OrgPresencePeer>>();
  for (const [id, bucket] of threadBuckets) {
    nextThreadMap.set(id, Array.from(bucket.values()));
  }
  const nextTypingMap = new Map<string, ReadonlyArray<OrgPresencePeer>>();
  for (const [id, bucket] of typingBuckets) {
    nextTypingMap.set(id, Array.from(bucket.values()));
  }

  onlineOrgPeersSnapshot =
    allPeersBucket.size === 0 ? EMPTY_PEERS : Array.from(allPeersBucket.values());
  peersByWorkstreamId = nextWsMap;
  peersByThreadId = nextThreadMap;
  typingPeersByThreadId = nextTypingMap;
  followingPeerSnapshot = matchedFollowing;
}

function currentPresenceMessage(): Extract<MultiplayerLiveClientMessage, { type: "presence" }> {
  const top = presenceStack.at(-1);
  return {
    type: "presence",
    workstreamId: top?.workstreamId ?? null,
    environmentId: top?.environmentId ?? null,
    threadId: top?.threadId ?? null,
    typingThreadId,
  };
}

function sendWsMessage(message: MultiplayerLiveClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function flushPresenceNow(force = false): void {
  if (presenceThrottleTimer !== null) {
    clearTimeout(presenceThrottleTimer);
    presenceThrottleTimer = null;
  }
  const message = currentPresenceMessage();
  const encoded = JSON.stringify(message);
  if (!force && encoded === lastSentPresenceJson) return;
  if (sendWsMessage(message)) {
    lastSentPresenceJson = encoded;
    lastPresenceSentAt = Date.now();
  }
}

function schedulePresenceSend(force = false): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const elapsed = Date.now() - lastPresenceSentAt;
  if (force || elapsed >= PRESENCE_COALESCE_MS) {
    flushPresenceNow(force);
    return;
  }
  if (presenceThrottleTimer !== null) return;
  presenceThrottleTimer = setTimeout(() => {
    presenceThrottleTimer = null;
    flushPresenceNow(false);
  }, PRESENCE_COALESCE_MS - elapsed);
}

function stopTimers(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pongTimeoutTimer !== null) {
    clearTimeout(pongTimeoutTimer);
    pongTimeoutTimer = null;
  }
  if (presenceThrottleTimer !== null) {
    clearTimeout(presenceThrottleTimer);
    presenceThrottleTimer = null;
  }
}

function closeSocket(): void {
  stopTimers();
  lastSentPresenceJson = null;
  pendingConnect = null;
  const existing = ws;
  ws = null;
  if (existing) {
    existing.onopen = null;
    existing.onmessage = null;
    existing.onerror = null;
    existing.onclose = null;
    try {
      existing.close();
    } catch {
      // ignore close errors on already-closed sockets
    }
  }
}

function clearCachedData(): void {
  storeEpoch += 1;
  snapshotsReceived = 0;
  workstreamsFetchInFlight = false;
  workstreamCache.close();
  workstreamCache = new WorkstreamCache({
    userId: activeUserId,
    orgId: activeOrgId,
    fetchDetail: getWorkstreamDetail,
    fetchBatch: syncWorkstreams,
    notify: notifyListeners,
    storage: activeUserId ? workstreamStorage(activeUserId) : undefined,
  });
  cloudProjectsFetchInFlight = false;
  if (!activeUserId) {
    cloudProjectsCache.clearPersisted();
  }
  cloudProjectsCache.close();
  cloudProjectsCache = new CloudProjectsCache({
    userId: activeUserId,
    orgId: activeOrgId,
    notify: notifyListeners,
    storage: activeUserId ? cloudProjectsStorage(activeUserId) : undefined,
  });
  cloudMemoriesFetchInFlight = false;
  if (!activeUserId) {
    cloudMemoriesCache.clearPersisted();
  }
  cloudMemoriesCache.close();
  cloudMemoriesCache = new CloudMemoriesCache({
    userId: activeUserId,
    orgId: activeOrgId,
    notify: notifyListeners,
    storage: activeUserId ? cloudMemoriesStorage(activeUserId) : undefined,
  });
  cloudReviewsFetchInFlight = false;
  if (!activeUserId) {
    cloudReviewsCache.clearPersisted();
  }
  cloudReviewsCache.close();
  cloudReviewsCache = new CloudReviewsCache({
    userId: activeUserId,
    orgId: activeOrgId,
    notify: notifyListeners,
    storage: activeUserId ? cloudReviewsStorage(activeUserId) : undefined,
  });
  mergedInto.clear();
  cachedWorkstreamHighlightsByWorkstreamId.clear();
  previousWorkstreamHighlightsByWorkstreamId.clear();
  cachedWorkstreamHighlightEpoch = -1;
  cachedWorkstreamHighlightAuthoritative = null;
  rawPeers = EMPTY_PEERS;
  threadAccessById = new Map();
  workstreamThreadIdsByWorkstream = EMPTY_WORKSTREAM_THREAD_IDS_MAP;
  workstreamThreadIdsAuthoritative = false;
  threadAccessInFlight.clear();
  followingUserId = null;
  mentions = EMPTY_MENTIONS;
  unreadMentionCount = 0;
  mentionsHydrated = false;
  mentionsFetchInFlight = false;
  accessRequests = EMPTY_ACCESS_REQUESTS;
  accessRequestsHydrated = false;
  accessRequestsFetchInFlight = false;
  promptSuggestions = EMPTY_PROMPT_SUGGESTIONS;
  promptSuggestionsHydrated = false;
  promptSuggestionsFetchInFlight = false;
  threadPromptSuggestionsInFlight.clear();
  pickupTasks = EMPTY_ORG_TASKS;
  pendingTaskSuggestions = EMPTY_ORG_TASKS;
  orgTasksHydrated = false;
  orgTasksFetchInFlight = false;
  machineStatusesByKey = EMPTY_MACHINE_STATUSES;
  ownMachineOnlineByEnvironmentId = EMPTY_OWN_MACHINE_ONLINE;
  machineStatusesFetchInFlight = false;
  notifyMachineStatusListeners();
  rebuildPeerIndexes();
  rebuildSharedThreadsSnapshot();
  rebuildAccessRequestIndexes();
  rebuildPromptSuggestionIndexes();
  rebuildTaskIndexes();
}

function countUnreadMentions(list: ReadonlyArray<OrgMentionNotification>): number {
  let count = 0;
  for (const item of list) {
    if (item.readAt === null) count += 1;
  }
  return count;
}

function handleServerEvent(event: MultiplayerLiveServerEvent): void {
  switch (event.type) {
    case "snapshot": {
      snapshotsReceived += 1;
      workstreamCache.snapshot(
        event.workstreams,
        shownWorkstreams(),
        new Set(
          event.threadAccess
            .filter((access) => access.myRole !== "none")
            .map((access) => access.threadId),
        ),
      );
      if (event.projects !== undefined) {
        cloudProjectsCache.snapshot(event.projects);
      }
      if (event.memories !== undefined) {
        cloudMemoriesCache.snapshot(event.memories);
      }
      if (event.reviews !== undefined) {
        cloudReviewsCache.snapshot(event.reviews);
      }
      if (event.machineStatuses !== undefined) {
        applyMachineStatusesSnapshot(event.machineStatuses);
      }
      rawPeers = event.peers;
      const nextAccess = new Map(threadAccessById);
      for (const access of event.threadAccess) {
        nextAccess.set(access.threadId, access);
      }
      threadAccessById = nextAccess;
      if (event.workstreamThreadIds !== undefined) {
        const nextThreadIds = new Map<string, ReadonlySet<string>>();
        for (const [workstreamId, threadIds] of Object.entries(event.workstreamThreadIds)) {
          if (threadIds.length > 0) {
            nextThreadIds.set(workstreamId, new Set(threadIds));
          }
        }
        workstreamThreadIdsByWorkstream =
          nextThreadIds.size === 0 ? EMPTY_WORKSTREAM_THREAD_IDS_MAP : nextThreadIds;
        workstreamThreadIdsAuthoritative = true;
      }
      if (event.mentions !== undefined) {
        mentions = event.mentions;
        mentionsHydrated = true;
        unreadMentionCount = event.unreadMentionCount ?? countUnreadMentions(event.mentions);
      } else if (event.unreadMentionCount !== undefined) {
        unreadMentionCount = event.unreadMentionCount;
      }
      if (event.accessRequests !== undefined) {
        accessRequests = event.accessRequests;
        accessRequestsHydrated = true;
      }
      if (event.promptSuggestions !== undefined) {
        promptSuggestions = dedupePromptSuggestions(event.promptSuggestions);
        promptSuggestionsHydrated = true;
      }
      if (event.pickupTasks !== undefined) {
        pickupTasks = sortPickupTasks(dedupeOrgTasks(event.pickupTasks));
        orgTasksHydrated = true;
      }
      if (event.pendingTaskSuggestions !== undefined) {
        pendingTaskSuggestions = dedupeOrgTasks(event.pendingTaskSuggestions);
        orgTasksHydrated = true;
      }
      rebuildPeerIndexes();
      rebuildSharedThreadsSnapshot();
      rebuildAccessRequestIndexes();
      rebuildPromptSuggestionIndexes();
      rebuildTaskIndexes();
      notifyListeners();
      return;
    }
    case "peers": {
      rawPeers = event.peers;
      rebuildPeerIndexes();
      notifyListeners();
      return;
    }
    case "machine.status": {
      applyMachineStatusUpdate(event.machine);
      return;
    }
    case "machine.removed": {
      applyMachineRemoved(event.ownerUserId, event.machineId);
      return;
    }
    case "project.upserted": {
      cloudProjectsCache.upsert(event.project);
      return;
    }
    case "project.deleted": {
      cloudProjectsCache.remove(event.projectId);
      return;
    }
    case "memory.upserted": {
      cloudMemoriesCache.upsert(event.memory);
      return;
    }
    case "memory.deleted": {
      cloudMemoriesCache.remove(event.memoryId);
      return;
    }
    case "review.upserted": {
      cloudReviewsCache.upsert(event.review);
      for (const listener of cloudReviewUpsertedListeners) {
        listener(event.review);
      }
      return;
    }
    case "workstream.upserted": {
      applyWorkstreamUpserted(event.workstream);
      return;
    }
    case "workstream.deleted": {
      if (event.mergedInto) applyWorkstreamMerged(event.workstreamId, event.mergedInto);
      else applyWorkstreamDeleted(event.workstreamId);
      return;
    }
    case "workstream.item.upserted": {
      applyWorkstreamItemUpserted(event.workstreamId, event.item, event.workstream);
      return;
    }
    case "workstream.item.deleted": {
      applyWorkstreamItemDeleted(event.workstreamId, event.itemId, event.workstream);
      return;
    }
    case "workstream.items.reordered": {
      applyWorkstreamItemsReordered(
        event.workstreamId,
        event.itemOrders,
        event.workstream,
        event.updatedAt,
      );
      return;
    }
    case "workstream.threads.updated": {
      applyWorkstreamThreadsUpdated(
        event.workstreamId,
        event.threads,
        event.workstream,
        event.coordinatorThread,
      );
      return;
    }
    case "workstream.thread.updated": {
      applyWorkstreamThreadUpdated(event.workstreamId, event.thread);
      return;
    }
    case "threadAccess.updated": {
      applyThreadAccessUpdated(event.access);
      return;
    }
    case "accessRequest.updated": {
      const existing = accessRequests.find((item) => item.id === event.request.id);
      const selfUserId = currentSelfUserId();
      const isNewIncomingPending =
        event.request.status === "pending" &&
        selfUserId !== null &&
        event.request.ownerUserId === selfUserId &&
        (!existing || existing.status !== "pending");
      applyAccessRequestUpdated(event.request);
      if (isNewIncomingPending) {
        for (const cb of accessRequestCreatedListeners) {
          cb(event.request);
        }
      }
      return;
    }
    case "promptSuggestion.updated": {
      const existing = promptSuggestions.find((item) => item.id === event.suggestion.id);
      const selfUserId = currentSelfUserId();
      const isNewIncomingPending =
        event.suggestion.status === "pending" &&
        selfUserId !== null &&
        event.suggestion.ownerUserId === selfUserId &&
        event.suggestion.authorUserId !== selfUserId &&
        (!existing || existing.status !== "pending");
      applyPromptSuggestionUpdated(event.suggestion);
      if (isNewIncomingPending) {
        for (const cb of promptSuggestionCreatedListeners) {
          cb(event.suggestion);
        }
      }
      return;
    }
    case "mention.created": {
      const existingIndex = mentions.findIndex((item) => item.id === event.mention.id);
      if (existingIndex === -1) {
        mentions = [event.mention, ...mentions];
      } else {
        const copy = mentions.slice();
        copy[existingIndex] = event.mention;
        mentions = copy;
      }
      mentionsHydrated = true;
      unreadMentionCount = event.unreadCount;
      notifyListeners();
      if (existingIndex === -1) {
        for (const cb of mentionCreatedListeners) {
          cb(event.mention);
        }
      }
      return;
    }
    case "mentions.read": {
      applyMentionsRead({
        mentionIds: event.mentionIds,
        all: event.all,
        unreadCount: event.unreadCount,
      });
      return;
    }
    case "task.suggested": {
      applyTaskSuggested(event.task);
      return;
    }
    case "task.suggestion.removed": {
      applyTaskSuggestionRemoved(event.workstreamId, event.itemId);
      return;
    }
    case "task.updated": {
      applyTaskUpdated(event.task);
      return;
    }
    case "task.deleted": {
      applyTaskDeleted(event.workstreamId, event.itemId);
      return;
    }
    case "task.due": {
      applyTaskUpdated(event.task);
      for (const cb of taskDueListeners) {
        cb(event.task);
      }
      return;
    }
    case "pong": {
      return;
    }
  }
}

function scheduleReconnect(): void {
  if (!shouldBeActive() || reconnectTimer !== null) return;
  const delayMs = Math.min(
    MAX_RECONNECT_DELAY_MS,
    INITIAL_RECONNECT_DELAY_MS * 2 ** reconnectAttempt,
  );
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnected();
  }, delayMs);
}

/** Whether an answer may still be stored: the data was not cleared, nor sent anew by the socket. */
function trackLoad(): () => boolean {
  const epoch = storeEpoch;
  const snapshots = snapshotsReceived;
  return () => epoch === storeEpoch && snapshots === snapshotsReceived;
}

function loadOrgMachineStatuses(options?: { readonly force?: boolean }): Promise<void> {
  if (machineStatusesFetchInFlight) return Promise.resolve();
  if (!options?.force && machineStatusesByKey.size > 0) return Promise.resolve();
  machineStatusesFetchInFlight = true;
  const stillValid = trackLoad();
  return listOrgMachineStatuses()
    .then((result) => {
      if (!stillValid()) return;
      if (result.ok) {
        applyMachineStatusesSnapshot(result.data.machines);
        notifyListeners();
      }
    })
    .finally(() => {
      machineStatusesFetchInFlight = false;
    });
}

/** Loads what the live socket would have sent, except presence, which only it has. */
function loadOverHttp(options?: { readonly force?: boolean }): void {
  if (!shouldBeActive()) return;
  void loadWorkstreams(options);
  void loadCloudProjects(options);
  void loadCloudMemories(options);
  void loadCloudReviews(options);
  void loadOrgMachineStatuses(options);
  void loadMentions(options);
  void loadAccessRequests(options);
  void loadPromptSuggestions(options);
  void loadOrgTasks(options);
}

/**
 * A server that cannot reach Dockyard 7's live socket, such as the one inside the browser, accepts
 * the page's socket and then closes it cleanly. HTTP still works there, so it stands in.
 */
function refreshWithoutLiveSocket(): void {
  const now = Date.now();
  const force =
    now - lastHttpRefreshAt >= HTTP_REFRESH_INTERVAL_MS &&
    globalThis.document?.visibilityState !== "hidden";
  if (force) lastHttpRefreshAt = now;
  loadOverHttp({ force });
}

function ensureConnected(): void {
  if (!shouldBeActive()) {
    closeSocket();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (pendingConnect !== null) return;
  if (typeof WebSocket === "undefined") {
    loadOverHttp();
    return;
  }

  const attempt = Symbol("connect");
  pendingConnect = attempt;
  withDockyardSocketUrl("/api/dockyard/live/ws", (url) => {
    if (pendingConnect !== attempt) return;
    pendingConnect = null;
    openLiveSocket(url);
  });
}

function clearPongTimeout(): void {
  if (pongTimeoutTimer !== null) {
    clearTimeout(pongTimeoutTimer);
    pongTimeoutTimer = null;
  }
}

function sendPingWithTimeout(socket: WebSocket, epoch: number): void {
  if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
  if (!sendWsMessage({ type: "ping" })) return;
  if (pongTimeoutTimer !== null) return;
  pongTimeoutTimer = setTimeout(() => {
    pongTimeoutTimer = null;
    if (ws !== socket || epoch !== storeEpoch) return;
    closeSocket();
    if (shouldBeActive()) {
      reconnectAttempt = 0;
      ensureConnected();
    }
  }, PONG_TIMEOUT_MS);
}

function openLiveSocket(url: string | null): void {
  let socket: WebSocket;
  try {
    if (url === null) throw new Error("No live socket address");
    socket = new WebSocket(url);
  } catch {
    loadOverHttp();
    scheduleReconnect();
    return;
  }

  ws = socket;
  const epoch = storeEpoch;
  let live = false;

  socket.onopen = () => {
    if (ws !== socket || epoch !== storeEpoch) return;
    clearPongTimeout();
    lastSentPresenceJson = null;
    flushPresenceNow(true);
    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      sendPingWithTimeout(socket, epoch);
    }, HEARTBEAT_INTERVAL_MS);
  };

  socket.onmessage = (messageEvent) => {
    if (ws !== socket || epoch !== storeEpoch) return;
    clearPongTimeout();
    if (typeof messageEvent.data !== "string") return;
    live = true;
    reconnectAttempt = 0;
    try {
      const parsed = JSON.parse(messageEvent.data) as MultiplayerLiveServerEvent;
      if (parsed && typeof parsed.type === "string") {
        handleServerEvent(parsed);
      }
    } catch {
      // ignore malformed payloads
    }
  };

  socket.onerror = () => {
    if (ws !== socket || epoch !== storeEpoch) return;
    loadOverHttp();
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (epoch === storeEpoch && shouldBeActive()) {
      if (!live) refreshWithoutLiveSocket();
      scheduleReconnect();
    }
  };
}

function handleDockyardContextChange(): void {
  const ctx = getDockyardContextSnapshot();
  const nextOrgId = ctx?.activeOrg.orgId ?? null;
  const nextUserId = ctx?.user.userId ?? null;

  if (nextUserId !== activeUserId || nextOrgId !== activeOrgId) {
    activeUserId = nextUserId;
    activeOrgId = nextOrgId;
    closeSocket();
    clearCachedData();
    notifyListeners();
  }
  ensureConnected();
}

function handlePageResume(forceReplace: boolean): void {
  if (!shouldBeActive()) return;
  if (forceReplace && ws !== null) {
    // iOS Safari silently drops suspended WebSockets without delivering onclose; replace after long suspension.
    closeSocket();
    reconnectAttempt = 0;
    ensureConnected();
    return;
  }
  if (ws === null || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempt = 0;
    ensureConnected();
    return;
  }
  if (ws.readyState === WebSocket.OPEN) {
    sendPingWithTimeout(ws, storeEpoch);
  }
}

function attachLifecycleListeners(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      hiddenAtMs = Date.now();
      return;
    }
    if (document.visibilityState === "visible") {
      const longHidden = hiddenAtMs !== null && Date.now() - hiddenAtMs >= LONG_HIDDEN_RECONNECT_MS;
      hiddenAtMs = null;
      handlePageResume(longHidden);
    }
  };
  const onPageHide = () => {
    hiddenAtMs = Date.now();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    const longHidden =
      event.persisted ||
      (hiddenAtMs !== null && Date.now() - hiddenAtMs >= LONG_HIDDEN_RECONNECT_MS);
    hiddenAtMs = null;
    if (document.visibilityState === "visible") {
      handlePageResume(longHidden);
    }
  };
  const onOnline = () => {
    handlePageResume(false);
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("online", onOnline);
  return () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("online", onOnline);
  };
}

function ensureStoreStarted(): void {
  if (unsubscribeContext === null) {
    unsubscribeContext = subscribeDockyardContext(handleDockyardContextChange);
    unsubscribeLifecycle = attachLifecycleListeners();
    handleDockyardContextChange();
  }
}

function maybeStopStore(): void {
  if (listeners.size === 0 && machineStatusListeners.size === 0) {
    unsubscribeContext?.();
    unsubscribeContext = null;
    unsubscribeLifecycle?.();
    unsubscribeLifecycle = null;
    hiddenAtMs = null;
    closeSocket();
  }
}

export function subscribeMultiplayerLiveStore(listener: () => void): () => void {
  listeners.add(listener);
  ensureStoreStarted();
  return () => {
    listeners.delete(listener);
    maybeStopStore();
  };
}

export function subscribeOrgMachineStatuses(listener: () => void): () => void {
  machineStatusListeners.add(listener);
  ensureStoreStarted();
  return () => {
    machineStatusListeners.delete(listener);
    maybeStopStore();
  };
}

export function getOwnOrgMachineOnlineSnapshot(): ReadonlyMap<string, boolean> {
  return ownMachineOnlineByEnvironmentId;
}

export interface OwnOrgMachineDirectoryChange {
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

export function onOrgMachineOnline(listener: (environmentId: string) => void): () => void {
  machineOnlineListeners.add(listener);
  return () => {
    machineOnlineListeners.delete(listener);
  };
}

export function onOwnOrgMachineDirectoryChanged(
  listener: (change: OwnOrgMachineDirectoryChange) => void,
): () => void {
  machineDirectoryListeners.add(listener);
  return () => {
    machineDirectoryListeners.delete(listener);
  };
}

export function getWorkstreamsSnapshot(): ReadonlyArray<WorkstreamSummary> {
  return workstreamCache.list;
}

function getKnownWorkstreamIdsSnapshot(): ReadonlySet<string> {
  const list = workstreamCache.list;
  if (
    cachedKnownWorkstreamIdsList === list &&
    cachedKnownWorkstreamIdsMergedSize === mergedInto.size
  ) {
    return cachedKnownWorkstreamIds;
  }
  cachedKnownWorkstreamIdsList = list;
  cachedKnownWorkstreamIdsMergedSize = mergedInto.size;
  if (list.length === 0) {
    cachedKnownWorkstreamIds = EMPTY_KNOWN_WORKSTREAM_IDS;
    return cachedKnownWorkstreamIds;
  }
  const next = new Set<string>();
  for (const workstream of list) {
    next.add(workstream.id);
  }
  for (const [sourceId, targetId] of mergedInto) {
    if (next.has(targetId)) next.add(sourceId);
  }
  if (
    next.size === cachedKnownWorkstreamIds.size &&
    [...next].every((id) => cachedKnownWorkstreamIds.has(id))
  ) {
    return cachedKnownWorkstreamIds;
  }
  cachedKnownWorkstreamIds = next;
  return cachedKnownWorkstreamIds;
}

export function getWorkstreamTitlesSnapshot(): ReadonlyMap<string, string> {
  const list = workstreamCache.list;
  if (cachedWorkstreamTitlesList === list && cachedWorkstreamTitlesMergedSize === mergedInto.size) {
    return cachedWorkstreamTitles;
  }
  cachedWorkstreamTitlesList = list;
  cachedWorkstreamTitlesMergedSize = mergedInto.size;
  if (list.length === 0) {
    cachedWorkstreamTitles = EMPTY_WORKSTREAM_TITLES;
    return cachedWorkstreamTitles;
  }
  const next = new Map<string, string>();
  for (const workstream of list) {
    next.set(workstream.id, workstream.title.trim() || workstream.id);
  }
  for (const [sourceId, targetId] of mergedInto) {
    const title = next.get(targetId);
    if (title !== undefined) next.set(sourceId, title);
  }
  if (next.size === cachedWorkstreamTitles.size) {
    let unchanged = true;
    for (const [id, title] of next) {
      if (cachedWorkstreamTitles.get(id) !== title) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return cachedWorkstreamTitles;
  }
  cachedWorkstreamTitles = next;
  return cachedWorkstreamTitles;
}

function getWorkstreamsHydratedSnapshot(): boolean {
  return workstreamCache.hydrated;
}

function getWorkstreamByIdSnapshot(workstreamId: string | null): WorkstreamSummary | null {
  if (!workstreamId) return null;
  return workstreamCache.list.find((workstream) => workstream.id === workstreamId) ?? null;
}

function getCloudProjectsSnapshot(): ReadonlyArray<CloudProject> {
  return cloudProjectsCache.list;
}

function getCloudMemoriesSnapshot(): ReadonlyArray<CloudMemory> {
  return cloudMemoriesCache.list;
}

function getCloudReviewsSnapshot(): ReadonlyArray<CloudReview> {
  return cloudReviewsCache.list;
}

export async function createCloudMemoryOptimistic(input: CloudMemoryCreateInput) {
  const ctx = getDockyardContextSnapshot();
  const actorUserId = ctx?.user.userId ?? activeUserId ?? "";
  const actorDisplayName = ctx?.user.displayName ?? ctx?.user.githubLogin ?? actorUserId;
  const actorAvatarUrl = ctx?.user.avatarUrl ?? null;
  const targetMember = input.targetUserId
    ? ctx?.members.find((member) => member.userId === input.targetUserId)
    : undefined;
  const handle = cloudMemoriesCache.beginOptimisticCreate(input, {
    userId: actorUserId,
    displayName: actorDisplayName,
    avatarUrl: actorAvatarUrl,
    targetUserDisplayName: targetMember?.displayName ?? targetMember?.login ?? null,
  });
  const result = await createCloudMemory(input);
  if (result.ok) {
    handle.commit(result.data.memory);
  } else {
    handle.rollback();
  }
  return result;
}

export async function updateCloudMemoryOptimistic(memoryId: string, patch: CloudMemoryUpdatePatch) {
  const ctx = getDockyardContextSnapshot();
  const actorUserId = ctx?.user.userId ?? activeUserId ?? "";
  const actorDisplayName = ctx?.user.displayName ?? ctx?.user.githubLogin ?? actorUserId;
  const handle = cloudMemoriesCache.beginOptimisticUpdate(memoryId, patch, {
    userId: actorUserId,
    displayName: actorDisplayName,
  });
  const result = await updateCloudMemory(memoryId, patch);
  if (result.ok) {
    handle.commit(result.data.memory);
  } else {
    handle.rollback();
  }
  return result;
}

export async function archiveCloudMemoryOptimistic(memoryId: string, reason?: string) {
  const handle = cloudMemoriesCache.beginOptimisticArchive(memoryId, reason ?? null);
  const result = await archiveCloudMemory(memoryId, reason);
  if (result.ok) {
    handle.commit(result.data.memory);
  } else {
    handle.rollback();
  }
  return result;
}

export async function restoreCloudMemoryOptimistic(memoryId: string) {
  const handle = cloudMemoriesCache.beginOptimisticRestore(memoryId);
  const result = await restoreCloudMemory(memoryId);
  if (result.ok) {
    handle.commit(result.data.memory);
  } else {
    handle.rollback();
  }
  return result;
}

export async function deleteCloudMemoryOptimistic(memoryId: string) {
  const handle = cloudMemoriesCache.beginOptimisticDelete(memoryId);
  const result = await deleteCloudMemory(memoryId);
  if (result.ok) {
    handle.commit();
  } else {
    handle.rollback();
  }
  return result;
}

export async function importCloudMemoriesAndApply(entries: ReadonlyArray<CloudMemoryImportEntry>) {
  const result = await importCloudMemories(entries);
  if (result.ok && result.data.imported.length > 0) {
    cloudMemoriesCache.applyDelta(result.data.imported);
  }
  return result;
}
export async function createCloudProjectOptimistic(input: CloudProjectCreateInput) {
  const handle = cloudProjectsCache.beginOptimisticCreate(input);
  const result = await createCloudProject(input);
  if (result.ok) {
    handle.commit(result.data.project);
  } else {
    handle.rollback();
  }
  return result;
}

export async function updateCloudProjectOptimistic(
  projectId: string,
  patch: CloudProjectUpdatePatch,
) {
  const handle = cloudProjectsCache.beginOptimisticUpdate(projectId, patch);
  const result = await updateCloudProject(projectId, patch);
  if (result.ok) {
    handle.commit(result.data.project);
  } else {
    handle.rollback();
  }
  return result;
}

export async function bindCloudProjectCheckoutOptimistic(
  projectId: string,
  input: CloudProjectCheckoutBindInput,
) {
  const ctx = getDockyardContextSnapshot();
  const ownerUserId = ctx?.user.userId ?? activeUserId ?? "";
  const ownerDisplayName = ctx?.user.displayName ?? ctx?.user.githubLogin ?? ownerUserId;
  const handle = cloudProjectsCache.beginOptimisticBindCheckout(projectId, {
    id: cloudProjectCheckoutId(projectId, input.environmentId, input.localProjectId),
    cloudProjectId: projectId,
    environmentId: input.environmentId,
    localProjectId: input.localProjectId,
    ownerUserId,
    ownerDisplayName,
    machineLabel: input.machineLabel ?? null,
    workspaceRoot: input.workspaceRoot ?? null,
    repoCanonicalKey: input.repoCanonicalKey ?? null,
    repoFullName: input.repoFullName ?? null,
    defaultBranch: input.defaultBranch ?? null,
    bindingSource: "manual",
    updatedAt: Date.now(),
  });
  const result = await bindCloudProjectCheckout(projectId, input);
  if (result.ok) {
    handle.commit(result.data.project, result.data.previousProject);
  } else {
    handle.rollback();
  }
  return result;
}

export async function unbindCloudProjectCheckoutOptimistic(
  projectId: string,
  input: { readonly environmentId: string; readonly localProjectId: string },
) {
  const handle = cloudProjectsCache.beginOptimisticUnbindCheckout(
    projectId,
    input.environmentId,
    input.localProjectId,
  );
  const result = await unbindCloudProjectCheckout(projectId, input);
  if (result.ok) {
    handle.commit(result.data.project);
  } else {
    handle.rollback();
  }
  return result;
}

export function getWorkstreamDetailSnapshot(workstreamId: string | null): WorkstreamDetailState {
  if (!workstreamId) return EMPTY_WORKSTREAM_DETAIL_STATE;
  return workstreamCache.details.get(workstreamId) ?? EMPTY_WORKSTREAM_DETAIL_STATE;
}

function getWorkstreamDetailsSnapshot(): ReadonlyMap<string, WorkstreamDetailState> {
  return workstreamCache.detailsSnapshot;
}

export function getOnlineOrgPeersSnapshot(): ReadonlyArray<OrgPresencePeer> {
  return onlineOrgPeersSnapshot;
}

export function getWorkstreamPeersSnapshot(workstreamId: string): ReadonlyArray<OrgPresencePeer> {
  return peersByWorkstreamId.get(workstreamId) ?? EMPTY_PEERS;
}

export function getThreadPeersSnapshot(threadId: string): ReadonlyArray<OrgPresencePeer> {
  return peersByThreadId.get(threadId) ?? EMPTY_PEERS;
}

export function getThreadTypingPeersSnapshot(threadId: string): ReadonlyArray<OrgPresencePeer> {
  return typingPeersByThreadId.get(threadId) ?? EMPTY_PEERS;
}

export function getThreadAccessSnapshot(threadId: string): ThreadAccessSummary | null | undefined {
  return threadAccessById.get(threadId);
}

export function getSharedThreadsSnapshot(): ReadonlyArray<ThreadAccessSummary> {
  return sharedThreadsSnapshot;
}

export function getIncomingAccessRequestsSnapshot(): ReadonlyArray<OrgThreadAccessRequest> {
  return incomingAccessRequestsSnapshot;
}

export function getOutgoingAccessRequestForThreadSnapshot(
  threadId: string,
): OrgThreadAccessRequest | null {
  return outgoingAccessRequestByThreadId.get(threadId) ?? null;
}

export function getThreadPromptSuggestionsSnapshot(
  threadId: string,
): ReadonlyArray<OrgThreadPromptSuggestion> {
  return promptSuggestionsByThreadId.get(threadId) ?? EMPTY_PROMPT_SUGGESTIONS;
}

export function getIncomingPromptSuggestionsSnapshot(): ReadonlyArray<OrgThreadPromptSuggestion> {
  return incomingPromptSuggestionsSnapshot;
}

export function getOrgPickupTasksSnapshot(): ReadonlyArray<OrgPickupableTask> {
  return pickupTasks;
}

export function getPendingTaskSuggestionsSnapshot(
  sourceThreadId?: string | null,
): ReadonlyArray<OrgPickupableTask> {
  if (sourceThreadId) {
    return pendingSuggestionsBySourceThreadId.get(sourceThreadId) ?? EMPTY_ORG_TASKS;
  }
  return pendingTaskSuggestions;
}

export function getActiveClaimedTasksForThreadSnapshot(
  threadId: string | null | undefined,
): ReadonlyArray<OrgPickupableTask> {
  if (!threadId) return EMPTY_ORG_TASKS;
  return activeClaimedTasksByThreadId.get(threadId) ?? EMPTY_ORG_TASKS;
}

export function getActivePresenceSnapshot(): {
  readonly workstreamId: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
} {
  const top = presenceStack.at(-1);
  return {
    workstreamId: top?.workstreamId ?? null,
    environmentId: top?.environmentId ?? null,
    threadId: top?.threadId ?? null,
  };
}

export function getFollowingUserIdSnapshot(): string | null {
  return followingUserId;
}

export function getFollowingPeerSnapshot(): OrgPresencePeer | null {
  return followingPeerSnapshot;
}

export function getMentionsSnapshot(): ReadonlyArray<OrgMentionNotification> {
  return mentions;
}

export function getUnreadMentionCountSnapshot(): number {
  return unreadMentionCount;
}

export function subscribeMentionCreated(cb: (mention: OrgMentionNotification) => void): () => void {
  mentionCreatedListeners.add(cb);
  return () => {
    mentionCreatedListeners.delete(cb);
  };
}

export function subscribeAccessRequestCreated(
  cb: (request: OrgThreadAccessRequest) => void,
): () => void {
  accessRequestCreatedListeners.add(cb);
  return () => {
    accessRequestCreatedListeners.delete(cb);
  };
}

export function subscribePromptSuggestionCreated(
  cb: (suggestion: OrgThreadPromptSuggestion) => void,
): () => void {
  promptSuggestionCreatedListeners.add(cb);
  return () => {
    promptSuggestionCreatedListeners.delete(cb);
  };
}

export function subscribeTaskDue(cb: (task: OrgPickupableTask) => void): () => void {
  taskDueListeners.add(cb);
  return () => {
    taskDueListeners.delete(cb);
  };
}

function isWorkstreamKnownClosed(workstreamId: string): boolean {
  const ws = workstreamCache.list.find((entry) => entry.id === workstreamId);
  return ws !== undefined && isClosedWorkstreamStatus(ws.status);
}

export function applyTaskSuggested(task: OrgPickupableTask): void {
  if (isWorkstreamKnownClosed(task.workstreamId)) {
    pendingTaskSuggestions = removeOrgTaskFromList(
      pendingTaskSuggestions,
      task.workstreamId,
      task.item.id,
    );
    pickupTasks = removeOrgTaskFromList(pickupTasks, task.workstreamId, task.item.id);
  } else {
    pendingTaskSuggestions = upsertOrgTaskInList(pendingTaskSuggestions, task);
    pickupTasks = removeOrgTaskFromList(pickupTasks, task.workstreamId, task.item.id);
  }
  orgTasksHydrated = true;
  rebuildTaskIndexes();
  notifyListeners();
}

export function applyTaskSuggestionRemoved(workstreamId: string, itemId: string): void {
  const next = removeOrgTaskFromList(pendingTaskSuggestions, workstreamId, itemId);
  if (next === pendingTaskSuggestions) return;
  pendingTaskSuggestions = next;
  rebuildTaskIndexes();
  notifyListeners();
}

export function applyTaskUpdated(task: OrgPickupableTask): void {
  if (isWorkstreamKnownClosed(task.workstreamId)) {
    pendingTaskSuggestions = removeOrgTaskFromList(
      pendingTaskSuggestions,
      task.workstreamId,
      task.item.id,
    );
    pickupTasks = removeOrgTaskFromList(pickupTasks, task.workstreamId, task.item.id);
  } else if (task.item.filingState === "pending") {
    pendingTaskSuggestions = upsertOrgTaskInList(pendingTaskSuggestions, task);
    pickupTasks = removeOrgTaskFromList(pickupTasks, task.workstreamId, task.item.id);
  } else {
    pendingTaskSuggestions = removeOrgTaskFromList(
      pendingTaskSuggestions,
      task.workstreamId,
      task.item.id,
    );
    if (task.item.status === "done") {
      pickupTasks = removeOrgTaskFromList(pickupTasks, task.workstreamId, task.item.id);
    } else {
      pickupTasks = sortPickupTasks(upsertOrgTaskInList(pickupTasks, task));
    }
  }
  orgTasksHydrated = true;
  workstreamCache.item(task.workstreamId, task.item.id, task.item);
  rebuildTaskIndexes();
  notifyListeners();
}

export function applyTaskDeleted(workstreamId: string, itemId: string): void {
  pickupTasks = removeOrgTaskFromList(pickupTasks, workstreamId, itemId);
  pendingTaskSuggestions = removeOrgTaskFromList(pendingTaskSuggestions, workstreamId, itemId);
  workstreamCache.item(workstreamId, itemId, null);
  rebuildTaskIndexes();
  notifyListeners();
}

export async function loadOrgTasks(options?: { readonly force?: boolean }): Promise<void> {
  if ((!options?.force && orgTasksHydrated) || orgTasksFetchInFlight) return;
  const isCurrent = trackLoad();
  orgTasksFetchInFlight = true;
  const result = await listOrgTasks();
  orgTasksFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    pickupTasks = sortPickupTasks(dedupeOrgTasks(result.data.tasks));
    pendingTaskSuggestions = dedupeOrgTasks(result.data.pendingSuggestions);
    orgTasksHydrated = true;
    rebuildTaskIndexes();
    notifyListeners();
  }
}

export function applyMentionsRead(input: {
  readonly mentionId?: string | undefined;
  readonly mentionIds?: ReadonlyArray<string> | undefined;
  readonly threadId?: string | undefined;
  readonly workstreamId?: string | undefined;
  readonly all?: boolean | undefined;
  readonly unreadCount?: number | undefined;
}): void {
  const idSet = new Set<string>();
  if (input.mentionId) idSet.add(input.mentionId);
  if (input.mentionIds) {
    for (const id of input.mentionIds) idSet.add(id);
  }
  const now = Date.now();
  let changed = false;
  const nextMentions = mentions.map((item) => {
    if (item.readAt !== null) return item;
    if (
      input.all ||
      idSet.has(item.id) ||
      (input.threadId !== undefined &&
        item.targetKind === "thread" &&
        item.threadId === input.threadId) ||
      (input.workstreamId !== undefined &&
        item.targetKind === "workstream" &&
        item.workstreamId === input.workstreamId)
    ) {
      changed = true;
      return { ...item, readAt: now };
    }
    return item;
  });
  const nextUnread =
    input.unreadCount !== undefined
      ? input.unreadCount
      : changed
        ? countUnreadMentions(nextMentions)
        : unreadMentionCount;
  if (!changed && nextUnread === unreadMentionCount) return;
  if (changed) {
    mentions = nextMentions;
  }
  unreadMentionCount = nextUnread;
  notifyListeners();
}

export function applyAccessRequestUpdated(request: OrgThreadAccessRequest): void {
  const index = accessRequests.findIndex((item) => item.id === request.id);
  if (index === -1) {
    accessRequests = [request, ...accessRequests];
  } else {
    const copy = accessRequests.slice();
    copy[index] = request;
    accessRequests = copy;
  }
  accessRequestsHydrated = true;
  rebuildAccessRequestIndexes();
  notifyListeners();
}

export async function loadAccessRequests(options?: { readonly force?: boolean }): Promise<void> {
  if ((!options?.force && accessRequestsHydrated) || accessRequestsFetchInFlight) return;
  const isCurrent = trackLoad();
  accessRequestsFetchInFlight = true;
  const result = await listAccessRequests();
  accessRequestsFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    accessRequests = result.data.requests;
    accessRequestsHydrated = true;
    rebuildAccessRequestIndexes();
    notifyListeners();
  }
}

export function applyPromptSuggestionUpdated(suggestion: OrgThreadPromptSuggestion): void {
  const index = promptSuggestions.findIndex((item) => item.id === suggestion.id);
  if (index === -1) {
    promptSuggestions = [suggestion, ...promptSuggestions];
  } else {
    const copy = promptSuggestions.slice();
    copy[index] = suggestion;
    promptSuggestions = copy;
  }
  rebuildPromptSuggestionIndexes();
  notifyListeners();
}

export async function loadPromptSuggestions(options?: { readonly force?: boolean }): Promise<void> {
  if ((!options?.force && promptSuggestionsHydrated) || promptSuggestionsFetchInFlight) return;
  const isCurrent = trackLoad();
  promptSuggestionsFetchInFlight = true;
  const result = await listPromptSuggestions();
  promptSuggestionsFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    promptSuggestions = dedupePromptSuggestions(result.data.suggestions);
    promptSuggestionsHydrated = true;
    rebuildPromptSuggestionIndexes();
    notifyListeners();
  }
}

export async function loadThreadPromptSuggestions(threadId: string): Promise<void> {
  if (threadPromptSuggestionsInFlight.has(threadId)) return;
  const epoch = storeEpoch;
  threadPromptSuggestionsInFlight.add(threadId);
  const result = await listThreadPromptSuggestions(threadId);
  threadPromptSuggestionsInFlight.delete(threadId);
  if (epoch !== storeEpoch) return;
  if (result.ok) {
    const incomingIds = new Set(result.data.suggestions.map((item) => item.id));
    const remaining = promptSuggestions.filter(
      (item) => item.threadId !== threadId && !incomingIds.has(item.id),
    );
    promptSuggestions = dedupePromptSuggestions([...remaining, ...result.data.suggestions]);
    rebuildPromptSuggestionIndexes();
    notifyListeners();
  }
}

async function loadWorkstreams(options?: { readonly force?: boolean }): Promise<void> {
  if ((!options?.force && workstreamCache.hydrated) || workstreamsFetchInFlight) return;
  const isCurrent = trackLoad();
  workstreamsFetchInFlight = true;
  const cache = workstreamCache;
  const result = await listWorkstreams();
  if (cache !== workstreamCache) return;
  workstreamsFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    workstreamCache.snapshot(result.data.workstreams, shownWorkstreams());
    notifyListeners();
  }
}

async function loadCloudProjects(options?: { readonly force?: boolean }): Promise<void> {
  if ((!options?.force && cloudProjectsCache.hydrated) || cloudProjectsFetchInFlight) return;
  const isCurrent = trackLoad();
  cloudProjectsFetchInFlight = true;
  const cache = cloudProjectsCache;
  const sinceRevision =
    !options?.force && cache.hydrated && cache.maxSyncRevision > 0
      ? cache.maxSyncRevision
      : undefined;
  const result = await listCloudProjects(
    sinceRevision !== undefined ? { sinceRevision } : undefined,
  );
  if (cache !== cloudProjectsCache) return;
  cloudProjectsFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    if (sinceRevision !== undefined) {
      cloudProjectsCache.applyDelta(result.data.projects);
    } else {
      cloudProjectsCache.snapshot(result.data.projects);
    }
  }
}

export async function loadCloudMemories(options?: {
  readonly force?: boolean;
  readonly includeArchived?: boolean;
}): Promise<void> {
  if (
    (!options?.force && !options?.includeArchived && cloudMemoriesCache.hydrated) ||
    cloudMemoriesFetchInFlight
  ) {
    return;
  }
  const isCurrent = trackLoad();
  cloudMemoriesFetchInFlight = true;
  const cache = cloudMemoriesCache;
  const sinceRevision =
    !options?.force && !options?.includeArchived && cache.hydrated && cache.maxSyncRevision > 0
      ? cache.maxSyncRevision
      : undefined;
  const result = await listCloudMemories({
    ...(options?.includeArchived ? { includeArchived: true } : {}),
    ...(sinceRevision !== undefined ? { sinceRevision } : {}),
  });
  if (cache !== cloudMemoriesCache) return;
  cloudMemoriesFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    if (sinceRevision !== undefined) {
      cloudMemoriesCache.applyDelta(result.data.memories);
    } else {
      cloudMemoriesCache.snapshot(result.data.memories);
    }
  }
}

const scopedCloudReviewFetchesInFlight = new Set<string>();

export async function loadCloudReviews(options?: {
  readonly force?: boolean;
  readonly projectId?: string;
  readonly threadId?: string;
  readonly repo?: string;
  readonly branch?: string;
}): Promise<void> {
  const isScoped = Boolean(
    options?.projectId || options?.threadId || options?.repo || options?.branch,
  );
  if (isScoped) {
    const scopeKey = `${options?.projectId ?? ""}\0${options?.threadId ?? ""}\0${options?.repo ?? ""}\0${options?.branch ?? ""}`;
    if (scopedCloudReviewFetchesInFlight.has(scopeKey)) return;
    const isCurrent = trackLoad();
    const cache = cloudReviewsCache;
    scopedCloudReviewFetchesInFlight.add(scopeKey);
    try {
      const result = await listCloudReviews({
        ...(options?.projectId ? { projectId: options.projectId } : {}),
        ...(options?.threadId ? { threadId: options.threadId } : {}),
        ...(options?.repo ? { repo: options.repo } : {}),
        ...(options?.branch ? { branch: options.branch } : {}),
        limit: 100,
      });
      if (cache !== cloudReviewsCache || !isCurrent()) return;
      if (result.ok) {
        cloudReviewsCache.applyDelta(result.data.reviews);
      }
    } finally {
      scopedCloudReviewFetchesInFlight.delete(scopeKey);
    }
    return;
  }

  if ((!options?.force && cloudReviewsCache.hydrated) || cloudReviewsFetchInFlight) {
    return;
  }
  const isCurrent = trackLoad();
  cloudReviewsFetchInFlight = true;
  const cache = cloudReviewsCache;
  const sinceRevision =
    !options?.force && cache.hydrated && cache.maxSyncRevision > 0
      ? cache.maxSyncRevision
      : undefined;
  const result = await listCloudReviews({
    ...(sinceRevision !== undefined ? { sinceRevision } : {}),
    limit: 100,
  });
  if (cache !== cloudReviewsCache) return;
  cloudReviewsFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    if (sinceRevision !== undefined) {
      cloudReviewsCache.applyDelta(result.data.reviews);
    } else {
      cloudReviewsCache.snapshot(result.data.reviews);
    }
  }
}

export async function loadMentions(options?: { readonly force?: boolean }): Promise<void> {
  if ((!options?.force && mentionsHydrated) || mentionsFetchInFlight) return;
  const isCurrent = trackLoad();
  mentionsFetchInFlight = true;
  const result = await listMentions();
  mentionsFetchInFlight = false;
  if (!isCurrent()) return;
  if (result.ok) {
    mentions = result.data.mentions;
    unreadMentionCount = result.data.unreadCount;
    mentionsHydrated = true;
    notifyListeners();
  }
}

export function pushActivePresence(entry: PresenceEntry): symbol {
  const token = Symbol("presence");
  presenceStack.push({
    token,
    workstreamId: entry.workstreamId ?? null,
    environmentId: entry.environmentId ?? null,
    threadId: entry.threadId ?? null,
  });
  schedulePresenceSend();
  return token;
}

export function popActivePresence(token: symbol): void {
  const index = presenceStack.findIndex((frame) => frame.token === token);
  if (index === -1) return;
  presenceStack.splice(index, 1);
  schedulePresenceSend();
}

export function reportComposerTyping(threadId: string): void {
  if (typingClearTimer !== null) {
    clearTimeout(typingClearTimer);
  }
  const changed = typingThreadId !== threadId;
  typingThreadId = threadId;
  typingClearTimer = setTimeout(() => {
    typingClearTimer = null;
    if (typingThreadId === threadId) {
      typingThreadId = null;
      schedulePresenceSend();
    }
  }, TYPING_TTL_MS);
  if (changed) {
    schedulePresenceSend();
  }
}

export function clearComposerTyping(threadId?: string): void {
  if (threadId !== undefined && typingThreadId !== threadId) return;
  if (typingClearTimer !== null) {
    clearTimeout(typingClearTimer);
    typingClearTimer = null;
  }
  if (typingThreadId === null) return;
  typingThreadId = null;
  schedulePresenceSend();
}

export function startFollowingPeer(userId: string): void {
  if (followingUserId === userId) return;
  followingUserId = userId;
  rebuildPeerIndexes();
  notifyListeners();
}

export function stopFollowingPeer(): void {
  if (followingUserId === null) return;
  followingUserId = null;
  rebuildPeerIndexes();
  notifyListeners();
}

export function applyCloudMemoryUpserted(memory: CloudMemory): void {
  cloudMemoriesCache.upsert(memory);
  notifyListeners();
}

export function applyCloudReviewUpserted(review: CloudReview): void {
  cloudReviewsCache.upsert(review);
  notifyListeners();
}

function syncWorkstreamMetaOnTasks(
  list: ReadonlyArray<OrgPickupableTask>,
  workstream: WorkstreamSummary,
): ReadonlyArray<OrgPickupableTask> {
  let changed = false;
  const next = list.map((entry) => {
    if (entry.workstreamId !== workstream.id) return entry;
    const nextTitle = workstream.title;
    const nextTeamSlug = workstream.teamSlug;
    const nextFailing = workstream.failingCheckCount ?? entry.failingCheckCount;
    const nextTotal = workstream.checkCount ?? entry.totalCheckCount;
    const nextPassing = workstream.passingCheckCount ?? entry.passingCheckCount;
    if (
      entry.workstreamTitle === nextTitle &&
      entry.workstreamTeamSlug === nextTeamSlug &&
      entry.failingCheckCount === nextFailing &&
      entry.totalCheckCount === nextTotal &&
      entry.passingCheckCount === nextPassing
    ) {
      return entry;
    }
    changed = true;
    return {
      ...entry,
      workstreamTitle: nextTitle,
      workstreamTeamSlug: nextTeamSlug,
      failingCheckCount: nextFailing,
      totalCheckCount: nextTotal,
      passingCheckCount: nextPassing,
    };
  });
  return changed ? next : list;
}

function reconcileMentionWorkstreamForItem(
  workstreamId: string,
  itemId: string,
  workstreamTitle: string,
): void {
  let changed = false;
  const next = mentions.map((mention) => {
    if (
      mention.targetKind !== "workstream" ||
      mention.workstreamItemId !== itemId ||
      (mention.workstreamId === workstreamId && mention.targetTitle === workstreamTitle)
    ) {
      return mention;
    }
    changed = true;
    return {
      ...mention,
      workstreamId,
      targetTitle: workstreamTitle,
    };
  });
  if (changed) {
    mentions = next;
  }
}

export function applyWorkstreamUpserted(workstream: WorkstreamSummary): void {
  const previous = workstreamCache.list.find((entry) => entry.id === workstream.id);
  const wasClosed = previous !== undefined && isClosedWorkstreamStatus(previous.status);
  const isNowClosed = isClosedWorkstreamStatus(workstream.status);
  workstreamCache.upsert(workstream);
  let accessChanged = false;
  const nextAccess = new Map(threadAccessById);
  for (const [threadId, access] of threadAccessById) {
    if (!access?.linkedWorkstreams?.length) continue;
    const index = access.linkedWorkstreams.findIndex((ref) => ref.id === workstream.id);
    if (index === -1 || access.linkedWorkstreams[index]?.title === workstream.title) continue;
    const updatedRefs = access.linkedWorkstreams.map((ref) =>
      ref.id === workstream.id ? { id: ref.id, title: workstream.title } : ref,
    );
    nextAccess.set(threadId, { ...access, linkedWorkstreams: updatedRefs });
    accessChanged = true;
  }
  if (accessChanged) {
    threadAccessById = nextAccess;
    rebuildSharedThreadsSnapshot();
  }
  if (isNowClosed) {
    const filteredPickup = pickupTasks.filter((entry) => entry.workstreamId !== workstream.id);
    const filteredPending = pendingTaskSuggestions.filter(
      (entry) => entry.workstreamId !== workstream.id,
    );
    if (
      filteredPickup.length !== pickupTasks.length ||
      filteredPending.length !== pendingTaskSuggestions.length
    ) {
      pickupTasks = filteredPickup.length === 0 ? EMPTY_ORG_TASKS : filteredPickup;
      pendingTaskSuggestions = filteredPending.length === 0 ? EMPTY_ORG_TASKS : filteredPending;
      rebuildTaskIndexes();
    }
  } else {
    const nextPickup = syncWorkstreamMetaOnTasks(pickupTasks, workstream);
    const nextPending = syncWorkstreamMetaOnTasks(pendingTaskSuggestions, workstream);
    if (nextPickup !== pickupTasks || nextPending !== pendingTaskSuggestions) {
      pickupTasks = nextPickup;
      pendingTaskSuggestions = nextPending;
      rebuildTaskIndexes();
    }
    if (wasClosed && orgTasksHydrated) {
      void loadOrgTasks({ force: true });
    }
  }
  notifyListeners();
}

export function applyWorkstreamDeleted(workstreamId: string): void {
  workstreamCache.remove(workstreamId);
  if (workstreamThreadIdsByWorkstream.has(workstreamId)) {
    const nextByWorkstream = new Map(workstreamThreadIdsByWorkstream);
    nextByWorkstream.delete(workstreamId);
    workstreamThreadIdsByWorkstream =
      nextByWorkstream.size === 0 ? EMPTY_WORKSTREAM_THREAD_IDS_MAP : nextByWorkstream;
  }
  const filteredPickup = pickupTasks.filter((entry) => entry.workstreamId !== workstreamId);
  const filteredPending = pendingTaskSuggestions.filter(
    (entry) => entry.workstreamId !== workstreamId,
  );
  if (
    filteredPickup.length !== pickupTasks.length ||
    filteredPending.length !== pendingTaskSuggestions.length
  ) {
    pickupTasks = filteredPickup.length === 0 ? EMPTY_ORG_TASKS : filteredPickup;
    pendingTaskSuggestions = filteredPending.length === 0 ? EMPTY_ORG_TASKS : filteredPending;
    rebuildTaskIndexes();
  }
  let accessChanged = false;
  const nextAccess = new Map(threadAccessById);
  for (const [threadId, access] of threadAccessById) {
    if (!access?.linkedWorkstreams?.some((ref) => ref.id === workstreamId)) continue;
    nextAccess.set(threadId, {
      ...access,
      linkedWorkstreams: access.linkedWorkstreams.filter((ref) => ref.id !== workstreamId),
    });
    accessChanged = true;
  }
  if (accessChanged) {
    threadAccessById = nextAccess;
    rebuildSharedThreadsSnapshot();
  }
  notifyListeners();
}

export function beginOptimisticWorkstreamUpdate(
  workstreamId: string,
  update: (detail: WorkstreamDetail) => WorkstreamDetail,
): OptimisticWorkstreamHandle {
  const cache = workstreamCache;
  const epoch = storeEpoch;
  const handle = cache.beginOptimistic(workstreamId, update);
  return {
    commit: (applyAuthoritative) => {
      if (cache !== workstreamCache || epoch !== storeEpoch) return;
      handle.commit(applyAuthoritative);
    },
    rollback: () => {
      if (cache !== workstreamCache || epoch !== storeEpoch) return;
      handle.rollback();
    },
  };
}

export function applyWorkstreamItemUpserted(
  workstreamId: string,
  item: WorkstreamItemRecord,
  workstream: WorkstreamSummary,
): void {
  workstreamCache.item(workstreamId, item.id, item, workstream);
  if (item.kind === "task") {
    const orgTask: OrgPickupableTask = {
      workstreamId,
      workstreamTitle: workstream.title,
      workstreamTeamSlug: workstream.teamSlug,
      failingCheckCount: workstream.failingCheckCount ?? 0,
      totalCheckCount: workstream.checkCount ?? 0,
      passingCheckCount: workstream.passingCheckCount ?? 0,
      item,
    };
    if (item.filingState === "pending") {
      pendingTaskSuggestions = upsertOrgTaskInList(pendingTaskSuggestions, orgTask);
      pickupTasks = removeOrgTaskFromList(pickupTasks, workstreamId, item.id);
    } else {
      pendingTaskSuggestions = removeOrgTaskFromList(pendingTaskSuggestions, workstreamId, item.id);
      if (item.status === "done" || isClosedWorkstreamStatus(workstream.status)) {
        pickupTasks = removeOrgTaskFromList(pickupTasks, workstreamId, item.id);
      } else {
        pickupTasks = sortPickupTasks(upsertOrgTaskInList(pickupTasks, orgTask));
      }
    }
    rebuildTaskIndexes();
  } else if (item.kind === "check") {
    const nextPickup = syncWorkstreamMetaOnTasks(pickupTasks, workstream);
    const nextPending = syncWorkstreamMetaOnTasks(pendingTaskSuggestions, workstream);
    if (nextPickup !== pickupTasks || nextPending !== pendingTaskSuggestions) {
      pickupTasks = nextPickup;
      pendingTaskSuggestions = nextPending;
      rebuildTaskIndexes();
    }
  }
  reconcileMentionWorkstreamForItem(workstreamId, item.id, workstream.title);
  notifyListeners();
}

export function applyWorkstreamItemDeleted(
  workstreamId: string,
  itemId: string,
  workstream: WorkstreamSummary,
): void {
  workstreamCache.item(workstreamId, itemId, null, workstream);
  const nextPickup = syncWorkstreamMetaOnTasks(
    removeOrgTaskFromList(pickupTasks, workstreamId, itemId),
    workstream,
  );
  const nextPending = syncWorkstreamMetaOnTasks(
    removeOrgTaskFromList(pendingTaskSuggestions, workstreamId, itemId),
    workstream,
  );
  if (nextPickup !== pickupTasks || nextPending !== pendingTaskSuggestions) {
    pickupTasks = nextPickup;
    pendingTaskSuggestions = nextPending;
    rebuildTaskIndexes();
  }
  notifyListeners();
}

export function applyWorkstreamItemsReordered(
  workstreamId: string,
  itemOrders: ReadonlyArray<{ readonly id: string; readonly sortOrder: number }>,
  workstream: WorkstreamSummary,
  updatedAt?: number,
): void {
  const accepted = workstreamCache.reorderItems(workstreamId, itemOrders, workstream, updatedAt);
  if (!accepted) return;
  if (itemOrders.length > 0 && pickupTasks.length > 0) {
    const orderById = new Map(itemOrders.map((entry) => [entry.id, entry.sortOrder]));
    let changed = false;
    const nextPickup = pickupTasks.map((entry) => {
      if (entry.workstreamId !== workstreamId) return entry;
      const nextOrder = orderById.get(entry.item.id);
      if (nextOrder === undefined) return entry;
      const nextUpdatedAt =
        typeof updatedAt === "number" && Number.isFinite(updatedAt)
          ? updatedAt
          : entry.item.updatedAt;
      if (entry.item.sortOrder === nextOrder && entry.item.updatedAt === nextUpdatedAt) {
        return entry;
      }
      changed = true;
      return {
        ...entry,
        item: {
          ...entry.item,
          sortOrder: nextOrder,
          ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
        },
      };
    });
    if (changed) {
      pickupTasks = sortPickupTasks(nextPickup);
      rebuildTaskIndexes();
    }
  }
  notifyListeners();
}

export function applyWorkstreamThreadsUpdated(
  workstreamId: string,
  threads: ReadonlyArray<WorkstreamLinkedThread>,
  workstream: WorkstreamSummary,
  coordinatorThread?: WorkstreamLinkedThread | null,
): void {
  workstreamCache.upsert(workstream, (detail) => ({
    ...detail,
    threads,
    ...(coordinatorThread !== undefined ? { coordinatorThread } : {}),
  }));
  const linkedThreadIds = new Set(
    threads.filter((thread) => thread.myRole !== "none").map((thread) => thread.threadId),
  );
  if (coordinatorThread && coordinatorThread.myRole !== "none") {
    linkedThreadIds.add(coordinatorThread.threadId);
  }
  const coordinator = workstream.coordinator ?? null;
  if (coordinator?.threadId && coordinator.leaseState !== "released") {
    linkedThreadIds.add(coordinator.threadId);
  }
  const nextByWorkstream = new Map(workstreamThreadIdsByWorkstream);
  if (linkedThreadIds.size > 0) {
    nextByWorkstream.set(workstreamId, linkedThreadIds);
  } else {
    nextByWorkstream.delete(workstreamId);
  }
  workstreamThreadIdsByWorkstream =
    nextByWorkstream.size === 0 ? EMPTY_WORKSTREAM_THREAD_IDS_MAP : nextByWorkstream;
  let accessChanged = false;
  const nextAccess = new Map(threadAccessById);
  for (const [threadId, access] of threadAccessById) {
    if (!access) continue;
    const currentRefs = access.linkedWorkstreams ?? [];
    const hasWorkstream = currentRefs.some((ref) => ref.id === workstreamId);
    if (linkedThreadIds.has(threadId)) {
      if (!hasWorkstream) {
        nextAccess.set(threadId, {
          ...access,
          linkedWorkstreams: [...currentRefs, { id: workstreamId, title: workstream.title }],
        });
        accessChanged = true;
      } else if (
        currentRefs.some((ref) => ref.id === workstreamId && ref.title !== workstream.title)
      ) {
        nextAccess.set(threadId, {
          ...access,
          linkedWorkstreams: currentRefs.map((ref) =>
            ref.id === workstreamId ? { id: ref.id, title: workstream.title } : ref,
          ),
        });
        accessChanged = true;
      }
    } else if (hasWorkstream) {
      nextAccess.set(threadId, {
        ...access,
        linkedWorkstreams: currentRefs.filter((ref) => ref.id !== workstreamId),
      });
      accessChanged = true;
    }
  }
  if (accessChanged) {
    threadAccessById = nextAccess;
    rebuildSharedThreadsSnapshot();
  }
  notifyListeners();
}

/** What a thread's machine reported since; which threads are linked did not change. */
function applyWorkstreamThreadUpdated(workstreamId: string, thread: WorkstreamLinkedThread): void {
  workstreamCache.thread(workstreamId, thread);
  notifyListeners();
}

export function applyWorkstreamMerged(workstreamId: string, intoWorkstreamId: string): void {
  if (mergedInto.has(workstreamId)) return;
  mergedInto.set(workstreamId, intoWorkstreamId);
  const canonicalTargetId = resolveCanonicalWorkstreamId(intoWorkstreamId);
  const targetTitle =
    getWorkstreamByIdSnapshot(canonicalTargetId)?.title.trim() || canonicalTargetId;
  let draftsChanged = false;
  let nextDrafts: Map<string, { readonly id: string; readonly title: string }> | null = null;
  for (const [draftThreadId, draftWorkstream] of pendingDraftWorkstreamByThreadId) {
    if (resolveCanonicalWorkstreamId(draftWorkstream.id) !== canonicalTargetId) continue;
    if (draftWorkstream.id === canonicalTargetId && draftWorkstream.title === targetTitle) {
      continue;
    }
    if (!nextDrafts) {
      nextDrafts = new Map(pendingDraftWorkstreamByThreadId);
    }
    nextDrafts.set(draftThreadId, { id: canonicalTargetId, title: targetTitle });
    draftsChanged = true;
  }
  if (draftsChanged && nextDrafts) {
    pendingDraftWorkstreamByThreadId = nextDrafts;
    persistPendingDraftMultiplayer();
  }
  applyWorkstreamDeleted(workstreamId);
  // Tasks and mentions of the merged workstream now belong to the other one.
  void loadOrgTasks({ force: true });
  void loadMentions({ force: true });
  if (workstreamCache.details.has(canonicalTargetId)) {
    void loadWorkstreamDetail(canonicalTargetId, { force: true });
  }
}

function shownWorkstreams() {
  return new Set(presenceStack.flatMap(({ workstreamId }) => (workstreamId ? [workstreamId] : [])));
}

export function applyThreadAccessUpdated(access: ThreadAccessSummary): void {
  if (access.myRole === "none") {
    workstreamCache.revoke(access.threadId);
    let linksChanged = false;
    const nextByWorkstream = new Map<string, ReadonlySet<string>>();
    for (const [workstreamId, threadIds] of workstreamThreadIdsByWorkstream) {
      if (!threadIds.has(access.threadId)) {
        nextByWorkstream.set(workstreamId, threadIds);
        continue;
      }
      linksChanged = true;
      const pruned = new Set(threadIds);
      pruned.delete(access.threadId);
      if (pruned.size > 0) nextByWorkstream.set(workstreamId, pruned);
    }
    if (linksChanged) {
      workstreamThreadIdsByWorkstream =
        nextByWorkstream.size === 0 ? EMPTY_WORKSTREAM_THREAD_IDS_MAP : nextByWorkstream;
    }
  }
  const nextAccess = new Map(threadAccessById);
  nextAccess.set(access.threadId, access);
  threadAccessById = nextAccess;
  rebuildSharedThreadsSnapshot();
  notifyListeners();
}

export async function loadWorkstreamDetail(
  workstreamId: string,
  options?: { readonly force?: boolean },
): Promise<void> {
  return workstreamCache.load(workstreamId, options?.force);
}

export async function ensureThreadAccess(
  threadId: string,
  options?: { readonly force?: boolean },
): Promise<void> {
  if ((!options?.force && threadAccessById.has(threadId)) || threadAccessInFlight.has(threadId)) {
    return;
  }
  const epoch = storeEpoch;
  threadAccessInFlight.add(threadId);
  const result = await getThreadAccess(threadId);
  threadAccessInFlight.delete(threadId);
  if (epoch !== storeEpoch) return;
  if (result.ok && result.data.access) {
    applyThreadAccessUpdated(result.data.access);
  } else if (result.ok || result.status === 404 || result.status === 403) {
    workstreamCache.revoke(threadId);
    threadAccessById = new Map(threadAccessById).set(threadId, null);
    rebuildSharedThreadsSnapshot();
    notifyListeners();
  }
}

export function useOnlineOrgPeers(): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getOnlineOrgPeersSnapshot,
    () => EMPTY_PEERS,
  );
}

export function useWorkstreams(enabled = true): ReadonlyArray<WorkstreamSummary> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => (enabled ? getWorkstreamsSnapshot() : EMPTY_WORKSTREAMS),
    () => EMPTY_WORKSTREAMS,
  );
}

export function useKnownWorkstreamIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getKnownWorkstreamIdsSnapshot,
    () => EMPTY_KNOWN_WORKSTREAM_IDS,
  );
}

/** Content-stable, merge-aware workstream id → display title map. */
export function useWorkstreamTitles(): ReadonlyMap<string, string> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getWorkstreamTitlesSnapshot,
    () => EMPTY_WORKSTREAM_TITLES,
  );
}

export function useWorkstreamsHydrated(): boolean {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getWorkstreamsHydratedSnapshot,
    () => false,
  );
}

export function useWorkstreamById(workstreamId: string | null): WorkstreamSummary | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getWorkstreamByIdSnapshot(workstreamId),
    () => null,
  );
}

export function useWorkstreamDetail(workstreamId: string | null): WorkstreamDetailState {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getWorkstreamDetailSnapshot(workstreamId),
    () => EMPTY_WORKSTREAM_DETAIL_STATE,
  );
}

export function useWorkstreamDetails(enabled = true): ReadonlyMap<string, WorkstreamDetailState> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => (enabled ? getWorkstreamDetailsSnapshot() : EMPTY_WORKSTREAM_DETAILS_MAP),
    () => EMPTY_WORKSTREAM_DETAILS_MAP,
  );
}

export function getWorkstreamThreadIdsByWorkstreamSnapshot(): ReadonlyMap<
  string,
  ReadonlySet<string>
> {
  return workstreamThreadIdsByWorkstream;
}

export function getWorkstreamThreadIdsAuthoritativeSnapshot(): boolean {
  return workstreamThreadIdsAuthoritative;
}

export function useWorkstreamThreadIdsByWorkstream(
  enabled = true,
): ReadonlyMap<string, ReadonlySet<string>> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => (enabled ? workstreamThreadIdsByWorkstream : EMPTY_WORKSTREAM_THREAD_IDS_MAP),
    () => EMPTY_WORKSTREAM_THREAD_IDS_MAP,
  );
}

export function useWorkstreamThreadIdsAuthoritative(enabled = true): boolean {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => (enabled ? workstreamThreadIdsAuthoritative : false),
    () => false,
  );
}

export function useCloudProjects(): ReadonlyArray<CloudProject> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getCloudProjectsSnapshot,
    () => EMPTY_CLOUD_PROJECTS,
  );
}

export interface ResolvedWorkstreamItem {
  readonly workstreamId: string;
  readonly workstreamTitle: string;
  readonly workstream: WorkstreamSummary | null;
  readonly item: WorkstreamItemRecord;
}

let cachedWorkstreamItemsSourceDetails: ReadonlyMap<string, WorkstreamDetailState> | null = null;
let cachedWorkstreamItemsSourcePickup: ReadonlyArray<OrgPickupableTask> | null = null;
let cachedWorkstreamItemsSourceList: ReadonlyArray<WorkstreamSummary> | null = null;
let cachedWorkstreamItemsById: ReadonlyMap<string, ResolvedWorkstreamItem> = new Map();

function getWorkstreamItemsByIdSnapshot(): ReadonlyMap<string, ResolvedWorkstreamItem> {
  const details = workstreamCache.detailsSnapshot;
  const list = workstreamCache.list;
  if (
    cachedWorkstreamItemsSourceDetails === details &&
    cachedWorkstreamItemsSourcePickup === pickupTasks &&
    cachedWorkstreamItemsSourceList === list
  ) {
    return cachedWorkstreamItemsById;
  }
  const previous = cachedWorkstreamItemsById;
  const next = new Map<string, ResolvedWorkstreamItem>();
  const reuseOrCreate = (
    workstreamId: string,
    workstreamTitle: string,
    workstream: WorkstreamSummary | null,
    item: WorkstreamItemRecord,
  ): ResolvedWorkstreamItem => {
    const existing = previous.get(item.id);
    if (
      existing !== undefined &&
      existing.workstreamId === workstreamId &&
      existing.workstreamTitle === workstreamTitle &&
      existing.workstream === workstream &&
      existing.item === item
    ) {
      return existing;
    }
    return { workstreamId, workstreamTitle, workstream, item };
  };
  for (const [workstreamId, state] of details) {
    const detail = state.detail;
    if (!detail) continue;
    const summary = detail.workstream;
    for (const item of detail.items) {
      if (item.filingState === "pending") continue;
      next.set(item.id, reuseOrCreate(workstreamId, summary.title, summary, item));
    }
  }
  const summaryById = new Map(list.map((ws) => [ws.id, ws] as const));
  for (const entry of pickupTasks) {
    if (entry.item.filingState === "pending" || next.has(entry.item.id)) continue;
    const summary = summaryById.get(entry.workstreamId) ?? null;
    next.set(
      entry.item.id,
      reuseOrCreate(
        entry.workstreamId,
        summary?.title ?? entry.workstreamTitle,
        summary,
        entry.item,
      ),
    );
  }
  cachedWorkstreamItemsSourceDetails = details;
  cachedWorkstreamItemsSourcePickup = pickupTasks;
  cachedWorkstreamItemsSourceList = list;
  cachedWorkstreamItemsById = next;
  return next;
}

function getWorkstreamItemByIdSnapshot(itemId: string | null): ResolvedWorkstreamItem | null {
  if (!itemId) return null;
  return getWorkstreamItemsByIdSnapshot().get(itemId) ?? null;
}

export function useWorkstreamItems() {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getWorkstreamItemsByIdSnapshot,
    getWorkstreamItemsByIdSnapshot,
  );
}

export function useWorkstreamItemById(itemId: string | null): ResolvedWorkstreamItem | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getWorkstreamItemByIdSnapshot(itemId),
    () => null,
  );
}

function getCloudMemoryByIdSnapshot(memoryId: string | null): CloudMemory | null {
  if (!memoryId) return null;
  return cloudMemoriesCache.list.find((memory) => memory.id === memoryId) ?? null;
}

export function useCloudMemoryById(memoryId: string | null): CloudMemory | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getCloudMemoryByIdSnapshot(memoryId),
    () => null,
  );
}

export function useCloudMemories(): ReadonlyArray<CloudMemory> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getCloudMemoriesSnapshot,
    () => EMPTY_CLOUD_MEMORIES,
  );
}

function getCloudReviewByIdSnapshot(reviewId: string | null): CloudReview | null {
  if (!reviewId) return null;
  return cloudReviewsCache.list.find((review) => review.id === reviewId) ?? null;
}

export function useCloudReviewById(reviewId: string | null): CloudReview | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getCloudReviewByIdSnapshot(reviewId),
    () => null,
  );
}

export function useCloudReviews(): ReadonlyArray<CloudReview> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getCloudReviewsSnapshot,
    () => EMPTY_CLOUD_REVIEWS,
  );
}
export function getWorkstreamMergedIntoSnapshot(workstreamId: string | null): string | null {
  if (!workstreamId) return null;
  return mergedInto.get(workstreamId) ?? null;
}

export function useWorkstreamMergedInto(workstreamId: string | null): string | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getWorkstreamMergedIntoSnapshot(workstreamId),
    () => null,
  );
}

export function useWorkstreamPeers(workstreamId: string): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getWorkstreamPeersSnapshot(workstreamId),
    () => EMPTY_PEERS,
  );
}

export function useThreadPeers(threadId: string): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getThreadPeersSnapshot(threadId),
    () => EMPTY_PEERS,
  );
}

export function useThreadTypingPeers(threadId: string): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getThreadTypingPeersSnapshot(threadId),
    () => EMPTY_PEERS,
  );
}

export function useThreadAccess(threadId: string): ThreadAccessSummary | null | undefined {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getThreadAccessSnapshot(threadId),
    () => undefined,
  );
}

export interface ActiveWorkstreamHighlight {
  readonly workstreamId: string;
  readonly tint: string;
  readonly threadIds: ReadonlySet<string>;
}

function resolveCanonicalWorkstreamId(workstreamId: string): string {
  let current = workstreamId;
  for (let hops = 0; hops < 16; hops += 1) {
    const next = mergedInto.get(current);
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

function isThreadInAuthoritativeWorkstream(threadId: string, workstreamId: string): boolean {
  const canonicalId = resolveCanonicalWorkstreamId(workstreamId);
  const ws = getWorkstreamByIdSnapshot(canonicalId);
  if (ws?.coordinator?.threadId === threadId && ws.coordinator.leaseState !== "released") {
    return true;
  }
  const direct = workstreamThreadIdsByWorkstream.get(canonicalId);
  if (direct?.has(threadId)) return true;
  if (mergedInto.size > 0) {
    for (const [candidateId, ids] of workstreamThreadIdsByWorkstream) {
      if (resolveCanonicalWorkstreamId(candidateId) === canonicalId && ids.has(threadId)) {
        return true;
      }
    }
  }
  return false;
}

function resolveThreadPrimaryWorkstreamId(threadId: string): string | null {
  const access = getThreadAccessSnapshot(threadId);
  if (access?.myRole === "none") return null;
  const pending = getPendingDraftWorkstream(threadId);
  if (pending) {
    return resolveCanonicalWorkstreamId(pending.id);
  }
  if (workstreamThreadIdsAuthoritative) {
    if (access?.linkedWorkstreams?.length) {
      for (const linked of access.linkedWorkstreams) {
        const canonicalId = resolveCanonicalWorkstreamId(linked.id);
        if (isThreadInAuthoritativeWorkstream(threadId, canonicalId)) {
          return canonicalId;
        }
      }
    }
    for (const ws of workstreamCache.list) {
      if (ws.coordinator?.threadId === threadId && ws.coordinator.leaseState !== "released") {
        return resolveCanonicalWorkstreamId(ws.id);
      }
    }
    for (const [candidateId, ids] of workstreamThreadIdsByWorkstream) {
      if (ids.has(threadId)) {
        return resolveCanonicalWorkstreamId(candidateId);
      }
    }
    return null;
  }

  let rawId: string | null = null;
  if (access?.linkedWorkstreams?.length) {
    rawId = access.linkedWorkstreams[0]!.id;
  } else {
    const cached = workstreamCache.forThread(threadId);
    if (cached && cached.length > 0) {
      rawId = cached[0]!.id;
    } else {
      for (const [candidateId, ids] of workstreamThreadIdsByWorkstream) {
        if (ids.has(threadId)) {
          rawId = candidateId;
          break;
        }
      }
    }
  }
  if (!rawId) return null;
  return resolveCanonicalWorkstreamId(rawId);
}

function syncWorkstreamHighlightCacheEpoch(): void {
  const list = workstreamCache.list;
  const details = workstreamCache.detailsSnapshot;
  if (
    cachedWorkstreamHighlightEpoch === storeEpoch &&
    cachedWorkstreamHighlightList === list &&
    cachedWorkstreamHighlightDetails === details &&
    cachedWorkstreamHighlightByWorkstream === workstreamThreadIdsByWorkstream &&
    cachedWorkstreamHighlightAuthoritative === workstreamThreadIdsAuthoritative &&
    cachedWorkstreamHighlightAccess === threadAccessById &&
    cachedWorkstreamHighlightPendingDrafts === pendingDraftWorkstreamByThreadId &&
    cachedWorkstreamHighlightMergedSize === mergedInto.size
  ) {
    return;
  }
  cachedWorkstreamHighlightEpoch = storeEpoch;
  cachedWorkstreamHighlightList = list;
  cachedWorkstreamHighlightDetails = details;
  cachedWorkstreamHighlightByWorkstream = workstreamThreadIdsByWorkstream;
  cachedWorkstreamHighlightAuthoritative = workstreamThreadIdsAuthoritative;
  cachedWorkstreamHighlightAccess = threadAccessById;
  cachedWorkstreamHighlightPendingDrafts = pendingDraftWorkstreamByThreadId;
  cachedWorkstreamHighlightMergedSize = mergedInto.size;
  cachedWorkstreamHighlightsByWorkstreamId.clear();

  if (previousWorkstreamHighlightsByWorkstreamId.size > 0) {
    const liveIds = new Set<string>();
    for (const ws of list) liveIds.add(resolveCanonicalWorkstreamId(ws.id));
    for (const wsId of workstreamThreadIdsByWorkstream.keys()) {
      liveIds.add(resolveCanonicalWorkstreamId(wsId));
    }
    for (const draft of pendingDraftWorkstreamByThreadId.values()) {
      liveIds.add(resolveCanonicalWorkstreamId(draft.id));
    }
    for (const cachedId of previousWorkstreamHighlightsByWorkstreamId.keys()) {
      if (!liveIds.has(cachedId)) {
        previousWorkstreamHighlightsByWorkstreamId.delete(cachedId);
      }
    }
  }
}

export function getThreadWorkstreamHighlightSnapshot(
  threadId: string | null,
): ActiveWorkstreamHighlight | null {
  if (!threadId) return null;
  syncWorkstreamHighlightCacheEpoch();

  const workstreamId = resolveThreadPrimaryWorkstreamId(threadId);
  if (!workstreamId) return null;

  const existing = cachedWorkstreamHighlightsByWorkstreamId.get(workstreamId);
  if (existing !== undefined) return existing;

  const workstream = getWorkstreamByIdSnapshot(workstreamId);
  const tint = resolvePersistentAgentAvatarTint(
    resolveWorkstreamCoordinatorAvatarSeed(workstream ?? { id: workstreamId }),
  );
  const threadIds = new Set<string>();

  const coordinator = workstream?.coordinator ?? null;
  if (coordinator?.threadId && coordinator.leaseState !== "released") {
    threadIds.add(coordinator.threadId);
  }
  for (const [draftThreadId, draftWorkstream] of pendingDraftWorkstreamByThreadId) {
    if (resolveCanonicalWorkstreamId(draftWorkstream.id) === workstreamId) {
      threadIds.add(draftThreadId);
    }
  }
  const snapshotThreadIds = workstreamThreadIdsByWorkstream.get(workstreamId);
  if (snapshotThreadIds) {
    for (const id of snapshotThreadIds) {
      threadIds.add(id);
    }
  }
  if (mergedInto.size > 0) {
    for (const [candidateId, ids] of workstreamThreadIdsByWorkstream) {
      if (
        candidateId !== workstreamId &&
        resolveCanonicalWorkstreamId(candidateId) === workstreamId
      ) {
        for (const id of ids) {
          threadIds.add(id);
        }
      }
    }
  }
  if (!workstreamThreadIdsAuthoritative) {
    const detail = getWorkstreamDetailSnapshot(workstreamId).detail;
    if (detail) {
      for (const linked of detail.threads) {
        if (linked.myRole !== "none") {
          threadIds.add(linked.threadId);
        }
      }
      if (detail.coordinatorThread && detail.coordinatorThread.myRole !== "none") {
        threadIds.add(detail.coordinatorThread.threadId);
      }
    }
    for (const access of threadAccessById.values()) {
      if (
        access &&
        access.myRole !== "none" &&
        access.linkedWorkstreams?.some(
          (linked) => resolveCanonicalWorkstreamId(linked.id) === workstreamId,
        )
      ) {
        threadIds.add(access.threadId);
      }
    }
  }
  for (const id of threadIds) {
    if (getThreadAccessSnapshot(id)?.myRole === "none") {
      threadIds.delete(id);
    }
  }

  const previous = previousWorkstreamHighlightsByWorkstreamId.get(workstreamId);
  if (
    previous !== undefined &&
    previous.tint === tint &&
    previous.threadIds.size === threadIds.size &&
    [...threadIds].every((id) => previous.threadIds.has(id))
  ) {
    cachedWorkstreamHighlightsByWorkstreamId.set(workstreamId, previous);
    return previous;
  }

  const next: ActiveWorkstreamHighlight = { workstreamId, tint, threadIds };
  cachedWorkstreamHighlightsByWorkstreamId.set(workstreamId, next);
  previousWorkstreamHighlightsByWorkstreamId.set(workstreamId, next);
  return next;
}

export function useThreadWorkstreamHighlight(
  threadId: string | null,
): ActiveWorkstreamHighlight | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getThreadWorkstreamHighlightSnapshot(threadId),
    () => null,
  );
}

export function useThreadWorkstreams(threadId: string): readonly ThreadLinkedWorkstreamRef[] {
  const membership = useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => {
      const access = getThreadAccessSnapshot(threadId);
      if (access?.myRole === "none") return null;
      if (access?.linkedWorkstreams?.length) return access.linkedWorkstreams;
      // Cloud-created threads and coordinators can have membership without an access record.
      return getPendingDraftWorkstream(threadId) ?? workstreamCache.forThread(threadId);
    },
    () => null,
  );
  if (!membership) return [];
  return "id" in membership ? [membership] : membership;
}

export function useThreadAccessById(
  enabled = true,
): ReadonlyMap<string, ThreadAccessSummary | null> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => (enabled ? threadAccessById : EMPTY_THREAD_ACCESS_MAP),
    () => EMPTY_THREAD_ACCESS_MAP,
  );
}

export function useSharedThreads(): ReadonlyArray<ThreadAccessSummary> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getSharedThreadsSnapshot,
    () => EMPTY_SHARED_THREADS,
  );
}

export function useIncomingAccessRequests(): ReadonlyArray<OrgThreadAccessRequest> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getIncomingAccessRequestsSnapshot,
    () => EMPTY_ACCESS_REQUESTS,
  );
}

export function useOutgoingAccessRequestForThread(threadId: string): OrgThreadAccessRequest | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getOutgoingAccessRequestForThreadSnapshot(threadId),
    () => null,
  );
}

export function useThreadPromptSuggestions(
  threadId: string,
): ReadonlyArray<OrgThreadPromptSuggestion> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getThreadPromptSuggestionsSnapshot(threadId),
    () => EMPTY_PROMPT_SUGGESTIONS,
  );
}

export function useIncomingPromptSuggestions(): ReadonlyArray<OrgThreadPromptSuggestion> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getIncomingPromptSuggestionsSnapshot,
    () => EMPTY_PROMPT_SUGGESTIONS,
  );
}

export function useFollowingUserId(): string | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getFollowingUserIdSnapshot,
    () => null,
  );
}

export function useFollowingPeer(): OrgPresencePeer | null {
  return useSyncExternalStore(subscribeMultiplayerLiveStore, getFollowingPeerSnapshot, () => null);
}

export function useMentions(): ReadonlyArray<OrgMentionNotification> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getMentionsSnapshot,
    () => EMPTY_MENTIONS,
  );
}

export function useUnreadMentionCount(): number {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getUnreadMentionCountSnapshot,
    () => 0,
  );
}

export function useOrgPickupTasks(): ReadonlyArray<OrgPickupableTask> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getOrgPickupTasksSnapshot,
    () => EMPTY_ORG_TASKS,
  );
}

export function usePendingTaskSuggestions(
  sourceThreadId?: string | null,
): ReadonlyArray<OrgPickupableTask> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getPendingTaskSuggestionsSnapshot(sourceThreadId),
    () => EMPTY_ORG_TASKS,
  );
}

export function useActiveClaimedTasksForThread(
  threadId: string | null | undefined,
): ReadonlyArray<OrgPickupableTask> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getActiveClaimedTasksForThreadSnapshot(threadId),
    () => EMPTY_ORG_TASKS,
  );
}

export interface PendingDraftWorkstreamTask {
  readonly workstreamId: string;
  readonly itemId: string;
  readonly title: string;
}

const PENDING_DRAFT_MULTIPLAYER_STORAGE_KEY = "d7:pending-draft-multiplayer:v1";
const MAX_PERSISTED_PENDING_DRAFTS = 50;

function readBrowserLocalStorage(): Storage | null {
  try {
    if (
      typeof localStorage !== "undefined" &&
      typeof localStorage.getItem === "function" &&
      typeof localStorage.setItem === "function" &&
      typeof localStorage.removeItem === "function"
    ) {
      return localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return null;
}

function isPersistedThreadAccessMode(value: unknown): value is ThreadAccessMode {
  return value === "private" || value === "org_view" || value === "org_collaborate";
}

function trimMapToLimit<K, V>(map: Map<K, V>, limit: number): Map<K, V> {
  if (map.size <= limit) return map;
  const trimmed = new Map<K, V>();
  for (const [k, v] of Array.from(map.entries()).slice(-limit)) {
    trimmed.set(k, v);
  }
  return trimmed;
}

interface HydratedPendingDraftMultiplayer {
  readonly workstreams: ReadonlyMap<string, { readonly id: string; readonly title: string }>;
  readonly tasks: Map<string, PendingDraftWorkstreamTask>;
  readonly accessModes: Map<string, ThreadAccessMode>;
}

function hydratePendingDraftMultiplayer(): HydratedPendingDraftMultiplayer {
  const storage = readBrowserLocalStorage();
  if (!storage) {
    return {
      workstreams: EMPTY_PENDING_DRAFT_WORKSTREAMS,
      tasks: new Map(),
      accessModes: new Map(),
    };
  }
  try {
    const raw = storage.getItem(PENDING_DRAFT_MULTIPLAYER_STORAGE_KEY);
    if (!raw) {
      return {
        workstreams: EMPTY_PENDING_DRAFT_WORKSTREAMS,
        tasks: new Map(),
        accessModes: new Map(),
      };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return {
        workstreams: EMPTY_PENDING_DRAFT_WORKSTREAMS,
        tasks: new Map(),
        accessModes: new Map(),
      };
    }
    const record = parsed as Record<string, unknown>;
    const workstreams = new Map<string, { readonly id: string; readonly title: string }>();
    if (record.workstreams && typeof record.workstreams === "object") {
      for (const [threadId, entry] of Object.entries(
        record.workstreams as Record<string, unknown>,
      )) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as Record<string, unknown>).id === "string" &&
          typeof (entry as Record<string, unknown>).title === "string"
        ) {
          workstreams.set(threadId, {
            id: (entry as { id: string }).id,
            title: (entry as { title: string }).title,
          });
        }
      }
    }
    const tasks = new Map<string, PendingDraftWorkstreamTask>();
    if (record.tasks && typeof record.tasks === "object") {
      for (const [threadId, entry] of Object.entries(record.tasks as Record<string, unknown>)) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as Record<string, unknown>).workstreamId === "string" &&
          typeof (entry as Record<string, unknown>).itemId === "string" &&
          typeof (entry as Record<string, unknown>).title === "string"
        ) {
          tasks.set(threadId, {
            workstreamId: (entry as { workstreamId: string }).workstreamId,
            itemId: (entry as { itemId: string }).itemId,
            title: (entry as { title: string }).title,
          });
        }
      }
    }
    const accessModes = new Map<string, ThreadAccessMode>();
    if (record.accessModes && typeof record.accessModes === "object") {
      for (const [threadId, mode] of Object.entries(
        record.accessModes as Record<string, unknown>,
      )) {
        if (isPersistedThreadAccessMode(mode) && mode !== DEFAULT_THREAD_ACCESS_MODE) {
          accessModes.set(threadId, mode);
        }
      }
    }
    return {
      workstreams:
        workstreams.size === 0
          ? EMPTY_PENDING_DRAFT_WORKSTREAMS
          : trimMapToLimit(workstreams, MAX_PERSISTED_PENDING_DRAFTS),
      tasks: trimMapToLimit(tasks, MAX_PERSISTED_PENDING_DRAFTS),
      accessModes: trimMapToLimit(accessModes, MAX_PERSISTED_PENDING_DRAFTS),
    };
  } catch {
    return {
      workstreams: EMPTY_PENDING_DRAFT_WORKSTREAMS,
      tasks: new Map(),
      accessModes: new Map(),
    };
  }
}

const initialPendingDraftMultiplayer = hydratePendingDraftMultiplayer();

let pendingDraftWorkstreamByThreadId: ReadonlyMap<
  string,
  { readonly id: string; readonly title: string }
> = initialPendingDraftMultiplayer.workstreams;

let pendingDraftWorkstreamTaskByThreadId = initialPendingDraftMultiplayer.tasks;

let pendingDraftAccessModeByThreadId = initialPendingDraftMultiplayer.accessModes;

function persistPendingDraftMultiplayer(): void {
  const storage = readBrowserLocalStorage();
  if (!storage) return;
  try {
    if (
      pendingDraftWorkstreamByThreadId.size === 0 &&
      pendingDraftWorkstreamTaskByThreadId.size === 0 &&
      pendingDraftAccessModeByThreadId.size === 0
    ) {
      storage.removeItem(PENDING_DRAFT_MULTIPLAYER_STORAGE_KEY);
      return;
    }
    storage.setItem(
      PENDING_DRAFT_MULTIPLAYER_STORAGE_KEY,
      JSON.stringify({
        workstreams: Object.fromEntries(
          Array.from(pendingDraftWorkstreamByThreadId.entries()).slice(
            -MAX_PERSISTED_PENDING_DRAFTS,
          ),
        ),
        tasks: Object.fromEntries(
          Array.from(pendingDraftWorkstreamTaskByThreadId.entries()).slice(
            -MAX_PERSISTED_PENDING_DRAFTS,
          ),
        ),
        accessModes: Object.fromEntries(
          Array.from(pendingDraftAccessModeByThreadId.entries()).slice(
            -MAX_PERSISTED_PENDING_DRAFTS,
          ),
        ),
      }),
    );
  } catch {
    // Ignore storage quota or serialization errors.
  }
}

export function setPendingDraftWorkstream(
  threadId: string,
  workstream: { readonly id: string; readonly title: string },
): void {
  const existingTask = pendingDraftWorkstreamTaskByThreadId.get(threadId);
  const clearedMismatchedTask =
    existingTask !== undefined && existingTask.workstreamId !== workstream.id;
  if (clearedMismatchedTask) {
    pendingDraftWorkstreamTaskByThreadId.delete(threadId);
  }
  const existing = pendingDraftWorkstreamByThreadId.get(threadId);
  if (
    !clearedMismatchedTask &&
    existing &&
    existing.id === workstream.id &&
    existing.title === workstream.title
  ) {
    return;
  }
  const next = new Map(pendingDraftWorkstreamByThreadId);
  next.delete(threadId);
  next.set(threadId, workstream);
  pendingDraftWorkstreamByThreadId = trimMapToLimit(next, MAX_PERSISTED_PENDING_DRAFTS);
  persistPendingDraftMultiplayer();
  notifyListeners();
}

export function getPendingDraftWorkstream(
  threadId: string | null | undefined,
): { readonly id: string; readonly title: string } | null {
  if (!threadId) return null;
  return pendingDraftWorkstreamByThreadId.get(threadId) ?? null;
}

export function clearPendingDraftWorkstream(threadId: string): void {
  const deletedTask = pendingDraftWorkstreamTaskByThreadId.delete(threadId);
  const hadWorkstream = pendingDraftWorkstreamByThreadId.has(threadId);
  if (!hadWorkstream && !deletedTask) return;
  if (hadWorkstream) {
    const next = new Map(pendingDraftWorkstreamByThreadId);
    next.delete(threadId);
    pendingDraftWorkstreamByThreadId = next.size === 0 ? EMPTY_PENDING_DRAFT_WORKSTREAMS : next;
  }
  persistPendingDraftMultiplayer();
  notifyListeners();
}

export function setPendingDraftWorkstreamTask(
  threadId: string,
  task: PendingDraftWorkstreamTask,
): void {
  const existing = pendingDraftWorkstreamTaskByThreadId.get(threadId);
  if (
    existing &&
    existing.workstreamId === task.workstreamId &&
    existing.itemId === task.itemId &&
    existing.title === task.title
  ) {
    return;
  }
  pendingDraftWorkstreamTaskByThreadId.delete(threadId);
  pendingDraftWorkstreamTaskByThreadId.set(threadId, task);
  pendingDraftWorkstreamTaskByThreadId = trimMapToLimit(
    pendingDraftWorkstreamTaskByThreadId,
    MAX_PERSISTED_PENDING_DRAFTS,
  );
  persistPendingDraftMultiplayer();
  notifyListeners();
}

export function getPendingDraftWorkstreamTask(
  threadId: string | null | undefined,
): PendingDraftWorkstreamTask | null {
  if (!threadId) return null;
  return pendingDraftWorkstreamTaskByThreadId.get(threadId) ?? null;
}

export function clearPendingDraftWorkstreamTask(threadId: string): void {
  if (!pendingDraftWorkstreamTaskByThreadId.delete(threadId)) return;
  persistPendingDraftMultiplayer();
  notifyListeners();
}

export function usePendingDraftWorkstream(
  threadId: string | null | undefined,
): { readonly id: string; readonly title: string } | null {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getPendingDraftWorkstream(threadId),
    () => null,
  );
}

export function usePendingDraftWorkstreams(
  enabled = true,
): ReadonlyMap<string, { readonly id: string; readonly title: string }> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => (enabled ? pendingDraftWorkstreamByThreadId : EMPTY_PENDING_DRAFT_WORKSTREAMS),
    () => EMPTY_PENDING_DRAFT_WORKSTREAMS,
  );
}

export function setPendingDraftAccessMode(threadId: string, accessMode: ThreadAccessMode): void {
  if (accessMode === DEFAULT_THREAD_ACCESS_MODE) {
    if (!pendingDraftAccessModeByThreadId.delete(threadId)) return;
  } else {
    if (pendingDraftAccessModeByThreadId.get(threadId) === accessMode) return;
    pendingDraftAccessModeByThreadId.delete(threadId);
    pendingDraftAccessModeByThreadId.set(threadId, accessMode);
    pendingDraftAccessModeByThreadId = trimMapToLimit(
      pendingDraftAccessModeByThreadId,
      MAX_PERSISTED_PENDING_DRAFTS,
    );
  }
  persistPendingDraftMultiplayer();
  notifyListeners();
}

export function getPendingDraftAccessMode(threadId: string | null | undefined): ThreadAccessMode {
  if (!threadId) return DEFAULT_THREAD_ACCESS_MODE;
  return pendingDraftAccessModeByThreadId.get(threadId) ?? DEFAULT_THREAD_ACCESS_MODE;
}

export function clearPendingDraftAccessMode(threadId: string): void {
  if (!pendingDraftAccessModeByThreadId.delete(threadId)) return;
  persistPendingDraftMultiplayer();
  notifyListeners();
}

export function usePendingDraftAccessMode(threadId: string | null | undefined): ThreadAccessMode {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getPendingDraftAccessMode(threadId),
    () => DEFAULT_THREAD_ACCESS_MODE,
  );
}

export function resetMultiplayerLiveStoreForTests(): void {
  unsubscribeContext?.();
  unsubscribeContext = null;
  unsubscribeLifecycle?.();
  unsubscribeLifecycle = null;
  hiddenAtMs = null;
  listeners.clear();
  machineStatusListeners.clear();
  machineOnlineListeners.clear();
  machineDirectoryListeners.clear();
  mentionCreatedListeners.clear();
  accessRequestCreatedListeners.clear();
  promptSuggestionCreatedListeners.clear();
  taskDueListeners.clear();
  pendingDraftWorkstreamByThreadId = EMPTY_PENDING_DRAFT_WORKSTREAMS;
  pendingDraftWorkstreamTaskByThreadId = new Map();
  pendingDraftAccessModeByThreadId = new Map();
  persistPendingDraftMultiplayer();
  closeSocket();
  presenceStack.length = 0;
  clearComposerTyping();
  activeOrgId = null;
  activeUserId = null;
  reconnectAttempt = 0;
  lastPresenceSentAt = 0;
  lastHttpRefreshAt = 0;
  cachedKnownWorkstreamIdsList = null;
  cachedKnownWorkstreamIdsMergedSize = -1;
  cachedKnownWorkstreamIds = EMPTY_KNOWN_WORKSTREAM_IDS;
  cachedWorkstreamTitlesList = null;
  cachedWorkstreamTitlesMergedSize = -1;
  cachedWorkstreamTitles = EMPTY_WORKSTREAM_TITLES;
  clearCachedData();
}
