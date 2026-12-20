import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  LIVE_PRESENCE_THROTTLE_MS,
  LIVE_WS_MAX_FRAME_BYTES,
  LivePresenceHub,
  type LiveClientIdentity,
  type LivePresenceSnapshotInput,
  type LiveSocketLike,
} from "../durable-objects/live-presence-hub.ts";
import type { WorkstreamLiveServerEvent } from "./workstream-types.ts";

class FakeLiveSocket implements LiveSocketLike {
  readyState = 1;
  readonly sent: Array<string> = [];
  readonly closedWith: Array<{ readonly code?: number; readonly reason?: string }> = [];
  private readonly messageListeners: Array<(event: { readonly data: unknown }) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly errorListeners: Array<() => void> = [];
  throwOnSend = false;

  send(data: string): void {
    if (this.throwOnSend || this.readyState !== 1) {
      throw new Error("Socket closed");
    }
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
  addEventListener(
    type: "message" | "close" | "error",
    listener: ((event: { readonly data: unknown }) => void) | (() => void),
  ): void {
    if (type === "message") {
      this.messageListeners.push(listener as (event: { readonly data: unknown }) => void);
    } else if (type === "close") {
      this.closeListeners.push(listener as () => void);
    } else {
      this.errorListeners.push(listener as () => void);
    }
  }

  emitMessage(data: unknown): void {
    for (const listener of this.messageListeners) {
      listener({ data });
    }
  }

  emitClose(): void {
    this.readyState = 3;
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  emitError(): void {
    this.readyState = 3;
    for (const listener of this.errorListeners) {
      listener();
    }
  }

  parsedEvents(): Array<WorkstreamLiveServerEvent> {
    return this.sent
      .filter((frame) => frame !== "pong")
      .map((frame) => JSON.parse(frame) as WorkstreamLiveServerEvent);
  }
}

const EMPTY_SNAPSHOT: LivePresenceSnapshotInput = {
  workstreams: [],
  tracks: [],
};

function makeIdentity(overrides?: Partial<LiveClientIdentity>): LiveClientIdentity {
  return {
    orgId: "org_1",
    userId: "usr_alice",
    sessionId: "sess_1",
    displayName: "Alice",
    avatarUrl: "https://example.com/alice.png",
    canWrite: true,
    ...overrides,
  };
}

describe("LivePresenceHub", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers initial snapshot to joining socket and broadcasts peers.updated to existing peers", () => {
    const hub = new LivePresenceHub({ now: () => 1_000 });
    const wsA = new FakeLiveSocket();
    const wsB = new FakeLiveSocket();

    hub.accept(wsA, makeIdentity({ userId: "usr_alice", displayName: "Alice" }), EMPTY_SNAPSHOT);
    expect(hub.size).toBe(1);
    const snapA = wsA.parsedEvents();
    expect(snapA).toHaveLength(1);
    expect(snapA[0]).toEqual({
      type: "snapshot",
      me: {
        userId: "usr_alice",
        displayName: "Alice",
        avatarUrl: "https://example.com/alice.png",
      },
      workstreams: [],
      tracks: [],
      peers: [
        {
          userId: "usr_alice",
          displayName: "Alice",
          avatarUrl: "https://example.com/alice.png",
          workstreamId: null,
          threadId: null,
          typingThreadId: null,
          updatedAt: 1_000,
        },
      ],
      threadAccess: [],
    });

    hub.accept(
      wsB,
      makeIdentity({
        userId: "usr_bob",
        sessionId: "sess_2",
        displayName: "Bob",
        avatarUrl: null,
      }),
      EMPTY_SNAPSHOT,
    );
    expect(hub.size).toBe(2);

    const eventsB = wsB.parsedEvents();
    expect(eventsB).toHaveLength(1);
    expect(eventsB[0]!.type).toBe("snapshot");
    if (eventsB[0]!.type === "snapshot") {
      expect(eventsB[0]!.peers.map((p) => p.userId)).toEqual(["usr_alice", "usr_bob"]);
    }

    const eventsA = wsA.parsedEvents();
    expect(eventsA).toHaveLength(2);
    expect(eventsA[1]!.type).toBe("peers.updated");
    if (eventsA[1]!.type === "peers.updated") {
      expect(eventsA[1]!.peers.map((p) => p.userId)).toEqual(["usr_alice", "usr_bob"]);
    }
  });

  it("responds to ping frames with pong without altering presence", () => {
    const hub = new LivePresenceHub({ now: () => 2_000 });
    const ws = new FakeLiveSocket();
    hub.accept(ws, makeIdentity(), EMPTY_SNAPSHOT);

    ws.emitMessage("ping");
    expect(ws.sent.at(-1)).toBe("pong");
    expect(ws.parsedEvents()).toHaveLength(1);
  });

  it("enforces the 1024-byte UTF-8 cap on incoming frames", () => {
    const hub = new LivePresenceHub({ now: () => 3_000 });
    const ws = new FakeLiveSocket();
    hub.accept(ws, makeIdentity(), EMPTY_SNAPSHOT);

    // Multi-byte UTF-8 characters push byteLength past 1024 even when string length < 1024.
    const multiBytePad = "🔥".repeat(260); // 520 UTF-16 units, 1040 UTF-8 bytes
    const oversizedFrame = JSON.stringify({
      type: "presence",
      workstreamId: "ws_1",
      extra: multiBytePad,
    });
    expect(oversizedFrame.length).toBeLessThan(LIVE_WS_MAX_FRAME_BYTES);
    expect(new TextEncoder().encode(oversizedFrame).byteLength).toBeGreaterThan(
      LIVE_WS_MAX_FRAME_BYTES,
    );

    ws.emitMessage(oversizedFrame);
    expect(ws.parsedEvents()).toHaveLength(1);
    expect(hub.buildPeers()[0]!.workstreamId).toBeNull();

    // Valid frame under 1024 bytes still applies cleanly.
    ws.emitMessage(JSON.stringify({ type: "presence", workstreamId: "ws_1", threadId: "thr_1" }));
    expect(hub.buildPeers()[0]!.workstreamId).toBe("ws_1");
    expect(hub.buildPeers()[0]!.threadId).toBe("thr_1");
  });

  it("suppresses typingThreadId for read-only viewers while still allowing focus updates", () => {
    const hub = new LivePresenceHub({ now: () => 4_000 });
    const wsViewer = new FakeLiveSocket();
    hub.accept(
      wsViewer,
      makeIdentity({ userId: "usr_viewer", displayName: "Viewer", canWrite: false }),
      EMPTY_SNAPSHOT,
    );

    wsViewer.emitMessage(
      JSON.stringify({
        type: "presence",
        workstreamId: "ws_alpha",
        threadId: "thr_9",
        typingThreadId: "thr_9",
      }),
    );

    const peer = hub.buildPeers()[0]!;
    expect(peer.workstreamId).toBe("ws_alpha");
    expect(peer.threadId).toBe("thr_9");
    expect(peer.typingThreadId).toBeNull();
  });

  it("deduplicates multiple tabs of one user by most recent activity and falls back on tab close", () => {
    let clock = 5_000;
    const hub = new LivePresenceHub({ now: () => clock });
    const tab1 = new FakeLiveSocket();
    const tab2 = new FakeLiveSocket();

    hub.accept(
      tab1,
      makeIdentity({ userId: "usr_alice", sessionId: "sess_1", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    clock = 5_100;
    hub.accept(
      tab2,
      makeIdentity({ userId: "usr_alice", sessionId: "sess_1", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    expect(hub.size).toBe(2);
    expect(hub.buildPeers()).toHaveLength(1);

    clock = 5_200;
    tab1.emitMessage(JSON.stringify({ type: "presence", threadId: "thr_tab1" }));
    expect(hub.buildPeers()).toHaveLength(1);
    expect(hub.buildPeers()[0]!.threadId).toBe("thr_tab1");

    clock = 5_500;
    tab2.emitMessage(
      JSON.stringify({ type: "presence", threadId: "thr_tab2", typingThreadId: "thr_tab2" }),
    );
    expect(hub.buildPeers()).toHaveLength(1);
    expect(hub.buildPeers()[0]!.threadId).toBe("thr_tab2");
    expect(hub.buildPeers()[0]!.typingThreadId).toBe("thr_tab2");

    // A background tab going hidden (all-null presence) with a newer timestamp must not hide an active tab.
    clock = 5_700;
    tab2.emitMessage(
      JSON.stringify({
        type: "presence",
        workstreamId: null,
        threadId: null,
        typingThreadId: null,
      }),
    );
    expect(hub.buildPeers()).toHaveLength(1);
    expect(hub.buildPeers()[0]!.threadId).toBe("thr_tab1");
    expect(hub.buildPeers()[0]!.typingThreadId).toBeNull();

    // Closing the active tab falls back cleanly to the remaining tab.
    tab1.emitClose();
    expect(hub.size).toBe(1);
    expect(hub.buildPeers()).toHaveLength(1);
    expect(hub.buildPeers()[0]!.threadId).toBeNull();
  });

  it("delivers first presence change immediately, coalesces rapid churn at 250ms, and flushes immediately on disconnect", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const hub = new LivePresenceHub({
      presenceThrottleMs: LIVE_PRESENCE_THROTTLE_MS,
    });
    const wsA = new FakeLiveSocket();
    const wsObserver = new FakeLiveSocket();

    hub.accept(wsA, makeIdentity({ userId: "usr_alice", displayName: "Alice" }), EMPTY_SNAPSHOT);
    hub.accept(
      wsObserver,
      makeIdentity({ userId: "usr_bob", sessionId: "sess_bob", displayName: "Bob" }),
      EMPTY_SNAPSHOT,
    );

    const observerCountBefore = wsObserver.parsedEvents().length;

    // 1. First presence change delivers immediately.
    wsA.emitMessage(JSON.stringify({ type: "presence", threadId: "thr_1" }));
    expect(wsObserver.parsedEvents().length).toBe(observerCountBefore + 1);

    // 2. Rapid burst within 250ms is coalesced into a single trailing broadcast.
    vi.advanceTimersByTime(50);
    wsA.emitMessage(JSON.stringify({ type: "presence", threadId: "thr_2" }));
    vi.advanceTimersByTime(50);
    wsA.emitMessage(
      JSON.stringify({ type: "presence", threadId: "thr_3", typingThreadId: "thr_3" }),
    );
    expect(wsObserver.parsedEvents().length).toBe(observerCountBefore + 1);

    // Advance remaining 150ms to hit 250ms window -> single trailing broadcast with latest state.
    vi.advanceTimersByTime(150);
    expect(wsObserver.parsedEvents().length).toBe(observerCountBefore + 2);
    const coalescedEvent = wsObserver.parsedEvents().at(-1)!;
    expect(coalescedEvent.type).toBe("peers.updated");
    if (coalescedEvent.type === "peers.updated") {
      const alice = coalescedEvent.peers.find((p) => p.userId === "usr_alice")!;
      expect(alice.threadId).toBe("thr_3");
      expect(alice.typingThreadId).toBe("thr_3");
    }

    // 3. Another change inside the new 250ms window followed by disconnect delivers immediately
    //    and cancels the pending trailing timer.
    vi.advanceTimersByTime(40);
    wsA.emitMessage(JSON.stringify({ type: "presence", threadId: "thr_4" }));
    expect(wsObserver.parsedEvents().length).toBe(observerCountBefore + 2);

    wsA.emitClose();
    expect(wsObserver.parsedEvents().length).toBe(observerCountBefore + 3);
    const disconnectEvent = wsObserver.parsedEvents().at(-1)!;
    if (disconnectEvent.type === "peers.updated") {
      expect(disconnectEvent.peers.map((p) => p.userId)).toEqual(["usr_bob"]);
    }

    // Advancing past the old throttle window must not emit a duplicate broadcast.
    vi.advanceTimersByTime(500);
    expect(wsObserver.parsedEvents().length).toBe(observerCountBefore + 3);
  });

  it("scopes closeSessions by userId and optional sessionId and broadcasts updated peers", () => {
    const hub = new LivePresenceHub({ now: () => 20_000 });
    const wsAliceS1 = new FakeLiveSocket();
    const wsAliceS2 = new FakeLiveSocket();
    const wsBob = new FakeLiveSocket();

    hub.accept(
      wsAliceS1,
      makeIdentity({ userId: "usr_alice", sessionId: "sess_a1", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    hub.accept(
      wsAliceS2,
      makeIdentity({ userId: "usr_alice", sessionId: "sess_a2", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    hub.accept(
      wsBob,
      makeIdentity({ userId: "usr_bob", sessionId: "sess_b1", displayName: "Bob" }),
      EMPTY_SNAPSHOT,
    );

    // Revoke only Alice's sess_a1
    const closedOne = hub.closeSessions({ userId: "usr_alice", sessionId: "sess_a1" });
    expect(closedOne).toBe(1);
    expect(wsAliceS1.closedWith).toEqual([{ code: 4001, reason: "Session revoked" }]);
    expect(wsAliceS2.closedWith).toEqual([]);
    expect(wsBob.closedWith).toEqual([]);
    expect(hub.size).toBe(2);

    // Revoke all remaining sessions for Alice
    const closedRemaining = hub.closeSessions({ userId: "usr_alice" });
    expect(closedRemaining).toBe(1);
    expect(wsAliceS2.closedWith).toEqual([{ code: 4001, reason: "Session revoked" }]);
    expect(hub.size).toBe(1);

    const lastBobEvent = wsBob.parsedEvents().at(-1)!;
    expect(lastBobEvent.type).toBe("peers.updated");
    if (lastBobEvent.type === "peers.updated") {
      expect(lastBobEvent.peers.map((p) => p.userId)).toEqual(["usr_bob"]);
    }
  });

  it("propagates updateProfile changes across all sockets for a user and skips no-op updates", () => {
    const hub = new LivePresenceHub({ now: () => 30_000 });
    const wsAlice1 = new FakeLiveSocket();
    const wsAlice2 = new FakeLiveSocket();
    const wsBob = new FakeLiveSocket();

    hub.accept(
      wsAlice1,
      makeIdentity({ userId: "usr_alice", sessionId: "sess_1", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    hub.accept(
      wsAlice2,
      makeIdentity({ userId: "usr_alice", sessionId: "sess_2", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    hub.accept(
      wsBob,
      makeIdentity({ userId: "usr_bob", sessionId: "sess_3", displayName: "Bob" }),
      EMPTY_SNAPSHOT,
    );

    const bobBefore = wsBob.parsedEvents().length;
    const changed = hub.updateProfile("usr_alice", {
      displayName: "  Alice Updated  ",
      avatarUrl: "https://example.com/alice-v2.png",
    });
    expect(changed).toBe(true);
    expect(wsBob.parsedEvents().length).toBe(bobBefore + 1);

    const updatedEvent = wsBob.parsedEvents().at(-1)!;
    expect(updatedEvent.type).toBe("peers.updated");
    if (updatedEvent.type === "peers.updated") {
      const alice = updatedEvent.peers.find((p) => p.userId === "usr_alice")!;
      expect(alice.displayName).toBe("Alice Updated");
      expect(alice.avatarUrl).toBe("https://example.com/alice-v2.png");
    }

    // Identical profile patch is a no-op and does not broadcast again.
    const unchanged = hub.updateProfile("usr_alice", {
      displayName: "Alice Updated",
      avatarUrl: "https://example.com/alice-v2.png",
    });
    expect(unchanged).toBe(false);
    expect(wsBob.parsedEvents().length).toBe(bobBefore + 1);
  });

  it("masks private threadId and typingThreadId for non-owners in snapshot and peers.updated", () => {
    const privateThreads = new Map([["thr_secret", "usr_alice"]]);
    const hub = new LivePresenceHub({
      now: () => 40_000,
      presenceThrottleMs: 0,
      isThreadVisibleToViewer: (threadId, viewerUserId) => {
        const owner = privateThreads.get(threadId);
        return !owner || owner === viewerUserId;
      },
    });
    const wsAlice = new FakeLiveSocket();
    const wsBob = new FakeLiveSocket();

    hub.accept(
      wsAlice,
      makeIdentity({ userId: "usr_alice", sessionId: "sess_a", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    wsAlice.emitMessage(
      JSON.stringify({
        type: "presence",
        threadId: "thr_secret",
        typingThreadId: "thr_secret",
      }),
    );

    // Bob joins while Alice is inside her private thread: Bob's snapshot masks Alice's threadId & typingThreadId.
    hub.accept(
      wsBob,
      makeIdentity({ userId: "usr_bob", sessionId: "sess_b", displayName: "Bob" }),
      EMPTY_SNAPSHOT,
    );
    const bobSnap = wsBob.parsedEvents()[0]!;
    expect(bobSnap.type).toBe("snapshot");
    if (bobSnap.type === "snapshot") {
      const aliceFromBob = bobSnap.peers.find((p) => p.userId === "usr_alice")!;
      expect(aliceFromBob.threadId).toBeNull();
      expect(aliceFromBob.typingThreadId).toBeNull();
    }

    // Alice still sees her own private threadId in buildPeersForViewer and peers.updated.
    const aliceSelf = hub.buildPeersForViewer("usr_alice").find((p) => p.userId === "usr_alice")!;
    expect(aliceSelf.threadId).toBe("thr_secret");
    expect(aliceSelf.typingThreadId).toBe("thr_secret");

    // When Alice moves to a public thread, Bob sees it unmasked.
    wsAlice.emitMessage(
      JSON.stringify({
        type: "presence",
        threadId: "thr_public",
        typingThreadId: "thr_public",
      }),
    );
    const bobLast = wsBob.parsedEvents().at(-1)!;
    expect(bobLast.type).toBe("peers.updated");
    if (bobLast.type === "peers.updated") {
      const aliceFromBob = bobLast.peers.find((p) => p.userId === "usr_alice")!;
      expect(aliceFromBob.threadId).toBe("thr_public");
      expect(aliceFromBob.typingThreadId).toBe("thr_public");
    }

    // Personalized threadAccess.updated delivers distinct myRole per socket.
    hub.broadcastThreadAccessUpdated((live) => ({
      threadId: "thr_public",
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice",
      accessMode: "org_view",
      collaboratorUserIds: [],
      collaboratorTeamIds: [],
      myRole: live.userId === "usr_alice" ? "owner" : "view",
    }));

    const aliceAccess = wsAlice.parsedEvents().at(-1)!;
    const bobAccess = wsBob.parsedEvents().at(-1)!;
    expect(aliceAccess.type).toBe("threadAccess.updated");
    expect(bobAccess.type).toBe("threadAccess.updated");
    if (aliceAccess.type === "threadAccess.updated" && bobAccess.type === "threadAccess.updated") {
      expect(aliceAccess.access.myRole).toBe("owner");
      expect(bobAccess.access.myRole).toBe("view");
    }

    // Returning null from broadcastThreadAccessUpdated suppresses delivery to non-owners.
    const bobCountBefore = wsBob.parsedEvents().length;
    const aliceCountBefore = wsAlice.parsedEvents().length;
    hub.broadcastThreadAccessUpdated((live) =>
      live.userId === "usr_alice"
        ? {
            threadId: "thr_secret",
            ownerUserId: "usr_alice",
            ownerDisplayName: "Alice",
            accessMode: "private",
            collaboratorUserIds: [],
            collaboratorTeamIds: [],
            myRole: "owner",
          }
        : null,
    );
    expect(wsAlice.parsedEvents().length).toBe(aliceCountBefore + 1);
    expect(wsBob.parsedEvents().length).toBe(bobCountBefore);
  });

  it("batches private thread owner lookups to a single query per peers broadcast", () => {
    const getPrivateThreadOwners = vi.fn((ids: ReadonlyArray<string>) => {
      const map = new Map<string, string>();
      if (ids.includes("thr_secret")) map.set("thr_secret", "usr_alice");
      return map;
    });
    const hub = new LivePresenceHub({
      now: () => 50_000,
      presenceThrottleMs: 0,
      getPrivateThreadOwners,
    });
    const wsAlice = new FakeLiveSocket();
    const wsBob = new FakeLiveSocket();
    const wsCarol = new FakeLiveSocket();

    hub.accept(
      wsAlice,
      makeIdentity({ userId: "usr_alice", sessionId: "s1", displayName: "Alice" }),
      EMPTY_SNAPSHOT,
    );
    hub.accept(
      wsBob,
      makeIdentity({ userId: "usr_bob", sessionId: "s2", displayName: "Bob" }),
      EMPTY_SNAPSHOT,
    );
    hub.accept(
      wsCarol,
      makeIdentity({ userId: "usr_carol", sessionId: "s3", displayName: "Carol" }),
      EMPTY_SNAPSHOT,
    );

    getPrivateThreadOwners.mockClear();
    wsAlice.emitMessage(
      JSON.stringify({ type: "presence", threadId: "thr_secret", typingThreadId: "thr_secret" }),
    );
    expect(getPrivateThreadOwners).toHaveBeenCalledTimes(1);

    const bobLast = wsBob.parsedEvents().at(-1)!;
    const aliceLast = wsAlice.parsedEvents().at(-1)!;
    expect(bobLast.type).toBe("peers.updated");
    expect(aliceLast.type).toBe("peers.updated");
    if (bobLast.type === "peers.updated" && aliceLast.type === "peers.updated") {
      expect(bobLast.peers.find((p) => p.userId === "usr_alice")?.threadId).toBeNull();
      expect(aliceLast.peers.find((p) => p.userId === "usr_alice")?.threadId).toBe("thr_secret");
    }
  });
});
