import { createWorkstreamCoordinatorModelSaver } from "@t3tools/client-runtime/workstreams";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  clearDockyardContext,
  refreshDockyardContextNow,
  type DockyardContext,
} from "~/lib/dockyardApi";
import {
  suggestOrgTask,
  type MultiplayerLiveServerEvent,
  type OrgMentionNotification,
  type OrgPickupableTask,
  type OrgPresencePeer,
  type OrgThreadAccessRequest,
  type OrgThreadPromptSuggestion,
  type WorkstreamItemRecord,
  type WorkstreamLinkedThread,
  type WorkstreamSummary,
} from "./multiplayerApi";
import {
  applyAccessRequestUpdated,
  applyMentionsRead,
  applyPromptSuggestionUpdated,
  applyTaskDeleted,
  applyTaskSuggested,
  applyTaskSuggestionRemoved,
  applyTaskUpdated,
  applyThreadAccessUpdated,
  applyWorkstreamMerged,
  clearComposerTyping,
  clearPendingDraftAccessMode,
  clearPendingDraftWorkstream,
  clearPendingDraftWorkstreamTask,
  getActiveClaimedTasksForThreadSnapshot,
  getFollowingPeerSnapshot,
  getFollowingUserIdSnapshot,
  getIncomingAccessRequestsSnapshot,
  getIncomingPromptSuggestionsSnapshot,
  getMentionsSnapshot,
  getOnlineOrgPeersSnapshot,
  getOrgPickupTasksSnapshot,
  getOutgoingAccessRequestForThreadSnapshot,
  getPendingDraftAccessMode,
  getPendingDraftWorkstream,
  getPendingDraftWorkstreamTask,
  getPendingTaskSuggestionsSnapshot,
  getSharedThreadsSnapshot,
  getThreadAccessSnapshot,
  getThreadPeersSnapshot,
  getThreadPromptSuggestionsSnapshot,
  getThreadTypingPeersSnapshot,
  getThreadWorkstreamHighlightSnapshot,
  getUnreadMentionCountSnapshot,
  getWorkstreamDetailSnapshot,
  getWorkstreamMergedIntoSnapshot,
  getWorkstreamPeersSnapshot,
  getWorkstreamsSnapshot,
  getWorkstreamThreadIdsAuthoritativeSnapshot,
  getWorkstreamThreadIdsByWorkstreamSnapshot,
  loadOrgTasks,
  loadPromptSuggestions,
  loadThreadPromptSuggestions,
  loadWorkstreamDetail,
  onOwnOrgMachineDirectoryChanged,
  popActivePresence,
  pushActivePresence,
  reportComposerTyping,
  resetMultiplayerLiveStoreForTests,
  setPendingDraftAccessMode,
  setPendingDraftWorkstream,
  setPendingDraftWorkstreamTask,
  startFollowingPeer,
  stopFollowingPeer,
  subscribeAccessRequestCreated,
  subscribeMentionCreated,
  subscribeMultiplayerLiveStore,
  subscribePromptSuggestionCreated,
  subscribeTaskDue,
} from "./multiplayerLiveStore";
import { buildTaskHandoffPrompt, matchProjectForTask } from "./taskExecution";
import {
  resolveCoordinatorModelSelection,
  resolveWorkstreamProjectOrScratchTarget,
} from "./threadLaunchTarget";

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

function makePromptSuggestion(
  partial: Partial<OrgThreadPromptSuggestion> & { id: string },
): OrgThreadPromptSuggestion {
  return {
    orgId: "org_acme",
    threadId: "thr_alice",
    environmentId: "env_alice",
    threadTitle: "Retry backoff cleanup",
    ownerUserId: "usr_alice",
    authorUserId: "usr_bob",
    authorDisplayName: "Bob Rivera",
    authorAvatarUrl: null,
    text: "Also add a regression test for 429 jitter",
    status: "pending",
    createdAt: 1_700_000_000_000,
    resolvedAt: null,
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

  it("reaches Dockyard 7 through the local server from the desktop page, which has no server of its own", async () => {
    vi.stubGlobal("window", {
      location: { protocol: "dockyard7:", host: "app", origin: "dockyard7://app" },
      desktopBridge: {
        getLocalEnvironmentEnabled: () => true,
        getLocalEnvironmentBootstraps: () => [
          {
            id: "primary",
            label: "Local environment",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
          },
        ],
        getLocalEnvironmentBearerToken: async () => "desktop-token",
      },
    });
    const requests: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push({ url: request.url, authorization: request.headers.get("authorization") });
        if (request.url.endsWith("/api/dockyard/context")) {
          return Response.json(makeContext("org_acme", "acme"));
        }
        return Response.json({ ticket: "one-ticket", expiresAt: "2030-01-01T00:00:00.000Z" });
      }),
    );

    expect((await refreshDockyardContextNow())?.activeOrg.slug).toBe("acme");
    const unsubscribe = subscribeMultiplayerLiveStore(() => {});
    try {
      await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
      expect(MockWebSocket.instances[0]?.url).toBe(
        "ws://127.0.0.1:3773/api/dockyard/live/ws?wsTicket=one-ticket",
      );
      expect(requests).toEqual([
        {
          url: "http://127.0.0.1:3773/api/dockyard/context",
          authorization: "Bearer desktop-token",
        },
        {
          url: "http://127.0.0.1:3773/api/auth/websocket-ticket/media",
          authorization: "Bearer desktop-token",
        },
      ]);
    } finally {
      unsubscribe();
    }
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

  it("follows a merged workstream to the one that took its threads, and what they report", async () => {
    const thread = {
      threadId: "thr_1",
      environmentId: "env_1",
      title: "Fix the retries",
      branch: null,
    };
    const report = { finishedAt: 1, pullRequests: [], recap: null };
    let threadsOfTarget: ReadonlyArray<WorkstreamLinkedThread> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/api/dockyard/context")) {
          return Response.json(makeContext("org_acme", "acme"));
        }
        const id = /\/workstreams\/(\w+)$/.exec(new URL(url, "http://localhost").pathname)?.[1];
        if (id) {
          return Response.json({
            workstream: makeWorkstream(id, id),
            items: [],
            threads: id === "ws_target" ? threadsOfTarget : [thread],
          });
        }
        return new Response(null, { status: 404 });
      }),
    );
    await refreshDockyardContextNow();
    const merged = Promise.withResolvers<void>();
    const unsubscribe = subscribeMultiplayerLiveStore(() => {
      if (getWorkstreamDetailSnapshot("ws_target").detail?.threads.length) merged.resolve();
    });

    try {
      await loadWorkstreamDetail("ws_target");
      await loadWorkstreamDetail("ws_copy");
      const socket = MockWebSocket.instances[0]!;
      threadsOfTarget = [thread];
      socket.emitEvent({
        type: "workstream.deleted",
        workstreamId: "ws_copy",
        mergedInto: "ws_target",
      });

      await merged.promise;
      expect(getWorkstreamMergedIntoSnapshot("ws_copy")).toBe("ws_target");
      expect(getWorkstreamDetailSnapshot("ws_copy").detail).toBeNull();

      socket.emitEvent({
        type: "workstream.thread.updated",
        workstreamId: "ws_target",
        thread: { ...thread, report: { ...report, status: "working" } },
      });
      expect(getWorkstreamDetailSnapshot("ws_target").detail?.threads[0]?.report?.status).toBe(
        "working",
      );
    } finally {
      unsubscribe();
    }
  });

  it("loads workstreams over HTTP when the server closes the live socket cleanly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/api/dockyard/context")) {
          return Response.json(makeContext("org_acme", "acme"));
        }
        if (url.includes("/api/dockyard/workstreams")) {
          return Response.json({ workstreams: [makeWorkstream("ws_1", "Ship Multiplayer")] });
        }
        return new Response(null, { status: 404 });
      }),
    );
    await refreshDockyardContextNow();
    const loaded = Promise.withResolvers<void>();
    const unsubscribe = subscribeMultiplayerLiveStore(() => {
      if (getWorkstreamsSnapshot().length > 0) loaded.resolve();
    });

    try {
      const socket = MockWebSocket.instances[0]!;
      socket.emitOpen();
      socket.close();
      socket.onclose?.({ code: 1000, wasClean: true } as CloseEvent);

      await loaded.promise;
      expect(getWorkstreamsSnapshot().map((item) => item.title)).toEqual(["Ship Multiplayer"]);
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

  it("tracks online org peers, shared threads, access requests, and target-scoped mention reads", async () => {
    let activeContext: DockyardContext | null = makeContext("org_acme", "acme", "usr_alice");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/dockyard/context")) {
          if (!activeContext) return new Response(null, { status: 401 });
          return Response.json(activeContext);
        }
        return Response.json({ requests: [], mentions: [], unreadCount: 0 });
      }),
    );

    await refreshDockyardContextNow();
    const createdRequests: OrgThreadAccessRequest[] = [];
    const unsubscribe = subscribeMultiplayerLiveStore(() => {});
    const unsubscribeReqCreated = subscribeAccessRequestCreated((request) => {
      createdRequests.push(request);
    });

    try {
      const ws1 = MockWebSocket.instances[0]!;
      ws1.emitOpen();

      const pendingIncoming: OrgThreadAccessRequest = {
        id: "req_1",
        orgId: "org_acme",
        threadId: "thr_owned_private",
        environmentId: "env_alice",
        threadTitle: "Backoff timer investigation",
        ownerUserId: "usr_alice",
        requesterUserId: "usr_bob",
        requesterDisplayName: "Bob Rivera",
        requesterAvatarUrl: null,
        requestedRole: "collaborate",
        status: "pending",
        createdAt: 1_700_000_000_100,
        resolvedAt: null,
      };
      const pendingOutgoing: OrgThreadAccessRequest = {
        id: "req_2",
        orgId: "org_acme",
        threadId: "thr_bob_private",
        environmentId: "env_bob",
        threadTitle: "Worker pool tuning",
        ownerUserId: "usr_bob",
        requesterUserId: "usr_alice",
        requesterDisplayName: "Alice Chen",
        requesterAvatarUrl: null,
        requestedRole: "collaborate",
        status: "pending",
        createdAt: 1_700_000_000_200,
        resolvedAt: null,
      };

      ws1.emitEvent({
        type: "snapshot",
        workstreams: [],
        peers: [
          makePeer({ userId: "usr_alice", displayName: "Alice Chen", threadId: "thr_1" }),
          makePeer({ userId: "usr_bob", displayName: "Bob Rivera" }),
          makePeer({ userId: "usr_bob", displayName: "Bob Rivera", workstreamId: "ws_1" }),
          makePeer({ userId: "usr_carol", displayName: "Carol Patel", threadId: "thr_2" }),
        ],
        threadAccess: [
          {
            threadId: "thr_private_self",
            environmentId: "env_alice",
            ownerUserId: "usr_alice",
            ownerDisplayName: "Alice Chen",
            accessMode: "private",
            collaboratorUserIds: [],
            collaboratorTeamIds: [],
            myRole: "owner",
            title: "My private scratchpad",
            updatedAt: 300,
          },
          {
            threadId: "thr_shared_old",
            environmentId: "env_bob",
            ownerUserId: "usr_bob",
            ownerDisplayName: "Bob Rivera",
            accessMode: "org_view",
            collaboratorUserIds: [],
            collaboratorTeamIds: [],
            myRole: "view",
            title: "Older shared thread",
            updatedAt: 100,
          },
          {
            threadId: "thr_shared_new",
            environmentId: "env_alice",
            ownerUserId: "usr_alice",
            ownerDisplayName: "Alice Chen",
            accessMode: "private",
            collaboratorUserIds: ["usr_bob"],
            collaboratorTeamIds: [],
            myRole: "owner",
            title: "Invited collaborator thread",
            updatedAt: 200,
          },
          {
            threadId: "thr_no_access",
            environmentId: "env_carol",
            ownerUserId: "usr_carol",
            ownerDisplayName: "Carol Patel",
            accessMode: "private",
            collaboratorUserIds: [],
            collaboratorTeamIds: [],
            myRole: "none",
            title: "Hidden",
            updatedAt: 500,
          },
        ],
        mentions: [
          makeMention({ id: "mnt_thr", targetKind: "thread", threadId: "thr_shared_new" }),
          makeMention({
            id: "mnt_ws",
            targetKind: "workstream",
            threadId: null,
            workstreamId: "ws_1",
          }),
        ],
        unreadMentionCount: 2,
        accessRequests: [pendingIncoming, pendingOutgoing],
      });

      // Online org peers excludes self and prefers richer presence session for Bob
      const onlinePeers = getOnlineOrgPeersSnapshot();
      expect(onlinePeers.map((p) => p.userId)).toEqual(["usr_bob", "usr_carol"]);
      expect(onlinePeers[0]?.workstreamId).toBe("ws_1");
      expect(getOnlineOrgPeersSnapshot()).toBe(onlinePeers);

      // Shared threads excludes own threads, private unshared threads & none-role threads, ordered updatedAt DESC
      const sharedThreads = getSharedThreadsSnapshot();
      expect(sharedThreads.map((t) => t.threadId)).toEqual(["thr_shared_old"]);
      expect(getSharedThreadsSnapshot()).toBe(sharedThreads);

      // Access requests hydrated cleanly
      expect(getIncomingAccessRequestsSnapshot().map((r) => r.id)).toEqual(["req_1"]);
      expect(getOutgoingAccessRequestForThreadSnapshot("thr_bob_private")?.id).toBe("req_2");
      expect(getOutgoingAccessRequestForThreadSnapshot("thr_other")).toBeNull();
      expect(createdRequests).toHaveLength(0);

      // Live incoming accessRequest.updated fires callback
      const liveIncoming: OrgThreadAccessRequest = {
        ...pendingIncoming,
        id: "req_3",
        requesterUserId: "usr_carol",
        requesterDisplayName: "Carol Patel",
        createdAt: 1_700_000_000_500,
      };
      ws1.emitEvent({ type: "accessRequest.updated", request: liveIncoming });
      expect(createdRequests).toEqual([liveIncoming]);
      expect(getIncomingAccessRequestsSnapshot().map((r) => r.id)).toEqual(["req_3", "req_1"]);

      // Resolving a request removes it from incoming pending without firing created callback
      applyAccessRequestUpdated({
        ...liveIncoming,
        status: "approved",
        resolvedAt: 1_700_000_000_600,
      });
      expect(getIncomingAccessRequestsSnapshot().map((r) => r.id)).toEqual(["req_1"]);
      expect(createdRequests).toHaveLength(1);

      // Live threadAccess.updated adds newly shared thread to sharedThreadsSnapshot
      applyThreadAccessUpdated({
        threadId: "thr_bob_private",
        environmentId: "env_bob",
        ownerUserId: "usr_bob",
        ownerDisplayName: "Bob Rivera",
        accessMode: "private",
        collaboratorUserIds: ["usr_alice"],
        collaboratorTeamIds: [],
        myRole: "collaborate",
        title: "Worker pool tuning",
        updatedAt: 999,
      });
      expect(getSharedThreadsSnapshot().map((t) => t.threadId)).toEqual([
        "thr_bob_private",
        "thr_shared_old",
      ]);

      // Target-scoped applyMentionsRead marks matching thread/workstream mentions read
      applyMentionsRead({ threadId: "thr_shared_new" });
      expect(getUnreadMentionCountSnapshot()).toBe(1);
      applyMentionsRead({ workstreamId: "ws_1" });
      expect(getUnreadMentionCountSnapshot()).toBe(0);

      // Linking/unlinking workstream threads keeps threadAccess.linkedWorkstreams synced live
      ws1.emitEvent({
        type: "workstream.threads.updated",
        workstreamId: "ws_1",
        workstream: makeWorkstream("ws_1", "Payments Revamp"),
        threads: [
          {
            threadId: "thr_shared_new",
            environmentId: "env_alice",
            title: "Invited collaborator thread",
            branch: null,
          },
        ],
      });
      expect(getThreadAccessSnapshot("thr_shared_new")?.linkedWorkstreams).toEqual([
        { id: "ws_1", title: "Payments Revamp" },
      ]);

      ws1.emitEvent({
        type: "workstream.threads.updated",
        workstreamId: "ws_1",
        workstream: makeWorkstream("ws_1", "Payments Revamp"),
        threads: [],
      });
      expect(getThreadAccessSnapshot("thr_shared_new")?.linkedWorkstreams).toEqual([]);

      // Fresh reconnect snapshot replaces workstreamThreadIds authoritatively, overriding stale details
      ws1.emitEvent({
        type: "snapshot",
        workstreams: [{ ...makeWorkstream("ws_1", "Payments Revamp"), status: "completed" }],
        workstreamThreadIds: { ws_1: ["thr_linked_offline"] },
        peers: [],
        threadAccess: [],
      });
      expect(getWorkstreamThreadIdsAuthoritativeSnapshot()).toBe(true);
      expect([...(getWorkstreamThreadIdsByWorkstreamSnapshot().get("ws_1") ?? [])]).toEqual([
        "thr_linked_offline",
      ]);

      // Empty snapshot entry clears membership even when a stale workstream detail remains cached
      ws1.emitEvent({
        type: "snapshot",
        workstreams: [{ ...makeWorkstream("ws_1", "Payments Revamp"), status: "completed" }],
        workstreamThreadIds: {},
        peers: [],
        threadAccess: [],
      });
      expect(getWorkstreamThreadIdsByWorkstreamSnapshot().size).toBe(0);
      expect(getWorkstreamDetailSnapshot("ws_1")).toBeDefined();

      // Switching org clears everything
      activeContext = makeContext("org_beta", "beta", "usr_alice");
      await refreshDockyardContextNow();
      expect(getWorkstreamThreadIdsAuthoritativeSnapshot()).toBe(false);
      expect(getWorkstreamThreadIdsByWorkstreamSnapshot().size).toBe(0);
      expect(getOnlineOrgPeersSnapshot()).toHaveLength(0);
      expect(getSharedThreadsSnapshot()).toHaveLength(0);
      expect(getIncomingAccessRequestsSnapshot()).toHaveLength(0);
      expect(getOutgoingAccessRequestForThreadSnapshot("thr_bob_private")).toBeNull();
    } finally {
      unsubscribeReqCreated();
      unsubscribe();
    }
  });

  it("tracks prompt suggestions from snapshot, live updates, resolution, REST loaders, and org-switch reset", async () => {
    let activeContext: DockyardContext | null = makeContext("org_acme", "acme", "usr_alice");
    const restThreadSuggestions = [
      makePromptSuggestion({
        id: "sug_rest_1",
        threadId: "thr_other",
        ownerUserId: "usr_bob",
        authorUserId: "usr_alice",
        authorDisplayName: "Alice Chen",
        createdAt: 1_700_000_000_050,
      }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/dockyard/context")) {
          if (!activeContext) return new Response(null, { status: 401 });
          return Response.json(activeContext);
        }
        if (url.includes("/api/dockyard/threads/thr_other/suggestions")) {
          return Response.json({ suggestions: restThreadSuggestions });
        }
        if (url.includes("/api/dockyard/prompt-suggestions")) {
          return Response.json({ suggestions: [] });
        }
        return Response.json({ suggestions: [] });
      }),
    );

    await refreshDockyardContextNow();
    const createdSuggestions: OrgThreadPromptSuggestion[] = [];
    const unsubscribe = subscribeMultiplayerLiveStore(() => {});
    const unsubscribeCreated = subscribePromptSuggestionCreated((suggestion) => {
      createdSuggestions.push(suggestion);
    });

    try {
      const ws1 = MockWebSocket.instances[0]!;
      ws1.emitOpen();

      const olderOwned = makePromptSuggestion({
        id: "sug_1",
        threadId: "thr_alice",
        ownerUserId: "usr_alice",
        authorUserId: "usr_bob",
        createdAt: 1_700_000_000_100,
      });
      const newerOwned = makePromptSuggestion({
        id: "sug_2",
        threadId: "thr_alice",
        ownerUserId: "usr_alice",
        authorUserId: "usr_carol",
        authorDisplayName: "Carol Patel",
        createdAt: 1_700_000_000_300,
      });
      const bobThreadPending = makePromptSuggestion({
        id: "sug_3",
        threadId: "thr_bob",
        ownerUserId: "usr_bob",
        authorUserId: "usr_alice",
        authorDisplayName: "Alice Chen",
        createdAt: 1_700_000_000_400,
      });
      const alreadySent = makePromptSuggestion({
        id: "sug_4",
        threadId: "thr_alice",
        ownerUserId: "usr_alice",
        authorUserId: "usr_bob",
        status: "sent",
        createdAt: 1_700_000_000_050,
        resolvedAt: 1_700_000_000_060,
      });

      ws1.emitEvent({
        type: "snapshot",
        workstreams: [],
        peers: [],
        threadAccess: [],
        promptSuggestions: [newerOwned, olderOwned, bobThreadPending, alreadySent],
      });

      // Thread suggestions: pending only, ordered oldest-first (createdAt ASC), referentially stable
      const threadSuggestions = getThreadPromptSuggestionsSnapshot("thr_alice");
      expect(threadSuggestions.map((s) => s.id)).toEqual(["sug_1", "sug_2"]);
      expect(getThreadPromptSuggestionsSnapshot("thr_alice")).toBe(threadSuggestions);

      // Incoming suggestions: pending owned by self, ordered newest-first (createdAt DESC)
      const incoming = getIncomingPromptSuggestionsSnapshot();
      expect(incoming.map((s) => s.id)).toEqual(["sug_2", "sug_1"]);
      expect(getIncomingPromptSuggestionsSnapshot()).toBe(incoming);

      // Snapshot hydration does not fire created callback
      expect(createdSuggestions).toHaveLength(0);

      // Live new pending suggestion for owned thread authored by teammate -> fires callback
      const liveIncoming = makePromptSuggestion({
        id: "sug_5",
        threadId: "thr_alice_2",
        ownerUserId: "usr_alice",
        authorUserId: "usr_bob",
        createdAt: 1_700_000_000_500,
      });
      ws1.emitEvent({ type: "promptSuggestion.updated", suggestion: liveIncoming });
      expect(createdSuggestions).toEqual([liveIncoming]);
      expect(getIncomingPromptSuggestionsSnapshot().map((s) => s.id)).toEqual([
        "sug_5",
        "sug_2",
        "sug_1",
      ]);

      // Self-authored suggestion on own thread does NOT fire created callback
      const selfAuthored = makePromptSuggestion({
        id: "sug_self",
        threadId: "thr_alice",
        ownerUserId: "usr_alice",
        authorUserId: "usr_alice",
        createdAt: 1_700_000_000_550,
      });
      ws1.emitEvent({ type: "promptSuggestion.updated", suggestion: selfAuthored });
      expect(createdSuggestions).toHaveLength(1);

      // Suggestion for another owner's thread does NOT fire created callback
      const otherOwned = makePromptSuggestion({
        id: "sug_other_owner",
        threadId: "thr_bob",
        ownerUserId: "usr_bob",
        authorUserId: "usr_carol",
        createdAt: 1_700_000_000_600,
      });
      ws1.emitEvent({ type: "promptSuggestion.updated", suggestion: otherOwned });
      expect(createdSuggestions).toHaveLength(1);

      // Resolving as "sent" or "dismissed" removes from pending selectors without firing created callback
      ws1.emitEvent({
        type: "promptSuggestion.updated",
        suggestion: { ...olderOwned, status: "sent", resolvedAt: 1_700_000_000_700 },
      });
      applyPromptSuggestionUpdated({
        ...newerOwned,
        status: "dismissed",
        resolvedAt: 1_700_000_000_750,
      });
      expect(getThreadPromptSuggestionsSnapshot("thr_alice").map((s) => s.id)).toEqual([
        "sug_self",
      ]);
      expect(getIncomingPromptSuggestionsSnapshot().map((s) => s.id)).toEqual([
        "sug_self",
        "sug_5",
      ]);
      expect(createdSuggestions).toHaveLength(1);

      // Per-thread REST loader merges cleanly
      await loadThreadPromptSuggestions("thr_other");
      expect(getThreadPromptSuggestionsSnapshot("thr_other").map((s) => s.id)).toEqual([
        "sug_rest_1",
      ]);

      // Force-reloading all suggestions replaces list
      await loadPromptSuggestions({ force: true });
      expect(getIncomingPromptSuggestionsSnapshot()).toHaveLength(0);

      // Re-add one and verify org switch resets everything
      applyPromptSuggestionUpdated(liveIncoming);
      expect(getIncomingPromptSuggestionsSnapshot()).toHaveLength(1);
      activeContext = makeContext("org_beta", "beta", "usr_alice");
      await refreshDockyardContextNow();
      expect(getIncomingPromptSuggestionsSnapshot()).toHaveLength(0);
      expect(getThreadPromptSuggestionsSnapshot("thr_alice_2")).toHaveLength(0);
    } finally {
      unsubscribeCreated();
      unsubscribe();
    }
  });

  it("tracks pickupTasks, pendingTaskSuggestions, task WS events, workstream detail sync, and org-switch reset", async () => {
    let activeContext: DockyardContext | null = makeContext("org_acme", "acme", "usr_alice");
    const makeOrgTask = (
      id: string,
      overrides?: Partial<Omit<OrgPickupableTask, "item">> & {
        readonly item?: Partial<WorkstreamItemRecord>;
      },
    ): OrgPickupableTask => ({
      workstreamId: overrides?.workstreamId ?? "ws_rollout",
      workstreamTitle: overrides?.workstreamTitle ?? "Checkout Rollout",
      workstreamTeamSlug: overrides?.workstreamTeamSlug ?? "core-eng",
      failingCheckCount: overrides?.failingCheckCount ?? 0,
      totalCheckCount: overrides?.totalCheckCount ?? 2,
      passingCheckCount: overrides?.passingCheckCount ?? 2,
      item: {
        id,
        workstreamId: overrides?.workstreamId ?? "ws_rollout",
        kind: "task",
        title: `Task ${id}`,
        body: "Verify rollout metrics",
        status: "todo",
        filingState: "filed",
        author: { userId: "usr_alice", displayName: "Alice Chen", avatarUrl: null },
        ...overrides?.item,
      },
    });

    const initialPickup = makeOrgTask("task_1", {
      item: {
        title: "Roll out to 10%",
        schedule: {
          triggerKind: "immediate",
          state: "ready",
          scheduledAt: null,
          dependsOnTaskId: null,
          delayMs: null,
          avoidWeekends: true,
          timezone: "UTC",
          dueAt: 1_700_000_000_000,
          gateMode: "warn_on_failing_checks",
          snoozedUntil: null,
          lastNotifiedAt: null,
        },
      },
    });

    const initialSuggestion = makeOrgTask("task_sug_1", {
      item: {
        title: "Follow up on retry metrics",
        filingState: "pending",
        autoFileAt: 1_700_000_006_000,
        provenance: {
          filedByKind: "agent",
          controllingUserId: "usr_alice",
          controllingUserDisplayName: "Alice Chen",
          controllingUserAvatarUrl: null,
          agent: {
            provider: "claude",
            providerInstanceId: "claude",
            model: "Claude Opus 5.5",
            effort: "high",
            runtimeMode: "full-access",
            interactionMode: "default",
            persistentAgentName: null,
          },
          source: {
            threadId: "thr_source_1",
            environmentId: "env_1",
            machineLabel: "MacBook Pro",
            threadTitle: "Retry audit",
            turnId: "turn_1",
          },
          checkouts: [],
          relevantPaths: ["apps/server/src/retry.ts"],
        },
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/dockyard/context")) {
          if (!activeContext) return new Response(null, { status: 401 });
          return Response.json(activeContext);
        }
        if (url.includes("/api/dockyard/workstreams/ws_rollout")) {
          return Response.json({
            workstream: makeWorkstream("ws_rollout", "Checkout Rollout"),
            items: [initialPickup.item],
            threads: [],
          });
        }
        if (url.includes("/api/dockyard/tasks")) {
          return Response.json({
            tasks: [initialPickup],
            pendingSuggestions: [initialSuggestion],
          });
        }
        return Response.json({ workstreams: [] });
      }),
    );

    await refreshDockyardContextNow();
    const dueEvents: OrgPickupableTask[] = [];
    const unsubscribe = subscribeMultiplayerLiveStore(() => {});
    const unsubscribeDue = subscribeTaskDue((task) => {
      dueEvents.push(task);
    });

    try {
      const ws1 = MockWebSocket.instances[0]!;
      ws1.emitOpen();
      ws1.emitEvent({
        type: "snapshot",
        workstreams: [makeWorkstream("ws_rollout", "Checkout Rollout")],
        peers: [],
        threadAccess: [],
        pickupTasks: [initialPickup],
        pendingTaskSuggestions: [initialSuggestion],
      });

      const pickupSnap = getOrgPickupTasksSnapshot();
      expect(pickupSnap.map((t) => t.item.id)).toEqual(["task_1"]);
      expect(getOrgPickupTasksSnapshot()).toBe(pickupSnap);

      const pendingByThread = getPendingTaskSuggestionsSnapshot("thr_source_1");
      expect(pendingByThread.map((t) => t.item.id)).toEqual(["task_sug_1"]);
      expect(getPendingTaskSuggestionsSnapshot("thr_source_1")).toBe(pendingByThread);

      // Load workstream detail so we can verify task.updated keeps detail items in sync
      await loadWorkstreamDetail("ws_rollout");
      expect(
        getWorkstreamDetailSnapshot("ws_rollout").detail?.items.map((item) => item.id),
      ).toEqual(["task_1"]);

      // task.suggested adds a new pending suggestion
      const liveSuggestion = makeOrgTask("task_sug_2", {
        item: {
          title: "Add alert threshold test",
          filingState: "pending",
          provenance: {
            filedByKind: "agent",
            controllingUserId: "usr_alice",
            controllingUserDisplayName: "Alice Chen",
            controllingUserAvatarUrl: null,
            source: {
              threadId: "thr_source_2",
              environmentId: "env_1",
              machineLabel: null,
              threadTitle: null,
              turnId: null,
            },
            checkouts: [],
            relevantPaths: [],
          },
        },
      });
      ws1.emitEvent({ type: "task.suggested", task: liveSuggestion });
      expect(getPendingTaskSuggestionsSnapshot().map((t) => t.item.id)).toEqual([
        "task_sug_2",
        "task_sug_1",
      ]);

      // task.suggestion.removed removes a dismissed suggestion
      ws1.emitEvent({
        type: "task.suggestion.removed",
        workstreamId: "ws_rollout",
        itemId: "task_sug_2",
      });
      expect(getPendingTaskSuggestionsSnapshot().map((t) => t.item.id)).toEqual(["task_sug_1"]);

      // Filing a pending suggestion via task.updated moves it from pending -> pickup & syncs detail
      const filedSuggestion: OrgPickupableTask = {
        ...initialSuggestion,
        item: {
          ...initialSuggestion.item,
          filingState: "filed",
          autoFileAt: null,
          claim: {
            userId: "usr_alice",
            displayName: "Alice Chen",
            avatarUrl: null,
            claimedAt: 1_700_000_001_000,
            expiresAt: null,
            linkedThreadId: "thr_exec_1",
            linkedEnvironmentId: "env_1",
          },
        },
      };
      ws1.emitEvent({ type: "task.updated", task: filedSuggestion });
      expect(getPendingTaskSuggestionsSnapshot()).toHaveLength(0);
      expect(getOrgPickupTasksSnapshot().map((t) => t.item.id)).toEqual(["task_1", "task_sug_1"]);
      expect(getActiveClaimedTasksForThreadSnapshot("thr_exec_1").map((t) => t.item.id)).toEqual([
        "task_sug_1",
      ]);
      // A second task claimed by the same thread is also tracked.
      const secondClaimedTask = makeOrgTask("task_exec_2", {
        item: {
          title: "Second task on same thread",
          status: "in_progress",
          claim: {
            userId: "usr_alice",
            displayName: "Alice Chen",
            avatarUrl: null,
            claimedAt: 1_700_000_001_500,
            expiresAt: null,
            linkedThreadId: "thr_exec_1",
            linkedEnvironmentId: "env_1",
          },
        },
      });
      ws1.emitEvent({ type: "task.updated", task: secondClaimedTask });
      expect(getActiveClaimedTasksForThreadSnapshot("thr_exec_1").map((t) => t.item.id)).toEqual([
        "task_exec_2",
        "task_sug_1",
      ]);
      ws1.emitEvent({
        type: "task.deleted",
        workstreamId: "ws_rollout",
        itemId: "task_exec_2",
      });
      expect(getActiveClaimedTasksForThreadSnapshot("thr_exec_1").map((t) => t.item.id)).toEqual([
        "task_sug_1",
      ]);
      expect(
        getWorkstreamDetailSnapshot("ws_rollout").detail?.items.map((item) => item.id),
      ).toEqual(["task_1", "task_sug_1"]);

      // task.due updates the task AND notifies subscribeTaskDue listeners
      const dueTask = makeOrgTask("task_50", {
        failingCheckCount: 1,
        passingCheckCount: 1,
        item: {
          title: "Roll out to 50%",
          schedule: {
            triggerKind: "after_task",
            state: "ready",
            scheduledAt: null,
            dependsOnTaskId: "task_1",
            delayMs: 24 * 60 * 60 * 1000,
            avoidWeekends: true,
            timezone: "UTC",
            dueAt: 1_700_000_002_000,
            gateMode: "warn_on_failing_checks",
            snoozedUntil: null,
            lastNotifiedAt: 1_700_000_002_000,
          },
        },
      });
      ws1.emitEvent({ type: "task.due", task: dueTask });
      expect(dueEvents).toEqual([dueTask]);
      expect(getOrgPickupTasksSnapshot().map((t) => t.item.id)).toContain("task_50");

      // task.deleted removes from pickupTasks and workstream detail
      ws1.emitEvent({
        type: "task.deleted",
        workstreamId: "ws_rollout",
        itemId: "task_sug_1",
      });
      expect(getActiveClaimedTasksForThreadSnapshot("thr_exec_1")).toEqual([]);
      expect(getOrgPickupTasksSnapshot().map((t) => t.item.id)).not.toContain("task_sug_1");

      // Imperative helpers + force REST reload work cleanly
      applyTaskSuggested(liveSuggestion);
      expect(getPendingTaskSuggestionsSnapshot().map((t) => t.item.id)).toEqual(["task_sug_2"]);
      applyTaskSuggestionRemoved("ws_rollout", "task_sug_2");
      expect(getPendingTaskSuggestionsSnapshot()).toHaveLength(0);
      applyTaskUpdated(filedSuggestion);
      expect(getActiveClaimedTasksForThreadSnapshot("thr_exec_1").map((t) => t.item.id)).toEqual([
        "task_sug_1",
      ]);
      applyTaskDeleted("ws_rollout", "task_sug_1");
      expect(getActiveClaimedTasksForThreadSnapshot("thr_exec_1")).toEqual([]);

      await loadOrgTasks({ force: true });
      expect(getOrgPickupTasksSnapshot().map((t) => t.item.id)).toEqual(["task_1"]);
      expect(getPendingTaskSuggestionsSnapshot().map((t) => t.item.id)).toEqual(["task_sug_1"]);

      // A backlink update can arrive even when the linked workstream is closed.
      ws1.emitEvent({
        type: "workstream.item.upserted",
        workstreamId: "ws_rollout",
        item: initialPickup.item,
        workstream: { ...makeWorkstream("ws_rollout", "Checkout Rollout"), status: "completed" },
      });
      expect(getOrgPickupTasksSnapshot()).toHaveLength(0);

      // Org switch clears both pickupTasks and pendingTaskSuggestions
      activeContext = makeContext("org_beta", "beta", "usr_alice");
      await refreshDockyardContextNow();
      expect(getOrgPickupTasksSnapshot()).toHaveLength(0);
      expect(getPendingTaskSuggestionsSnapshot()).toHaveLength(0);
    } finally {
      unsubscribeDue();
      unsubscribe();
    }
  });

  it("builds a structured handoff prompt with workstream context, provenance, and dirty checkout warning", () => {
    const prompt = buildTaskHandoffPrompt(
      {
        workstreamId: "ws_1",
        workstreamTitle: "Checkout Rollout",
        workstreamTeamSlug: "payments",
        failingCheckCount: 1,
        totalCheckCount: 3,
        passingCheckCount: 2,
        item: {
          id: "task_1",
          workstreamId: "ws_1",
          kind: "task",
          title: "Roll out to 50%",
          body: "Verify p99 latency stays below 250ms.",
          prompt: "Inspect error rates and bump the feature flag from 10% to 50%.",
          status: "todo",
          author: { userId: "usr_alice", displayName: "Alice Chen", avatarUrl: null },
          provenance: {
            filedByKind: "agent",
            controllingUserId: "usr_alice",
            controllingUserDisplayName: "Alice Chen",
            controllingUserAvatarUrl: null,
            agent: {
              provider: "claude",
              providerInstanceId: "claude",
              model: "Claude Opus 5.5",
              effort: "high",
              runtimeMode: "full-access",
              interactionMode: "default",
              persistentAgentName: null,
            },
            source: {
              threadId: "thr_origin",
              environmentId: "env_mac",
              machineLabel: "Alice MacBook",
              threadTitle: "10% canary soak",
              turnId: "turn_9",
            },
            checkouts: [
              {
                repoFullName: "acme/checkout",
                remoteUrl: "https://github.com/acme/checkout.git",
                branch: "feat/canary-rollout",
                headSha: "abcdef1234567890",
                upstreamBranch: "origin/feat/canary-rollout",
                aheadCount: 2,
                behindCount: 0,
                isDirty: true,
                stagedCount: 1,
                unstagedCount: 1,
                untrackedCount: 0,
                dirtyFiles: ["src/flags.ts", "src/metrics.test.ts"],
                isWorktree: true,
              },
            ],
            relevantPaths: ["src/flags.ts"],
          },
        },
      },
      "Ship new checkout pipeline safely",
    );

    expect(prompt).toContain("# Task: Roll out to 50%");
    expect(prompt).toContain("Inspect error rates and bump the feature flag from 10% to 50%.");
    expect(prompt).toContain("Verify p99 latency stays below 250ms.");
    expect(prompt).toContain("- Workstream: Checkout Rollout");
    expect(prompt).toContain("- Goal: Ship new checkout pipeline safely");
    expect(prompt).toContain("1 failing");
    expect(prompt).toContain("Claude Opus 5.5");
    expect(prompt).toContain("effort: high");
    expect(prompt).toContain("Alice Chen");
    expect(prompt).toContain("acme/checkout · branch feat/canary-rollout · @abcdef1");
    expect(prompt).toContain("WARNING: Source checkout was dirty (2 uncommitted files");
    expect(prompt).toContain("`src/flags.ts`, `src/metrics.test.ts`");
    expect(prompt).toContain("`src/flags.ts`");
    expect(prompt).toContain("10% canary soak");
    expect(prompt).toContain("thread thr_origin");
  });

  it("matches local projects by repository slug/basename and posts suggested tasks with credentials", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toBe("/api/dockyard/tasks/suggest");
      expect(init?.method).toBe("POST");
      expect(init?.credentials).toBe("include");
      return Response.json({
        workstream: makeWorkstream("ws_1", "Checkout Rollout"),
        item: {
          id: "task_s1",
          kind: "task",
          title: "Verify canary latency",
          body: "",
          status: "todo",
          filingState: "pending",
          author: { userId: "usr_alice", displayName: "Alice Chen", avatarUrl: null },
        },
        task: {
          workstreamId: "ws_1",
          workstreamTitle: "Checkout Rollout",
          workstreamTeamSlug: null,
          failingCheckCount: 0,
          totalCheckCount: 0,
          passingCheckCount: 0,
          item: {
            id: "task_s1",
            kind: "task",
            title: "Verify canary latency",
            body: "",
            status: "todo",
            filingState: "pending",
            author: { userId: "usr_alice", displayName: "Alice Chen", avatarUrl: null },
          },
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const suggestResult = await suggestOrgTask({
      workstreamId: "ws_1",
      title: "Verify canary latency",
      autoFileAfterMs: 6_000,
    });
    expect(suggestResult.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const sampleTask: OrgPickupableTask = {
      workstreamId: "ws_1",
      workstreamTitle: "Checkout Rollout",
      workstreamTeamSlug: null,
      failingCheckCount: 0,
      totalCheckCount: 0,
      passingCheckCount: 0,
      item: {
        id: "task_m1",
        kind: "task",
        title: "Bump flag",
        body: "",
        status: "todo",
        author: { userId: "usr_alice", displayName: "Alice Chen", avatarUrl: null },
        provenance: {
          filedByKind: "human",
          controllingUserId: "usr_alice",
          controllingUserDisplayName: "Alice Chen",
          controllingUserAvatarUrl: null,
          checkouts: [
            {
              repoFullName: "acme/checkout",
              remoteUrl: "https://github.com/acme/checkout.git",
              branch: "main",
              headSha: "1234567",
              upstreamBranch: null,
              aheadCount: 0,
              behindCount: 0,
              isDirty: false,
              stagedCount: 0,
              unstagedCount: 0,
              untrackedCount: 0,
              dirtyFiles: [],
              isWorktree: false,
            },
          ],
          relevantPaths: [],
        },
      },
    };

    expect(matchProjectForTask(sampleTask, [], null)).toBeNull();
    expect(matchProjectForTask(sampleTask, [], "env_local" as never)).toEqual({
      kind: "scratch",
      environmentId: "env_local",
    });

    const unrelatedProject = {
      id: "proj_lnx",
      environmentId: "env_local",
      title: "lnx",
      workspaceRoot: "/Users/ramon/src/lnx",
      archivedAt: null,
      isScratch: false,
      repositoryIdentity: {
        owner: "ramon",
        name: "lnx",
        displayName: "ramon/lnx",
        canonicalKey: "github.com/ramon/lnx",
        locator: { remoteUrl: "https://github.com/ramon/lnx.git" },
        origin: null,
      },
    } as never;
    expect(matchProjectForTask(sampleTask, [unrelatedProject], "env_local" as never)).toEqual({
      kind: "scratch",
      environmentId: "env_local",
    });
    expect(
      resolveWorkstreamProjectOrScratchTarget([], [unrelatedProject], "env_local" as never),
    ).toEqual({
      kind: "scratch",
      environmentId: "env_local",
    });
    expect(
      resolveWorkstreamProjectOrScratchTarget(
        ["semistrict/d7"],
        [unrelatedProject],
        "env_local" as never,
      ),
    ).toEqual({
      kind: "scratch",
      environmentId: "env_local",
    });
    expect(
      resolveWorkstreamProjectOrScratchTarget(
        ["ramon/lnx"],
        [unrelatedProject],
        "env_local" as never,
      ),
    ).toEqual({
      kind: "project",
      project: unrelatedProject,
    });
  });

  it("defaults pending draft access mode to org_collaborate and tracks per-thread overrides", () => {
    expect(getPendingDraftAccessMode("thr_draft_1")).toBe("org_collaborate");
    expect(getPendingDraftAccessMode(null)).toBe("org_collaborate");

    setPendingDraftAccessMode("thr_draft_1", "private");
    expect(getPendingDraftAccessMode("thr_draft_1")).toBe("private");
    expect(getPendingDraftAccessMode("thr_draft_2")).toBe("org_collaborate");

    setPendingDraftAccessMode("thr_draft_1", "org_view");
    expect(getPendingDraftAccessMode("thr_draft_1")).toBe("org_view");

    clearPendingDraftAccessMode("thr_draft_1");
    expect(getPendingDraftAccessMode("thr_draft_1")).toBe("org_collaborate");
  });

  it("clears pending draft workstream task when clearing or switching the draft workstream", () => {
    setPendingDraftWorkstream("thr_task_1", { id: "ws_1", title: "Alpha" });
    setPendingDraftWorkstreamTask("thr_task_1", {
      workstreamId: "ws_1",
      itemId: "task_1",
      title: "Fix crash",
    });
    expect(getPendingDraftWorkstreamTask("thr_task_1")).toEqual({
      workstreamId: "ws_1",
      itemId: "task_1",
      title: "Fix crash",
    });

    // Re-setting the same workstream keeps the pending task intact.
    setPendingDraftWorkstream("thr_task_1", { id: "ws_1", title: "Alpha" });
    expect(getPendingDraftWorkstreamTask("thr_task_1")?.itemId).toBe("task_1");

    // Switching to another workstream clears the mismatched pending task.
    setPendingDraftWorkstream("thr_task_1", { id: "ws_2", title: "Beta" });
    expect(getPendingDraftWorkstreamTask("thr_task_1")).toBeNull();

    // Clearing the workstream also clears any pending task.
    setPendingDraftWorkstreamTask("thr_task_1", {
      workstreamId: "ws_2",
      itemId: "task_2",
      title: "Second task",
    });
    clearPendingDraftWorkstream("thr_task_1");
    expect(getPendingDraftWorkstreamTask("thr_task_1")).toBeNull();

    // Clearing the task directly works independently.
    setPendingDraftWorkstreamTask("thr_task_2", {
      workstreamId: "ws_2",
      itemId: "task_3",
      title: "Third task",
    });
    clearPendingDraftWorkstreamTask("thr_task_2");
    expect(getPendingDraftWorkstreamTask("thr_task_2")).toBeNull();
  });

  it("prefers the workstream's remembered coordinator model and options over global settings", () => {
    const providers = [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "gpt-6.3-astra", name: "6.3 Astra", isDefault: true, isCustom: false }],
        slashCommands: [],
        skills: [],
      },
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "claude-opus-4-6", name: "Opus 4.6", isDefault: true, isCustom: false }],
        slashCommands: [],
        skills: [],
      },
    ] as never;
    const serverConfig = {
      settings: {
        workstreamCoordinatorModelSelection: {
          instanceId: "claudeAgent",
          model: "claude-opus-4-6",
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
      },
    } as never;

    expect(
      resolveCoordinatorModelSelection(
        providers,
        serverConfig,
        null,
        null,
        {
          instanceId: "codex",
          model: "gpt-6.3-astra",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "standard" },
          ],
        },
        {
          instanceId: "claudeAgent" as never,
          model: "claude-opus-4-6" as never,
        },
      ),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "standard" },
      ],
    });

    // When the workstream has not saved a model yet, prefer the active coordinator's model.
    expect(
      resolveCoordinatorModelSelection(providers, serverConfig, null, null, null, {
        instanceId: "codex" as never,
        model: "gpt-6.3-astra" as never,
        options: [{ id: "reasoningEffort", value: "xhigh" as never }],
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.3-astra",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });

    // When the workstream's saved provider instance is unavailable on this machine, fall back to server setting.
    expect(
      resolveCoordinatorModelSelection(providers, serverConfig, null, null, {
        instanceId: "missing-provider",
        model: "custom-model",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-4-6",
      options: [{ id: "reasoningEffort", value: "medium" }],
    });

    // Reject a provider whose CLI is definitively missing (installed=false, status=error),
    // while still allowing a provider still awaiting its first probe (status=warning).
    const providersWithMissingCli = [
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        installed: false,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "claude-opus-4-6", name: "Opus 4.6", isDefault: true, isCustom: false }],
        slashCommands: [],
        skills: [],
      },
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "gpt-6.3-astra", name: "6.3 Astra", isDefault: true, isCustom: false }],
        slashCommands: [],
        skills: [],
      },
    ] as never;
    const codexDefaultConfig = {
      settings: {
        workstreamCoordinatorModelSelection: {
          instanceId: "codex",
          model: "gpt-6.3-astra",
        },
      },
    } as never;
    expect(
      resolveCoordinatorModelSelection(providersWithMissingCli, codexDefaultConfig, null, null, {
        instanceId: "claudeAgent",
        model: "claude-opus-4-6",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.3-astra",
    });
  });

  it("serializes and coalesces rapid coordinator model saves per workstream", async () => {
    const dispatched: Array<{
      readonly selection: unknown;
      readonly resolve: (result: { readonly ok: true }) => void;
    }> = [];
    const settled: Array<{ readonly model: string; readonly isLatest: boolean }> = [];
    const saver = createWorkstreamCoordinatorModelSaver(
      (_workstreamId, selection) =>
        new Promise<{ readonly ok: true }>((resolve) => {
          dispatched.push({ selection, resolve });
        }),
    );

    saver.enqueue("ws_1", { instanceId: "codex", model: "model-1" }, (_result, isLatest) =>
      settled.push({ model: "model-1", isLatest }),
    );
    saver.enqueue(
      "ws_1",
      {
        instanceId: "codex",
        model: "model-2",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      (_result, isLatest) => settled.push({ model: "model-2", isLatest }),
    );
    saver.enqueue(
      "ws_1",
      {
        instanceId: "codex",
        model: "model-2",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "serviceTier", value: "fast" },
        ],
      },
      (_result, isLatest) => settled.push({ model: "model-2-final", isLatest }),
    );

    // Only the first save is dispatched immediately; the next two coalesce until it finishes.
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.selection).toEqual({ instanceId: "codex", model: "model-1" });

    dispatched[0]!.resolve({ ok: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]?.selection).toEqual({
      instanceId: "codex",
      model: "model-2",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "fast" },
      ],
    });
    expect(settled).toEqual([{ model: "model-1", isLatest: false }]);

    const flushPromise = saver.flush("ws_1");
    dispatched[1]!.resolve({ ok: true });
    await flushPromise;

    expect(settled).toEqual([
      { model: "model-1", isLatest: false },
      { model: "model-2-final", isLatest: true },
    ]);
    expect(saver.hasPendingOrInFlight("ws_1")).toBe(false);
  });

  it("reconciles remaining task check counts and cached mentions when items move across workstreams", async () => {
    const wsSource = makeWorkstream("ws_src", "Source Stream");
    const wsDest = makeWorkstream("ws_dest", "Dest Stream");
    const ctx = makeContext("org_acme", "acme");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/dockyard/context")) {
          return Response.json(ctx);
        }
        return Response.json({ workstreams: [] });
      }),
    );

    const mentionListener = vi.fn();
    const unsubMention = subscribeMentionCreated(mentionListener);
    await refreshDockyardContextNow();
    const unsubStore = subscribeMultiplayerLiveStore(() => {});
    try {
      const ws = MockWebSocket.instances.at(-1)!;
      ws.emitOpen();
      ws.emitEvent({
        type: "snapshot",
        workstreams: [
          { ...wsSource, checkCount: 1, failingCheckCount: 1, passingCheckCount: 0 },
          { ...wsDest, checkCount: 0, failingCheckCount: 0, passingCheckCount: 0 },
        ],
        peers: [],
        threadAccess: [],
        mentions: [
          {
            id: "m_1",
            orgId: "org_acme",
            recipientUserId: "usr_alice",
            actorUserId: "usr_bob",
            actorDisplayName: "Bob",
            actorAvatarUrl: null,
            targetKind: "workstream",
            threadId: null,
            environmentId: null,
            workstreamId: "ws_src",
            workstreamItemId: "item_task_moved",
            targetTitle: "Source Stream",
            snippet: "Ping @alice",
            matchedHandle: "@alice",
            readAt: null,
            createdAt: 1000,
          },
        ],
        unreadMentionCount: 1,
        pickupTasks: [
          {
            workstreamId: "ws_src",
            workstreamTitle: "Source Stream",
            workstreamTeamSlug: null,
            failingCheckCount: 1,
            totalCheckCount: 1,
            passingCheckCount: 0,
            item: {
              id: "item_task_stay",
              workstreamId: "ws_src",
              kind: "task",
              title: "Stays in source",
              body: "",
              status: "todo",
              author: { userId: "usr_alice", displayName: "Alice" },
            },
          },
        ],
        pendingTaskSuggestions: [],
      });

      // Moving the failing check out of ws_src updates check counts on remaining tasks in ws_src.
      ws.emitEvent({
        type: "workstream.item.deleted",
        workstreamId: "ws_src",
        itemId: "item_check_1",
        workstream: { ...wsSource, checkCount: 0, failingCheckCount: 0, passingCheckCount: 0 },
      });
      const stayingTask = getOrgPickupTasksSnapshot().find((t) => t.item.id === "item_task_stay");
      expect(stayingTask?.failingCheckCount).toBe(0);
      expect(stayingTask?.totalCheckCount).toBe(0);

      // Moving item_task_moved into ws_dest updates cached mention target without firing a new alert.
      ws.emitEvent({
        type: "workstream.item.upserted",
        workstreamId: "ws_dest",
        item: {
          id: "item_task_moved",
          workstreamId: "ws_dest",
          kind: "task",
          title: "Moved task",
          body: "",
          status: "todo",
          author: { userId: "usr_alice", displayName: "Alice" },
        },
        workstream: wsDest,
      });
      const updatedMention = getMentionsSnapshot().find((m) => m.id === "m_1");
      expect(updatedMention?.workstreamId).toBe("ws_dest");
      expect(updatedMention?.targetTitle).toBe("Dest Stream");
      expect(mentionListener).not.toHaveBeenCalled();
    } finally {
      unsubStore();
      unsubMention();
    }
  });

  it("honors authoritative membership on reconnect, shares highlight snapshots per workstream, and rewrites merged drafts", async () => {
    const context = makeContext("org_acme", "acme", "usr_alice");
    const wsA = makeWorkstream("ws_a", "Workstream A");
    const wsB = makeWorkstream("ws_b", "Workstream B");
    const wsC = makeWorkstream("ws_c", "Workstream C");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/dockyard/context")) return Response.json(context);
        if (url.includes("/api/dockyard/tasks")) {
          return Response.json({ tasks: [], pendingSuggestions: [] });
        }
        if (url.includes("/api/dockyard/mentions")) {
          return Response.json({ mentions: [], unreadCount: 0 });
        }
        if (url.includes("/api/dockyard/workstreams/ws_a")) {
          return Response.json({
            workstream: wsA,
            items: [],
            threads: [
              { threadId: "thr_1", environmentId: "env_1", title: "One", branch: null },
              { threadId: "thr_2", environmentId: "env_1", title: "Two", branch: null },
            ],
          });
        }
        return Response.json({ workstreams: [wsA, wsB, wsC] });
      }),
    );

    await refreshDockyardContextNow();
    const unsub = subscribeMultiplayerLiveStore(() => {});
    try {
      const ws = MockWebSocket.instances[0]!;
      ws.emitOpen();
      ws.emitEvent({
        type: "snapshot",
        workstreams: [wsA, wsB, wsC],
        peers: [],
        threadAccess: [
          {
            threadId: "thr_1",
            environmentId: "env_1",
            title: "One",
            accessMode: "private",
            myRole: "owner",
            ownerUserId: "usr_alice",
            ownerDisplayName: "Alice",
            collaboratorUserIds: [],
            collaboratorTeamIds: [],
            linkedWorkstreams: [{ id: "ws_a", title: "Workstream A" }],
          },
          {
            threadId: "thr_2",
            environmentId: "env_1",
            title: "Two",
            accessMode: "private",
            myRole: "owner",
            ownerUserId: "usr_alice",
            ownerDisplayName: "Alice",
            collaboratorUserIds: [],
            collaboratorTeamIds: [],
            linkedWorkstreams: [{ id: "ws_a", title: "Workstream A" }],
          },
        ],
        workstreamThreadIds: { ws_a: ["thr_1", "thr_2"] },
      });

      // Sibling threads share one immutable highlight snapshot per workstream.
      const snap1 = getThreadWorkstreamHighlightSnapshot("thr_1");
      const snap2 = getThreadWorkstreamHighlightSnapshot("thr_2");
      expect(snap1).not.toBeNull();
      expect(snap2).toBe(snap1);
      expect([...snap1!.threadIds].sort()).toEqual(["thr_1", "thr_2"]);

      // Reconnect snapshot drops thr_2 from authoritative membership even if stale access/detail stayed cached.
      await loadWorkstreamDetail("ws_a");
      ws.emitEvent({
        type: "snapshot",
        workstreams: [wsA, wsB, wsC],
        peers: [],
        threadAccess: [],
        workstreamThreadIds: { ws_a: ["thr_1"] },
      });

      const afterReconnect = getThreadWorkstreamHighlightSnapshot("thr_1");
      expect(afterReconnect).not.toBeNull();
      expect([...afterReconnect!.threadIds]).toEqual(["thr_1"]);
      expect(getThreadWorkstreamHighlightSnapshot("thr_2")).toBeNull();

      // Chained merges rewrite pending drafts so draft icons and highlight tints stay aligned.
      setPendingDraftWorkstream("thr_draft", { id: "ws_a", title: "Workstream A" });
      applyWorkstreamMerged("ws_a", "ws_b");
      expect(getPendingDraftWorkstream("thr_draft")).toEqual({
        id: "ws_b",
        title: "Workstream B",
      });
      applyWorkstreamMerged("ws_b", "ws_c");
      expect(getPendingDraftWorkstream("thr_draft")).toEqual({
        id: "ws_c",
        title: "Workstream C",
      });
      const draftHighlight = getThreadWorkstreamHighlightSnapshot("thr_draft");
      expect(draftHighlight?.workstreamId).toBe("ws_c");
      expect(draftHighlight?.threadIds.has("thr_draft")).toBe(true);
    } finally {
      unsub();
    }
  });

  it("notifies listeners when own machines are added or removed via live machine events", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/dockyard/context")) {
          return Response.json(makeContext("org_acme", "acme", "usr_alice"));
        }
        return Response.json({ workstreams: [] });
      }),
    );

    await refreshDockyardContextNow();
    const changes: Array<{
      readonly added: ReadonlyArray<string>;
      readonly removed: ReadonlyArray<string>;
    }> = [];
    const unsubStore = subscribeMultiplayerLiveStore(() => {});
    const unsubDir = onOwnOrgMachineDirectoryChanged((change) => {
      changes.push(change);
    });

    try {
      const ws = MockWebSocket.instances[0]!;
      ws.emitOpen();
      ws.emitEvent({
        type: "snapshot",
        workstreams: [],
        peers: [],
        threadAccess: [],
        machineStatuses: [
          {
            environmentId: "env_mac",
            machineId: "m_mac",
            ownerUserId: "usr_alice",
            label: "MacBook",
            online: true,
            updatedAt: 1,
          },
          {
            environmentId: "env_bob",
            machineId: "m_bob",
            ownerUserId: "usr_bob",
            label: "Bob's Mac",
            online: true,
            updatedAt: 1,
          },
        ],
      });
      expect(changes).toEqual([{ added: ["env_mac"], removed: [] }]);

      // Another machine on Alice's account signs in: emits added.
      ws.emitEvent({
        type: "machine.status",
        machine: {
          environmentId: "env_linux",
          machineId: "m_linux",
          ownerUserId: "usr_alice",
          label: "Linux Box",
          online: true,
          updatedAt: 2,
        },
      });
      expect(changes).toEqual([
        { added: ["env_mac"], removed: [] },
        { added: ["env_linux"], removed: [] },
      ]);

      // Status flip of an existing machine does not re-emit directory add/remove.
      ws.emitEvent({
        type: "machine.status",
        machine: {
          environmentId: "env_linux",
          machineId: "m_linux",
          ownerUserId: "usr_alice",
          label: "Linux Box",
          online: false,
          updatedAt: 3,
        },
      });
      expect(changes).toHaveLength(2);

      // Unlinking Alice's machine emits removed; Bob's removal is ignored.
      ws.emitEvent({
        type: "machine.removed",
        ownerUserId: "usr_bob",
        machineId: "m_bob",
        environmentId: "env_bob",
      });
      expect(changes).toHaveLength(2);

      ws.emitEvent({
        type: "machine.removed",
        ownerUserId: "usr_alice",
        machineId: "m_linux",
        environmentId: "env_linux",
      });
      expect(changes).toEqual([
        { added: ["env_mac"], removed: [] },
        { added: ["env_linux"], removed: [] },
        { added: [], removed: ["env_linux"] },
      ]);
    } finally {
      unsubDir();
      unsubStore();
    }
  });
});
