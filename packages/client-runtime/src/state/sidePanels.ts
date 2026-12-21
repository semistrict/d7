import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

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
  };
}
