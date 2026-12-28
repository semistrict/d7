import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPresentation,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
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

import type { OrgMachineStatus } from "../components/cloud/multiplayer/multiplayerApi";
import {
  getOrgMachineStatusesSnapshot,
  onOrgMachineOnline,
  subscribeOrgMachineStatuses,
} from "../components/cloud/multiplayer/multiplayerLiveStore";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  environmentServerConfigsAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
  serverEnvironment,
} from "./server";
import { expectsPrimaryEnvironment } from "./shell";

const orgMachineStatusesAtom = Atom.make<ReadonlyMap<string, OrgMachineStatus>>((get) => {
  const unsubscribeStatuses = subscribeOrgMachineStatuses(() => {
    get.setSelf(getOrgMachineStatusesSnapshot());
  });
  const unsubscribeOnline = onOrgMachineOnline((rawEnvironmentId) => {
    const environmentId = EnvironmentId.make(rawEnvironmentId);
    const entry = appAtomRegistry
      .get(environmentCatalog.catalogValueAtom)
      .entries.get(environmentId);
    if (!entry?.enabled) return;
    const stateResult = appAtomRegistry.get(environmentCatalog.stateAtom(environmentId));
    if (AsyncResult.isSuccess(stateResult) && stateResult.value.phase === "backoff") {
      void runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId, {
        reportFailure: false,
        reportDefect: false,
      });
    }
  });
  get.addFinalizer(() => {
    unsubscribeStatuses();
    unsubscribeOnline();
  });
  return getOrgMachineStatusesSnapshot();
}).pipe(Atom.withLabel("web-org-machine-statuses"));

const serverMachineOnlineAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(orgMachineStatusesAtom).get(environmentId)?.online).pipe(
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
