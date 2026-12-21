import {
  MAX_THREAD_SIDE_PANELS,
  type OrchestrationV2Command,
  type ThreadSidePanel,
} from "@t3tools/contracts";
import { flamingoPageUrl } from "@t3tools/shared/flamingoEmbed";

export type SidePanelCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.side-panel.set" | "thread.side-panel.copied" }
>;

type SidePanels = ReadonlyArray<ThreadSidePanel>;

/** The thread's panels after `command`, `panels` itself when nothing changes, or why it is refused. */
export function applySidePanelCommand(
  panels: SidePanels,
  command: SidePanelCommand,
): SidePanels | string {
  const current = panels.find((panel) => panel.id === command.panelId);
  const next = command.type === "thread.side-panel.set" ? command.panel : command;
  if (next === null) return current ? panels.filter((panel) => panel !== current) : panels;
  const url = flamingoPageUrl(next.url);
  if (url === null) return "A side panel shows a Flamingo page. This is not the address of one.";
  if (command.type === "thread.side-panel.copied") {
    if (current?.copyPending !== true) return panels;
    return panels.map((panel) =>
      panel === current ? { id: panel.id, name: panel.name, url } : panel,
    );
  }
  const panel = { ...command.panel!, id: command.panelId, url };
  if (current) return panels.map((entry) => (entry === current ? panel : entry));
  if (panels.length >= MAX_THREAD_SIDE_PANELS) {
    return `A thread can have at most ${MAX_THREAD_SIDE_PANELS} side panels. Remove one first.`;
  }
  return [...panels, panel];
}

/** A fork starts with its source's panels, each to be copied so the two threads share no state. */
export const forkedSidePanels = (panels: SidePanels): SidePanels =>
  panels.map((panel) => ({ ...panel, copyPending: true }));

/** Without it, an agent asked about a panel by name searches the project for a file instead. */
export const sidePanelsNote = (panels: ReadonlyArray<Pick<ThreadSidePanel, "name">>): string =>
  panels.length === 0
    ? ""
    : `Side panels beside this chat: ${panels.map((panel) => JSON.stringify(panel.name)).join(", ")}. If the user names one, or something it would show, look with side_panel_list first.`;
