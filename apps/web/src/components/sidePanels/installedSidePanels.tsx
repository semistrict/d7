import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  SidePanelId,
  type SidePanelPlugin,
  type ThreadSidePanel,
  isPluginSidePanel,
} from "@t3tools/contracts/sidePanel";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useRightPanelStore } from "~/rightPanelStore";
import { useSidePanelPlugins } from "~/state/sidePanels";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

import { toastManager } from "../ui/toast";
import { useFailureText } from "./useThreadSidePanel";

type InstalledPlugin = Pick<SidePanelPlugin, "id" | "name">;

export interface InstalledSidePanelSource {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onAdd: (plugin: InstalledPlugin) => void;
}

/** The project's local pages a thread could add. Reads them only while it is on screen. */
export function InstalledSidePanels({
  environmentId,
  projectId,
  onAdd,
  panels,
  children,
}: InstalledSidePanelSource & {
  readonly panels: ReadonlyArray<ThreadSidePanel>;
  readonly children: (plugin: InstalledPlugin, onAdd: () => void) => ReactNode;
}) {
  const { plugins } = useSidePanelPlugins(environmentId, projectId);
  const added = new Set(panels.map((panel) => (isPluginSidePanel(panel) ? panel.plugin : null)));
  return plugins
    .filter(({ id }) => !added.has(id))
    .map((plugin) => children(plugin, () => onAdd(plugin)));
}

/** Puts one of the project's local pages on the thread and shows it. */
export function useAddInstalledSidePanel(threadRef: ScopedThreadRef) {
  const gt = useGT();
  const failureText = useFailureText();
  const setSidePanel = useOrchestrationCommand(threadEnvironment.setSidePanel, {
    reportFailure: false,
  });
  return useStableCallback(async ({ id, name }: InstalledPlugin) => {
    const panelId = SidePanelId.make(id);
    const added = await setSidePanel({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, panelId, panel: { name, plugin: id } },
    });
    if (added._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not add ${{ panel: name }}`,
        description: failureText(added),
      });
      return;
    }
    useRightPanelStore.getState().openSidePanel(threadRef, panelId);
  });
}
