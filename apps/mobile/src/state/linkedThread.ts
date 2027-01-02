import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";

import { linkedEnvironmentPrefillAtom } from "../features/connection/linkedEnvironmentPrefill";
import { environmentPresentations } from "./presentation";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { useEnvironmentQuery } from "./query";

const NO_PRESENTATIONS_ATOM: typeof environmentPresentations.presentationsAtom = Atom.make(
  new Map(),
).pipe(Atom.withLabel("mobile-linked-thread-reach:empty-presentations"));

export function useLinkedThreadReach(
  environmentId: EnvironmentId,
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">>,
) {
  const hasRemote = subagents.some(
    (subagent) => subagent.childThreadId === null && subagent.remoteChild !== undefined,
  );
  const presentationById = useAtomValue(
    hasRemote ? environmentPresentations.presentationsAtom : NO_PRESENTATIONS_ATOM,
  );
  const ownConnection = (id: EnvironmentId) => {
    const own = presentationById.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const remote = hasRemote
    ? subagents.flatMap((subagent) =>
        subagent.childThreadId === null &&
        subagent.remoteChild !== undefined &&
        ownConnection(subagent.remoteChild.environmentId)?.connected !== true
          ? [subagent.remoteChild.environmentId]
          : [],
      )
    : [];
  const links = useLinkedEnvironments(remote.length > 0 ? environmentId : null, remote);
  return { ownConnection, isLinked: (id: EnvironmentId) => links.has(id) };
}

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string };

export function useConnectLinkedEnvironment(target: LinkedThreadTarget) {
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const connect = async () => {
    setPrefill({ environmentId: target.environmentId, label: target.label, host: null });
    return { type: "manual" as const, label: target.label, host: null };
  };
  return { state: { phase: "idle" } as LinkedEnvironmentConnectState, connect };
}

export function useLinkedThreadView(target: LinkedThreadTarget, active: boolean) {
  const viewTarget = {
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  };
  const live = useEnvironmentQuery(active ? peerLinkEnvironment.threadView(viewTarget) : null);
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  return {
    view,
    error: live.failure ?? view?.error ?? null,
    retry: live.refresh,
  };
}
