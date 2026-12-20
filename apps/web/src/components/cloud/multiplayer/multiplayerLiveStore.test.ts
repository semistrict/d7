import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  clearDockyardContext,
  refreshDockyardContextNow,
  type DockyardContext,
} from "~/lib/dockyardApi";
import type {
  MultiplayerLiveServerEvent,
  OrgMentionNotification,
  OrgPresencePeer,
  WorkstreamItemRecord,
  WorkstreamSummary,
} from "./multiplayerApi";
import {
  applyMentionsRead,
  clearComposerTyping,
  getFollowingPeerSnapshot,
  getFollowingUserIdSnapshot,
  getMentionsSnapshot,
  getThreadAccessSnapshot,
  getThreadPeersSnapshot,
  getThreadTypingPeersSnapshot,
  getUnreadMentionCountSnapshot,
  getWorkstreamDetailSnapshot,
  getWorkstreamPeersSnapshot,
  getWorkstreamsSnapshot,
  loadWorkstreamDetail,
  popActivePresence,
  pushActivePresence,
  reportComposerTyping,
  resetMultiplayerLiveStoreForTests,
  startFollowingPeer,
  stopFollowingPeer,
  subscribeMentionCreated,
  subscribeMultiplayerLiveStore,
} from "./multiplayerLiveStore";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitEvent(event: MultiplayerLiveServerEvent): void {
    this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
  }
}

function makeContext(orgId: string, slug: string, userId = "usr_alice"): DockyardContext {
  return {
    forge: {
      kind: "gitea",
      displayName: "Gitea",
      host: "localhost:3000",
      orgUrl: `http://localhost:3000/${slug}`,
      membersUrl: `http://localhost:3000/${slug}`,
      teamsUrl: `http://localhost:3000/${slug}`,
    },
    user: {
      userId,
      login: "alice",
      username: "alice",
      githubLogin: "alice",
      displayName: "Alice Chen",
      avatarUrl: null,
      profileUrl: "http://localhost:3000/alice",
      githubConnected: true,
      myTeamIds: ["team_core"],
      myTeamSlugs: ["core-eng"],
    },
    activeOrg: {
      orgId,
      slug,
      login: slug,
      name: slug,
      avatarUrl: null,
      htmlUrl: `http://localhost:3000/${slug}`,
      isPersonal: false,
      role: "owner",
      roles: ["owner"],
      permissions: [],
      isAdmin: true,
    },
    orgs: [
      {
        orgId: "org_acme",
        slug: "acme",
        login: "acme",
        name: "Acme",
        avatarUrl: null,
        htmlUrl: "http://localhost:3000/acme",
        isPersonal: false,
        role: "owner",
        roles: ["owner"],
        permissions: [],
        isAdmin: true,
      },
      {
        orgId: "org_beta",
        slug: "beta",
        login: "beta",
        name: "Beta",
        avatarUrl: null,
        htmlUrl: "http://localhost:3000/beta",
        isPersonal: false,
        role: "member",
        roles: ["member"],
        permissions: [],
        isAdmin: false,
      },
    ],
    members: [],
    teams: [],
  };
}

function makeWorkstream(id: string, title: string): WorkstreamSummary {
  return {
    id,
    title,
    goal: "Ship it",
    status: "active",
    teamId: null,
    teamSlug: null,
  };
}

function makePeer(
  partial: Partial<OrgPresencePeer> & { userId: string; displayName: string },
): OrgPresencePeer {
  return {
    avatarUrl: null,
    workstreamId: null,
    environmentId: null,
    threadId: null,
    typingThreadId: null,
    updatedAt: 1_700_000_000_000,
    ...partial,
  };
}

function makeMention(
  partial: Partial<OrgMentionNotification> & { id: string },
): OrgMentionNotification {
  return {
    orgId: "org_acme",
    recipientUserId: "usr_alice",
    actorUserId: "usr_bob",
    actorDisplayName: "Bob Rivera",
    actorAvatarUrl: null,
    targetKind: "thread",
    threadId: "thr_1",
    environmentId: "env_1",
    workstreamId: null,
    workstreamItemId: null,
    targetTitle: "Checkout payment retries",
    snippet: "Hey @alice can you take a look?",
    matchedHandle: "alice",
    readAt: null,
    createdAt: 1_700_000_000_000,
    ...partial,
  };
}

describe("multiplayerLiveStore", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    resetMultiplayerLiveStoreForTests();
    clearDockyardContext();
    vi.stubGlobal("WebSocket", MockWebSocket);
    if (typeof window === "undefined") {
      vi.stubGlobal("window", {
        location: { protocol: "http:", host: "localhost:3773", origin: "http://localhost:3773" },
      });
    }
  });

  afterEach(() => {
    resetMultiplayerLiveStoreForTests();
    clearDockyardContext();
    vi.unstubAllGlobals();
  });

  it("connects on local context hydration, deduplicates peers, tracks presence/follow/typing, and reconnects on org switch", async () => {
    let activeContext: DockyardContext | null = makeContext("org_acme", "acme");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/dockyard/context")) {
          if (!activeContext) return new Response(null, { status: 401 });
          return Response.json(activeContext);
        }
        if (url.includes("/api/dockyard/workstreams/ws_1")) {
          return Response.json({
            workstream: makeWorkstream("ws_1", "Ship Multiplayer"),
            items: [],
            threads: [],
          });
        }
        return Response.json({ workstreams: [] });
      }),
    );

    await refreshDockyardContextNow();
    let notifications = 0;
    const unsubscribe = subscribeMultiplayerLiveStore(() => {
      notifications += 1;
    });

    try {
      expect(MockWebSocket.instances).toHaveLength(1);
      const ws1 = MockWebSocket.instances[0]!;
      expect(ws1.url).toContain("/api/dockyard/live/ws");

      ws1.emitOpen();
      ws1.emitEvent({
        type: "snapshot",
        workstreams: [makeWorkstream("ws_1", "Ship Multiplayer")],
        peers: [
          makePeer({ userId: "usr_alice", displayName: "Alice Chen", workstreamId: "ws_1" }),
          makePeer({ userId: "usr_bob", displayName: "Bob Rivera", workstreamId: "ws_1" }),
          makePeer({ userId: "usr_bob", displayName: "Bob Rivera", workstreamId: "ws_1" }),
          makePeer({
            userId: "usr_carol",
            displayName: "Carol Patel",
            threadId: "thr_1",
            typingThreadId: "thr_1",
          }),
        ],
        threadAccess: [
          {
            threadId: "thr_1",
            environmentId: "env_1",
            ownerUserId: "usr_alice",
            ownerDisplayName: "Alice Chen",
            accessMode: "org_view",
            collaboratorUserIds: ["usr_bob"],
            collaboratorTeamIds: [],
            myRole: "owner",
          },
        ],
      });

      expect(notifications).toBeGreaterThan(0);
      expect(getWorkstreamsSnapshot()).toHaveLength(1);
      // Excludes self (Alice) and deduplicates Bob across two sessions
      const wsPeersFirst = getWorkstreamPeersSnapshot("ws_1");
      expect(wsPeersFirst.map((p) => p.userId)).toEqual(["usr_bob"]);
      // Referentially stable snapshots when unchanged
      expect(getWorkstreamPeersSnapshot("ws_1")).toBe(wsPeersFirst);
      expect(getThreadPeersSnapshot("thr_1").map((p) => p.userId)).toEqual(["usr_carol"]);
      expect(getThreadTypingPeersSnapshot("thr_1").map((p) => p.userId)).toEqual(["usr_carol"]);
      expect(getThreadAccessSnapshot("thr_1")?.accessMode).toBe("org_view");

      // Load workstream detail and apply live item upsert + delete
      await loadWorkstreamDetail("ws_1");
      const newItem: WorkstreamItemRecord = {
        id: "item_1",
        kind: "task",
        title: "Verify live sync",
        body: "",
        status: "todo",
        author: { userId: "usr_bob", displayName: "Bob Rivera" },
      };
      ws1.emitEvent({
        type: "workstream.item.upserted",
        workstreamId: "ws_1",
        item: newItem,
        workstream: makeWorkstream("ws_1", "Ship Multiplayer"),
      });
      expect(getWorkstreamDetailSnapshot("ws_1").detail?.items).toHaveLength(1);

      ws1.emitEvent({
        type: "workstream.item.deleted",
        workstreamId: "ws_1",
        itemId: "item_1",
        workstream: makeWorkstream("ws_1", "Ship Multiplayer"),
      });
      expect(getWorkstreamDetailSnapshot("ws_1").detail?.items).toHaveLength(0);

      // Reference-counted presence stack & typing
      const wsToken = pushActivePresence({ workstreamId: "ws_1" });
      const thrToken = pushActivePresence({ environmentId: "env_1", threadId: "thr_1" });
      reportComposerTyping("thr_1");
      clearComposerTyping("thr_1");
      popActivePresence(thrToken);
      popActivePresence(wsToken);
      expect(ws1.sent.some((msg) => msg.includes('"type":"presence"'))).toBe(true);

      // Follow Mode
      startFollowingPeer("usr_bob");
      expect(getFollowingUserIdSnapshot()).toBe("usr_bob");
      expect(getFollowingPeerSnapshot()?.displayName).toBe("Bob Rivera");
      stopFollowingPeer();
      expect(getFollowingUserIdSnapshot()).toBeNull();
      expect(getFollowingPeerSnapshot()).toBeNull();

      // Switching org clears state and opens a fresh WebSocket
      activeContext = makeContext("org_beta", "beta");
      await refreshDockyardContextNow();
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(ws1.readyState).toBe(MockWebSocket.CLOSED);
      expect(getWorkstreamsSnapshot()).toHaveLength(0);
      expect(getWorkstreamPeersSnapshot("ws_1")).toHaveLength(0);

      // Signing out locally closes WebSocket and clears state
      clearDockyardContext();
      expect(MockWebSocket.instances[1]!.readyState).toBe(MockWebSocket.CLOSED);
    } finally {
      unsubscribe();
    }
  });

  it("tracks mentions from snapshot, live mention.created/mentions.read events, and clears on org switch", async () => {
    let activeContext: DockyardContext | null = makeContext("org_acme", "acme");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/dockyard/context")) {
          if (!activeContext) return new Response(null, { status: 401 });
          return Response.json(activeContext);
        }
        return Response.json({ mentions: [], unreadCount: 0 });
      }),
    );

    await refreshDockyardContextNow();
    const createdMentions: OrgMentionNotification[] = [];
    const unsubscribe = subscribeMultiplayerLiveStore(() => {});
    const unsubscribeMentionCreated = subscribeMentionCreated((mention) => {
      createdMentions.push(mention);
    });

    try {
      const ws1 = MockWebSocket.instances[0]!;
      ws1.emitOpen();

      const initialMention = makeMention({ id: "mnt_1", readAt: null });
      ws1.emitEvent({
        type: "snapshot",
        workstreams: [],
        peers: [],
        threadAccess: [],
        mentions: [initialMention],
        unreadMentionCount: 1,
      });

      const snapshotMentions = getMentionsSnapshot();
      expect(snapshotMentions).toEqual([initialMention]);
      expect(getMentionsSnapshot()).toBe(snapshotMentions);
      expect(getUnreadMentionCountSnapshot()).toBe(1);
      expect(createdMentions).toHaveLength(0);

      const liveMention = makeMention({
        id: "mnt_2",
        targetKind: "workstream",
        threadId: null,
        environmentId: null,
        workstreamId: "ws_1",
        targetTitle: "Ship Multiplayer",
        snippet: "@alice please verify checks",
      });
      ws1.emitEvent({
        type: "mention.created",
        mention: liveMention,
        unreadCount: 2,
      });

      expect(getMentionsSnapshot().map((m) => m.id)).toEqual(["mnt_2", "mnt_1"]);
      expect(getUnreadMentionCountSnapshot()).toBe(2);
      expect(createdMentions).toEqual([liveMention]);

      // Optimistic mark read for one mention
      applyMentionsRead({ mentionId: "mnt_2" });
      expect(getUnreadMentionCountSnapshot()).toBe(1);
      expect(getMentionsSnapshot().find((m) => m.id === "mnt_2")?.readAt).not.toBeNull();

      // Server confirms mark all read
      ws1.emitEvent({
        type: "mentions.read",
        mentionIds: ["mnt_1", "mnt_2"],
        all: true,
        unreadCount: 0,
      });
      expect(getUnreadMentionCountSnapshot()).toBe(0);
      expect(getMentionsSnapshot().every((m) => m.readAt !== null)).toBe(true);

      // Org switch resets mentions & unread count
      activeContext = makeContext("org_beta", "beta");
      await refreshDockyardContextNow();
      expect(getMentionsSnapshot()).toHaveLength(0);
      expect(getUnreadMentionCountSnapshot()).toBe(0);
    } finally {
      unsubscribeMentionCreated();
      unsubscribe();
    }
  });
});
