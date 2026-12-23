import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ThreadSidePanel, isPluginSidePanel } from "@t3tools/contracts/sidePanel";
import { T } from "gt-react";
import { BlocksIcon } from "lucide-react";

import { PreviewPanelShell, type PreviewPanelMode } from "../preview/PreviewPanelShell";
import { Button } from "../ui/button";
import { FlamingoSidePanelView } from "./FlamingoSidePanelView";
import { PluginSidePanelView } from "./PluginSidePanelView";
import { SidePanelNotice } from "./SidePanelChrome";

export interface SidePanelViewProps {
  readonly mode: PreviewPanelMode;
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
  /** Whether this viewer may change the thread. Others only see the page. */
  readonly canOperate: boolean;
  readonly onRemoved?: (() => void) | undefined;
  /** For a place without a tab to close. */
  readonly onClose?: (() => void) | undefined;
}

export function SidePanelView({
  panel,
  projectId,
  ...props
}: SidePanelViewProps & {
  /** Undefined once the panel was removed from the thread. */
  readonly panel: ThreadSidePanel | undefined;
  /** Where the thread's plugins are declared. */
  readonly projectId: ProjectId | null;
}) {
  if (panel === undefined) return <RemovedSidePanel mode={props.mode} onClose={props.onClose} />;
  return isPluginSidePanel(panel) ? (
    <PluginSidePanelView {...props} projectId={projectId} panel={panel} />
  ) : (
    <FlamingoSidePanelView {...props} panel={panel} />
  );
}

export function RemovedSidePanel({ mode, onClose }: Pick<SidePanelViewProps, "mode" | "onClose">) {
  return (
    <PreviewPanelShell mode={mode}>
      <SidePanelNotice
        icon={<BlocksIcon />}
        title={<T>This side panel was removed from the thread</T>}
      >
        {onClose ? (
          <Button size="sm" variant="outline" onClick={onClose}>
            <T context="verb, closes a panel">Close</T>
          </Button>
        ) : null}
      </SidePanelNotice>
    </PreviewPanelShell>
  );
}
