import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { CloudPeerAccess } from "@t3tools/contracts/settings";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";

/** Prefix shown on peer sessions authenticated through Dockyard 7. */
export const LINK_CLIENT_NAME_PREFIX = "D7 · ";

/** Computes the effective inbound peer access ceiling after applying any organization managed policy. */
export function effectiveCloudPeerAccess(
  setting: CloudPeerAccess,
  managedPolicy: ManagedPolicySummary | undefined,
): CloudPeerAccess {
  if (managedPolicy?.limits?.linkedEnvironments === false) return "off";
  if (setting === "off" || setting === "read-only") return setting;
  const ceiling = managedPolicy?.limits?.maxRuntimeMode;
  if (ceiling !== undefined && runtimeModeRank(setting) > runtimeModeRank(ceiling)) {
    return ceiling;
  }
  return setting;
}
