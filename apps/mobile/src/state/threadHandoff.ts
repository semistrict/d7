import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  createThreadHandoffEnvironmentAtoms,
  offlineHandoffTargetIds,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";
import { environmentServerConfigsAtom } from "./server";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

/** Connected environments that can import an offline thread from `environmentId`. */
export const offlineHandoffTargetsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offlineHandoffTargetIds({
      sourceEnvironmentId: environmentId,
      connectedEnvironmentIds: get(connectedEnvironmentIdsAtom),
      serverConfigs: get(environmentServerConfigsAtom),
      canImportTo: (targetId) =>
        get(threadHandoffEnvironment.offlineStart.permissionAtom(targetId)),
    }),
  ).pipe(Atom.withLabel(`thread-handoff:offline-targets:${environmentId}`)),
);

/** Whether `environmentId` is offline and another connected machine can receive its threads. */
export const canMoveOfflineThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.connectionPhaseAtom(environmentId)) !== "connected" &&
      get(offlineHandoffTargetsAtom(environmentId)).length > 0,
  ).pipe(Atom.withLabel(`thread-handoff:offline-available:${environmentId}`)),
);

const NO_OFFLINE_MOVE = Atom.make(false);

/** Whether `environmentId` offers links and this app may move its threads over one (or offline). */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(threadHandoffEnvironment.start.permissionAtom(environmentId));
  const offlineAvailable = useAtomValue(
    environmentId === null ? NO_OFFLINE_MOVE : canMoveOfflineThreadsAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      offlineAvailable ||
      (permitted &&
        offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId))),
  );
}
