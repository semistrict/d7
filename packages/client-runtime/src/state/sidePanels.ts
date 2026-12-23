import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createSidePanelEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    requests: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:side-panels:requests",
      tag: WS_METHODS.sidePanelsConnect,
      idleTtlMs: 5_000,
    }),
    report: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-panels:report",
      tag: WS_METHODS.sidePanelsReport,
    }),
    respond: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-panels:respond",
      tag: WS_METHODS.sidePanelsRespond,
    }),
    plugins: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:side-panels:plugins",
      tag: WS_METHODS.sidePanelsPlugins,
      idleTtlMs: 5_000,
    }),
    startPlugin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-panels:start-plugin",
      tag: WS_METHODS.sidePanelsStartPlugin,
    }),
    stopPlugin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-panels:stop-plugin",
      tag: WS_METHODS.sidePanelsStopPlugin,
    }),
    page: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-panels:page",
      tag: WS_METHODS.sidePanelsPage,
    }),
  };
}
