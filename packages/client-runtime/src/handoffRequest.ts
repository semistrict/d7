import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import type { EnvironmentProject } from "./state/models.ts";

export type HandoffRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "handoff_request" }
>;

export type HandoffRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can move. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | { readonly kind: "answered"; readonly accepted: boolean; readonly label: string };

export function handoffRequestDisplay(
  item: Pick<HandoffRequestItem, "handoffStatus" | "acceptedLabel">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): HandoffRequestDisplay {
  switch (item.handoffStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "accepted":
      return {
        kind: "answered",
        accepted: true,
        label:
          item.acceptedLabel === undefined
            ? resolve(msg("Accepted"))
            : resolve(msg`Accepted for ${{ machine: item.acceptedLabel }}`),
      };
    case "declined":
      return { kind: "answered", accepted: false, label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", accepted: false, label: resolve(msg("Closed")) };
  }
}

/**
 * The machine the card starts on: the user's pick, else the agent's suggestion, while it can
 * take the thread.
 */
export const handoffRequestTarget = <
  Option extends {
    readonly environmentId: EnvironmentId;
    readonly reason: string | null;
    readonly projectSelectionRequired?: boolean;
  },
>(
  options: ReadonlyArray<Option>,
  wanted: EnvironmentId | null | undefined,
): Option | undefined =>
  options.find(
    (option) =>
      option.environmentId === wanted &&
      (option.reason === null || option.projectSelectionRequired),
  );

/** Projects there that can receive a Git checkout. The No project folder is not a repository. */
export const handoffTargetProjects = (
  projects: ReadonlyArray<EnvironmentProject>,
  targetId: EnvironmentId | undefined,
): ReadonlyArray<EnvironmentProject> =>
  projects.filter((project) => project.environmentId === targetId && !project.isScratch);
