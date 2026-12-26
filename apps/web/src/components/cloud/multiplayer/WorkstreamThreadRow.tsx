import type { WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { GitBranchIcon, LockIcon, MessageSquareIcon, UnlinkIcon } from "lucide-react";

import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import type { WorkstreamLinkedThread } from "./multiplayerApi";

function ThreadStatusBadge({ status }: { readonly status: WorkstreamThreadStatus }) {
  switch (status) {
    case "idle":
      return null;
    case "working":
      return (
        <Badge variant="info" size="sm">
          <T>Working</T>
        </Badge>
      );
    case "needs-user":
      return (
        <Badge variant="warning" size="sm">
          <T>Waiting for an answer</T>
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          <T>Failed</T>
        </Badge>
      );
    case "settled":
      return (
        <Badge variant="secondary" size="sm">
          <T>Settled</T>
        </Badge>
      );
    case "archived":
      return (
        <Badge variant="secondary" size="sm">
          <T>Archived</T>
        </Badge>
      );
    case "moved":
      return (
        <Badge variant="secondary" size="sm">
          <T>Moved</T>
        </Badge>
      );
    case "deleted":
      return (
        <Badge variant="secondary" size="sm">
          <T>Deleted</T>
        </Badge>
      );
  }
}

export function WorkstreamThreadRow({
  thread,
  canUnlink,
  unlinking,
  onUnlink,
}: {
  readonly thread: WorkstreamLinkedThread;
  readonly canUnlink: boolean;
  readonly unlinking: boolean;
  readonly onUnlink: () => void;
}) {
  const gt = useGT();
  const canOpen = thread.myRole !== "none";
  const title = canOpen ? thread.title?.trim() || thread.threadId : gt`Private thread`;
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {canOpen ? (
          <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        {canOpen && thread.environmentId ? (
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: thread.environmentId, threadId: thread.threadId }}
            className="min-w-0 truncate font-medium text-foreground hover:underline"
          >
            {title}
          </Link>
        ) : (
          <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
        )}
        {canOpen && thread.accessMode === "private" ? (
          <Badge variant="outline" size="sm">
            <LockIcon />
            <T>Private</T>
          </Badge>
        ) : null}
        {thread.branch ? (
          <Badge variant="outline" size="sm">
            <GitBranchIcon />
            {thread.branch}
          </Badge>
        ) : null}
        {thread.report ? <ThreadStatusBadge status={thread.report.status} /> : null}
      </div>
      {canUnlink ? (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled={unlinking}
          aria-label={gt`Unlink thread`}
          onClick={onUnlink}
        >
          <UnlinkIcon />
        </Button>
      ) : null}
    </div>
  );
}
