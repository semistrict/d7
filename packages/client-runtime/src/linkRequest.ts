import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import type { ServerConfig } from "@t3tools/contracts/server";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { PeerLinkHealth } from "./state/peerLinks.ts";

export type LinkRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;

/** What a historical link request item names the target environment as. */
export function linkRequestTargetName(item: LinkRequestItem, resolve: M = mSource): string {
  const hint = item.hint?.trim();
  if (hint) return hint;
  const label = item.linkedLabel?.trim();
  if (label) return label;
  return resolve(msg("another environment"));
}

/** Whether an environment offers links: it supports them and no managed policy turns them off. */
export const offersLinkedEnvironments = (
  config: Pick<ServerConfig, "environment" | "managedPolicy"> | null | undefined,
): boolean =>
  config?.environment.capabilities.peerLinks === true &&
  config.managedPolicy?.limits?.linkedEnvironments !== false;

/** Why an environment's links can't be shown, or null when they can. */
export function linkedEnvironmentsUnavailable(
  input: {
    /** False once the environment was removed from this device. */
    readonly saved: boolean;
    readonly connected: boolean;
    readonly canRead: boolean;
    readonly config: Parameters<typeof offersLinkedEnvironments>[0];
  },
  resolve: M = mSource,
): string | null {
  if (!input.saved) return resolve(msg("This environment is no longer saved on this device."));
  if (!input.connected) return resolve(msg("Connect this environment to manage it."));
  if (!input.canRead) {
    return resolve(msg("This connection does not have permission to manage the environment."));
  }
  return offersLinkedEnvironments(input.config)
    ? null
    : resolve(msg("Linked environments are not available on this environment."));
}

/**
 * The machines an environment's agents can work on, by name: named as this client names them,
 * else as Dockyard 7 reports them.
 */
export function linkedEnvironmentNames(input: {
  readonly links: ReadonlyArray<PeerLinkName>;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}): ReadonlyMap<EnvironmentId, string> {
  const names = new Map(
    input.environments.map((environment) => [environment.environmentId, environment.label]),
  );
  return new Map(
    input.links.map(
      (link) => [link.environmentId, linkName(link, names.get(link.environmentId))] as const,
    ),
  );
}

/** `linkedEnvironmentNames` for one machine, for callers that watch only that machine's local label. */
export function linkedEnvironmentName(input: {
  readonly links: ReadonlyArray<PeerLinkName>;
  readonly environmentId: EnvironmentId;
  readonly localLabel: string | null;
}): string | undefined {
  const link = input.links.findLast((entry) => entry.environmentId === input.environmentId);
  return link === undefined ? undefined : linkName(link, input.localLabel);
}

const linkName = (link: PeerLinkName, localLabel: string | null | undefined): string =>
  localLabel ?? link.label;

/** Status line for a D7 Cloud peer environment. */
export function peerLinkStatusText(health: PeerLinkHealth, resolve: M = mSource): string {
  switch (health.kind) {
    case "reachable":
      return resolve(msg("Online"));
    case "unreachable":
      return health.detail ?? resolve(msg("Offline"));
    case "failing":
      return health.detail;
    case "expired":
      return resolve(msg("Offline"));
  }
}

/** What a historical link_request row displays in chat transcripts. */
export type LinkRequestDisplay = {
  readonly kind: "answered";
  readonly outcome: "linked" | "declined" | "ended" | "failed";
  readonly label: string;
};

/**
 * Historical `link_request` turn items from before D7 Cloud auto-linking are shown as
 * compact read-only log rows.
 */
export function linkRequestDisplay(
  item: Pick<LinkRequestItem, "linkStatus" | "url" | "linkedLabel" | "linkedAccess" | "failure">,
  _visibility: "local" | "inherited" | "synthetic",
  accessLabel: (access: AuthMcpClientAccess) => string,
  resolve: M = mSource,
): LinkRequestDisplay {
  switch (item.linkStatus) {
    case "linked": {
      const target = item.linkedLabel ?? item.url;
      const access = item.linkedAccess === undefined ? undefined : accessLabel(item.linkedAccess);
      return {
        kind: "answered",
        outcome: "linked",
        label:
          access === undefined
            ? target === undefined
              ? resolve(msg("Linked a machine"))
              : resolve(msg`Linked ${{ target }}`)
            : target === undefined
              ? resolve(msg`Linked a machine · ${{ access }}`)
              : resolve(msg`Linked ${{ target }} · ${{ access }}`),
      };
    }
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "failed":
      return {
        kind: "answered",
        outcome: "failed",
        label:
          item.failure === undefined
            ? resolve(msg("Could not link: the other environment refused"))
            : resolve(msg`Could not link: ${{ failure: item.failure }}`),
      };
    case "pending":
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
  }
}
