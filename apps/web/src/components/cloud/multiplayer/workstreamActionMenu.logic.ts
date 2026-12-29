import type { WorkstreamStatus } from "@t3tools/client-runtime/workstreams";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../../i18n/messages";
import { joinMenuGroups } from "../../threadActionMenu.logic";

export type WorkstreamSidebarMenuActionId =
  | "filter-toggle"
  | "status:active"
  | "status:paused"
  | "status:completed"
  | "status:archived"
  | "rename"
  | "open-coordinator"
  | "stop-coordinator"
  | "copy-link"
  | "copy-id"
  | "delete";

export interface SidebarWorkstreamMenuState {
  readonly status: WorkstreamStatus;
  readonly isFiltered: boolean;
  readonly hasActiveCoordinator: boolean;
  readonly canOpenCoordinator: boolean;
  readonly canRename?: boolean;
}

/**
 * The sidebar workstream row context menu: text only, organized in four groups
 * (filter and status, edit and coordinator, copy, remove) to match sidebar thread rows.
 */
export function buildSidebarWorkstreamMenuItems(
  state: SidebarWorkstreamMenuState,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<WorkstreamSidebarMenuActionId>> {
  const statusGroup: Array<ContextMenuItem<WorkstreamSidebarMenuActionId>> = [
    {
      id: "filter-toggle",
      label: state.isFiltered
        ? resolve(msg("Clear filter"))
        : resolve(msg({ context: "verb, filter sidebar threads by workstream" })`Filter threads`),
    },
  ];

  if (state.status === "active") {
    statusGroup.push(
      { id: "status:completed", label: resolve(msg("Mark completed")) },
      {
        id: "status:paused",
        label: resolve(msg({ context: "verb, pause the workstream" })`Pause`),
      },
    );
  } else if (state.status === "paused") {
    statusGroup.push(
      {
        id: "status:active",
        label: resolve(msg({ context: "verb, resume the paused workstream" })`Resume`),
      },
      { id: "status:completed", label: resolve(msg("Mark completed")) },
    );
  } else {
    statusGroup.push({
      id: "status:active",
      label: resolve(msg({ context: "verb, reopen a closed workstream" })`Reopen`),
    });
  }

  const editGroup: Array<ContextMenuItem<WorkstreamSidebarMenuActionId>> = [
    ...(state.canRename === false
      ? []
      : [{ id: "rename" as const, label: resolve(msg("Rename…")) }]),
    ...(state.hasActiveCoordinator && state.canOpenCoordinator
      ? [{ id: "open-coordinator" as const, label: resolve(msg("Open coordinator")) }]
      : []),
    ...(state.hasActiveCoordinator
      ? [{ id: "stop-coordinator" as const, label: resolve(msg("Stop coordinator")) }]
      : []),
  ];

  const copyGroup: ReadonlyArray<ContextMenuItem<WorkstreamSidebarMenuActionId>> = [
    { id: "copy-link", label: resolve(msg("Copy link")) },
    { id: "copy-id", label: resolve(msg("Copy workstream ID")) },
  ];

  const removeGroup: ReadonlyArray<ContextMenuItem<WorkstreamSidebarMenuActionId>> = [
    ...(state.status !== "archived"
      ? [
          {
            id: "status:archived" as const,
            label: resolve(msg({ context: "verb, archive the workstream" })`Archive`),
          },
        ]
      : []),
    {
      id: "delete",
      label: resolve(msg({ context: "verb, delete the workstream" })`Delete…`),
      destructive: true,
    },
  ];

  return joinMenuGroups([statusGroup, editGroup, copyGroup, removeGroup]);
}
