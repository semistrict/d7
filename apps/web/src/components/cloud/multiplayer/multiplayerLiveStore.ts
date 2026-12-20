import { useSyncExternalStore } from "react";
import { isDockyardCloud } from "~/cloud/publicConfig";
import { getDockyardContextSnapshot, subscribeDockyardContext } from "~/lib/dockyardApi";
import {
  getThreadAccess,
  getWorkstreamDetail,
  listAccessRequests,
  listMentions,
  listPromptSuggestions,
  listThreadPromptSuggestions,
  listWorkstreams,
  type MultiplayerLiveClientMessage,
  type MultiplayerLiveServerEvent,
  type OrgMentionNotification,
  type OrgPresencePeer,
  type OrgThreadAccessRequest,
  type OrgThreadPromptSuggestion,
  type ThreadAccessSummary,
  type WorkstreamDetail,
  type WorkstreamItemRecord,
  type WorkstreamLinkedThread,
  type WorkstreamSummary,
} from "./multiplayerApi";

export interface WorkstreamDetailState {
  readonly detail: WorkstreamDetail | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface PresenceEntry {
  readonly workstreamId?: string | null | undefined;
  readonly environmentId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
}

const EMPTY_WORKSTREAMS: ReadonlyArray<WorkstreamSummary> = [];
const EMPTY_PEERS: ReadonlyArray<OrgPresencePeer> = [];
const EMPTY_MENTIONS: ReadonlyArray<OrgMentionNotification> = [];
const EMPTY_SHARED_THREADS: ReadonlyArray<ThreadAccessSummary> = [];
const EMPTY_ACCESS_REQUESTS: ReadonlyArray<OrgThreadAccessRequest> = [];
const EMPTY_PROMPT_SUGGESTIONS: ReadonlyArray<OrgThreadPromptSuggestion> = [];
const EMPTY_WORKSTREAM_DETAIL_STATE: WorkstreamDetailState = {
  detail: null,
  loading: false,
  error: null,
};

const PRESENCE_COALESCE_MS = 150;
const HEARTBEAT_INTERVAL_MS = 25_000;
const TYPING_TTL_MS = 4_000;
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 15_000;

interface PresenceStackFrame {
  readonly token: symbol;
  readonly workstreamId: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
}

let workstreams: ReadonlyArray<WorkstreamSummary> = EMPTY_WORKSTREAMS;
let workstreamsHydrated = false;
let workstreamsFetchInFlight = false;
let workstreamDetails = new Map<string, WorkstreamDetailState>();
let rawPeers: ReadonlyArray<OrgPresencePeer> = EMPTY_PEERS;
let onlineOrgPeersSnapshot: ReadonlyArray<OrgPresencePeer> = EMPTY_PEERS;
let peersByWorkstreamId = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let peersByThreadId = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let typingPeersByThreadId = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let followingPeerSnapshot: OrgPresencePeer | null = null;
let threadAccessById = new Map<string, ThreadAccessSummary | null>();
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

const presenceStack: PresenceStackFrame[] = [];
let typingThreadId: string | null = null;
let typingClearTimer: ReturnType<typeof setTimeout> | null = null;

const listeners = new Set<() => void>();
const mentionCreatedListeners = new Set<(mention: OrgMentionNotification) => void>();
const accessRequestCreatedListeners = new Set<(request: OrgThreadAccessRequest) => void>();
const promptSuggestionCreatedListeners = new Set<(suggestion: OrgThreadPromptSuggestion) => void>();
let unsubscribeContext: (() => void) | null = null;
let activeOrgId: string | null = null;
let activeUserId: string | null = null;
let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let presenceThrottleTimer: ReturnType<typeof setTimeout> | null = null;
let lastPresenceSentAt = 0;
let lastSentPresenceJson: string | null = null;
let storeEpoch = 0;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function shouldBeActive(): boolean {
  return listeners.size > 0 && (isDockyardCloud() || getDockyardContextSnapshot() !== null);
}

function buildLiveWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/dockyard/live/ws`;
}

function upsertWorkstreamList(
  list: ReadonlyArray<WorkstreamSummary>,
  nextItem: WorkstreamSummary,
): ReadonlyArray<WorkstreamSummary> {
  const index = list.findIndex((item) => item.id === nextItem.id);
  if (index === -1) {
    return [nextItem, ...list];
  }
  const copy = list.slice();
  copy[index] = nextItem;
  return copy;
}

function currentSelfUserId(): string | null {
  return getDockyardContextSnapshot()?.user.userId ?? activeUserId;
}

function rebuildSharedThreadsSnapshot(): void {
  const selfUserId = currentSelfUserId();
  const visible: ThreadAccessSummary[] = [];
  for (const access of threadAccessById.values()) {
    if (!access || access.myRole === "none" || !access.environmentId) continue;
    const isSharedWithOthers =
      access.ownerUserId !== selfUserId ||
      access.accessMode !== "private" ||
      access.collaboratorUserIds.length > 0 ||
      access.collaboratorTeamIds.length > 0;
    if (!isSharedWithOthers) continue;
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
  if (presenceThrottleTimer !== null) {
    clearTimeout(presenceThrottleTimer);
    presenceThrottleTimer = null;
  }
}

function closeSocket(): void {
  stopTimers();
  lastSentPresenceJson = null;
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
  workstreams = EMPTY_WORKSTREAMS;
  workstreamsHydrated = false;
  workstreamsFetchInFlight = false;
  workstreamDetails = new Map();
  rawPeers = EMPTY_PEERS;
  threadAccessById = new Map();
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
  rebuildPeerIndexes();
  rebuildSharedThreadsSnapshot();
  rebuildAccessRequestIndexes();
  rebuildPromptSuggestionIndexes();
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
      workstreams = event.workstreams;
      workstreamsHydrated = true;
      rawPeers = event.peers;
      const nextAccess = new Map(threadAccessById);
      for (const access of event.threadAccess) {
        nextAccess.set(access.threadId, access);
      }
      threadAccessById = nextAccess;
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
      rebuildPeerIndexes();
      rebuildSharedThreadsSnapshot();
      rebuildAccessRequestIndexes();
      rebuildPromptSuggestionIndexes();
      notifyListeners();
      return;
    }
    case "peers": {
      rawPeers = event.peers;
      rebuildPeerIndexes();
      notifyListeners();
      return;
    }
    case "workstream.upserted": {
      applyWorkstreamUpserted(event.workstream);
      return;
    }
    case "workstream.deleted": {
      applyWorkstreamDeleted(event.workstreamId);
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
    case "workstream.threads.updated": {
      applyWorkstreamThreadsUpdated(event.workstreamId, event.threads, event.workstream);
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

function ensureMentionsHydratedFallback(): void {
  if (mentionsHydrated || mentionsFetchInFlight || !shouldBeActive()) return;
  const epoch = storeEpoch;
  mentionsFetchInFlight = true;
  void listMentions().then((result) => {
    mentionsFetchInFlight = false;
    if (epoch !== storeEpoch || !shouldBeActive()) return;
    if (result.ok && !mentionsHydrated) {
      mentions = result.data.mentions;
      unreadMentionCount = result.data.unreadCount;
      mentionsHydrated = true;
      notifyListeners();
    }
  });
}

function ensureAccessRequestsHydratedFallback(): void {
  if (accessRequestsHydrated || accessRequestsFetchInFlight || !shouldBeActive()) return;
  const epoch = storeEpoch;
  accessRequestsFetchInFlight = true;
  void listAccessRequests().then((result) => {
    accessRequestsFetchInFlight = false;
    if (epoch !== storeEpoch || !shouldBeActive()) return;
    if (result.ok && !accessRequestsHydrated) {
      accessRequests = result.data.requests;
      accessRequestsHydrated = true;
      rebuildAccessRequestIndexes();
      notifyListeners();
    }
  });
}

function ensurePromptSuggestionsHydratedFallback(): void {
  if (promptSuggestionsHydrated || promptSuggestionsFetchInFlight || !shouldBeActive()) return;
  const epoch = storeEpoch;
  promptSuggestionsFetchInFlight = true;
  void listPromptSuggestions().then((result) => {
    promptSuggestionsFetchInFlight = false;
    if (epoch !== storeEpoch || !shouldBeActive()) return;
    if (result.ok && !promptSuggestionsHydrated) {
      promptSuggestions = dedupePromptSuggestions(result.data.suggestions);
      promptSuggestionsHydrated = true;
      rebuildPromptSuggestionIndexes();
      notifyListeners();
    }
  });
}

function ensureWorkstreamsHydratedFallback(): void {
  ensureMentionsHydratedFallback();
  ensureAccessRequestsHydratedFallback();
  ensurePromptSuggestionsHydratedFallback();
  if (workstreamsHydrated || workstreamsFetchInFlight || !shouldBeActive()) return;
  const epoch = storeEpoch;
  workstreamsFetchInFlight = true;
  void listWorkstreams().then((result) => {
    workstreamsFetchInFlight = false;
    if (epoch !== storeEpoch || !shouldBeActive()) return;
    if (result.ok && !workstreamsHydrated) {
      workstreams = result.data.workstreams;
      workstreamsHydrated = true;
      notifyListeners();
    }
  });
}

function ensureConnected(): void {
  if (!shouldBeActive()) {
    closeSocket();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (typeof WebSocket === "undefined") {
    ensureWorkstreamsHydratedFallback();
    return;
  }

  let socket: WebSocket;
  try {
    socket = new WebSocket(buildLiveWsUrl());
  } catch {
    ensureWorkstreamsHydratedFallback();
    scheduleReconnect();
    return;
  }

  ws = socket;
  const epoch = storeEpoch;

  socket.onopen = () => {
    if (ws !== socket || epoch !== storeEpoch) return;
    reconnectAttempt = 0;
    lastSentPresenceJson = null;
    flushPresenceNow(true);
    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      sendWsMessage({ type: "ping" });
    }, HEARTBEAT_INTERVAL_MS);
  };

  socket.onmessage = (messageEvent) => {
    if (ws !== socket || epoch !== storeEpoch) return;
    if (typeof messageEvent.data !== "string") return;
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
    ensureWorkstreamsHydratedFallback();
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (epoch === storeEpoch && shouldBeActive()) {
      scheduleReconnect();
    }
  };
}

function handleDockyardContextChange(): void {
  const ctx = getDockyardContextSnapshot();
  const nextOrgId = ctx?.activeOrg.orgId ?? null;
  const nextUserId = ctx?.user.userId ?? null;

  if (nextUserId !== activeUserId) {
    activeUserId = nextUserId;
    rebuildPeerIndexes();
    rebuildSharedThreadsSnapshot();
    rebuildAccessRequestIndexes();
    rebuildPromptSuggestionIndexes();
  }

  // Context cleared (local sign-out): close WS and reset cached org data.
  if (ctx === null && !isDockyardCloud()) {
    const hadOrg =
      activeOrgId !== null ||
      ws !== null ||
      workstreams.length > 0 ||
      rawPeers.length > 0 ||
      mentions.length > 0 ||
      unreadMentionCount > 0 ||
      accessRequests.length > 0 ||
      promptSuggestions.length > 0;
    activeOrgId = null;
    closeSocket();
    clearCachedData();
    if (hadOrg) {
      notifyListeners();
    }
    return;
  }

  // Switched orgs: flush old org's cached state and open a fresh WS for the new org.
  if (nextOrgId !== null && activeOrgId !== null && nextOrgId !== activeOrgId) {
    activeOrgId = nextOrgId;
    closeSocket();
    clearCachedData();
    notifyListeners();
    ensureConnected();
    return;
  }

  // First org hydration (e.g. local sign-in completed): connect immediately.
  if (nextOrgId !== null && activeOrgId === null) {
    activeOrgId = nextOrgId;
    ensureConnected();
    notifyListeners();
    return;
  }

  ensureConnected();
}

export function subscribeMultiplayerLiveStore(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    const ctx = getDockyardContextSnapshot();
    activeOrgId = ctx?.activeOrg.orgId ?? null;
    activeUserId = ctx?.user.userId ?? null;
    unsubscribeContext = subscribeDockyardContext(handleDockyardContextChange);
    ensureConnected();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeContext?.();
      unsubscribeContext = null;
      closeSocket();
    }
  };
}

export function getWorkstreamsSnapshot(): ReadonlyArray<WorkstreamSummary> {
  return workstreams;
}

export function getWorkstreamDetailSnapshot(workstreamId: string): WorkstreamDetailState {
  return workstreamDetails.get(workstreamId) ?? EMPTY_WORKSTREAM_DETAIL_STATE;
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
  const epoch = storeEpoch;
  accessRequestsFetchInFlight = true;
  const result = await listAccessRequests();
  accessRequestsFetchInFlight = false;
  if (epoch !== storeEpoch) return;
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
  const epoch = storeEpoch;
  promptSuggestionsFetchInFlight = true;
  const result = await listPromptSuggestions();
  promptSuggestionsFetchInFlight = false;
  if (epoch !== storeEpoch) return;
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

export async function loadMentions(options?: { readonly force?: boolean }): Promise<void> {
  if ((!options?.force && mentionsHydrated) || mentionsFetchInFlight) return;
  const epoch = storeEpoch;
  mentionsFetchInFlight = true;
  const result = await listMentions();
  mentionsFetchInFlight = false;
  if (epoch !== storeEpoch) return;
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

export function applyWorkstreamUpserted(workstream: WorkstreamSummary): void {
  workstreams = upsertWorkstreamList(workstreams, workstream);
  workstreamsHydrated = true;
  const existing = workstreamDetails.get(workstream.id);
  if (existing?.detail) {
    const nextDetails = new Map(workstreamDetails);
    nextDetails.set(workstream.id, {
      ...existing,
      detail: {
        ...existing.detail,
        workstream,
      },
    });
    workstreamDetails = nextDetails;
  }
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
  notifyListeners();
}

export function applyWorkstreamDeleted(workstreamId: string): void {
  workstreams = workstreams.filter((item) => item.id !== workstreamId);
  if (workstreamDetails.has(workstreamId)) {
    const nextDetails = new Map(workstreamDetails);
    nextDetails.delete(workstreamId);
    workstreamDetails = nextDetails;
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

export function applyWorkstreamItemUpserted(
  workstreamId: string,
  item: WorkstreamItemRecord,
  workstream: WorkstreamSummary,
): void {
  workstreams = upsertWorkstreamList(workstreams, workstream);
  workstreamsHydrated = true;
  const existing = workstreamDetails.get(workstreamId);
  if (existing?.detail) {
    const idx = existing.detail.items.findIndex((candidate) => candidate.id === item.id);
    const nextItems =
      idx === -1
        ? [...existing.detail.items, item]
        : existing.detail.items.map((candidate, i) => (i === idx ? item : candidate));
    const nextDetails = new Map(workstreamDetails);
    nextDetails.set(workstreamId, {
      ...existing,
      detail: {
        ...existing.detail,
        workstream,
        items: nextItems,
      },
    });
    workstreamDetails = nextDetails;
  }
  notifyListeners();
}

export function applyWorkstreamItemDeleted(
  workstreamId: string,
  itemId: string,
  workstream: WorkstreamSummary,
): void {
  workstreams = upsertWorkstreamList(workstreams, workstream);
  workstreamsHydrated = true;
  const existing = workstreamDetails.get(workstreamId);
  if (existing?.detail) {
    const nextDetails = new Map(workstreamDetails);
    nextDetails.set(workstreamId, {
      ...existing,
      detail: {
        ...existing.detail,
        workstream,
        items: existing.detail.items.filter((candidate) => candidate.id !== itemId),
      },
    });
    workstreamDetails = nextDetails;
  }
  notifyListeners();
}

export function applyWorkstreamThreadsUpdated(
  workstreamId: string,
  threads: ReadonlyArray<WorkstreamLinkedThread>,
  workstream: WorkstreamSummary,
): void {
  workstreams = upsertWorkstreamList(workstreams, workstream);
  workstreamsHydrated = true;
  const existing = workstreamDetails.get(workstreamId);
  if (existing?.detail) {
    const nextDetails = new Map(workstreamDetails);
    nextDetails.set(workstreamId, {
      ...existing,
      detail: {
        ...existing.detail,
        workstream,
        threads,
      },
    });
    workstreamDetails = nextDetails;
  }
  const linkedThreadIds = new Set(threads.map((thread) => thread.threadId));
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

export function applyThreadAccessUpdated(access: ThreadAccessSummary): void {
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
  const existing = workstreamDetails.get(workstreamId);
  if (
    !options?.force &&
    (existing?.loading || (existing?.detail !== null && existing !== undefined))
  ) {
    return;
  }
  const epoch = storeEpoch;
  const nextDetails = new Map(workstreamDetails);
  nextDetails.set(workstreamId, {
    detail: existing?.detail ?? null,
    loading: true,
    error: null,
  });
  workstreamDetails = nextDetails;
  notifyListeners();

  const result = await getWorkstreamDetail(workstreamId);
  if (epoch !== storeEpoch) return;
  const updated = new Map(workstreamDetails);
  if (result.ok) {
    workstreams = upsertWorkstreamList(workstreams, result.data.workstream);
    updated.set(workstreamId, {
      detail: result.data,
      loading: false,
      error: null,
    });
  } else {
    updated.set(workstreamId, {
      detail: existing?.detail ?? null,
      loading: false,
      error: result.error,
    });
  }
  workstreamDetails = updated;
  notifyListeners();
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
  const nextAccess = new Map(threadAccessById);
  if (result.ok) {
    nextAccess.set(threadId, result.data.access);
  } else if (result.status === 404 || result.status === 403) {
    nextAccess.set(threadId, null);
  }
  threadAccessById = nextAccess;
  rebuildSharedThreadsSnapshot();
  notifyListeners();
}

export function useOnlineOrgPeers(): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getOnlineOrgPeersSnapshot,
    () => EMPTY_PEERS,
  );
}

export function useWorkstreams(): ReadonlyArray<WorkstreamSummary> {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    getWorkstreamsSnapshot,
    () => EMPTY_WORKSTREAMS,
  );
}

export function useWorkstreamDetail(workstreamId: string): WorkstreamDetailState {
  return useSyncExternalStore(
    subscribeMultiplayerLiveStore,
    () => getWorkstreamDetailSnapshot(workstreamId),
    () => EMPTY_WORKSTREAM_DETAIL_STATE,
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

export function resetMultiplayerLiveStoreForTests(): void {
  unsubscribeContext?.();
  unsubscribeContext = null;
  listeners.clear();
  mentionCreatedListeners.clear();
  accessRequestCreatedListeners.clear();
  promptSuggestionCreatedListeners.clear();
  closeSocket();
  presenceStack.length = 0;
  clearComposerTyping();
  activeOrgId = null;
  activeUserId = null;
  reconnectAttempt = 0;
  lastPresenceSentAt = 0;
  clearCachedData();
}
