import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import {
  type FlamingoSidePanel,
  MAX_THREAD_SIDE_PANELS,
  type ThreadSidePanel,
  isPluginSidePanel,
} from "@t3tools/contracts/sidePanel";
import { flamingoPageUrl } from "@t3tools/shared/flamingoEmbed";

export type SidePanelCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.side-panel.set" | "thread.side-panel.copied" }
>;

type SidePanels = ReadonlyArray<ThreadSidePanel>;

/** The panels that work on any machine. The others need this one's plugin and its files. */
export const flamingoSidePanels = (panels: SidePanels): ReadonlyArray<FlamingoSidePanel> =>
  panels.filter((panel): panel is FlamingoSidePanel => !isPluginSidePanel(panel));

const NOT_FLAMINGO = "This is not the address of a Flamingo page.";

/** The thread's panels after `command`, `panels` itself when nothing changes, or why it is refused. */
export function applySidePanelCommand(
  panels: SidePanels,
  command: SidePanelCommand,
): SidePanels | string {
  const current = panels.find((panel) => panel.id === command.panelId);
  if (command.type === "thread.side-panel.copied") {
    const url = flamingoPageUrl(command.url);
    if (url === null) return NOT_FLAMINGO;
    if (current === undefined || isPluginSidePanel(current) || !current.copyPending) return panels;
    return panels.map((panel) =>
      panel === current ? { id: panel.id, name: panel.name, url } : panel,
    );
  }
  const next = command.panel;
  if (next === null) return current ? panels.filter((panel) => panel !== current) : panels;
  let panel: ThreadSidePanel;
  if ("plugin" in next) panel = { ...next, id: command.panelId };
  else {
    const url = flamingoPageUrl(next.url);
    if (url === null) return NOT_FLAMINGO;
    panel = { ...next, id: command.panelId, url };
  }
  if (current) return panels.map((entry) => (entry === current ? panel : entry));
  if (panels.length >= MAX_THREAD_SIDE_PANELS) {
    return `A thread can have at most ${MAX_THREAD_SIDE_PANELS} side panels. Remove one first.`;
  }
  return [...panels, panel];
}

/**
 * A fork starts with its source's panels. Each Flamingo page is to be copied, so the two threads
 * share no state. A plugin has one process and one storage folder for all of a project's threads.
 */
export const forkedSidePanels = (panels: SidePanels): SidePanels =>
  panels.map((panel) => (isPluginSidePanel(panel) ? panel : { ...panel, copyPending: true }));

/** Without it, an agent asked about a panel by name searches the project for a file instead. */
export const sidePanelsNote = (panels: ReadonlyArray<Pick<ThreadSidePanel, "name">>): string =>
  panels.length === 0
    ? ""
    : `Side panels beside this chat: ${panels.map((panel) => JSON.stringify(panel.name)).join(", ")}. If the user names one, or something it would show, look with side_panel_list first.`;
