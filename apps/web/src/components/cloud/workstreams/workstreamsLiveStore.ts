import { useEffect, useSyncExternalStore } from "react";
import { getDockyardContextSnapshot, isDockyardCloudMode } from "~/lib/dockyardApi";
import {
  getThreadAccess,
  getWorkstreamDetail,
  listWorkstreams,
  type OrgPresencePeer,
  type ThreadAccessRole,
  type ThreadAccessSummary,
  type WorkstreamDetail,
  type WorkstreamItemRecord,
  type WorkstreamRecord,
  type WorkstreamSummary,
  type WorkstreamTrackSummary,
} from "~/lib/workstreamsApi";

export interface WorkstreamDetailEntry {
  readonly detail: WorkstreamDetail | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface WorkstreamsLiveState {
  readonly connected: boolean;
  readonly hydrated: boolean;
  readonly threadAccessHydrated: boolean;
  readonly meUserId: string | null;
  readonly workstreams: ReadonlyArray<WorkstreamSummary>;
  readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
  readonly peers: ReadonlyArray<OrgPresencePeer>;
  readonly threadAccessById: Readonly<Record<string, ThreadAccessSummary>>;
  readonly detailsById: Readonly<Record<string, WorkstreamDetailEntry>>;
  readonly followingUserId: string | null;
}

export type WorkstreamsLiveServerFrame =
  | {
      readonly type: "snapshot";
      readonly me?:
        | { readonly userId?: string | null; readonly id?: string | null }
        | string
        | null;
      readonly workstreams: ReadonlyArray<WorkstreamSummary>;
      readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
      readonly peers: ReadonlyArray<OrgPresencePeer>;
      readonly threadAccess?: ReadonlyArray<ThreadAccessSummary>;
    }
  | {
      readonly type: "workstream.upserted";
      readonly workstream: WorkstreamSummary;
    }
  | {
      readonly type: "workstream.deleted";
      readonly workstreamId: string;
    }
  | {
      readonly type: "item.upserted";
      readonly workstreamId: string;
      readonly item: WorkstreamItemRecord;
      readonly workstream?: WorkstreamSummary;
    }
  | {
      readonly type: "item.deleted";
      readonly workstreamId: string;
      readonly itemId: string;
      readonly workstream?: WorkstreamSummary;
    }
  | {
      readonly type: "tracks.updated";
      readonly workstreamId: string;
      readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
      readonly workstream?: WorkstreamSummary;
    }
  | {
      readonly type: "peers.updated";
      readonly peers: ReadonlyArray<OrgPresencePeer>;
    }
  | {
      readonly type: "threadAccess.updated";
      readonly access: ThreadAccessSummary;
    }
  | {
      readonly type: "threadAccess.removed";
      readonly threadId: string;
    };

export type WorkstreamLiveServerEvent = WorkstreamsLiveServerFrame;

const EMPTY_WORKSTREAMS: ReadonlyArray<WorkstreamSummary> = Object.freeze([]);
const EMPTY_TRACKS: ReadonlyArray<WorkstreamTrackSummary> = Object.freeze([]);
const EMPTY_PEERS: ReadonlyArray<OrgPresencePeer> = Object.freeze([]);
const EMPTY_THREAD_ACCESS_BY_ID: Readonly<Record<string, ThreadAccessSummary>> = Object.freeze({});
const EMPTY_DETAIL_ENTRY: WorkstreamDetailEntry = Object.freeze({
  detail: null,
  loading: false,
  error: null,
});

const TERMINAL_TRACK_STATUSES = new Set([
  "completed",
  "archived",
  "closed",
  "deleted",
  "done",
  "paused",
  "cancelled",
  "canceled",
]);

const WS_PING_INTERVAL_MS = 25_000;
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 15_000;
const WS_DISCONNECT_GRACE_MS = 2_000;
const TYPING_IDLE_TIMEOUT_MS = 4_000;
const INITIAL_HTTP_FALLBACK_MS = 1_500;

export interface ActivePresenceTarget {
  readonly workstreamId: string | null;
  readonly threadId: string | null;
}

export interface PresenceStackEntry extends ActivePresenceTarget {
  readonly sourceId: string;
  readonly priority: number;
}

export function pushPresenceStackEntry(
  stack: ReadonlyArray<PresenceStackEntry>,
  sourceId: string,
  value: ActivePresenceTarget & { readonly priority?: number },
): ReadonlyArray<PresenceStackEntry> {
  const remaining = stack.filter((entry) => entry.sourceId !== sourceId);
  if (value.workstreamId === null && value.threadId === null) {
    return remaining;
  }
  return [
    ...remaining,
    {
      sourceId,
      workstreamId: value.workstreamId,
      threadId: value.threadId,
      priority: value.priority ?? 1,
    },
  ];
}

export function popPresenceStackEntry(
  stack: ReadonlyArray<PresenceStackEntry>,
  sourceId: string,
): ReadonlyArray<PresenceStackEntry> {
  if (!stack.some((entry) => entry.sourceId === sourceId)) return stack;
  return stack.filter((entry) => entry.sourceId !== sourceId);
}

export function resolveTopPresence(stack: ReadonlyArray<PresenceStackEntry>): ActivePresenceTarget {
  let winner: PresenceStackEntry | null = null;
  for (const entry of stack) {
    if (!winner || entry.priority >= winner.priority) {
      winner = entry;
    }
  }
  return winner
    ? { workstreamId: winner.workstreamId, threadId: winner.threadId }
    : { workstreamId: null, threadId: null };
}

export function createInitialWorkstreamsLiveState(): WorkstreamsLiveState {
  return {
    connected: false,
    hydrated: false,
    threadAccessHydrated: false,
    meUserId: null,
    workstreams: EMPTY_WORKSTREAMS,
    tracks: EMPTY_TRACKS,
    peers: EMPTY_PEERS,
    threadAccessById: EMPTY_THREAD_ACCESS_BY_ID,
    detailsById: {},
    followingUserId: null,
  };
}

function extractMeUserId(
  me: { readonly userId?: string | null; readonly id?: string | null } | string | null | undefined,
): string | null {
  if (typeof me === "string") return me.trim() || null;
  if (me && typeof me === "object") {
    if (typeof me.userId === "string" && me.userId.trim()) return me.userId.trim();
    if (typeof me.id === "string" && me.id.trim()) return me.id.trim();
  }
  return null;
}

function sortWorkstreams(
  workstreams: ReadonlyArray<WorkstreamSummary>,
): ReadonlyArray<WorkstreamSummary> {
  return [...workstreams].toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function sortItems(
  items: ReadonlyArray<WorkstreamItemRecord>,
): ReadonlyArray<WorkstreamItemRecord> {
  return [...items].toSorted((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

function upsertWorkstreamSummary(
  list: ReadonlyArray<WorkstreamSummary>,
  next: WorkstreamSummary,
): ReadonlyArray<WorkstreamSummary> {
  const filtered = list.filter((entry) => entry.id !== next.id);
  return sortWorkstreams([next, ...filtered]);
}

function summarizeFromDetail(
  detail: WorkstreamDetail,
  existing?: WorkstreamSummary,
): WorkstreamSummary {
  let taskTotal = 0;
  let taskDone = 0;
  let checkTotal = 0;
  let checkPassing = 0;
  let checkFailing = 0;
  let noteCount = 0;
  for (const item of detail.items) {
    if (item.kind === "task") {
      taskTotal += 1;
      if (item.status === "done") taskDone += 1;
    } else if (item.kind === "check") {
      checkTotal += 1;
      if (item.status === "passing") checkPassing += 1;
      else if (item.status === "failing") checkFailing += 1;
    } else if (item.kind === "note") {
      noteCount += 1;
    }
  }
  const activeTrackCount = detail.tracks.filter(isTrackActiveForCollision).length;
  const needsHumanCount = detail.tracks.filter((track) => track.needsHuman).length;
  return {
    ...detail.workstream,
    trackCount: detail.tracks.length,
    activeTrackCount,
    needsHumanCount,
    taskCounts: { total: taskTotal, done: taskDone },
    checkCounts: { total: checkTotal, passing: checkPassing, failing: checkFailing },
    noteCount,
    ...(existing && detail.items.length === 0 && detail.tracks.length === 0 ? {} : {}),
  };
}

function resolveFollowingUserId(
  followingUserId: string | null,
  peers: ReadonlyArray<OrgPresencePeer>,
  meUserId: string | null,
): string | null {
  if (!followingUserId) return null;
  if (meUserId && followingUserId === meUserId) return null;
  return peers.some((peer) => peer.userId === followingUserId) ? followingUserId : null;
}

function isTrackActiveForCollision(track: WorkstreamTrackSummary): boolean {
  return !TERMINAL_TRACK_STATUSES.has(track.status.toLowerCase());
}

export function findBranchCollisions(
  tracks: ReadonlyArray<WorkstreamTrackSummary>,
  projectId: string | null | undefined,
  branch: string | null | undefined,
  excludeThreadId?: string | null | undefined,
): ReadonlyArray<WorkstreamTrackSummary> {
  const normalizedBranch = branch?.trim() ?? "";
  if (!normalizedBranch) return EMPTY_TRACKS;
  const matches = tracks.filter((track) => {
    if (excludeThreadId && track.threadId === excludeThreadId) return false;
    if (!isTrackActiveForCollision(track)) return false;
    const trackBranch = track.branch?.trim() ?? "";
    if (!trackBranch || trackBranch !== normalizedBranch) return false;
    if (projectId && track.projectId && track.projectId !== projectId) return false;
    return true;
  });
  return matches.length > 0 ? matches : EMPTY_TRACKS;
}

export function reduceWorkstreamsLiveFrame(
  state: WorkstreamsLiveState,
  frame: WorkstreamsLiveServerFrame,
): WorkstreamsLiveState {
  switch (frame.type) {
    case "snapshot": {
      const nextMeUserId = extractMeUserId(frame.me) ?? state.meUserId;
      const nextWorkstreams = sortWorkstreams(frame.workstreams);
      const nextThreadAccessHydrated =
        state.threadAccessHydrated || frame.threadAccess !== undefined;
      let nextThreadAccessById: Readonly<Record<string, ThreadAccessSummary>> =
        state.threadAccessById;
      if (frame.threadAccess !== undefined) {
        const prevKeysCount = Object.keys(state.threadAccessById).length;
        if (frame.threadAccess.length === 0) {
          nextThreadAccessById =
            prevKeysCount === 0 ? state.threadAccessById : EMPTY_THREAD_ACCESS_BY_ID;
        } else {
          const map: Record<string, ThreadAccessSummary> = {};
          let changed = false;
          let uniqueCount = 0;
          for (const entry of frame.threadAccess) {
            if (!(entry.threadId in map)) {
              uniqueCount += 1;
            }
            const prev = state.threadAccessById[entry.threadId];
            if (threadAccessEqual(prev, entry)) {
              map[entry.threadId] = prev!;
            } else {
              map[entry.threadId] = entry;
              changed = true;
            }
          }
          nextThreadAccessById =
            !changed && uniqueCount === prevKeysCount ? state.threadAccessById : map;
        }
      }
      const nextDetailsById: Record<string, WorkstreamDetailEntry> = {};
      for (const [id, entry] of Object.entries(state.detailsById)) {
        const ws = nextWorkstreams.find((item) => item.id === id);
        if (!ws) continue;
        if (entry.detail) {
          nextDetailsById[id] = {
            ...entry,
            detail: {
              ...entry.detail,
              workstream: ws,
              tracks: frame.tracks.filter((track) => track.workstreamId === id),
            },
          };
        } else {
          nextDetailsById[id] = entry;
        }
      }
      return {
        ...state,
        hydrated: true,
        threadAccessHydrated: nextThreadAccessHydrated,
        meUserId: nextMeUserId,
        workstreams: nextWorkstreams,
        tracks: frame.tracks,
        peers: frame.peers,
        threadAccessById: nextThreadAccessById,
        detailsById: nextDetailsById,
        followingUserId: resolveFollowingUserId(state.followingUserId, frame.peers, nextMeUserId),
      };
    }

    case "workstream.upserted": {
      const nextWorkstreams = upsertWorkstreamSummary(state.workstreams, frame.workstream);
      const existingEntry = state.detailsById[frame.workstream.id];
      const nextDetailsById = existingEntry?.detail
        ? {
            ...state.detailsById,
            [frame.workstream.id]: {
              ...existingEntry,
              detail: {
                ...existingEntry.detail,
                workstream: frame.workstream,
              },
            },
          }
        : state.detailsById;
      return {
        ...state,
        workstreams: nextWorkstreams,
        detailsById: nextDetailsById,
      };
    }

    case "workstream.deleted": {
      const nextWorkstreams = state.workstreams.filter((entry) => entry.id !== frame.workstreamId);
      const nextTracks = state.tracks.filter((track) => track.workstreamId !== frame.workstreamId);
      if (!(frame.workstreamId in state.detailsById)) {
        return {
          ...state,
          workstreams: nextWorkstreams,
          tracks: nextTracks,
        };
      }
      const nextDetailsById = { ...state.detailsById };
      delete nextDetailsById[frame.workstreamId];
      return {
        ...state,
        workstreams: nextWorkstreams,
        tracks: nextTracks,
        detailsById: nextDetailsById,
      };
    }

    case "item.upserted": {
      const nextWorkstreams = frame.workstream
        ? upsertWorkstreamSummary(state.workstreams, frame.workstream)
        : state.workstreams;
      const existingEntry = state.detailsById[frame.workstreamId];
      if (!existingEntry?.detail) {
        return {
          ...state,
          workstreams: nextWorkstreams,
        };
      }
      const nextItems = sortItems([
        ...existingEntry.detail.items.filter((item) => item.id !== frame.item.id),
        frame.item,
      ]);
      const nextDetail: WorkstreamDetail = {
        ...existingEntry.detail,
        workstream: frame.workstream ?? existingEntry.detail.workstream,
        items: nextItems,
      };
      return {
        ...state,
        workstreams: frame.workstream
          ? nextWorkstreams
          : upsertWorkstreamSummary(
              state.workstreams,
              summarizeFromDetail(
                nextDetail,
                state.workstreams.find((entry) => entry.id === frame.workstreamId),
              ),
            ),
        detailsById: {
          ...state.detailsById,
          [frame.workstreamId]: {
            ...existingEntry,
            detail: nextDetail,
          },
        },
      };
    }

    case "item.deleted": {
      const nextWorkstreams = frame.workstream
        ? upsertWorkstreamSummary(state.workstreams, frame.workstream)
        : state.workstreams;
      const existingEntry = state.detailsById[frame.workstreamId];
      if (!existingEntry?.detail) {
        return {
          ...state,
          workstreams: nextWorkstreams,
        };
      }
      const nextItems = existingEntry.detail.items.filter((item) => item.id !== frame.itemId);
      const nextDetail: WorkstreamDetail = {
        ...existingEntry.detail,
        workstream: frame.workstream ?? existingEntry.detail.workstream,
        items: nextItems,
      };
      return {
        ...state,
        workstreams: frame.workstream
          ? nextWorkstreams
          : upsertWorkstreamSummary(
              state.workstreams,
              summarizeFromDetail(
                nextDetail,
                state.workstreams.find((entry) => entry.id === frame.workstreamId),
              ),
            ),
        detailsById: {
          ...state.detailsById,
          [frame.workstreamId]: {
            ...existingEntry,
            detail: nextDetail,
          },
        },
      };
    }

    case "tracks.updated": {
      const otherTracks = state.tracks.filter((track) => track.workstreamId !== frame.workstreamId);
      const nextTracks = [...otherTracks, ...frame.tracks];
      const nextWorkstreams = frame.workstream
        ? upsertWorkstreamSummary(state.workstreams, frame.workstream)
        : state.workstreams;
      const existingEntry = state.detailsById[frame.workstreamId];
      const nextDetailsById = existingEntry?.detail
        ? {
            ...state.detailsById,
            [frame.workstreamId]: {
              ...existingEntry,
              detail: {
                ...existingEntry.detail,
                workstream: frame.workstream ?? existingEntry.detail.workstream,
                tracks: frame.tracks,
              },
            },
          }
        : state.detailsById;
      return {
        ...state,
        workstreams: nextWorkstreams,
        tracks: nextTracks,
        detailsById: nextDetailsById,
      };
    }

    case "peers.updated": {
      return {
        ...state,
        peers: frame.peers,
        followingUserId: resolveFollowingUserId(state.followingUserId, frame.peers, state.meUserId),
      };
    }

    case "threadAccess.updated": {
      const { access } = frame;
      const accessChanged = !threadAccessEqual(state.threadAccessById[access.threadId], access);
      let tracksChanged = false;
      const mappedTracks = state.tracks.map((track) => {
        if (
          track.threadId === access.threadId &&
          (track.accessMode !== access.accessMode || track.myRole !== access.myRole)
        ) {
          tracksChanged = true;
          return {
            ...track,
            accessMode: access.accessMode,
            myRole: access.myRole,
          };
        }
        return track;
      });
      let detailsChanged = false;
      const nextDetailsById: Record<string, WorkstreamDetailEntry> = {};
      for (const [id, entry] of Object.entries(state.detailsById)) {
        if (
          entry.detail &&
          entry.detail.tracks.some(
            (track) =>
              track.threadId === access.threadId &&
              (track.accessMode !== access.accessMode || track.myRole !== access.myRole),
          )
        ) {
          detailsChanged = true;
          nextDetailsById[id] = {
            ...entry,
            detail: {
              ...entry.detail,
              tracks: entry.detail.tracks.map((track) =>
                track.threadId === access.threadId
                  ? { ...track, accessMode: access.accessMode, myRole: access.myRole }
                  : track,
              ),
            },
          };
        } else {
          nextDetailsById[id] = entry;
        }
      }
      if (!accessChanged && !tracksChanged && !detailsChanged) {
        return state;
      }
      return {
        ...state,
        threadAccessById: accessChanged
          ? {
              ...state.threadAccessById,
              [access.threadId]: access,
            }
          : state.threadAccessById,
        tracks: tracksChanged ? mappedTracks : state.tracks,
        detailsById: detailsChanged ? nextDetailsById : state.detailsById,
      };
    }

    case "threadAccess.removed": {
      if (!(frame.threadId in state.threadAccessById)) return state;
      const nextThreadAccessById = { ...state.threadAccessById };
      delete nextThreadAccessById[frame.threadId];
      return {
        ...state,
        threadAccessById: nextThreadAccessById,
      };
    }
  }
}

export function reduceWorkstreamDetailLoading(
  state: WorkstreamsLiveState,
  workstreamId: string,
): WorkstreamsLiveState {
  const existing = state.detailsById[workstreamId];
  return {
    ...state,
    detailsById: {
      ...state.detailsById,
      [workstreamId]: {
        detail: existing?.detail ?? null,
        loading: true,
        error: null,
      },
    },
  };
}

export function reduceWorkstreamDetailLoaded(
  state: WorkstreamsLiveState,
  detail: WorkstreamDetail,
): WorkstreamsLiveState {
  const sortedDetail: WorkstreamDetail = {
    ...detail,
    items: sortItems(detail.items),
  };
  const summary = summarizeFromDetail(
    sortedDetail,
    state.workstreams.find((entry) => entry.id === detail.workstream.id),
  );
  const otherTracks = state.tracks.filter((track) => track.workstreamId !== detail.workstream.id);
  return {
    ...state,
    workstreams: upsertWorkstreamSummary(state.workstreams, summary),
    tracks: [...otherTracks, ...detail.tracks],
    detailsById: {
      ...state.detailsById,
      [detail.workstream.id]: {
        detail: sortedDetail,
        loading: false,
        error: null,
      },
    },
  };
}

export function reduceWorkstreamDetailError(
  state: WorkstreamsLiveState,
  workstreamId: string,
  error: string,
): WorkstreamsLiveState {
  const existing = state.detailsById[workstreamId];
  return {
    ...state,
    detailsById: {
      ...state.detailsById,
      [workstreamId]: {
        detail: existing?.detail ?? null,
        loading: false,
        error,
      },
    },
  };
}

export function reduceLocalWorkstreamRecord(
  state: WorkstreamsLiveState,
  workstream: WorkstreamRecord,
): WorkstreamsLiveState {
  const existingSummary = state.workstreams.find((entry) => entry.id === workstream.id);
  const existingEntry = state.detailsById[workstream.id];
  const mergedSummary: WorkstreamSummary = existingSummary
    ? { ...existingSummary, ...workstream }
    : {
        ...workstream,
        trackCount: existingEntry?.detail?.tracks.length ?? 0,
        activeTrackCount:
          existingEntry?.detail?.tracks.filter(isTrackActiveForCollision).length ?? 0,
        needsHumanCount: existingEntry?.detail?.tracks.filter((t) => t.needsHuman).length ?? 0,
        taskCounts: { total: 0, done: 0 },
        checkCounts: { total: 0, passing: 0, failing: 0 },
        noteCount: 0,
      };
  return reduceWorkstreamsLiveFrame(state, {
    type: "workstream.upserted",
    workstream: mergedSummary,
  });
}

export function reduceStartFollowingPeer(
  state: WorkstreamsLiveState,
  userId: string,
): WorkstreamsLiveState {
  if (!userId || (state.meUserId && userId === state.meUserId)) return state;
  if (!state.peers.some((peer) => peer.userId === userId)) return state;
  if (state.followingUserId === userId) return state;
  return { ...state, followingUserId: userId };
}

export function reduceStopFollowingPeer(state: WorkstreamsLiveState): WorkstreamsLiveState {
  if (state.followingUserId === null) return state;
  return { ...state, followingUserId: null };
}

function threadAccessEqual(a: ThreadAccessSummary | undefined, b: ThreadAccessSummary): boolean {
  if (!a) return false;
  if (a === b) return true;
  const aTeams = a.collaboratorTeamIds ?? [];
  const bTeams = b.collaboratorTeamIds ?? [];
  if (
    a.threadId !== b.threadId ||
    a.ownerUserId !== b.ownerUserId ||
    a.ownerDisplayName !== b.ownerDisplayName ||
    a.accessMode !== b.accessMode ||
    a.myRole !== b.myRole ||
    a.collaboratorUserIds.length !== b.collaboratorUserIds.length ||
    aTeams.length !== bTeams.length
  ) {
    return false;
  }
  for (let i = 0; i < a.collaboratorUserIds.length; i += 1) {
    if (a.collaboratorUserIds[i] !== b.collaboratorUserIds[i]) {
      return false;
    }
  }
  for (let i = 0; i < aTeams.length; i += 1) {
    if (aTeams[i] !== bTeams[i]) {
      return false;
    }
  }
  return true;
}

function peersListEqual(
  a: ReadonlyArray<OrgPresencePeer> | undefined,
  b: ReadonlyArray<OrgPresencePeer>,
): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.userId !== right.userId ||
      left.displayName !== right.displayName ||
      left.avatarUrl !== right.avatarUrl ||
      left.workstreamId !== right.workstreamId ||
      left.threadId !== right.threadId ||
      left.typingThreadId !== right.typingThreadId
    ) {
      return false;
    }
  }
  return true;
}

function tracksListEqual(
  a: ReadonlyArray<WorkstreamTrackSummary> | undefined,
  b: ReadonlyArray<WorkstreamTrackSummary>,
): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.threadId !== right.threadId ||
      left.workstreamId !== right.workstreamId ||
      left.projectId !== right.projectId ||
      left.title !== right.title ||
      left.status !== right.status ||
      left.branch !== right.branch ||
      left.needsHuman !== right.needsHuman ||
      left.updatedAt !== right.updatedAt ||
      left.accessMode !== right.accessMode ||
      left.myRole !== right.myRole
    ) {
      return false;
    }
  }
  return true;
}

let state: WorkstreamsLiveState = createInitialWorkstreamsLiveState();
const listeners = new Set<() => void>();

// Cached peer projections
let cachedPeersInput: ReadonlyArray<OrgPresencePeer> = EMPTY_PEERS;
let cachedPeersMeUserId: string | null = null;
let cachedOnlinePeers: ReadonlyArray<OrgPresencePeer> = EMPTY_PEERS;
let cachedThreadViewersMap = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let cachedWorkstreamViewersMap = new Map<string, ReadonlyArray<OrgPresencePeer>>();
let cachedThreadTypistsMap = new Map<string, ReadonlyArray<OrgPresencePeer>>();

// Cached track projections
let cachedTracksInput: ReadonlyArray<WorkstreamTrackSummary> = EMPTY_TRACKS;
let cachedNeedsHumanTracks: ReadonlyArray<WorkstreamTrackSummary> = EMPTY_TRACKS;
let cachedTrackByThreadId = new Map<string, WorkstreamTrackSummary>();
let cachedTracksByWorkstreamId = new Map<string, ReadonlyArray<WorkstreamTrackSummary>>();
let cachedBranchCollisionsMap = new Map<string, ReadonlyArray<WorkstreamTrackSummary>>();

function resolveEffectiveMeUserId(): string | null {
  return state.meUserId ?? getDockyardContextSnapshot()?.user.userId ?? null;
}

function refreshPeerCachesIfNeeded(): void {
  const meUserId = resolveEffectiveMeUserId();
  if (cachedPeersInput === state.peers && cachedPeersMeUserId === meUserId) return;
  cachedPeersInput = state.peers;
  cachedPeersMeUserId = meUserId;

  const online = state.peers.filter((peer) => !meUserId || peer.userId !== meUserId);
  cachedOnlinePeers = peersListEqual(cachedOnlinePeers, online)
    ? cachedOnlinePeers
    : online.length > 0
      ? online
      : EMPTY_PEERS;

  const nextThreadViewers = new Map<string, OrgPresencePeer[]>();
  const nextWorkstreamViewers = new Map<string, OrgPresencePeer[]>();
  const nextThreadTypists = new Map<string, OrgPresencePeer[]>();

  for (const peer of cachedOnlinePeers) {
    if (peer.threadId) {
      const bucket = nextThreadViewers.get(peer.threadId) ?? [];
      bucket.push(peer);
      nextThreadViewers.set(peer.threadId, bucket);
    }
    if (peer.workstreamId) {
      const bucket = nextWorkstreamViewers.get(peer.workstreamId) ?? [];
      bucket.push(peer);
      nextWorkstreamViewers.set(peer.workstreamId, bucket);
    }
    if (peer.typingThreadId) {
      const bucket = nextThreadTypists.get(peer.typingThreadId) ?? [];
      bucket.push(peer);
      nextThreadTypists.set(peer.typingThreadId, bucket);
    }
  }

  const stabilizedThreadViewers = new Map<string, ReadonlyArray<OrgPresencePeer>>();
  for (const [key, list] of nextThreadViewers) {
    const prev = cachedThreadViewersMap.get(key);
    stabilizedThreadViewers.set(key, peersListEqual(prev, list) ? prev! : list);
  }
  cachedThreadViewersMap = stabilizedThreadViewers;

  const stabilizedWorkstreamViewers = new Map<string, ReadonlyArray<OrgPresencePeer>>();
  for (const [key, list] of nextWorkstreamViewers) {
    const prev = cachedWorkstreamViewersMap.get(key);
    stabilizedWorkstreamViewers.set(key, peersListEqual(prev, list) ? prev! : list);
  }
  cachedWorkstreamViewersMap = stabilizedWorkstreamViewers;

  const stabilizedThreadTypists = new Map<string, ReadonlyArray<OrgPresencePeer>>();
  for (const [key, list] of nextThreadTypists) {
    const prev = cachedThreadTypistsMap.get(key);
    stabilizedThreadTypists.set(key, peersListEqual(prev, list) ? prev! : list);
  }
  cachedThreadTypistsMap = stabilizedThreadTypists;
}

function refreshTrackCachesIfNeeded(): void {
  if (cachedTracksInput === state.tracks) return;
  cachedTracksInput = state.tracks;

  const nextNeedsHuman = state.tracks.filter((track) => track.needsHuman);
  cachedNeedsHumanTracks = tracksListEqual(cachedNeedsHumanTracks, nextNeedsHuman)
    ? cachedNeedsHumanTracks
    : nextNeedsHuman.length > 0
      ? nextNeedsHuman
      : EMPTY_TRACKS;

  const nextByThread = new Map<string, WorkstreamTrackSummary>();
  const nextByWorkstream = new Map<string, WorkstreamTrackSummary[]>();
  for (const track of state.tracks) {
    nextByThread.set(track.threadId, track);
    const bucket = nextByWorkstream.get(track.workstreamId) ?? [];
    bucket.push(track);
    nextByWorkstream.set(track.workstreamId, bucket);
  }
  cachedTrackByThreadId = nextByThread;

  const stabilizedByWorkstream = new Map<string, ReadonlyArray<WorkstreamTrackSummary>>();
  for (const [wsId, list] of nextByWorkstream) {
    const prev = cachedTracksByWorkstreamId.get(wsId);
    stabilizedByWorkstream.set(wsId, tracksListEqual(prev, list) ? prev! : list);
  }
  cachedTracksByWorkstreamId = stabilizedByWorkstream;
  cachedBranchCollisionsMap = new Map();
}

function setState(next: WorkstreamsLiveState): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
let httpFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let visibilityBound = false;

let presenceStack: ReadonlyArray<PresenceStackEntry> = [];
let activePresence: ActivePresenceTarget = {
  workstreamId: null,
  threadId: null,
};
let activeTypingThreadId: string | null = null;
let typingIdleTimer: ReturnType<typeof setTimeout> | null = null;
let presenceFlushScheduled = false;
let lastSentPresenceSignature: string | null = null;

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function flushPresenceFrame(): void {
  presenceFlushScheduled = false;
  if (activeTypingThreadId !== null && activeTypingThreadId !== activePresence.threadId) {
    if (typingIdleTimer !== null) {
      clearTimeout(typingIdleTimer);
      typingIdleTimer = null;
    }
    activeTypingThreadId = null;
  }
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const payload = isDocumentHidden()
    ? {
        type: "presence",
        workstreamId: null,
        threadId: null,
        typingThreadId: null,
      }
    : {
        type: "presence",
        workstreamId: activePresence.workstreamId,
        threadId: activePresence.threadId,
        typingThreadId: activeTypingThreadId,
      };
  const signature = `${payload.workstreamId ?? ""}\u0000${payload.threadId ?? ""}\u0000${payload.typingThreadId ?? ""}`;
  if (signature === lastSentPresenceSignature) return;
  try {
    ws.send(JSON.stringify(payload));
    lastSentPresenceSignature = signature;
  } catch {
    // Socket closed mid-send; reconnect loop handles recovery.
  }
}

function sendPresenceFrame(): void {
  if (presenceFlushScheduled) return;
  presenceFlushScheduled = true;
  queueMicrotask(flushPresenceFrame);
}

function syncActivePresenceFromStack(): void {
  const next = resolveTopPresence(presenceStack);
  if (
    activePresence.workstreamId === next.workstreamId &&
    activePresence.threadId === next.threadId
  ) {
    return;
  }
  activePresence = next;
  sendPresenceFrame();
}

function handleVisibilityChange(): void {
  if (isDocumentHidden()) {
    if (typingIdleTimer !== null) {
      clearTimeout(typingIdleTimer);
      typingIdleTimer = null;
    }
    activeTypingThreadId = null;
  }
  sendPresenceFrame();
}

function bindVisibilityListener(): void {
  if (visibilityBound || typeof document === "undefined") return;
  document.addEventListener("visibilitychange", handleVisibilityChange);
  visibilityBound = true;
}

function unbindVisibilityListener(): void {
  if (!visibilityBound || typeof document === "undefined") return;
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  visibilityBound = false;
}

function clearPingTimer(): void {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearHttpFallbackTimer(): void {
  if (httpFallbackTimer !== null) {
    clearTimeout(httpFallbackTimer);
    httpFallbackTimer = null;
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null || listeners.size === 0 || !isDockyardCloudMode()) return;
  const base = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_BASE_MS * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  const jitter = base * (0.8 + Math.random() * 0.4);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (listeners.size > 0 && isDockyardCloudMode()) {
      openSocket();
    }
  }, Math.round(jitter));
}

function openSocket(): void {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
  if (!isDockyardCloudMode()) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  bindVisibilityListener();
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${window.location.host}/api/dockyard/live/ws`;

  if (!state.hydrated && httpFallbackTimer === null) {
    httpFallbackTimer = setTimeout(() => {
      httpFallbackTimer = null;
      if (!state.hydrated && listeners.size > 0 && isDockyardCloudMode()) {
        void hydrateFromHttp();
      }
    }, INITIAL_HTTP_FALLBACK_MS);
  }

  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    reconnectAttempt = 0;
    lastSentPresenceSignature = null;
    setState({ ...state, connected: true });
    sendPresenceFrame();
    clearPingTimer();
    pingTimer = setInterval(() => {
      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send("ping");
        } catch {
          // Ignore send errors; close handler will reconnect.
        }
      }
    }, WS_PING_INTERVAL_MS);
  });

  socket.addEventListener("message", (event) => {
    if (ws !== socket || typeof event.data !== "string") return;
    if (event.data === "pong" || event.data === "ping") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || !("type" in parsed)) return;
    const frame = parsed as WorkstreamsLiveServerFrame;
    const wasHydrated = state.hydrated;
    if (frame.type === "snapshot") {
      clearHttpFallbackTimer();
    }
    setState(reduceWorkstreamsLiveFrame(state, frame));
    if (frame.type === "snapshot" && wasHydrated) {
      // Refresh any currently loaded workstream details after a reconnect so missed item events sync.
      for (const loadedId of Object.keys(state.detailsById)) {
        void fetchWorkstreamDetail(loadedId, { force: true });
      }
    }
  });

  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    lastSentPresenceSignature = null;
    clearPingTimer();
    if (state.connected) {
      setState({ ...state, connected: false });
    }
    scheduleReconnect();
  });

  socket.addEventListener("error", () => {
    // Close event follows and triggers reconnect.
  });
}

function closeSocket(): void {
  clearReconnectTimer();
  clearPingTimer();
  clearHttpFallbackTimer();
  unbindVisibilityListener();
  if (typingIdleTimer !== null) {
    clearTimeout(typingIdleTimer);
    typingIdleTimer = null;
  }
  activeTypingThreadId = null;
  lastSentPresenceSignature = null;
  const socket = ws;
  ws = null;
  if (socket) {
    try {
      socket.close();
    } catch {
      // Ignore close errors.
    }
  }
  if (state.connected) {
    setState({ ...state, connected: false });
  }
}

async function hydrateFromHttp(): Promise<void> {
  if (!isDockyardCloudMode() || state.hydrated) return;
  const result = await listWorkstreams();
  if (!result.ok || state.hydrated) return;
  setState(
    reduceWorkstreamsLiveFrame(state, {
      type: "snapshot",
      me: getDockyardContextSnapshot()?.user.userId ?? null,
      workstreams: result.data.workstreams,
      tracks: result.data.tracks,
      peers: result.data.peers ?? state.peers,
      ...(result.data.threadAccess ? { threadAccess: result.data.threadAccess } : {}),
    }),
  );
}

function subscribe(listener: () => void): () => void {
  if (!isDockyardCloudMode()) return () => {};
  listeners.add(listener);
  if (disconnectGraceTimer !== null) {
    clearTimeout(disconnectGraceTimer);
    disconnectGraceTimer = null;
  }
  openSocket();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && disconnectGraceTimer === null) {
      disconnectGraceTimer = setTimeout(() => {
        disconnectGraceTimer = null;
        if (listeners.size === 0) {
          closeSocket();
        }
      }, WS_DISCONNECT_GRACE_MS);
    }
  };
}

const inflightDetailFetches = new Map<string, Promise<WorkstreamDetail | null>>();
const inflightThreadAccessFetches = new Set<string>();

export function ensureThreadAccessLoaded(threadId: string): void {
  if (!threadId || !isDockyardCloudMode()) return;
  if (threadId in state.threadAccessById) return;
  if (!state.threadAccessHydrated && !state.hydrated) return;
  if (inflightThreadAccessFetches.has(threadId)) return;
  inflightThreadAccessFetches.add(threadId);
  void getThreadAccess(threadId).then((result) => {
    inflightThreadAccessFetches.delete(threadId);
    if (!result.ok) return;
    applyThreadAccessUpdated(result.data.access);
  });
}

function fetchWorkstreamDetail(
  workstreamId: string,
  options?: { readonly force?: boolean },
): Promise<WorkstreamDetail | null> {
  if (!workstreamId || !isDockyardCloudMode()) return Promise.resolve(null);
  const existing = inflightDetailFetches.get(workstreamId);
  if (existing && !options?.force) return existing;

  setState(reduceWorkstreamDetailLoading(state, workstreamId));
  const promise = getWorkstreamDetail(workstreamId).then((result) => {
    inflightDetailFetches.delete(workstreamId);
    if (!result.ok) {
      setState(reduceWorkstreamDetailError(state, workstreamId, result.error));
      return null;
    }
    setState(reduceWorkstreamDetailLoaded(state, result.data));
    return result.data;
  });
  inflightDetailFetches.set(workstreamId, promise);
  return promise;
}

export function applyWorkstreamRecord(workstream: WorkstreamRecord): void {
  setState(reduceLocalWorkstreamRecord(state, workstream));
}

export function applyWorkstreamDeleted(workstreamId: string): void {
  setState(reduceWorkstreamsLiveFrame(state, { type: "workstream.deleted", workstreamId }));
}

export function applyWorkstreamItemUpsert(workstreamId: string, item: WorkstreamItemRecord): void {
  setState(reduceWorkstreamsLiveFrame(state, { type: "item.upserted", workstreamId, item }));
}

export function applyWorkstreamItemDeleted(workstreamId: string, itemId: string): void {
  setState(reduceWorkstreamsLiveFrame(state, { type: "item.deleted", workstreamId, itemId }));
}

export function applyWorkstreamTracksUpdated(
  workstreamId: string,
  tracks: ReadonlyArray<WorkstreamTrackSummary>,
  workstream?: WorkstreamSummary,
): void {
  setState(
    reduceWorkstreamsLiveFrame(state, {
      type: "tracks.updated",
      workstreamId,
      tracks,
      ...(workstream ? { workstream } : {}),
    }),
  );
}

export function applyThreadAccessUpdated(access: ThreadAccessSummary): void {
  setState(reduceWorkstreamsLiveFrame(state, { type: "threadAccess.updated", access }));
}

export function isDockyardPrimaryEnvironment(
  environmentId: string | null | undefined,
  primaryEnvironmentId: string | null | undefined,
): boolean {
  return (
    isDockyardCloudMode() &&
    Boolean(environmentId) &&
    Boolean(primaryEnvironmentId) &&
    environmentId === primaryEnvironmentId
  );
}

export function isDockyardNonOwnerRole(role: ThreadAccessRole | null | undefined): boolean {
  return role === "view" || role === "collaborate" || role === "none";
}

function readThreadAccess(threadId: string | null | undefined): ThreadAccessSummary | null {
  if (!threadId || !isDockyardCloudMode()) return null;
  return state.threadAccessById[threadId] ?? null;
}

export function readThreadRole(threadId: string | null | undefined): ThreadAccessRole | null {
  return readThreadAccess(threadId)?.myRole ?? null;
}

export function pushActivePresence(
  sourceId: string,
  value: ActivePresenceTarget & { readonly priority?: number },
): void {
  if (!sourceId || !isDockyardCloudMode()) return;
  presenceStack = pushPresenceStackEntry(presenceStack, sourceId, value);
  syncActivePresenceFromStack();
}

export function popActivePresence(sourceId: string): void {
  if (!sourceId || !isDockyardCloudMode()) return;
  const nextStack = popPresenceStackEntry(presenceStack, sourceId);
  if (nextStack === presenceStack) return;
  presenceStack = nextStack;
  syncActivePresenceFromStack();
}

export function getActivePresenceSnapshot(): ActivePresenceTarget {
  return activePresence;
}

export function reportComposerTyping(threadId: string): void {
  if (!threadId || !isDockyardCloudMode() || isDocumentHidden()) return;
  const changed = activeTypingThreadId !== threadId;
  activeTypingThreadId = threadId;
  if (typingIdleTimer !== null) {
    clearTimeout(typingIdleTimer);
  }
  typingIdleTimer = setTimeout(() => {
    typingIdleTimer = null;
    if (activeTypingThreadId === threadId) {
      activeTypingThreadId = null;
      sendPresenceFrame();
    }
  }, TYPING_IDLE_TIMEOUT_MS);

  if (changed) {
    sendPresenceFrame();
  }
}

export function clearComposerTyping(threadId?: string | null): void {
  if (!isDockyardCloudMode()) return;
  if (threadId && activeTypingThreadId !== threadId) return;
  if (typingIdleTimer !== null) {
    clearTimeout(typingIdleTimer);
    typingIdleTimer = null;
  }
  if (activeTypingThreadId !== null) {
    activeTypingThreadId = null;
    sendPresenceFrame();
  }
}

export function startFollowingPeer(userId: string): void {
  setState(reduceStartFollowingPeer(state, userId));
}

export function stopFollowingPeer(): void {
  setState(reduceStopFollowingPeer(state));
}

export function useWorkstreamsList(): ReadonlyArray<WorkstreamSummary> {
  return useSyncExternalStore(
    subscribe,
    () => state.workstreams,
    () => EMPTY_WORKSTREAMS,
  );
}

export function useWorkstreamDetail(workstreamId: string): {
  readonly detail: WorkstreamDetail | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly reload: () => void;
} {
  const entry = useSyncExternalStore(
    subscribe,
    () => state.detailsById[workstreamId] ?? EMPTY_DETAIL_ENTRY,
    () => EMPTY_DETAIL_ENTRY,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the selected workstream detail from the external store when mounted or when workstreamId changes
  useEffect(() => {
    if (!workstreamId || !isDockyardCloudMode()) return;
    const current = state.detailsById[workstreamId];
    if (!current || (!current.detail && !current.loading && !current.error)) {
      void fetchWorkstreamDetail(workstreamId);
    }
  }, [workstreamId]);

  const reload = () => {
    void fetchWorkstreamDetail(workstreamId, { force: true });
  };

  return {
    detail: entry.detail,
    loading: entry.loading,
    error: entry.error,
    reload,
  };
}

export function useWorkstreamForThread(
  threadId: string | null | undefined,
): WorkstreamSummary | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!threadId) return null;
      refreshTrackCachesIfNeeded();
      const track = cachedTrackByThreadId.get(threadId);
      if (!track) return null;
      return state.workstreams.find((entry) => entry.id === track.workstreamId) ?? null;
    },
    () => null,
  );
}

export function useOnlineOrgPeers(): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribe,
    () => {
      refreshPeerCachesIfNeeded();
      return cachedOnlinePeers;
    },
    () => EMPTY_PEERS,
  );
}

export function useThreadViewers(
  threadId: string | null | undefined,
): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!threadId) return EMPTY_PEERS;
      refreshPeerCachesIfNeeded();
      return cachedThreadViewersMap.get(threadId) ?? EMPTY_PEERS;
    },
    () => EMPTY_PEERS,
  );
}

export function useWorkstreamViewers(
  workstreamId: string | null | undefined,
): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!workstreamId) return EMPTY_PEERS;
      refreshPeerCachesIfNeeded();
      return cachedWorkstreamViewersMap.get(workstreamId) ?? EMPTY_PEERS;
    },
    () => EMPTY_PEERS,
  );
}

export function useThreadTypists(
  threadId: string | null | undefined,
): ReadonlyArray<OrgPresencePeer> {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!threadId) return EMPTY_PEERS;
      refreshPeerCachesIfNeeded();
      return cachedThreadTypistsMap.get(threadId) ?? EMPTY_PEERS;
    },
    () => EMPTY_PEERS,
  );
}

export function useNeedsHumanTracks(): ReadonlyArray<WorkstreamTrackSummary> {
  return useSyncExternalStore(
    subscribe,
    () => {
      refreshTrackCachesIfNeeded();
      return cachedNeedsHumanTracks;
    },
    () => EMPTY_TRACKS,
  );
}

export function useBranchCollisions(
  projectId: string | null | undefined,
  branch: string | null | undefined,
  excludeThreadId?: string | null | undefined,
): ReadonlyArray<WorkstreamTrackSummary> {
  return useSyncExternalStore(
    subscribe,
    () => {
      const normalizedBranch = branch?.trim() ?? "";
      if (!normalizedBranch) return EMPTY_TRACKS;
      refreshTrackCachesIfNeeded();
      const cacheKey = `${projectId ?? ""}\u0000${normalizedBranch}\u0000${excludeThreadId ?? ""}`;
      const existing = cachedBranchCollisionsMap.get(cacheKey);
      if (existing) return existing;
      const computed = findBranchCollisions(state.tracks, projectId, branch, excludeThreadId);
      cachedBranchCollisionsMap.set(cacheKey, computed);
      return computed;
    },
    () => EMPTY_TRACKS,
  );
}

export function useFollowingUserId(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => state.followingUserId,
    () => null,
  );
}

export function useFollowingPeer(): OrgPresencePeer | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!state.followingUserId) return null;
      return state.peers.find((peer) => peer.userId === state.followingUserId) ?? null;
    },
    () => null,
  );
}

export function useThreadAccessHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (isDockyardCloudMode() ? state.threadAccessHydrated : false),
    () => false,
  );
}

export function useWorkstreamsHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (isDockyardCloudMode() ? state.hydrated : false),
    () => false,
  );
}

export function useThreadAccess(threadId: string | null | undefined): ThreadAccessSummary | null {
  return useSyncExternalStore(
    subscribe,
    () => (threadId && isDockyardCloudMode() ? (state.threadAccessById[threadId] ?? null) : null),
    () => null,
  );
}

export function useThreadRole(threadId: string | null | undefined): ThreadAccessRole | null {
  return useSyncExternalStore(
    subscribe,
    () =>
      threadId && isDockyardCloudMode() ? (state.threadAccessById[threadId]?.myRole ?? null) : null,
    () => null,
  );
}

export function useThreadAccessMap(): Readonly<Record<string, ThreadAccessSummary>> {
  return useSyncExternalStore(
    subscribe,
    () => (isDockyardCloudMode() ? state.threadAccessById : EMPTY_THREAD_ACCESS_BY_ID),
    () => EMPTY_THREAD_ACCESS_BY_ID,
  );
}
