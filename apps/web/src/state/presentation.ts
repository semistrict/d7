import { useAtomValue } from "@effect/atom-react";
import {
  hasRelayRoute,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createMcpFailuresAtom } from "@t3tools/client-runtime/tools-settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostPressure } from "@t3tools/contracts/resourceTelemetry";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import {
  getOwnOrgMachineOnlineSnapshot,
  onOrgMachineOnline,
  onOwnOrgMachineDirectoryChanged,
  subscribeOrgMachineStatuses,
} from "../components/cloud/multiplayer/multiplayerLiveStore";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { relayEnvironmentDiscovery } from "./relay";
import {
  environmentServerConfigsAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
  serverEnvironment,
} from "./server";
import { expectsPrimaryEnvironment } from "./shell";

const MACHINE_DIRECTORY_REFRESH_DEBOUNCE_MS = 250;

const ownOrgMachineOnlineAtom = Atom.make<ReadonlyMap<string, boolean>>((get) => {
  let directoryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleDirectoryRefresh = () => {
    if (directoryRefreshTimer !== null) return;
    directoryRefreshTimer = setTimeout(() => {
      directoryRefreshTimer = null;
      if (appAtomRegistry.get(managedRelaySessionAtom) === null) return;
      // Use the serialized mutation refresh so a change arriving during an in-flight
      // status check queues a fresh listing instead of joining the stale one.
      void runAtomCommand(
        appAtomRegistry,
        relayEnvironmentDiscovery.refreshAfterMutation,
        undefined,
        {
          reportFailure: false,
          reportDefect: false,
        },
      );
    }, MACHINE_DIRECTORY_REFRESH_DEBOUNCE_MS);
  };
  const unsubscribeStatuses = subscribeOrgMachineStatuses(() => {
    get.setSelf(getOwnOrgMachineOnlineSnapshot());
  });
  const unsubscribeOnline = onOrgMachineOnline((rawEnvironmentId) => {
    const environmentId = EnvironmentId.make(rawEnvironmentId);
    const entry = appAtomRegistry
      .get(environmentCatalog.catalogValueAtom)
      .entries.get(environmentId);
    if (entry === undefined) {
      if (appAtomRegistry.get(managedRelaySessionAtom) !== null) {
        scheduleDirectoryRefresh();
      }
      return;
    }
    if (!entry.enabled || !hasRelayRoute(entry)) return;
    const stateResult = appAtomRegistry.get(environmentCatalog.stateAtom(environmentId));
    if (AsyncResult.isSuccess(stateResult) && stateResult.value.phase === "backoff") {
      void runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId, {
        reportFailure: false,
        reportDefect: false,
      });
    }
  });
  const unsubscribeDirectory = onOwnOrgMachineDirectoryChanged(({ added, removed }) => {
    if (appAtomRegistry.get(managedRelaySessionAtom) === null) return;
    const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
    const needsAdopt = added.some((rawId) => !entries.has(EnvironmentId.make(rawId)));
    // Always refresh on removal even if the entry is not yet in the catalog, since an
    // in-flight refresh may still be checking statuses before adopting that machine.
    if (needsAdopt || removed.length > 0) {
      scheduleDirectoryRefresh();
    }
  });
  get.addFinalizer(() => {
    if (directoryRefreshTimer !== null) {
      clearTimeout(directoryRefreshTimer);
      directoryRefreshTimer = null;
    }
    unsubscribeStatuses();
    unsubscribeOnline();
    unsubscribeDirectory();
  });
  return getOwnOrgMachineOnlineSnapshot();
}).pipe(Atom.withLabel("web-own-org-machine-online"));

const serverMachineOnlineAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(ownOrgMachineOnlineAtom).get(environmentId)).pipe(
    Atom.withLabel(`web-server-machine-online:${environmentId}`),
  ),
);

const presentationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    const { hostPressure: _hostPressure, ...presentation } = config;
    const previous = Option.getOrNull(get.self<Omit<ServerConfig, "hostPressure"> | null>());
    return previous !== null && shallow(previous, presentation) ? previous : presentation;
  }).pipe(Atom.withLabel(`web-environment-presentation-config:${environmentId}`)),
);

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: presentationConfigAtom,
  serverMachineOnlineAtom,
});

export const mcpFailuresByEnvironmentAtom = createMcpFailuresAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersByEnvironmentAtom: providersByEnvironmentIgnoringCheckedAtAtom,
});

export const hasMcpFailuresAtom = Atom.make((get) => get(mcpFailuresByEnvironmentAtom).length > 0);

// Host telemetry replaces the config on every sample. Only pressure widgets read the samples.
export const environmentHostPressureAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, HostPressure>();
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.hostPressure !== undefined) next.set(environmentId, config.hostPressure);
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, HostPressure>>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-environment-host-pressure"));

export const environmentSummaries = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

/** The catalog has loaded without a usable connection to the environment (as `enabledEnvironmentIds` counts them). */
export const environmentUnreachableAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return false;
    // The catalog is ready before primary discovery lands; until then it cannot prove absence.
    if (
      expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      )
    ) {
      return false;
    }
    const entry = catalog.entries.get(environmentId);
    return !entry?.enabled || entry.unsupportedReason !== undefined;
  }),
);

const EMPTY_ENVIRONMENT_CONNECTION_ATOM = Atom.make<EnvironmentConnectionPresentation | null>(
  null,
).pipe(Atom.withLabel("web-environment-connection:empty"));

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return {
    isReady: catalog.isReady,
    presentation,
  };
}

export function useEnvironmentConnection(environmentId: EnvironmentId | null) {
  const isReady = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  const connection = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_CONNECTION_ATOM
      : environmentPresentations.connectionAtom(environmentId),
  );
  return { isReady, connection };
}
