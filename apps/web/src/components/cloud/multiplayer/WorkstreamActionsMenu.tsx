import { useGT } from "gt-react";
import {
  EllipsisIcon,
  MergeIcon,
  MessageSquarePlusIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { Button } from "../../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../../ui/menu";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { mergeWorkstreams, type WorkstreamSummary } from "./multiplayerApi";
import { applyWorkstreamMerged, useWorkstreams } from "./multiplayerLiveStore";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

export function WorkstreamActionsMenu({
  workstream,
  onOpenThreadDefaults,
  onOpenFullNewThread,
  onDelete,
}: {
  readonly workstream: WorkstreamSummary;
  readonly onOpenThreadDefaults?: () => void;
  readonly onOpenFullNewThread?: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const others = useWorkstreams().filter(({ id }) => id !== workstream.id);
  const [merging, setMerging] = useState(false);

  const handleMerge = async (other: WorkstreamSummary) => {
    const confirmed = await requestConfirmDialog(
      gt`Merge "${{ other: other.title }}" into "${{ title: workstream.title }}"? Its tasks, checks, notes, threads, and people move here, and "${{ other: other.title }}" is deleted. Everyone in either workstream can then open all their threads. You can't undo this.`,
      { variant: "destructive", confirmLabel: gt`Merge` },
    );
    if (!confirmed) return;
    setMerging(true);
    const result = await mergeWorkstreams(workstream.id, [other.id]);
    setMerging(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not merge workstreams`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamMerged(other.id, workstream.id);
    toastManager.add({ type: "success", title: gt`Merged workstreams` });
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            disabled={merging}
            aria-busy={merging}
            aria-label={gt`More actions`}
          >
            {merging ? <Spinner size="xs" /> : <EllipsisIcon />}
          </Button>
        }
      />
      <MenuPopup align="end">
        {onOpenThreadDefaults ? (
          <MenuItem onClick={onOpenThreadDefaults}>
            <SlidersHorizontalIcon />
            {gt`Thread defaults…`}
          </MenuItem>
        ) : null}
        {onOpenFullNewThread ? (
          <MenuItem onClick={onOpenFullNewThread}>
            <MessageSquarePlusIcon />
            {gt`Open full thread composer`}
          </MenuItem>
        ) : null}
        {onOpenThreadDefaults || onOpenFullNewThread ? <MenuSeparator /> : null}
        {others.length > 0 ? (
          <MenuSub>
            <MenuSubTrigger>
              <MergeIcon />
              {gt`Merge another workstream into this one`}
            </MenuSubTrigger>
            <MenuSubPopup className="max-w-72">
              {others.map((other) => (
                <MenuItem key={other.id} onClick={() => void handleMerge(other)}>
                  <WorkstreamAvatar workstream={other} size={16} className="size-4" />
                  <MenuItemLabel>{other.title}</MenuItemLabel>
                </MenuItem>
              ))}
            </MenuSubPopup>
          </MenuSub>
        ) : null}
        <MenuItem variant="destructive" onClick={onDelete}>
          <Trash2Icon />
          {gt`Delete workstream`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
