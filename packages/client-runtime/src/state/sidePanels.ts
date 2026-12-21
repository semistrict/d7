import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createSidePanelsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const pluginConcurrency = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: string;
      readonly input: { readonly pluginKey: string };
    }) => `${environmentId}:${input.pluginKey}`,
  };

  return {
    subscribe: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:sidePanels:subscribe",
      tag: WS_METHODS.sidePanelsSubscribe,
      idleTtlMs: 30_000,
    }),
    list: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sidePanels:list",
      tag: WS_METHODS.sidePanelsList,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sidePanels:start",
      tag: WS_METHODS.sidePanelsStart,
      scheduler,
      concurrency: pluginConcurrency,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sidePanels:stop",
      tag: WS_METHODS.sidePanelsStop,
      scheduler,
      concurrency: pluginConcurrency,
    }),
    restart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sidePanels:restart",
      tag: WS_METHODS.sidePanelsRestart,
      scheduler,
      concurrency: pluginConcurrency,
    }),
    createProxyUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sidePanels:createProxyUrl",
      tag: WS_METHODS.sidePanelsCreateProxyUrl,
    }),
    connectBridge: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:sidePanels:connectBridge",
      tag: WS_METHODS.sidePanelsConnectBridge,
      idleTtlMs: 5_000,
    }),
    reportTools: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sidePanels:reportTools",
      tag: WS_METHODS.sidePanelsReportTools,
    }),
    respondBridge: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sidePanels:respondBridge",
      tag: WS_METHODS.sidePanelsRespondBridge,
    }),
  };
}
