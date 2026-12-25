import {
  applyThreadStreamItem,
  initialThreadStreamState,
  type ThreadStreamState,
} from "@t3tools/client-runtime/state/thread-stream";
import {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { SIDE_PANEL_PAGE_ROUTE_PREFIX, SharedSidePanelPages } from "@t3tools/contracts/sidePanel";
import { WaitingPrompts } from "@t3tools/contracts/waitingPrompts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DockyardContext } from "~/lib/dockyardApi";
import { formatDockyardMemberLabel } from "../DockyardMemberAvatar";
import type { OrgPresencePeer, ThreadAccessRole, ThreadAccessSummary } from "./multiplayerApi";

export const SHARED_THREAD_CLOSE_REVOKED = 4003;
export const SHARED_THREAD_CLOSE_NOT_FOUND = 4004;
export const SHARED_THREAD_HEARTBEAT_INTERVAL_MS = 25_000;
const SHARED_THREAD_INITIAL_RECONNECT_DELAY_MS = 1_000;
const SHARED_THREAD_MAX_RECONNECT_DELAY_MS = 15_000;

export type SharedThreadMetaRole = "owner" | "collaborate" | "view";

export interface SharedThreadMeta {
  readonly live: boolean;
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly machineLabel: string | null;
  readonly ownerUserId: string;
  readonly ownerDisplayName: string;
  readonly role: SharedThreadMetaRole;
}

/** A thread as its owner's machine last synced it to Dockyard 7. */
export interface SyncedThreadSnapshot {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
}

export type SharedThreadServerFrame =
  | ({ readonly type: "meta" } & SharedThreadMeta)
  | { readonly type: "thread"; readonly item: OrchestrationV2ThreadStreamItem }
  | {
      readonly type: "cached-snapshot";
      readonly snapshot: SyncedThreadSnapshot;
    }
  | SharedSidePanelPages
  | WaitingPrompts
  | { readonly type: "revoked"; readonly reason: string }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "pong" };

export type SharedThreadConnectionStatus = "connecting" | "connected" | "reconnecting" | "closed";

export type SharedThreadTerminalError =
  | { readonly kind: "revoked"; readonly reason: string | null }
  | { readonly kind: "not-found"; readonly reason: string | null };

export interface SharedThreadStreamState extends ThreadStreamState {
  readonly meta: SharedThreadMeta | null;
  readonly connectionStatus: SharedThreadConnectionStatus;
  readonly terminalError: SharedThreadTerminalError | null;
  readonly lastError: string | null;
  /** Where to look at the thread's local pages that are running on its owner's machine. */
  readonly sidePanelPages: SharedSidePanelPages["pages"];
  /** The viewer's own prompts that the thread's machine has not taken yet. */
  readonly waitingPrompts: WaitingPrompts["prompts"];
}

export type SharedThreadStreamAction =
  | SharedThreadServerFrame
  | { readonly type: "connection"; readonly status: SharedThreadConnectionStatus }
  | { readonly type: "close"; readonly code: number; readonly reason?: string | undefined }
  | { readonly type: "reset" };

export const initialSharedThreadStreamState: SharedThreadStreamState = {
  ...initialThreadStreamState,
  meta: null,
  connectionStatus: "connecting",
  terminalError: null,
  lastError: null,
  sidePanelPages: [],
  waitingPrompts: [],
};

const decodeThreadStreamItem = Schema.decodeUnknownOption(
  Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
);
const decodeSidePanelPages = Schema.decodeUnknownOption(SharedSidePanelPages);
const decodeWaitingPrompts = Schema.decodeUnknownOption(WaitingPrompts);
const decodeThreadProjection = Schema.decodeUnknownOption(
  Schema.toCodecJson(OrchestrationV2ThreadProjection),
);

const isSidePanelPageUrl = (input: string) => {
  const url = URL.parse(input);
  return (
    url !== null &&
    /^https?:$/.test(url.protocol) &&
    url.pathname.startsWith(`${SIDE_PANEL_PAGE_ROUTE_PREFIX}/`)
  );
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSharedThreadMetaRole(value: unknown): value is SharedThreadMetaRole {
  return value === "owner" || value === "collaborate" || value === "view";
}

export function parseSyncedThreadSnapshot(value: unknown): SyncedThreadSnapshot | null {
  if (!isRecord(value)) return null;
  const { snapshotSequence, projection } = value;
  if (
    typeof snapshotSequence !== "number" ||
    !Number.isInteger(snapshotSequence) ||
    snapshotSequence < 0
  ) {
    return null;
  }
  const decoded = decodeThreadProjection(projection);
  return Option.isNone(decoded) ? null : { snapshotSequence, projection: decoded.value };
}

export function buildSharedThreadWsUrl(
  threadId: string,
  environmentId: string,
  location: { readonly protocol: string; readonly host: string } = window.location,
): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/api/dockyard/threads/${encodeURIComponent(threadId)}/live/ws?environmentId=${encodeURIComponent(environmentId)}`;
}

export function shouldReconnectSharedThreadClose(code: number): boolean {
  return code !== SHARED_THREAD_CLOSE_REVOKED && code !== SHARED_THREAD_CLOSE_NOT_FOUND;
}

export function sharedThreadReconnectDelayMs(attempt: number): number {
  const exponent = Math.max(0, attempt);
  return Math.min(
    SHARED_THREAD_MAX_RECONNECT_DELAY_MS,
    SHARED_THREAD_INITIAL_RECONNECT_DELAY_MS * 2 ** exponent,
  );
}

/** Returns null for malformed or unknown frames so a bad frame is ignored, not fatal. */
export function parseSharedThreadServerFrame(raw: string): SharedThreadServerFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    return null;
  }

  switch (parsed.type) {
    case "meta": {
      if (
        typeof parsed.live !== "boolean" ||
        typeof parsed.threadId !== "string" ||
        (parsed.environmentId !== null && typeof parsed.environmentId !== "string") ||
        (parsed.machineLabel !== null && typeof parsed.machineLabel !== "string") ||
        typeof parsed.ownerUserId !== "string" ||
        typeof parsed.ownerDisplayName !== "string" ||
        !isSharedThreadMetaRole(parsed.role)
      ) {
        return null;
      }
      return {
        type: "meta",
        live: parsed.live,
        threadId: parsed.threadId,
        environmentId: parsed.environmentId,
        machineLabel: parsed.machineLabel,
        ownerUserId: parsed.ownerUserId,
        ownerDisplayName: parsed.ownerDisplayName,
        role: parsed.role,
      };
    }
    case "thread": {
      const decoded = decodeThreadStreamItem(parsed.item);
      if (Option.isNone(decoded)) return null;
      return {
        type: "thread",
        item: decoded.value,
      };
    }
    case "cached-snapshot": {
      const snapshot = parseSyncedThreadSnapshot(parsed.snapshot);
      return snapshot === null ? null : { type: "cached-snapshot", snapshot };
    }
    case "side-panels": {
      const decoded = decodeSidePanelPages(parsed);
      if (Option.isNone(decoded)) return null;
      return {
        type: "side-panels",
        pages: decoded.value.pages.filter(({ url }) => isSidePanelPageUrl(url)),
      };
    }
    case "waiting-prompts":
      return Option.getOrNull(decodeWaitingPrompts(parsed));
    case "revoked": {
      return {
        type: "revoked",
        reason: typeof parsed.reason === "string" ? parsed.reason : "",
      };
    }
    case "error": {
      if (typeof parsed.message !== "string") return null;
      return {
        type: "error",
        message: parsed.message,
      };
    }
    case "pong": {
      return { type: "pong" };
    }
    default:
      return null;
  }
}

export function applySharedThreadStreamAction(
  state: SharedThreadStreamState,
  action: SharedThreadStreamAction,
): SharedThreadStreamState {
  switch (action.type) {
    case "reset": {
      return initialSharedThreadStreamState;
    }
    case "connection": {
      if (state.terminalError !== null && action.status !== "closed") {
        return state;
      }
      return {
        ...state,
        connectionStatus: action.status,
        ...(action.status === "connected" ? { lastError: null } : {}),
      };
    }
    case "close": {
      const trimmedReason = action.reason?.trim() || null;
      if (action.code === SHARED_THREAD_CLOSE_REVOKED) {
        return {
          ...state,
          connectionStatus: "closed",
          terminalError: { kind: "revoked", reason: trimmedReason },
        };
      }
      if (action.code === SHARED_THREAD_CLOSE_NOT_FOUND) {
        return {
          ...state,
          connectionStatus: "closed",
          terminalError: { kind: "not-found", reason: trimmedReason },
        };
      }
      if (state.terminalError !== null) {
        return {
          ...state,
          connectionStatus: "closed",
        };
      }
      return {
        ...state,
        connectionStatus: "reconnecting",
      };
    }
    case "meta": {
      return {
        ...state,
        meta: {
          live: action.live,
          threadId: action.threadId,
          environmentId: action.environmentId,
          machineLabel: action.machineLabel,
          ownerUserId: action.ownerUserId,
          ownerDisplayName: action.ownerDisplayName,
          role: action.role,
        },
        lastError: null,
        // The machine says again once it is back.
        ...(action.live ? {} : { sidePanelPages: [] }),
      };
    }
    case "thread": {
      const next = applyThreadStreamItem(state, action.item);
      if (next === state) {
        return state.lastError === null ? state : { ...state, lastError: null };
      }
      return {
        ...state,
        ...next,
        lastError: null,
      };
    }
    case "cached-snapshot": {
      const next = applyThreadStreamItem(state, {
        kind: "snapshot",
        snapshotSequence: action.snapshot.snapshotSequence,
        projection: action.snapshot.projection,
        historyCursor: null,
        hasMoreHistory: false,
        latestLocalTurnOrdinal: null,
      });
      if (next === state) {
        return state.lastError === null ? state : { ...state, lastError: null };
      }
      return {
        ...state,
        ...next,
        lastError: null,
      };
    }
    case "side-panels": {
      return { ...state, sidePanelPages: action.pages };
    }
    case "waiting-prompts": {
      return { ...state, waitingPrompts: action.prompts };
    }
    case "revoked": {
      return {
        ...state,
        connectionStatus: "closed",
        terminalError: {
          kind: "revoked",
          reason: action.reason.trim() || null,
        },
      };
    }
    case "error": {
      return {
        ...state,
        lastError: action.message,
      };
    }
    case "pong": {
      return state;
    }
  }
}

export function resolveEffectiveSharedThreadRole(
  access: ThreadAccessSummary | null | undefined,
  meta: SharedThreadMeta | null,
): ThreadAccessRole | null {
  return access ? access.myRole : (meta?.role ?? null);
}

export function isSharedThreadPrivateBlocked(input: {
  readonly access: ThreadAccessSummary | null | undefined;
  readonly meta: SharedThreadMeta | null;
  readonly terminalError: SharedThreadTerminalError | null;
  readonly hasLeft: boolean;
}): boolean {
  if (input.hasLeft || input.terminalError?.kind === "not-found") return false;
  const accessDenied = input.access === null || input.access?.myRole === "none";
  return accessDenied && input.meta === null;
}

export function shouldConnectSharedThreadSocket(input: {
  readonly access: ThreadAccessSummary | null | undefined;
  readonly meta: SharedThreadMeta | null;
  readonly hasLeft: boolean;
}): boolean {
  if (input.hasLeft) return false;
  if (input.access === null && input.meta === null) return false;
  if (input.access?.myRole === "none") return false;
  return true;
}

export interface SharedThreadParticipant {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly isOwner: boolean;
  readonly isCollaborator: boolean;
  readonly isSelf: boolean;
  readonly isGuest: boolean;
  readonly isLive: boolean;
  readonly isTyping: boolean;
  readonly hasContributed: boolean;
}

export function collectSharedThreadParticipants(input: {
  readonly context: DockyardContext | null;
  readonly threadId: string;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["messages"][number], "role" | "context">
  >;
  readonly peers: ReadonlyArray<OrgPresencePeer>;
  readonly collaboratorUserIds?: ReadonlyArray<string>;
}): ReadonlyArray<SharedThreadParticipant> {
  const {
    context,
    threadId,
    ownerUserId,
    ownerDisplayName,
    messages,
    peers,
    collaboratorUserIds = [],
  } = input;
  const membersById = new Map(
    (context?.members ?? []).map((member) => [member.userId, member] as const),
  );
  const participantsById = new Map<string, SharedThreadParticipant>();

  const upsert = (
    userId: string,
    patch: {
      readonly displayName: string;
      readonly avatarUrl?: string | null | undefined;
      readonly isOwner?: boolean;
      readonly isCollaborator?: boolean;
      readonly isGuest?: boolean;
      readonly isLive?: boolean;
      readonly isTyping?: boolean;
      readonly hasContributed?: boolean;
    },
  ) => {
    const existing = participantsById.get(userId);
    const member = membersById.get(userId);
    const isSelf = context !== null && userId === context.user.userId;
    const resolvedAvatar =
      patch.avatarUrl ??
      existing?.avatarUrl ??
      member?.avatarUrl ??
      (isSelf && context ? context.user.avatarUrl : null);
    const resolvedName =
      patch.displayName.trim() ||
      existing?.displayName ||
      (member ? formatDockyardMemberLabel(member) : userId);
    participantsById.set(userId, {
      userId,
      displayName: resolvedName,
      avatarUrl: resolvedAvatar,
      isOwner: Boolean(existing?.isOwner || patch.isOwner),
      isCollaborator: Boolean(existing?.isCollaborator || patch.isCollaborator),
      isSelf,
      isGuest: Boolean(existing?.isGuest || patch.isGuest),
      isLive: Boolean(existing?.isLive || patch.isLive),
      isTyping: Boolean(existing?.isTyping || patch.isTyping),
      hasContributed: Boolean(existing?.hasContributed || patch.hasContributed),
    });
  };

  if (ownerUserId) {
    upsert(ownerUserId, {
      displayName: ownerDisplayName ?? ownerUserId,
      isOwner: true,
    });
  }

  if (context) {
    upsert(context.user.userId, {
      displayName: formatDockyardMemberLabel(context.user),
      avatarUrl: context.user.avatarUrl,
      isLive: true,
    });
  }

  for (const collaboratorUserId of collaboratorUserIds) {
    const member = membersById.get(collaboratorUserId);
    upsert(collaboratorUserId, {
      displayName: member ? formatDockyardMemberLabel(member) : collaboratorUserId,
      avatarUrl: member?.avatarUrl ?? null,
      isCollaborator: true,
    });
  }

  for (const message of messages) {
    if (message.role !== "user") continue;
    const author = message.context?.author;
    if (author) {
      upsert(author.userId, {
        displayName: author.displayName,
        avatarUrl: author.avatarUrl ?? null,
        hasContributed: true,
      });
      continue;
    }
    const guest = message.context?.guest;
    if (guest) {
      upsert(`guest:${guest.name}`, {
        displayName: guest.name,
        isGuest: true,
        hasContributed: true,
      });
    }
  }

  for (const peer of peers) {
    upsert(peer.userId, {
      displayName: peer.displayName,
      avatarUrl: peer.avatarUrl,
      isLive: true,
      isTyping: peer.typingThreadId === threadId,
    });
  }

  return Array.from(participantsById.values()).toSorted((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });
}
