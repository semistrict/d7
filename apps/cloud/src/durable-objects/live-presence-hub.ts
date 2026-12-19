import type {
  OrgPresencePeer,
  WorkstreamLiveServerEvent,
  WorkstreamSummary,
  WorkstreamTrackSummary,
} from "../lib/workstream-types.ts";

export const LIVE_WS_MAX_FRAME_BYTES = 1024;
export const LIVE_PRESENCE_THROTTLE_MS = 250;

const textEncoder = new TextEncoder();

export interface LiveSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
}

export interface LiveClientIdentity {
  readonly orgId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly canWrite: boolean;
}

export interface LiveClient {
  readonly ws: LiveSocketLike;
  readonly orgId: string;
  readonly userId: string;
  readonly sessionId: string;
  displayName: string;
  avatarUrl: string | null;
  readonly canWrite: boolean;
  workstreamId: string | null;
  threadId: string | null;
  typingThreadId: string | null;
  updatedAt: number;
}

export interface LivePresenceSnapshotInput {
  readonly workstreams: ReadonlyArray<WorkstreamSummary>;
  readonly tracks: ReadonlyArray<WorkstreamTrackSummary>;
}

export interface LivePresenceHubOptions {
  readonly presenceThrottleMs?: number;
  readonly now?: () => number;
}

interface ClientThrottleState {
  lastBroadcastAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

function normalizePresenceId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 128);
}

/**
 * Owns `/api/dockyard/live/ws` presence sockets, per-client presence coalescing,
 * and live event fan-out for a WorkspaceHubDO.
 */
export class LivePresenceHub {
  readonly liveClients = new Set<LiveClient>();
  private readonly throttleState = new Map<LiveClient, ClientThrottleState>();
  private readonly presenceThrottleMs: number;
  private readonly now: () => number;

  constructor(options?: LivePresenceHubOptions) {
    this.presenceThrottleMs = options?.presenceThrottleMs ?? LIVE_PRESENCE_THROTTLE_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  get size(): number {
    return this.liveClients.size;
  }

  private removeClient(client: LiveClient): boolean {
    const state = this.throttleState.get(client);
    if (state?.timer !== null && state?.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.throttleState.delete(client);
    return this.liveClients.delete(client);
  }

  private schedulePresenceBroadcast(client: LiveClient): void {
    if (!this.liveClients.has(client)) return;
    if (this.presenceThrottleMs <= 0) {
      this.broadcastPeers();
      return;
    }
    let state = this.throttleState.get(client);
    if (!state) {
      state = { lastBroadcastAt: null, timer: null };
      this.throttleState.set(client, state);
    }
    const now = this.now();
    if (state.lastBroadcastAt === null || now - state.lastBroadcastAt >= this.presenceThrottleMs) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.lastBroadcastAt = now;
      this.broadcastPeers();
      return;
    }
    if (state.timer !== null) return;
    const delayMs = Math.max(0, this.presenceThrottleMs - (now - state.lastBroadcastAt));
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!this.liveClients.has(client)) return;
      state.lastBroadcastAt = this.now();
      this.broadcastPeers();
    }, delayMs);
  }

  buildPeers(): Array<OrgPresencePeer> {
    const byUserId = new Map<string, LiveClient>();
    for (const live of this.liveClients) {
      if (live.ws.readyState !== 1) continue;
      const existing = byUserId.get(live.userId);
      if (!existing || live.updatedAt >= existing.updatedAt) {
        byUserId.set(live.userId, live);
      }
    }
    return Array.from(byUserId.values())
      .map((live) => ({
        userId: live.userId,
        displayName: live.displayName,
        avatarUrl: live.avatarUrl,
        workstreamId: live.workstreamId,
        threadId: live.threadId,
        typingThreadId: live.typingThreadId,
        updatedAt: live.updatedAt,
      }))
      .sort(
        (a, b) =>
          a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }) ||
          a.userId.localeCompare(b.userId),
      );
  }

  broadcastEvent(event: WorkstreamLiveServerEvent, exclude?: LiveClient): void {
    if (this.liveClients.size === 0) return;
    const payload = JSON.stringify(event);
    for (const live of Array.from(this.liveClients)) {
      if (live === exclude) continue;
      if (live.ws.readyState !== 1) {
        this.removeClient(live);
        continue;
      }
      try {
        live.ws.send(payload);
      } catch {
        this.removeClient(live);
      }
    }
  }

  broadcastPeers(exclude?: LiveClient): void {
    if (this.liveClients.size === 0) return;
    this.broadcastEvent({ type: "peers.updated", peers: this.buildPeers() }, exclude);
  }

  accept(
    ws: LiveSocketLike,
    identity: LiveClientIdentity,
    snapshot: LivePresenceSnapshotInput,
  ): LiveClient {
    const liveClient: LiveClient = {
      ws,
      orgId: identity.orgId,
      userId: identity.userId,
      sessionId: identity.sessionId,
      displayName: identity.displayName,
      avatarUrl: identity.avatarUrl,
      canWrite: identity.canWrite,
      workstreamId: null,
      threadId: null,
      typingThreadId: null,
      updatedAt: this.now(),
    };
    this.liveClients.add(liveClient);
    this.throttleState.set(liveClient, { lastBroadcastAt: null, timer: null });

    const peers = this.buildPeers();
    const snapshotEvent: WorkstreamLiveServerEvent = {
      type: "snapshot",
      me: {
        userId: liveClient.userId,
        displayName: liveClient.displayName,
        avatarUrl: liveClient.avatarUrl,
      },
      workstreams: snapshot.workstreams,
      tracks: snapshot.tracks,
      peers,
    };
    try {
      ws.send(JSON.stringify(snapshotEvent));
    } catch {
      this.removeClient(liveClient);
      return liveClient;
    }

    this.broadcastEvent({ type: "peers.updated", peers }, liveClient);

    const handleDisconnect = () => {
      if (this.removeClient(liveClient)) {
        this.broadcastPeers();
      }
    };

    ws.addEventListener("message", (event) => {
      const raw = event.data;
      if (typeof raw !== "string") return;
      if (raw === "ping") {
        try {
          if (ws.readyState === 1) ws.send("pong");
        } catch {
          handleDisconnect();
        }
        return;
      }
      if (textEncoder.encode(raw).byteLength > LIVE_WS_MAX_FRAME_BYTES) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const msg = parsed as Record<string, unknown>;
      if (msg.type !== "presence") return;

      const nextWorkstreamId =
        msg.workstreamId !== undefined
          ? normalizePresenceId(msg.workstreamId)
          : liveClient.workstreamId;
      const nextThreadId =
        msg.threadId !== undefined ? normalizePresenceId(msg.threadId) : liveClient.threadId;
      const nextTypingThreadId = liveClient.canWrite
        ? msg.typingThreadId !== undefined
          ? normalizePresenceId(msg.typingThreadId)
          : liveClient.typingThreadId
        : null;

      if (
        nextWorkstreamId === liveClient.workstreamId &&
        nextThreadId === liveClient.threadId &&
        nextTypingThreadId === liveClient.typingThreadId
      ) {
        return;
      }

      liveClient.workstreamId = nextWorkstreamId;
      liveClient.threadId = nextThreadId;
      liveClient.typingThreadId = nextTypingThreadId;
      liveClient.updatedAt = this.now();
      this.schedulePresenceBroadcast(liveClient);
    });

    ws.addEventListener("close", handleDisconnect);
    ws.addEventListener("error", handleDisconnect);

    return liveClient;
  }

  closeSessions(target: { readonly userId: string; readonly sessionId?: string }): number {
    let closed = 0;
    for (const live of Array.from(this.liveClients)) {
      if (live.userId !== target.userId) continue;
      if (target.sessionId && live.sessionId !== target.sessionId) continue;
      this.removeClient(live);
      try {
        live.ws.close(4001, "Session revoked");
      } catch {
        // ignore
      }
      closed++;
    }
    if (closed > 0) {
      this.broadcastPeers();
    }
    return closed;
  }

  updateProfile(
    userId: string,
    patch: { readonly displayName?: string; readonly avatarUrl?: string | null },
  ): boolean {
    const trimmedName =
      patch.displayName !== undefined && patch.displayName.trim()
        ? patch.displayName.trim().slice(0, 128)
        : undefined;
    let changed = false;
    for (const live of this.liveClients) {
      if (live.userId !== userId) continue;
      if (trimmedName !== undefined && live.displayName !== trimmedName) {
        live.displayName = trimmedName;
        changed = true;
      }
      if (patch.avatarUrl !== undefined && live.avatarUrl !== patch.avatarUrl) {
        live.avatarUrl = patch.avatarUrl;
        changed = true;
      }
    }
    if (changed) {
      this.broadcastPeers();
    }
    return changed;
  }
}
