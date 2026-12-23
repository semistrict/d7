import { EventId, MessageId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import type { DockyardContext } from "~/lib/dockyardApi";
import { makeThreadProjectionFixture } from "~/test-fixtures";
import type { OrgPresencePeer, ThreadAccessSummary } from "./multiplayerApi";
import {
  applySharedThreadStreamAction,
  buildSharedThreadWsUrl,
  collectSharedThreadParticipants,
  initialSharedThreadStreamState,
  isSharedThreadPrivateBlocked,
  parseSharedThreadServerFrame,
  resolveEffectiveSharedThreadRole,
  SHARED_THREAD_CLOSE_NOT_FOUND,
  SHARED_THREAD_CLOSE_REVOKED,
  sharedThreadReconnectDelayMs,
  shouldConnectSharedThreadSocket,
  shouldReconnectSharedThreadClose,
} from "./SharedThreadView.logic";

const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const encodeProjection = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection));

const projection = makeThreadProjectionFixture();
const now = DateTime.makeUnsafe("2026-10-23T10:00:00.000Z");

function makeAssistantItem(id: string, text: string): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: projection.thread.id,
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
  };
}

function makeDockyardContext(): DockyardContext {
  return {
    forge: {
      kind: "github",
      displayName: "GitHub",
      host: "github.com",
      orgUrl: "https://github.com/acme",
      membersUrl: "https://github.com/orgs/acme/people",
      teamsUrl: "https://github.com/orgs/acme/teams",
    },
    user: {
      userId: "usr_bob",
      login: "bob",
      username: "bob",
      githubLogin: "bob",
      displayName: "Bob Rivera",
      avatarUrl: "https://example.com/bob.png",
      profileUrl: "https://github.com/bob",
      githubConnected: true,
      myTeamIds: [],
      myTeamSlugs: [],
    },
    activeOrg: {
      orgId: "org_acme",
      slug: "acme",
      login: "acme",
      name: "Acme",
      avatarUrl: null,
      htmlUrl: "https://github.com/acme",
      isPersonal: false,
      role: "member",
      roles: ["member"],
      permissions: [],
      isAdmin: false,
    },
    orgs: [],
    members: [
      {
        userId: "usr_alice",
        login: "alice",
        githubLogin: "alice",
        displayName: "Alice Chen",
        avatarUrl: "https://example.com/alice.png",
        profileUrl: "https://github.com/alice",
        role: "owner",
        roles: ["owner"],
        permissions: [],
        status: "active",
        teamIds: [],
        teamSlugs: [],
      },
      {
        userId: "usr_bob",
        login: "bob",
        githubLogin: "bob",
        displayName: "Bob Rivera",
        avatarUrl: "https://example.com/bob.png",
        profileUrl: "https://github.com/bob",
        role: "member",
        roles: ["member"],
        permissions: [],
        status: "active",
        teamIds: [],
        teamSlugs: [],
      },
    ],
    teams: [],
  };
}

describe("SharedThreadView.logic", () => {
  it("builds same-origin WebSocket URLs matching http/https protocol", () => {
    expect(
      buildSharedThreadWsUrl("thr/1", "env 2", { protocol: "https:", host: "acme.d7.example.com" }),
    ).toBe("wss://acme.d7.example.com/api/dockyard/threads/thr%2F1/live/ws?environmentId=env%202");
    expect(
      buildSharedThreadWsUrl("thr_1", "env_1", { protocol: "http:", host: "localhost:3773" }),
    ).toBe("ws://localhost:3773/api/dockyard/threads/thr_1/live/ws?environmentId=env_1");
  });

  it("parses and reduces meta, live thread stream items, and pong frames", () => {
    const metaFrame = parseSharedThreadServerFrame(
      JSON.stringify({
        type: "meta",
        live: true,
        threadId: projection.thread.id,
        environmentId: "env_alice",
        machineLabel: "Alice's MacBook",
        ownerUserId: "usr_alice",
        ownerDisplayName: "Alice Chen",
        role: "collaborate",
      }),
    );
    expect(metaFrame).not.toBeNull();

    const snapshotFrame = parseSharedThreadServerFrame(
      JSON.stringify({
        type: "thread",
        item: encodeStreamItem({
          kind: "snapshot",
          snapshotSequence: 3,
          projection,
        }),
      }),
    );
    expect(snapshotFrame?.type).toBe("thread");

    const eventFrame = parseSharedThreadServerFrame(
      JSON.stringify({
        type: "thread",
        item: encodeStreamItem({
          kind: "event",
          sequence: 4,
          event: {
            id: EventId.make("evt-4"),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: projection.thread.providerInstanceId,
            occurredAt: now,
            payload: makeAssistantItem("a-1", "Hello team"),
          },
        }),
      }),
    );
    expect(eventFrame?.type).toBe("thread");

    const pongFrame = parseSharedThreadServerFrame(JSON.stringify({ type: "pong" }));
    expect(pongFrame).toEqual({ type: "pong" });

    let state = applySharedThreadStreamAction(initialSharedThreadStreamState, {
      type: "connection",
      status: "connected",
    });
    state = applySharedThreadStreamAction(state, metaFrame!);
    state = applySharedThreadStreamAction(state, snapshotFrame!);
    state = applySharedThreadStreamAction(state, eventFrame!);
    const afterPong = applySharedThreadStreamAction(state, pongFrame!);

    expect(afterPong).toBe(state);
    expect(state.meta?.ownerDisplayName).toBe("Alice Chen");
    expect(state.meta?.machineLabel).toBe("Alice's MacBook");
    expect(state.meta?.live).toBe(true);
    expect(state.sequence).toBe(4);
    expect(state.projection?.visibleTurnItems.map((row) => row.item.id)).toEqual(["a-1"]);
  });

  it("decodes and applies cached-snapshot frames for offline threads", () => {
    const cachedFrame = parseSharedThreadServerFrame(
      JSON.stringify({
        type: "cached-snapshot",
        snapshot: {
          snapshotSequence: 7,
          projection: encodeProjection(projection),
        },
      }),
    );
    expect(cachedFrame?.type).toBe("cached-snapshot");

    const state = applySharedThreadStreamAction(initialSharedThreadStreamState, cachedFrame!);
    expect(state.sequence).toBe(7);
    expect(state.projection?.thread.id).toBe(projection.thread.id);
    expect(state.historyCursor).toBeNull();
  });

  it("handles revoked frames, terminal close codes, and reconnect backoff", () => {
    const revokedFrame = parseSharedThreadServerFrame(
      JSON.stringify({ type: "revoked", reason: "Owner made thread private" }),
    );
    expect(revokedFrame).toEqual({
      type: "revoked",
      reason: "Owner made thread private",
    });

    const revokedState = applySharedThreadStreamAction(
      initialSharedThreadStreamState,
      revokedFrame!,
    );
    expect(revokedState.connectionStatus).toBe("closed");
    expect(revokedState.terminalError).toEqual({
      kind: "revoked",
      reason: "Owner made thread private",
    });

    const closeRevoked = applySharedThreadStreamAction(initialSharedThreadStreamState, {
      type: "close",
      code: SHARED_THREAD_CLOSE_REVOKED,
      reason: "Forbidden",
    });
    expect(closeRevoked.terminalError).toEqual({ kind: "revoked", reason: "Forbidden" });
    expect(shouldReconnectSharedThreadClose(SHARED_THREAD_CLOSE_REVOKED)).toBe(false);

    const closeNotFound = applySharedThreadStreamAction(initialSharedThreadStreamState, {
      type: "close",
      code: SHARED_THREAD_CLOSE_NOT_FOUND,
      reason: "",
    });
    expect(closeNotFound.terminalError).toEqual({ kind: "not-found", reason: null });
    expect(shouldReconnectSharedThreadClose(SHARED_THREAD_CLOSE_NOT_FOUND)).toBe(false);

    const transientClose = applySharedThreadStreamAction(initialSharedThreadStreamState, {
      type: "close",
      code: 1006,
    });
    expect(transientClose.connectionStatus).toBe("reconnecting");
    expect(transientClose.terminalError).toBeNull();
    expect(shouldReconnectSharedThreadClose(1006)).toBe(true);

    expect(sharedThreadReconnectDelayMs(0)).toBe(1_000);
    expect(sharedThreadReconnectDelayMs(1)).toBe(2_000);
    expect(sharedThreadReconnectDelayMs(2)).toBe(4_000);
    expect(sharedThreadReconnectDelayMs(3)).toBe(8_000);
    expect(sharedThreadReconnectDelayMs(4)).toBe(15_000);
    expect(sharedThreadReconnectDelayMs(10)).toBe(15_000);
  });

  it("ignores malformed or unknown frames", () => {
    expect(parseSharedThreadServerFrame("not-json")).toBeNull();
    expect(parseSharedThreadServerFrame(JSON.stringify({ type: "unknown" }))).toBeNull();
    expect(parseSharedThreadServerFrame(JSON.stringify({ type: "meta", live: "yes" }))).toBeNull();
    expect(
      parseSharedThreadServerFrame(JSON.stringify({ type: "thread", item: { kind: "bogus" } })),
    ).toBeNull();
    expect(
      parseSharedThreadServerFrame(
        JSON.stringify({
          type: "cached-snapshot",
          snapshot: { snapshotSequence: -1, projection: {} },
        }),
      ),
    ).toBeNull();
  });

  it("resolves live role transitions from multiplayer access updates (view -> collaborate -> none)", () => {
    const meta = {
      live: true,
      threadId: "thr_1",
      environmentId: "env_1",
      machineLabel: "Alice's MacBook",
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice Chen",
      role: "view" as const,
    };

    expect(resolveEffectiveSharedThreadRole(undefined, null)).toBeNull();
    expect(resolveEffectiveSharedThreadRole(undefined, meta)).toBe("view");
    expect(resolveEffectiveSharedThreadRole(null, meta)).toBe("view");

    const baseAccess: ThreadAccessSummary = {
      threadId: "thr_1",
      environmentId: "env_1",
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice Chen",
      accessMode: "org_view",
      collaboratorUserIds: [],
      collaboratorTeamIds: [],
      myRole: "view",
    };

    expect(resolveEffectiveSharedThreadRole(baseAccess, meta)).toBe("view");
    expect(
      resolveEffectiveSharedThreadRole(
        { ...baseAccess, accessMode: "org_collaborate", myRole: "collaborate" },
        meta,
      ),
    ).toBe("collaborate");
    expect(
      resolveEffectiveSharedThreadRole(
        { ...baseAccess, accessMode: "private", myRole: "none" },
        meta,
      ),
    ).toBe("none");
  });

  it("collects and sorts participants from owner, viewer, message contributors, and live peers", () => {
    const peer: OrgPresencePeer = {
      userId: "usr_carol",
      displayName: "Carol Patel",
      avatarUrl: null,
      workstreamId: null,
      environmentId: "env_alice",
      threadId: "thr_1",
      typingThreadId: "thr_1",
      updatedAt: 1_700_000_000_000,
    };

    const participants = collectSharedThreadParticipants({
      context: makeDockyardContext(),
      threadId: "thr_1",
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice Chen",
      messages: [
        {
          role: "user",
          context: {
            version: 1,
            records: [],
            author: {
              userId: "usr_dave",
              displayName: "Dave Kim",
              avatarUrl: null,
              text: "Ship it",
            },
          },
        },
      ],
      peers: [peer],
    });

    expect(participants.map((p) => p.userId)).toEqual([
      "usr_bob",
      "usr_carol",
      "usr_alice",
      "usr_dave",
    ]);
    expect(participants.find((p) => p.userId === "usr_alice")?.avatarUrl).toBe(
      "https://example.com/alice.png",
    );
    expect(participants.find((p) => p.userId === "usr_alice")?.isOwner).toBe(true);
    expect(participants.find((p) => p.userId === "usr_carol")?.isTyping).toBe(true);
    expect(participants.find((p) => p.userId === "usr_dave")?.hasContributed).toBe(true);
  });

  it("stops reconnecting on private thread access=null and unlocks live when access is granted", () => {
    // Initially unresolved -> connects
    expect(shouldConnectSharedThreadSocket({ access: undefined, meta: null, hasLeft: false })).toBe(
      true,
    );
    expect(
      isSharedThreadPrivateBlocked({
        access: undefined,
        meta: null,
        terminalError: null,
        hasLeft: false,
      }),
    ).toBe(false);

    // Explicit 404/no-access before meta -> stop reconnecting and render Private thread state
    expect(shouldConnectSharedThreadSocket({ access: null, meta: null, hasLeft: false })).toBe(
      false,
    );
    expect(
      isSharedThreadPrivateBlocked({
        access: null,
        meta: null,
        terminalError: null,
        hasLeft: false,
      }),
    ).toBe(true);

    // Live unlock via threadAccess.updated -> resumes connection and exits private blocked state
    const grantedAccess: ThreadAccessSummary = {
      threadId: "thr_1",
      environmentId: "env_1",
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice Chen",
      accessMode: "private",
      collaboratorUserIds: ["usr_bob"],
      collaboratorTeamIds: [],
      myRole: "collaborate",
    };
    expect(
      shouldConnectSharedThreadSocket({ access: grantedAccess, meta: null, hasLeft: false }),
    ).toBe(true);
    expect(
      isSharedThreadPrivateBlocked({
        access: grantedAccess,
        meta: null,
        terminalError: null,
        hasLeft: false,
      }),
    ).toBe(false);

    // Leaving the thread stops socket and is not treated as private-blocked
    expect(
      shouldConnectSharedThreadSocket({ access: grantedAccess, meta: null, hasLeft: true }),
    ).toBe(false);
    expect(
      isSharedThreadPrivateBlocked({
        access: null,
        meta: null,
        terminalError: null,
        hasLeft: true,
      }),
    ).toBe(false);

    // Reset action returns initial state
    const revoked = applySharedThreadStreamAction(initialSharedThreadStreamState, {
      type: "revoked",
      reason: "Revoked",
    });
    expect(applySharedThreadStreamAction(revoked, { type: "reset" })).toBe(
      initialSharedThreadStreamState,
    );
  });

  it("transitions live -> offline on meta { live: false } while preserving projection and connectionStatus", () => {
    const liveMeta = parseSharedThreadServerFrame(
      JSON.stringify({
        type: "meta",
        live: true,
        threadId: projection.thread.id,
        environmentId: "env_alice",
        machineLabel: "Alice's MacBook",
        ownerUserId: "usr_alice",
        ownerDisplayName: "Alice Chen",
        role: "collaborate",
      }),
    );
    const snapshotFrame = parseSharedThreadServerFrame(
      JSON.stringify({
        type: "thread",
        item: encodeStreamItem({
          kind: "snapshot",
          snapshotSequence: 5,
          projection,
        }),
      }),
    );
    const offlineMeta = parseSharedThreadServerFrame(
      JSON.stringify({
        type: "meta",
        live: false,
        threadId: projection.thread.id,
        environmentId: "env_alice",
        machineLabel: "Alice's MacBook",
        ownerUserId: "usr_alice",
        ownerDisplayName: "Alice Chen",
        role: "collaborate",
      }),
    );

    let state = applySharedThreadStreamAction(initialSharedThreadStreamState, {
      type: "connection",
      status: "connected",
    });
    state = applySharedThreadStreamAction(state, liveMeta!);
    state = applySharedThreadStreamAction(state, snapshotFrame!);
    expect(state.meta?.live).toBe(true);
    expect(state.connectionStatus).toBe("connected");
    const savedProjection = state.projection;
    expect(savedProjection).not.toBeNull();

    // Host disconnects while viewer socket remains open: meta { live: false } arrives.
    state = applySharedThreadStreamAction(state, offlineMeta!);
    expect(state.meta?.live).toBe(false);
    expect(state.connectionStatus).toBe("connected");
    expect(state.projection).toBe(savedProjection);
    expect(state.sequence).toBe(5);

    // Host reconnects: server closes with 4001 -> client reconnects -> meta { live: true }.
    expect(shouldReconnectSharedThreadClose(4001)).toBe(true);
    state = applySharedThreadStreamAction(state, {
      type: "close",
      code: 4001,
      reason: "Reconnect",
    });
    expect(state.connectionStatus).toBe("reconnecting");
    expect(state.meta?.live).toBe(false);
    expect(state.projection).toBe(savedProjection);

    state = applySharedThreadStreamAction(state, { type: "connection", status: "connected" });
    state = applySharedThreadStreamAction(state, liveMeta!);
    expect(state.connectionStatus).toBe("connected");
    expect(state.meta?.live).toBe(true);
    expect(state.projection).toBe(savedProjection);
  });
});
