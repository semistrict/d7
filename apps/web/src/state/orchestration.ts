import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

export const threadProjectionRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-projection-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

export const orchestrationLaunchThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:launch-thread",
  tag: ORCHESTRATION_V2_WS_METHODS.launchThread,
});

export const orchestrationDispatchCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:dispatch-command",
  tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
});

export const projectsEnsureScratchCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:projects:ensure-scratch",
  tag: WS_METHODS.projectsEnsureScratch,
});
