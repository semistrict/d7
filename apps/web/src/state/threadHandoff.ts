import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  createThreadHandoffEnvironmentAtoms,
  offlineHandoffTargetIds,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "./presentation";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

/** Connected environments that can import an offline thread from `environmentId`. */
export const offlineHandoffTargetsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offlineHandoffTargetIds({
      sourceEnvironmentId: environmentId,
      connectedEnvironmentIds: get(environmentSummaries.connectedEnvironmentIdsAtom),
      serverConfigs: get(environmentPresentations.serverConfigsAtom),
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

export function readCanMoveOfflineThreads(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canMoveOfflineThreadsAtom(environmentId));
}

/** Whether `environmentId` offers links and this client may move its threads over one (or offline). */
export const canMoveThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      (offersLinkedEnvironments(
        get(environmentPresentations.serverConfigsAtom).get(environmentId),
      ) &&
        get(threadHandoffEnvironment.start.permissionAtom(environmentId))) ||
      get(canMoveOfflineThreadsAtom(environmentId)),
  ).pipe(Atom.withLabel(`thread-handoff:available:${environmentId}`)),
);

export function readCanMoveThreads(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canMoveThreadsAtom(environmentId));
}

export const threadHandoffDialog = createThreadDialog("thread-handoff:dialog-thread");
export const openThreadHandoffDialog = threadHandoffDialog.open;

/** Failed moves this client closed, hidden until the environment clears them. */
export const dismissedThreadHandoffsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-handoff:dismissed"),
);
