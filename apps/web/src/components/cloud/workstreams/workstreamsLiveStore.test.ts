import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type {
  OrgPresencePeer,
  ThreadAccessSummary,
  WorkstreamDetail,
  WorkstreamItemRecord,
  WorkstreamSummary,
  WorkstreamTrackSummary,
} from "~/lib/workstreamsApi";
import {
  createFollowNavigationTracker,
  normalizeFollowRouteKey,
  resolvePeerFollowTarget,
  stepFollowNavigation,
} from "./WorkstreamsFollowNavigator";
import {
  createInitialWorkstreamsLiveState,
  findBranchCollisions,
  getActivePresenceSnapshot,
  popActivePresence,
  popPresenceStackEntry,
  pushActivePresence,
  pushPresenceStackEntry,
  reduceLocalWorkstreamRecord,
  reduceStartFollowingPeer,
  reduceStopFollowingPeer,
  reduceWorkstreamDetailError,
  reduceWorkstreamDetailLoaded,
  reduceWorkstreamDetailLoading,
  reduceWorkstreamsLiveFrame,
  resolveTopPresence,
  type PresenceStackEntry,
} from "./workstreamsLiveStore";

function makeWorkstream(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  return {
    id: "ws_1",
    title: "Auth Migration",
    goal: "Move sessions to OIDC",
    template: "migration",
    status: "active",
    projectId: "proj_1",
    defaultBranch: "main",
    brief: "Initial brief",
    createdByUserId: "usr_alice",
    createdByName: "Alice",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    trackCount: 1,
    activeTrackCount: 1,
    needsHumanCount: 0,
    taskCounts: { total: 2, done: 1 },
    checkCounts: { total: 1, passing: 1, failing: 0 },
    noteCount: 0,
    ...overrides,
  };
}

function makeTrack(overrides: Partial<WorkstreamTrackSummary> = {}): WorkstreamTrackSummary {
  return {
    threadId: "thr_1",
    workstreamId: "ws_1",
    projectId: "proj_1",
    title: "Refactor session middleware",
    status: "running",
    branch: "feat/oidc",
    needsHuman: false,
    createdByUserId: "usr_alice",
    createdByName: "Alice",
    updatedAt: "2026-12-01T10:05:00.000Z",
    ...overrides,
  };
}

function makeItem(overrides: Partial<WorkstreamItemRecord> = {}): WorkstreamItemRecord {
  return {
    id: "item_1",
    workstreamId: "ws_1",
    kind: "task",
    title: "Update callback route",
    body: "Verify state nonce",
    status: "todo",
    threadId: null,
    assigneeUserId: null,
    assigneeName: null,
    evidence: null,
    author: {
      kind: "human",
      userId: "usr_alice",
      displayName: "Alice",
      avatarUrl: null,
    },
    position: 0,
    createdAt: "2026-12-01T10:01:00.000Z",
    updatedAt: "2026-12-01T10:01:00.000Z",
    ...overrides,
  };
}

function makePeer(overrides: Partial<OrgPresencePeer> = {}): OrgPresencePeer {
  return {
    userId: "usr_bob",
    displayName: "Bob Rivera",
    avatarUrl: null,
    workstreamId: "ws_1",
    threadId: "thr_1",
    typingThreadId: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeThreadAccess(overrides: Partial<ThreadAccessSummary> = {}): ThreadAccessSummary {
  return {
    threadId: "thr_1",
    ownerUserId: "usr_alice",
    ownerDisplayName: "Alice",
    accessMode: "org_view",
    collaboratorUserIds: [],
    myRole: "view",
    ...overrides,
  };
}

describe("workstreamsLiveStore reducers", () => {
  it("hydrates snapshot, extracts me userId, and sorts workstreams by updatedAt desc", () => {
    const initial = createInitialWorkstreamsLiveState();
    const older = makeWorkstream({ id: "ws_old", updatedAt: "2026-12-01T08:00:00.000Z" });
    const newer = makeWorkstream({ id: "ws_new", updatedAt: "2026-12-01T12:00:00.000Z" });
    const track = makeTrack({ workstreamId: "ws_new" });
    const peer = makePeer();

    const next = reduceWorkstreamsLiveFrame(initial, {
      type: "snapshot",
      me: { userId: "usr_alice" },
      workstreams: [older, newer],
      tracks: [track],
      peers: [peer],
    });

    expect(next.hydrated).toBe(true);
    expect(next.meUserId).toBe("usr_alice");
    expect(next.workstreams.map((w) => w.id)).toEqual(["ws_new", "ws_old"]);
    expect(next.tracks).toEqual([track]);
    expect(next.peers).toEqual([peer]);
  });

  it("upserts and deletes workstreams and syncs loaded detail entries", () => {
    const ws = makeWorkstream();
    const detail: WorkstreamDetail = {
      workstream: ws,
      items: [makeItem()],
      tracks: [makeTrack()],
    };
    let state = reduceWorkstreamDetailLoaded(createInitialWorkstreamsLiveState(), detail);

    const updatedWs = makeWorkstream({
      title: "Auth Migration v2",
      updatedAt: "2026-12-01T14:00:00.000Z",
    });
    state = reduceWorkstreamsLiveFrame(state, {
      type: "workstream.upserted",
      workstream: updatedWs,
    });
    expect(state.workstreams[0]?.title).toBe("Auth Migration v2");
    expect(state.detailsById.ws_1?.detail?.workstream.title).toBe("Auth Migration v2");

    state = reduceWorkstreamsLiveFrame(state, {
      type: "workstream.deleted",
      workstreamId: "ws_1",
    });
    expect(state.workstreams).toEqual([]);
    expect(state.tracks).toEqual([]);
    expect(state.detailsById.ws_1).toBeUndefined();
  });

  it("upserts and deletes items in loaded workstream details with stable ordering", () => {
    const detail: WorkstreamDetail = {
      workstream: makeWorkstream(),
      items: [makeItem({ id: "item_2", position: 2 })],
      tracks: [],
    };
    let state = reduceWorkstreamDetailLoaded(createInitialWorkstreamsLiveState(), detail);

    state = reduceWorkstreamsLiveFrame(state, {
      type: "item.upserted",
      workstreamId: "ws_1",
      item: makeItem({ id: "item_1", position: 0, status: "done" }),
    });
    expect(state.detailsById.ws_1?.detail?.items.map((item) => item.id)).toEqual([
      "item_1",
      "item_2",
    ]);
    expect(state.workstreams[0]?.taskCounts).toEqual({ total: 2, done: 1 });

    state = reduceWorkstreamsLiveFrame(state, {
      type: "item.deleted",
      workstreamId: "ws_1",
      itemId: "item_1",
    });
    expect(state.detailsById.ws_1?.detail?.items.map((item) => item.id)).toEqual(["item_2"]);
    expect(state.workstreams[0]?.taskCounts).toEqual({ total: 1, done: 0 });
  });

  it("replaces tracks for a single workstream without affecting other workstreams", () => {
    let state = reduceWorkstreamsLiveFrame(createInitialWorkstreamsLiveState(), {
      type: "snapshot",
      me: "usr_alice",
      workstreams: [makeWorkstream({ id: "ws_1" }), makeWorkstream({ id: "ws_2" })],
      tracks: [
        makeTrack({ threadId: "thr_1", workstreamId: "ws_1" }),
        makeTrack({ threadId: "thr_2", workstreamId: "ws_2" }),
      ],
      peers: [],
    });

    const newTrack = makeTrack({ threadId: "thr_3", workstreamId: "ws_1", needsHuman: true });
    state = reduceWorkstreamsLiveFrame(state, {
      type: "tracks.updated",
      workstreamId: "ws_1",
      tracks: [newTrack],
      workstream: makeWorkstream({ id: "ws_1", needsHumanCount: 1 }),
    });

    expect(state.tracks.map((track) => track.threadId).toSorted()).toEqual(["thr_2", "thr_3"]);
    expect(state.workstreams.find((w) => w.id === "ws_1")?.needsHumanCount).toBe(1);
  });

  it("manages Follow Mode and automatically stops following when peer disconnects", () => {
    const bob = makePeer({ userId: "usr_bob", threadId: "thr_1" });
    const carol = makePeer({ userId: "usr_carol", displayName: "Carol", threadId: "thr_2" });
    let state = reduceWorkstreamsLiveFrame(createInitialWorkstreamsLiveState(), {
      type: "snapshot",
      me: "usr_alice",
      workstreams: [],
      tracks: [],
      peers: [bob, carol],
    });

    // Cannot follow self
    state = reduceStartFollowingPeer(state, "usr_alice");
    expect(state.followingUserId).toBeNull();

    // Follow Bob
    state = reduceStartFollowingPeer(state, "usr_bob");
    expect(state.followingUserId).toBe("usr_bob");

    // Bob moves to another thread -> follow persists
    state = reduceWorkstreamsLiveFrame(state, {
      type: "peers.updated",
      peers: [{ ...bob, threadId: "thr_9" }, carol],
    });
    expect(state.followingUserId).toBe("usr_bob");

    // Bob leaves -> follow ends automatically
    state = reduceWorkstreamsLiveFrame(state, {
      type: "peers.updated",
      peers: [carol],
    });
    expect(state.followingUserId).toBeNull();

    // Manual stop works
    state = reduceStartFollowingPeer(state, "usr_carol");
    expect(state.followingUserId).toBe("usr_carol");
    state = reduceStopFollowingPeer(state);
    expect(state.followingUserId).toBeNull();
  });

  it("tracks detail loading, error, and local record updates", () => {
    let state = reduceWorkstreamDetailLoading(createInitialWorkstreamsLiveState(), "ws_1");
    expect(state.detailsById.ws_1?.loading).toBe(true);
    expect(state.detailsById.ws_1?.error).toBeNull();

    state = reduceWorkstreamDetailError(state, "ws_1", "Failed to load");
    expect(state.detailsById.ws_1?.loading).toBe(false);
    expect(state.detailsById.ws_1?.error).toBe("Failed to load");

    state = reduceLocalWorkstreamRecord(state, makeWorkstream({ status: "paused" }));
    expect(state.workstreams[0]?.status).toBe("paused");
  });

  it("detects branch collisions across active tracks on the same project and branch", () => {
    const tracks = [
      makeTrack({
        threadId: "thr_self",
        projectId: "proj_1",
        branch: "feat/oidc",
        status: "running",
      }),
      makeTrack({
        threadId: "thr_other",
        projectId: "proj_1",
        branch: "feat/oidc",
        status: "idle",
      }),
      makeTrack({
        threadId: "thr_done",
        projectId: "proj_1",
        branch: "feat/oidc",
        status: "completed",
      }),
      makeTrack({
        threadId: "thr_diff_proj",
        projectId: "proj_2",
        branch: "feat/oidc",
        status: "running",
      }),
      makeTrack({
        threadId: "thr_diff_branch",
        projectId: "proj_1",
        branch: "feat/other",
        status: "running",
      }),
    ];

    const collisions = findBranchCollisions(tracks, "proj_1", "feat/oidc", "thr_self");
    expect(collisions.map((t) => t.threadId)).toEqual(["thr_other"]);

    expect(findBranchCollisions(tracks, "proj_1", null, "thr_self")).toEqual([]);
    expect(findBranchCollisions(tracks, "proj_1", "   ", "thr_self")).toEqual([]);
  });

  it("restores previous active thread cleanly when a secondary presence source pops", () => {
    let stack: ReadonlyArray<PresenceStackEntry> = [];
    stack = pushPresenceStackEntry(stack, "main-thread", {
      workstreamId: "ws_1",
      threadId: "thr_main",
      priority: 1,
    });
    expect(resolveTopPresence(stack)).toEqual({ workstreamId: "ws_1", threadId: "thr_main" });

    // Lower-priority side pane does not hijack primary route presence.
    stack = pushPresenceStackEntry(stack, "side-pane", {
      workstreamId: "ws_2",
      threadId: "thr_side",
      priority: 0,
    });
    expect(resolveTopPresence(stack)).toEqual({ workstreamId: "ws_1", threadId: "thr_main" });

    // Popout window (same priority) becomes active; closing it restores main thread cleanly.
    stack = pushPresenceStackEntry(stack, "popout-thread", {
      workstreamId: "ws_3",
      threadId: "thr_popout",
      priority: 1,
    });
    expect(resolveTopPresence(stack)).toEqual({ workstreamId: "ws_3", threadId: "thr_popout" });

    stack = popPresenceStackEntry(stack, "popout-thread");
    expect(resolveTopPresence(stack)).toEqual({ workstreamId: "ws_1", threadId: "thr_main" });

    // Popping unknown source is a no-op.
    expect(popPresenceStackEntry(stack, "unknown-source")).toBe(stack);

    // Popping primary falls back to side pane, then clears to null when side pane closes.
    stack = popPresenceStackEntry(stack, "main-thread");
    expect(resolveTopPresence(stack)).toEqual({ workstreamId: "ws_2", threadId: "thr_side" });

    stack = popPresenceStackEntry(stack, "side-pane");
    expect(resolveTopPresence(stack)).toEqual({ workstreamId: null, threadId: null });
  });

  it("maintains reference-counted presence on the live store across pop and push", () => {
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      value: { __DOCKYARD_CLOUD__: true },
      configurable: true,
      writable: true,
    });
    try {
      pushActivePresence("route-main", {
        workstreamId: "ws_1",
        threadId: "thr_a",
        priority: 1,
      });
      expect(getActivePresenceSnapshot()).toEqual({ workstreamId: "ws_1", threadId: "thr_a" });

      pushActivePresence("route-popout", {
        workstreamId: "ws_2",
        threadId: "thr_b",
        priority: 1,
      });
      expect(getActivePresenceSnapshot()).toEqual({ workstreamId: "ws_2", threadId: "thr_b" });

      popActivePresence("route-popout");
      expect(getActivePresenceSnapshot()).toEqual({ workstreamId: "ws_1", threadId: "thr_a" });

      popActivePresence("route-main");
      expect(getActivePresenceSnapshot()).toEqual({ workstreamId: null, threadId: null });
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("handles rapid A -> B -> C peer switches, bounces, and encoded IDs without falsely canceling Follow Mode", () => {
    const tracker = createFollowNavigationTracker();
    const envId = "env:local/1" as EnvironmentId;
    const threadA = "thr/a:1";
    const threadB = "thr/b:2";
    const threadC = "thr/c:3";

    const targetA = resolvePeerFollowTarget(makePeer({ threadId: threadA }), envId);
    const targetB = resolvePeerFollowTarget(makePeer({ threadId: threadB }), envId);
    const targetC = resolvePeerFollowTarget(makePeer({ threadId: threadC }), envId);

    // Start following Bob while on home route -> navigates to A.
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: null,
          workstreamId: null,
          pathname: "/",
        }),
        peerTarget: targetA,
      }),
    ).toEqual({ type: "navigate", target: { threadId: threadA, workstreamId: null } });

    // Before A commits, Bob rapidly switches to B then C.
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: null,
          workstreamId: null,
          pathname: "/",
        }),
        peerTarget: targetB,
      }),
    ).toEqual({ type: "navigate", target: { threadId: threadB, workstreamId: null } });
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: null,
          workstreamId: null,
          pathname: "/",
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "navigate", target: { threadId: threadC, workstreamId: null } });

    // Router commits A, then B, then C: none of them cancel Follow Mode.
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: threadA,
          workstreamId: null,
          pathname: `/env%3Alocal%2F1/${encodeURIComponent(threadA)}`,
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "none" });
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: threadB,
          workstreamId: null,
          pathname: `/env%3Alocal%2F1/${encodeURIComponent(threadB)}`,
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "none" });
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: threadC,
          workstreamId: null,
          pathname: `/env%3Alocal%2F1/${encodeURIComponent(threadC)}`,
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "none" });

    // Peer bounces C -> B -> C before B commits: when B commits, driver re-navigates back to C.
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: threadC,
          workstreamId: null,
          pathname: `/env%3Alocal%2F1/${encodeURIComponent(threadC)}`,
        }),
        peerTarget: targetB,
      }),
    ).toEqual({ type: "navigate", target: { threadId: threadB, workstreamId: null } });
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: threadC,
          workstreamId: null,
          pathname: `/env%3Alocal%2F1/${encodeURIComponent(threadC)}`,
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "none" });
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: threadB,
          workstreamId: null,
          pathname: `/env%3Alocal%2F1/${encodeURIComponent(threadB)}`,
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "navigate", target: { threadId: threadC, workstreamId: null } });
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: threadC,
          workstreamId: null,
          pathname: `/env%3Alocal%2F1/${encodeURIComponent(threadC)}`,
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "none" });

    // Genuine manual navigation away cancels Follow Mode cleanly.
    expect(
      stepFollowNavigation(tracker, {
        followingUserId: "usr_bob",
        currentRouteKey: normalizeFollowRouteKey({
          threadId: "thr_manual",
          workstreamId: null,
          pathname: "/env/thr_manual",
        }),
        peerTarget: targetC,
      }),
    ).toEqual({ type: "stop" });
  });

  it("hydrates threadAccess from snapshot, applies live view -> collaborate -> none transitions, and removes entries", () => {
    const access1 = makeThreadAccess({ threadId: "thr_1", accessMode: "org_view", myRole: "view" });
    const access2 = makeThreadAccess({
      threadId: "thr_2",
      ownerUserId: "usr_bob",
      ownerDisplayName: "Bob",
      accessMode: "private",
      myRole: "owner",
    });

    let state = reduceWorkstreamsLiveFrame(createInitialWorkstreamsLiveState(), {
      type: "snapshot",
      me: { userId: "usr_bob" },
      workstreams: [makeWorkstream({ id: "ws_1" })],
      tracks: [makeTrack({ threadId: "thr_1", accessMode: "org_view", myRole: "view" })],
      peers: [],
      threadAccess: [access1, access2],
    });

    expect(state.threadAccessById.thr_1).toEqual(access1);
    expect(state.threadAccessById.thr_2).toEqual(access2);

    // Owner grants Bob collaborator access live: view -> collaborate
    const collabAccess = makeThreadAccess({
      threadId: "thr_1",
      accessMode: "org_view",
      collaboratorUserIds: ["usr_bob"],
      myRole: "collaborate",
    });
    state = reduceWorkstreamsLiveFrame(state, {
      type: "threadAccess.updated",
      access: collabAccess,
    });
    expect(state.threadAccessById.thr_1).toEqual(collabAccess);
    expect(state.tracks[0]?.myRole).toBe("collaborate");

    // Owner switches thread to private: collaborate -> none
    const privateAccess = makeThreadAccess({
      threadId: "thr_1",
      accessMode: "private",
      collaboratorUserIds: [],
      myRole: "none",
    });
    state = reduceWorkstreamsLiveFrame(state, {
      type: "threadAccess.updated",
      access: privateAccess,
    });
    expect(state.threadAccessById.thr_1).toEqual(privateAccess);
    expect(state.tracks[0]?.accessMode).toBe("private");
    expect(state.tracks[0]?.myRole).toBe("none");

    // Removing unknown threadId is a referential no-op
    const unchanged = reduceWorkstreamsLiveFrame(state, {
      type: "threadAccess.removed",
      threadId: "thr_missing",
    });
    expect(unchanged).toBe(state);

    // Removing existing threadId deletes it from threadAccessById
    state = reduceWorkstreamsLiveFrame(state, {
      type: "threadAccess.removed",
      threadId: "thr_1",
    });
    expect(state.threadAccessById.thr_1).toBeUndefined();
    expect(state.threadAccessById.thr_2).toEqual(access2);
  });

  it("tracks threadAccessHydrated transitions and preserves referential stability on duplicate threadAccess frames", () => {
    const initial = createInitialWorkstreamsLiveState();
    expect(initial.threadAccessHydrated).toBe(false);

    // Snapshot omitting threadAccess hydrates workstreams but leaves threadAccessHydrated false.
    const withoutAccess = reduceWorkstreamsLiveFrame(initial, {
      type: "snapshot",
      me: "usr_bob",
      workstreams: [makeWorkstream({ id: "ws_1" })],
      tracks: [makeTrack({ threadId: "thr_1", accessMode: "org_view", myRole: "view" })],
      peers: [],
    });
    expect(withoutAccess.hydrated).toBe(true);
    expect(withoutAccess.threadAccessHydrated).toBe(false);

    // Snapshot including threadAccess (even empty) marks threadAccessHydrated true.
    const emptyAccessSnapshot = reduceWorkstreamsLiveFrame(withoutAccess, {
      type: "snapshot",
      me: "usr_bob",
      workstreams: [],
      tracks: [],
      peers: [],
      threadAccess: [],
    });
    expect(emptyAccessSnapshot.threadAccessHydrated).toBe(true);
    expect(emptyAccessSnapshot.threadAccessById).toBe(withoutAccess.threadAccessById);

    const access1 = makeThreadAccess({
      threadId: "thr_1",
      accessMode: "org_view",
      collaboratorUserIds: ["usr_carol"],
      myRole: "view",
    });
    const access2 = makeThreadAccess({
      threadId: "thr_2",
      ownerUserId: "usr_bob",
      ownerDisplayName: "Bob",
      accessMode: "private",
      myRole: "owner",
    });
    const hydrated = reduceWorkstreamsLiveFrame(withoutAccess, {
      type: "snapshot",
      me: "usr_bob",
      workstreams: [makeWorkstream({ id: "ws_1" })],
      tracks: [makeTrack({ threadId: "thr_1", accessMode: "org_view", myRole: "view" })],
      peers: [],
      threadAccess: [access1, access2],
    });
    expect(hydrated.threadAccessHydrated).toBe(true);

    // Duplicate threadAccess.updated (e.g. WS echo after optimistic apply) is a referential no-op.
    const echoed = reduceWorkstreamsLiveFrame(hydrated, {
      type: "threadAccess.updated",
      access: makeThreadAccess({
        threadId: "thr_1",
        accessMode: "org_view",
        collaboratorUserIds: ["usr_carol"],
        myRole: "view",
      }),
    });
    expect(echoed).toBe(hydrated);

    // Subsequent snapshot with identical threadAccess reuses the map and entry references.
    const sameSnapshot = reduceWorkstreamsLiveFrame(hydrated, {
      type: "snapshot",
      me: "usr_bob",
      workstreams: [makeWorkstream({ id: "ws_1" })],
      tracks: [makeTrack({ threadId: "thr_1", accessMode: "org_view", myRole: "view" })],
      peers: [],
      threadAccess: [
        makeThreadAccess({
          threadId: "thr_1",
          accessMode: "org_view",
          collaboratorUserIds: ["usr_carol"],
          myRole: "view",
        }),
        makeThreadAccess({
          threadId: "thr_2",
          ownerUserId: "usr_bob",
          ownerDisplayName: "Bob",
          accessMode: "private",
          myRole: "owner",
        }),
      ],
    });
    expect(sameSnapshot.threadAccessById).toBe(hydrated.threadAccessById);
    expect(sameSnapshot.threadAccessById.thr_1).toBe(hydrated.threadAccessById.thr_1);

    // Snapshot changing only thr_1 reuses thr_2's entry reference.
    const partialSnapshot = reduceWorkstreamsLiveFrame(hydrated, {
      type: "snapshot",
      me: "usr_bob",
      workstreams: [makeWorkstream({ id: "ws_1" })],
      tracks: [
        makeTrack({ threadId: "thr_1", accessMode: "org_collaborate", myRole: "collaborate" }),
      ],
      peers: [],
      threadAccess: [
        makeThreadAccess({
          threadId: "thr_1",
          accessMode: "org_collaborate",
          collaboratorUserIds: ["usr_carol"],
          myRole: "collaborate",
        }),
        makeThreadAccess({
          threadId: "thr_2",
          ownerUserId: "usr_bob",
          ownerDisplayName: "Bob",
          accessMode: "private",
          myRole: "owner",
        }),
      ],
    });
    expect(partialSnapshot.threadAccessById).not.toBe(hydrated.threadAccessById);
    expect(partialSnapshot.threadAccessById.thr_2).toBe(hydrated.threadAccessById.thr_2);
  });

  it("preserves workstream team metadata and thread collaboratorTeamIds across snapshots and live updates", () => {
    const teamWs = makeWorkstream({
      id: "ws_team",
      teamId: "team_core",
      teamSlug: "core-eng",
      teamName: "Core Engineering",
    });
    const teamAccess = makeThreadAccess({
      threadId: "thr_team",
      accessMode: "org_view",
      collaboratorUserIds: ["usr_bob"],
      collaboratorTeamIds: ["team_core"],
      myRole: "collaborate",
    });

    let state = reduceWorkstreamsLiveFrame(createInitialWorkstreamsLiveState(), {
      type: "snapshot",
      me: "usr_alice",
      workstreams: [teamWs],
      tracks: [
        makeTrack({
          threadId: "thr_team",
          workstreamId: "ws_team",
          accessMode: "org_view",
          myRole: "collaborate",
        }),
      ],
      peers: [],
      threadAccess: [teamAccess],
    });

    expect(state.workstreams[0]?.teamId).toBe("team_core");
    expect(state.workstreams[0]?.teamSlug).toBe("core-eng");
    expect(state.workstreams[0]?.teamName).toBe("Core Engineering");
    expect(state.threadAccessById.thr_team?.collaboratorTeamIds).toEqual(["team_core"]);

    // Updating a workstream's team via local record update preserves the new team fields.
    state = reduceLocalWorkstreamRecord(
      state,
      makeWorkstream({
        id: "ws_team",
        teamId: "team_infra",
        teamSlug: "infra",
        teamName: "Infrastructure",
        updatedAt: "2026-12-02T10:00:00.000Z",
      }),
    );
    expect(state.workstreams[0]?.teamId).toBe("team_infra");
    expect(state.workstreams[0]?.teamSlug).toBe("infra");
    expect(state.workstreams[0]?.teamName).toBe("Infrastructure");

    // Identical collaboratorTeamIds keeps referential stability.
    const echoed = reduceWorkstreamsLiveFrame(state, {
      type: "threadAccess.updated",
      access: makeThreadAccess({
        threadId: "thr_team",
        accessMode: "org_view",
        collaboratorUserIds: ["usr_bob"],
        collaboratorTeamIds: ["team_core"],
        myRole: "collaborate",
      }),
    });
    expect(echoed).toBe(state);

    // Changing collaboratorTeamIds updates threadAccessById.
    const withSecondTeam = reduceWorkstreamsLiveFrame(state, {
      type: "threadAccess.updated",
      access: makeThreadAccess({
        threadId: "thr_team",
        accessMode: "org_view",
        collaboratorUserIds: ["usr_bob"],
        collaboratorTeamIds: ["team_core", "team_infra"],
        myRole: "collaborate",
      }),
    });
    expect(withSecondTeam).not.toBe(state);
    expect(withSecondTeam.threadAccessById.thr_team?.collaboratorTeamIds).toEqual([
      "team_core",
      "team_infra",
    ]);
  });
});
