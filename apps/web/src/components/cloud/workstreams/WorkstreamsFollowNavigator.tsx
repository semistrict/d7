import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { isDockyardCloud } from "~/cloud/publicConfig";
import type { OrgPresencePeer } from "~/lib/workstreamsApi";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { stopFollowingPeer, useFollowingPeer } from "./workstreamsLiveStore";

export interface FollowRouteTarget {
  readonly threadId: string | null;
  readonly workstreamId: string | null;
}

export interface FollowNavigationTracker {
  prevRouteKey: string | null;
  prevFollowingUserId: string | null;
  nextSeq: number;
  readonly inFlightAutoTargets: Map<string, number>;
}

export type FollowNavigationAction =
  | { readonly type: "none" }
  | { readonly type: "stop" }
  | { readonly type: "navigate"; readonly target: FollowRouteTarget };

export function createFollowNavigationTracker(): FollowNavigationTracker {
  return {
    prevRouteKey: null,
    prevFollowingUserId: null,
    nextSeq: 0,
    inFlightAutoTargets: new Map(),
  };
}

export function normalizeFollowRouteKey(input: {
  readonly threadId: string | null;
  readonly workstreamId: string | null;
  readonly pathname: string;
}): string {
  if (input.threadId) return `thread:${input.threadId}`;
  if (input.workstreamId) return `workstream:${input.workstreamId}`;
  return `other:${input.pathname}`;
}

export function resolvePeerFollowTarget(
  peer: OrgPresencePeer | null,
  environmentId: EnvironmentId | null,
): FollowRouteTarget | null {
  if (!peer) return null;
  if (peer.threadId && environmentId) {
    return { threadId: peer.threadId, workstreamId: null };
  }
  if (peer.workstreamId) {
    return { threadId: null, workstreamId: peer.workstreamId };
  }
  return null;
}

function followTargetKey(target: FollowRouteTarget | null): string | null {
  if (!target) return null;
  if (target.threadId) return `thread:${target.threadId}`;
  if (target.workstreamId) return `workstream:${target.workstreamId}`;
  return null;
}

function pruneInFlightUpTo(inFlight: Map<string, number>, seq: number): void {
  for (const [key, entrySeq] of inFlight) {
    if (entrySeq <= seq) {
      inFlight.delete(key);
    }
  }
}

export function stepFollowNavigation(
  tracker: FollowNavigationTracker,
  input: {
    readonly followingUserId: string | null;
    readonly currentRouteKey: string;
    readonly peerTarget: FollowRouteTarget | null;
  },
): FollowNavigationAction {
  const prevRouteKey = tracker.prevRouteKey;
  const prevFollowingUserId = tracker.prevFollowingUserId;
  tracker.prevRouteKey = input.currentRouteKey;
  tracker.prevFollowingUserId = input.followingUserId;

  if (!input.followingUserId) {
    tracker.inFlightAutoTargets.clear();
    return { type: "none" };
  }

  const peerTargetKey = followTargetKey(input.peerTarget);

  if (prevFollowingUserId !== input.followingUserId) {
    tracker.inFlightAutoTargets.clear();
  } else if (prevRouteKey !== null && prevRouteKey !== input.currentRouteKey) {
    const matchedSeq = tracker.inFlightAutoTargets.get(input.currentRouteKey);
    if (matchedSeq !== undefined) {
      pruneInFlightUpTo(tracker.inFlightAutoTargets, matchedSeq);
    } else if (peerTargetKey && input.currentRouteKey === peerTargetKey) {
      tracker.inFlightAutoTargets.clear();
    } else {
      tracker.inFlightAutoTargets.clear();
      return { type: "stop" };
    }
  }

  if (!input.peerTarget || !peerTargetKey) {
    return { type: "none" };
  }

  if (input.currentRouteKey === peerTargetKey) {
    return { type: "none" };
  }

  if (tracker.inFlightAutoTargets.has(peerTargetKey)) {
    return { type: "none" };
  }

  tracker.nextSeq += 1;
  tracker.inFlightAutoTargets.set(peerTargetKey, tracker.nextSeq);
  return { type: "navigate", target: input.peerTarget };
}

function WorkstreamsFollowNavigatorInner() {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const routeEnvironmentId = useParams({
    strict: false,
    select: (params) => (params.environmentId as EnvironmentId | undefined) ?? null,
  });
  const routeThreadId = useParams({
    strict: false,
    select: (params) => params.threadId ?? null,
  });
  const routeWorkstreamId = useParams({
    strict: false,
    select: (params) => params.workstreamId ?? null,
  });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const followingPeer = useFollowingPeer();

  const environmentId = primaryEnvironmentId ?? connectedIds[0] ?? routeEnvironmentId;
  const followingUserId = followingPeer?.userId ?? null;
  const peerTarget = resolvePeerFollowTarget(followingPeer, environmentId);
  const peerThreadId = peerTarget?.threadId ?? null;
  const peerWorkstreamId = peerTarget?.workstreamId ?? null;
  const currentRouteKey = normalizeFollowRouteKey({
    threadId: routeThreadId,
    workstreamId: routeWorkstreamId,
    pathname,
  });

  const inFlightAutoTargetRef = useRef<FollowNavigationTracker | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives router navigation in Follow Mode and stops following on manual navigation away
  useEffect(() => {
    let tracker = inFlightAutoTargetRef.current;
    if (!tracker) {
      tracker = createFollowNavigationTracker();
      inFlightAutoTargetRef.current = tracker;
    }
    const action = stepFollowNavigation(tracker, {
      followingUserId,
      currentRouteKey,
      peerTarget:
        peerThreadId || peerWorkstreamId
          ? { threadId: peerThreadId, workstreamId: peerWorkstreamId }
          : null,
    });
    if (action.type === "stop") {
      stopFollowingPeer();
      return;
    }
    if (action.type === "navigate") {
      if (action.target.threadId && environmentId) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: action.target.threadId as ThreadId },
        });
      } else if (action.target.workstreamId) {
        void navigate({
          to: "/workstreams/$workstreamId",
          params: { workstreamId: action.target.workstreamId },
        });
      }
    }
  }, [currentRouteKey, environmentId, followingUserId, navigate, peerThreadId, peerWorkstreamId]);

  return null;
}

export function WorkstreamsFollowNavigator() {
  if (!isDockyardCloud()) return null;
  return <WorkstreamsFollowNavigatorInner />;
}
