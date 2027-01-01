import {
  buildWorkstreamShareUrl,
  formatWorkstreamMarkdownLink,
} from "@t3tools/client-runtime/dockyard-references";
import { msg, useGT } from "gt-react";
import {
  CheckIcon,
  CircleDotIcon,
  CopyIcon,
  EllipsisIcon,
  MergeIcon,
  MessageSquarePlusIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useLocalDockyardLinkState } from "../../settings/DockyardMachines";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Button } from "../../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../../ui/menu";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { mergeWorkstreams, type WorkstreamStatus, type WorkstreamSummary } from "./multiplayerApi";
import { applyWorkstreamMerged, useWorkstreams } from "./multiplayerLiveStore";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { resolveDockyardShareOrigin } from "./WorkstreamContextChip";

export function WorkstreamActionsMenu({
  workstream,
  updatingStatus = false,
  onStatusChange,
  onOpenThreadDefaults,
  onOpenFullNewThread,
  onDelete,
}: {
  readonly workstream: WorkstreamSummary;
  readonly updatingStatus?: boolean;
  readonly onStatusChange?: (status: WorkstreamStatus) => void;
  readonly onOpenThreadDefaults?: () => void;
  readonly onOpenFullNewThread?: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const context = useDockyardContext();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const linkState = useLocalDockyardLinkState(primaryEnvironmentId);
  const others = useWorkstreams().filter(({ id }) => id !== workstream.id);
  const [merging, setMerging] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "workstream link",
      unavailableMessage: msg("Clipboard API is unavailable while copying workstream link."),
      failureMessage: msg("Failed to copy workstream link to the clipboard."),
    },
  });
  const shareUrl = buildWorkstreamShareUrl({
    workstreamId: workstream.id,
    origin: resolveDockyardShareOrigin(context, linkState?.origin),
  });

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
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: workstream.id,
            title: workstream.title,
          }),
        },
      });
      return;
    }
    applyWorkstreamMerged(other.id, workstream.id);
    toastManager.add({
      type: "success",
      title: gt`Merged workstreams`,
      data: {
        about: formatWorkstreamMarkdownLink({
          workstreamId: workstream.id,
          title: workstream.title,
        }),
      },
    });
  };

  const statusLabel =
    workstream.status === "active"
      ? gt`Active`
      : workstream.status === "paused"
        ? gt`Paused`
        : workstream.status === "completed"
          ? gt`Completed`
          : gt`Archived`;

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
        {onStatusChange ? (
          <>
            <MenuSub>
              <MenuSubTrigger disabled={updatingStatus}>
                <CircleDotIcon />
                <MenuItemLabel>{gt`Status`}</MenuItemLabel>
                <MenuItemDetail>{statusLabel}</MenuItemDetail>
              </MenuSubTrigger>
              <MenuSubPopup>
                <MenuRadioGroup
                  value={workstream.status}
                  onValueChange={(value) => {
                    if (value) onStatusChange(value as WorkstreamStatus);
                  }}
                >
                  <MenuRadioItem value="active" closeOnClick>
                    {gt`Active`}
                  </MenuRadioItem>
                  <MenuRadioItem value="paused" closeOnClick>
                    {gt`Paused`}
                  </MenuRadioItem>
                  <MenuRadioItem value="completed" closeOnClick>
                    {gt`Completed`}
                  </MenuRadioItem>
                  <MenuRadioItem value="archived" closeOnClick>
                    {gt`Archived`}
                  </MenuRadioItem>
                </MenuRadioGroup>
              </MenuSubPopup>
            </MenuSub>
            <MenuSeparator />
          </>
        ) : null}
        <MenuItem onClick={() => copyToClipboard(shareUrl, undefined)}>
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          {isCopied ? gt`Copied link` : gt`Copy link`}
        </MenuItem>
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
        <MenuSeparator />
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
