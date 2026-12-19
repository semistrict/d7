import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { isDockyardCloud } from "~/cloud/publicConfig";
import type { OrgPresencePeer } from "~/lib/workstreamsApi";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import {
  stopFollowingPeer,
  useFollowingPeer,
  useFollowingUserId,
  useWorkstreamForThread,
} from "./workstreamsLiveStore";

export interface FollowRouteTarget {
  readonly threadId: string | null;
  readonly workstreamId: string | null;
}

export interface FollowNavigationTracker {
  prevRouteKey: string | null;
  prevFollowingUserId: string | null;
  readonly inFlightTargets: Set<string>;
}

export type FollowNavigationAction =
  | { readonly type: "none" }
  | { readonly type: "stop" }
  | { readonly type: "navigate"; readonly target: FollowRouteTarget };

export function createFollowNavigationTracker(): FollowNavigationTracker {
  return {
    prevRouteKey: null,
    prevFollowingUserId: null,
    inFlightTargets: new Set(),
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
  canFollowThread = true,
): FollowRouteTarget | null {
  if (!peer) return null;
  if (peer.threadId && environmentId && canFollowThread) {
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
    tracker.inFlightTargets.clear();
    return { type: "none" };
  }

  const peerTargetKey = followTargetKey(input.peerTarget);

  if (prevFollowingUserId !== input.followingUserId) {
    tracker.inFlightTargets.clear();
  } else if (prevRouteKey !== null && prevRouteKey !== input.currentRouteKey) {
    if (tracker.inFlightTargets.delete(input.currentRouteKey)) {
      // Committed one of our own in-flight auto-navigations.
    } else if (peerTargetKey !== null && input.currentRouteKey === peerTargetKey) {
      tracker.inFlightTargets.clear();
    } else {
      tracker.inFlightTargets.clear();
      return { type: "stop" };
    }
  }

  if (!input.peerTarget || !peerTargetKey) {
    return { type: "none" };
  }

  if (input.currentRouteKey === peerTargetKey) {
    return { type: "none" };
  }

  if (tracker.inFlightTargets.has(peerTargetKey)) {
    return { type: "none" };
  }

  tracker.inFlightTargets.add(peerTargetKey);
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
  const followingUserId = useFollowingUserId();
  const followingPeer = useFollowingPeer();
  const peerThreadWorkstream = useWorkstreamForThread(followingPeer?.threadId ?? null);

  const environmentId = primaryEnvironmentId ?? connectedIds[0] ?? routeEnvironmentId;
  const canFollowPeerThread = connectedIds.length <= 1 || peerThreadWorkstream !== null;
  const peerTarget = resolvePeerFollowTarget(followingPeer, environmentId, canFollowPeerThread);
  const currentRouteKey = normalizeFollowRouteKey({
    threadId: routeThreadId,
    workstreamId: routeWorkstreamId,
    pathname,
  });

  const trackerRef = useRef<FollowNavigationTracker | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives router navigation in Follow Mode and stops following on manual navigation away
  useEffect(() => {
    let tracker = trackerRef.current;
    if (!tracker) {
      tracker = createFollowNavigationTracker();
      trackerRef.current = tracker;
    }
    const action = stepFollowNavigation(tracker, {
      followingUserId,
      currentRouteKey,
      peerTarget,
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
  }, [currentRouteKey, environmentId, followingUserId, navigate, peerTarget]);

  return null;
}

export function WorkstreamsFollowNavigator() {
  if (!isDockyardCloud()) return null;
  return <WorkstreamsFollowNavigatorInner />;
}
