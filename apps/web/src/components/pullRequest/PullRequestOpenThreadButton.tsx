import {
  findLinkedThreadsForPullRequest,
  mergePullRequestLinkedThreads,
  type PullRequestLinkedThreadMatch,
  type PullRequestLookupTarget,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { MessageSquareIcon } from "lucide-react";
import type { MouseEvent, PointerEvent } from "react";

import { cn } from "~/lib/utils";
import { useQuietVisibleThreadShells } from "~/state/entities";
import { ThreadLink } from "../entityLinks/EntityLink";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export interface PullRequestOpenThreadButtonProps {
  /** PR reference used to resolve matching local threads automatically. */
  readonly target?: PullRequestLookupTarget | null | undefined;
  /** Explicit navigable threads already known for this PR (e.g. from a workstream brief). */
  readonly threads?: ReadonlyArray<PullRequestLinkedThreadMatch> | undefined;
  /** Omit this thread when rendered inside that thread's own panel. */
  readonly excludeThreadId?: string | null | undefined;
  /** Show an inline label ("Open thread") when space allows. */
  readonly showLabel?: boolean | undefined;
  /** Prevent click/pointer events from triggering a parent row action. */
  readonly stopPropagation?: boolean | undefined;
  readonly variant?: "ghost" | "ghost-muted" | "outline" | undefined;
  readonly className?: string | undefined;
}

/**
 * Common action button rendered alongside pull requests to jump straight to the corresponding
 * thread (or choose one when multiple threads link the same pull request).
 */
export function PullRequestOpenThreadButton({
  target,
  threads: explicitThreads,
  excludeThreadId,
  showLabel = false,
  stopPropagation = false,
  variant = "ghost-muted",
  className,
}: PullRequestOpenThreadButtonProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const visibleThreads = useQuietVisibleThreadShells(target != null);

  const shellMatches = target
    ? findLinkedThreadsForPullRequest(visibleThreads, target, { excludeThreadId })
    : [];
  const matches = mergePullRequestLinkedThreads(explicitThreads, shellMatches, excludeThreadId);

  if (matches.length === 0) return null;

  const stopIfNeeded = (event: MouseEvent | PointerEvent) => {
    if (stopPropagation) event.stopPropagation();
  };

  const openThread = (match: PullRequestLinkedThreadMatch) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: match.environmentId,
        threadId: match.threadId,
      },
    });
  };

  if (matches.length === 1) {
    const match = matches[0]!;
    const label = gt`Open thread: ${{ title: match.title }}`;
    return (
      <ThreadLink
        environmentId={match.environmentId}
        threadId={match.threadId}
        title={match.title}
        render={
          <Button
            type="button"
            size={showLabel ? "xs" : "icon-xs"}
            variant={variant}
            data-pr-open-thread="true"
            aria-label={label}
            className={cn("shrink-0", className)}
            onPointerDown={stopIfNeeded}
            onClick={(event) => {
              stopIfNeeded(event);
              openThread(match);
            }}
          >
            <MessageSquareIcon aria-hidden className="size-3.5" />
            {showLabel ? (
              <span>
                <T>Open thread</T>
              </span>
            ) : null}
          </Button>
        }
      />
    );
  }

  const count = matches.length;
  const multiLabel = gt`${plural(
    { count },
    {
      one: part`Open ${{ count }} linked thread`,
      other: part`Open ${{ count }} linked threads`,
    },
  )}`;

  return (
    <Menu>
      <SharedTooltipTrigger
        label={multiLabel}
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant={variant}
                data-pr-open-thread="true"
                aria-label={multiLabel}
                className={cn("shrink-0", className)}
                onPointerDown={stopIfNeeded}
                onClick={stopIfNeeded}
              >
                <MessageSquareIcon aria-hidden className="size-3.5" />
                {showLabel ? (
                  <span>
                    <T>Threads</T>
                  </span>
                ) : null}
                <span className="tabular-nums">{count}</span>
              </Button>
            }
          />
        }
      />
      <MenuPopup align="end">
        {matches.map((match) => (
          <MenuItem
            key={`${match.environmentId}:${match.threadId}`}
            onClick={(event) => {
              stopIfNeeded(event);
              openThread(match);
            }}
          >
            <MessageSquareIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="max-w-64 truncate">{match.title}</span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
