import {
  isWorkstreamCoordinatorThreadId,
  type WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";
import {
  buildWorkstreamBrief,
  formatWorkstreamHandoff,
  workstreamPullRequests,
  type BriefItem,
  type BriefLine,
  type WorkstreamPullRequest,
} from "@t3tools/shared/workstreamBrief";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  ClipboardCopyIcon,
  GitBranchIcon,
  HandIcon,
  LockIcon,
  MessageSquareIcon,
  UnlinkIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import { PullRequestOpenThreadButton } from "../../pullRequest/PullRequestOpenThreadButton";
import {
  PullRequestReviewDecisionGlyph,
  PullRequestStateGlyph,
  pullRequestChecksStatePresentation,
} from "../../pullRequest/pullRequestPresentation";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import type {
  WorkstreamItemRecord,
  WorkstreamLinkedThread,
  WorkstreamSummary,
} from "./multiplayerApi";
import { WorkstreamMarkdown } from "./WorkstreamMarkdown";

const toMillis = (at: string | number | undefined) =>
  typeof at === "string" ? Date.parse(at) : (at ?? 0);

const isDoneThreadStatus = (status: WorkstreamThreadStatus | undefined): boolean =>
  status === "settled" || status === "archived" || status === "moved" || status === "deleted";

const toBriefItem = (item: WorkstreamItemRecord): BriefItem => ({
  ...item,
  updatedAt: toMillis(item.updatedAt),
});

function CollapsibleWorkstreamSection({
  heading,
  badge,
  actions,
  dataAttr,
  defaultCollapsed = false,
  children,
}: {
  readonly heading: ReactNode;
  readonly badge?: ReactNode;
  readonly actions?: ReactNode;
  readonly dataAttr: "summary" | "pull-requests";
  readonly defaultCollapsed?: boolean;
  readonly children: ReactNode;
}) {
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null);
  const collapsed = manualCollapsed ?? defaultCollapsed;
  return (
    <section
      data-workstream-summary={dataAttr === "summary" ? "true" : undefined}
      data-workstream-pull-requests={dataAttr === "pull-requests" ? "true" : undefined}
      className="flex flex-col gap-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={!collapsed}
            data-workstream-section-toggle={dataAttr}
            onClick={() => setManualCollapsed(!collapsed)}
            className="flex cursor-pointer items-center gap-1.5 rounded-sm text-xs font-semibold uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {collapsed ? (
              <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
            ) : (
              <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
            )}
            <span>{heading}</span>
          </button>
          {badge}
        </h2>
        {actions ? <div className="flex items-center gap-1.5">{actions}</div> : null}
      </div>
      {collapsed ? null : children}
    </section>
  );
}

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

function useReasonText() {
  const gt = useGT();
  return ({ reason, detail, person }: BriefLine): string | null => {
    switch (reason) {
      case "finished":
      case "blocked":
        return null;
      case "working":
        return gt`Working now`;
      case "paused":
        return gt`Stopped with more to do`;
      case "claimed":
        return person === null ? null : gt`${{ person }} has it`;
      case "failed":
        return gt`Last turn failed`;
      case "check-failing":
        return gt`Check fails`;
      case "waits-for-owner":
        return person === null ? gt`Waits for its owner` : gt`Waits for ${{ person }}`;
      case "asks-you":
        return detail === null ? gt`Waits for your answer` : null;
      case "in-review":
        return gt`Ready for review`;
    }
  };
}

interface ThreadRowActions {
  readonly threadsById: ReadonlyMap<string, WorkstreamLinkedThread>;
  readonly canUnlinkThread: (thread: WorkstreamLinkedThread) => boolean;
  readonly unlinkingThreadId: string | null;
  readonly onUnlinkThread: (threadId: string) => void;
}

function BriefLineList({
  lines,
  environmentIds,
  threadActions,
}: {
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly threadActions?: ThreadRowActions;
}) {
  const gt = useGT();
  const reasonText = useReasonText();
  return (
    <ul className="flex flex-col gap-1.5 ps-5 text-xs">
      {lines.map((line) => {
        const { source, title, detail } = line;
        const threadId = source.type === "thread" ? source.threadId : null;
        const environmentId = threadId === null ? undefined : environmentIds.get(threadId);
        const linkedThread =
          threadId === null || threadActions === undefined
            ? undefined
            : threadActions.threadsById.get(threadId);
        const canUnlink =
          linkedThread !== undefined &&
          threadActions !== undefined &&
          threadActions.canUnlinkThread(linkedThread);
        const reason = reasonText(line);
        return (
          <li key={`${source.type === "thread" ? source.threadId : source.itemId}:${line.reason}`}>
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                {threadId !== null && environmentId !== undefined ? (
                  <Link
                    to="/$environmentId/$threadId"
                    params={{ environmentId, threadId }}
                    className="min-w-0 truncate text-foreground hover:underline"
                    dir={textDirection(title)}
                  >
                    {title}
                  </Link>
                ) : (
                  <span className="min-w-0 truncate text-foreground" dir={textDirection(title)}>
                    {source.type === "thread" ? title : <WorkstreamMarkdown text={title} inline />}
                  </span>
                )}
                {linkedThread?.accessMode === "private" ? (
                  <Badge variant="outline" size="sm">
                    <LockIcon />
                    <T>Private</T>
                  </Badge>
                ) : null}
                {linkedThread?.branch ? (
                  <Badge variant="outline" size="sm">
                    <GitBranchIcon />
                    <span dir="ltr" className="max-w-40 truncate sm:max-w-64">
                      {linkedThread.branch}
                    </span>
                  </Badge>
                ) : null}
                {line.reason === "finished" &&
                linkedThread?.report &&
                linkedThread.report.status !== "settled" &&
                linkedThread.report.status !== "idle" ? (
                  <ThreadStatusBadge status={linkedThread.report.status} />
                ) : null}
                {reason === null ? null : (
                  <span className="shrink-0 text-2xs text-muted-foreground">{reason}</span>
                )}
              </div>
              {canUnlink && threadId !== null && threadActions !== undefined ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={threadActions.unlinkingThreadId === threadId}
                  aria-label={gt`Unlink thread`}
                  onClick={() => threadActions.onUnlinkThread(threadId)}
                >
                  <UnlinkIcon />
                </Button>
              ) : null}
            </div>
            {detail === null ? null : (
              <WorkstreamMarkdown
                text={detail}
                className="text-xs leading-relaxed text-muted-foreground"
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function BriefLines({
  label,
  icon,
  lines,
  environmentIds,
  threadActions,
}: {
  readonly label: ReactNode;
  readonly icon: ReactNode;
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly threadActions: ThreadRowActions;
}) {
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        {icon}
        {label}
      </h3>
      <BriefLineList lines={lines} environmentIds={environmentIds} threadActions={threadActions} />
    </div>
  );
}

function OtherLinkedThreads({
  label,
  threads,
  canUnlinkThread,
  unlinkingThreadId,
  onUnlinkThread,
}: {
  readonly label: ReactNode;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly canUnlinkThread: (thread: WorkstreamLinkedThread) => boolean;
  readonly unlinkingThreadId: string | null;
  readonly onUnlinkThread: (threadId: string) => void;
}) {
  const gt = useGT();
  if (threads.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <MessageSquareIcon aria-hidden className="size-3.5" />
        {label}
      </h3>
      <ul className="flex flex-col gap-1.5 ps-5 text-xs">
        {threads.map((thread) => {
          const canOpen = thread.myRole !== "none";
          const title = canOpen ? thread.title?.trim() || thread.threadId : gt`Private thread`;
          const canUnlink = canUnlinkThread(thread);
          const detail = canOpen ? thread.report?.recap?.done?.trim() || null : null;
          return (
            <li key={thread.threadId}>
              <div className="flex min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                  {canOpen ? null : (
                    <LockIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  {canOpen && thread.environmentId ? (
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId: thread.environmentId, threadId: thread.threadId }}
                      className="min-w-0 truncate text-foreground hover:underline"
                      dir={textDirection(title)}
                    >
                      {title}
                    </Link>
                  ) : (
                    <span className="min-w-0 truncate text-foreground" dir={textDirection(title)}>
                      {title}
                    </span>
                  )}
                  {canOpen && thread.accessMode === "private" ? (
                    <Badge variant="outline" size="sm">
                      <LockIcon />
                      <T>Private</T>
                    </Badge>
                  ) : null}
                  {canOpen && thread.branch ? (
                    <Badge variant="outline" size="sm">
                      <GitBranchIcon />
                      <span dir="ltr" className="max-w-40 truncate sm:max-w-64">
                        {thread.branch}
                      </span>
                    </Badge>
                  ) : null}
                  {canOpen && thread.report ? (
                    <ThreadStatusBadge status={thread.report.status} />
                  ) : null}
                </div>
                {canUnlink ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={unlinkingThreadId === thread.threadId}
                    aria-label={gt`Unlink thread`}
                    onClick={() => onUnlinkThread(thread.threadId)}
                  >
                    <UnlinkIcon />
                  </Button>
                ) : null}
              </div>
              {detail === null ? null : (
                <WorkstreamMarkdown
                  text={detail}
                  className="text-xs leading-relaxed text-muted-foreground"
                />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function CollapsibleDoneLines({
  lines,
  environmentIds,
  threadActions,
}: {
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly threadActions: ThreadRowActions;
}) {
  const [expanded, setExpanded] = useState(false);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={expanded}
        data-workstream-summary-done-toggle="true"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />
        <T>Done</T>
        <span className="text-2xs tabular-nums">{lines.length}</span>
        {expanded ? (
          <ChevronDownIcon aria-hidden className="size-3.5" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3.5" />
        )}
      </button>
      {expanded ? (
        <BriefLineList
          lines={lines}
          environmentIds={environmentIds}
          threadActions={threadActions}
        />
      ) : null}
    </div>
  );
}

function WorkstreamSummarySection({
  workstream,
  threads,
  items,
  canUnlinkThread,
  unlinkingThreadId,
  onUnlinkThread,
  linkThreadControl,
  quickThreadComposer,
}: {
  readonly workstream: WorkstreamSummary;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly items: ReadonlyArray<BriefItem>;
  readonly canUnlinkThread: (thread: WorkstreamLinkedThread) => boolean;
  readonly unlinkingThreadId: string | null;
  readonly onUnlinkThread: (threadId: string) => void;
  readonly linkThreadControl?: ReactNode;
  readonly quickThreadComposer?: ReactNode;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const visible = threads
    .filter(({ myRole }) => myRole !== "none")
    .map((thread) => ({ ...thread, title: thread.title?.trim() || thread.threadId }));
  const environmentIds = new Map(
    visible.flatMap(({ threadId, environmentId }) =>
      environmentId === null ? [] : [[threadId, environmentId] as const],
    ),
  );
  const threadsById = new Map(threads.map((thread) => [thread.threadId, thread] as const));
  const { inProgress, blocked, needsYou } = buildWorkstreamBrief(visible, items);
  const shownActiveThreadIds = new Set<string>();
  for (const line of [...needsYou, ...blocked, ...inProgress]) {
    if (line.source.type === "thread") {
      shownActiveThreadIds.add(line.source.threadId);
    }
  }
  const doneThreads: Array<WorkstreamLinkedThread> = [];
  const otherThreads: Array<WorkstreamLinkedThread> = [];
  for (const thread of threads) {
    if (shownActiveThreadIds.has(thread.threadId)) continue;
    if (thread.myRole !== "none" && isDoneThreadStatus(thread.report?.status)) {
      doneThreads.push(thread);
    } else {
      otherThreads.push(thread);
    }
  }
  const doneEntries: Array<BriefLine & { readonly at: number }> = [
    ...doneThreads.map((thread) => ({
      source: { type: "thread" as const, threadId: thread.threadId },
      title: thread.title?.trim() || thread.threadId,
      reason: "finished" as const,
      detail: thread.report?.recap?.done?.trim() || null,
      person: null,
      at: thread.report?.finishedAt ?? toMillis(thread.linkedAt),
    })),
    ...items
      .filter((item) => item.kind === "task" && item.status === "done")
      .map((item) => ({
        source: { type: "item" as const, itemId: item.id },
        title: item.title,
        reason: "finished" as const,
        detail: item.outcomeSummary?.trim() || null,
        person: item.claim?.displayName ?? null,
        at: item.completedAt ?? item.updatedAt,
      })),
  ];
  const doneLines: ReadonlyArray<BriefLine> = doneEntries
    .sort((a, b) => b.at - a.at)
    .map(({ at: _, ...line }) => line);
  const hasBriefLines = [doneLines, inProgress, blocked, needsYou].some(({ length }) => length > 0);
  const hasActiveLines = needsYou.length > 0 || blocked.length > 0 || inProgress.length > 0;
  const threadActions: ThreadRowActions = {
    threadsById,
    canUnlinkThread,
    unlinkingThreadId,
    onUnlinkThread,
  };

  return (
    <CollapsibleWorkstreamSection
      key={workstream.id}
      dataAttr="summary"
      heading={<T>Summary</T>}
      badge={
        threads.length > 0 ? (
          <Badge variant="secondary" size="sm">
            {gt`${plural(
              { count: threads.length },
              {
                one: part`${{ count: threads.length }} thread`,
                other: part`${{ count: threads.length }} threads`,
              },
            )}`}
          </Badge>
        ) : null
      }
      actions={
        <>
          {linkThreadControl}
          {hasBriefLines || visible.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => copyToClipboard(formatWorkstreamHandoff(workstream, visible, items))}
            >
              {isCopied ? <CheckIcon /> : <ClipboardCopyIcon />}
              {isCopied ? <T>Copied</T> : <T>Copy as handoff</T>}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-3.5 rounded-lg border border-border bg-card p-4">
        {quickThreadComposer}
        {!hasBriefLines && threads.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No threads linked to this workstream yet.</T>
          </p>
        ) : null}
        <BriefLines
          label={<T>Needs you</T>}
          icon={<HandIcon aria-hidden className="size-3.5 text-warning-foreground" />}
          lines={needsYou}
          environmentIds={environmentIds}
          threadActions={threadActions}
        />
        <BriefLines
          label={<T>Blocked</T>}
          icon={<CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />}
          lines={blocked}
          environmentIds={environmentIds}
          threadActions={threadActions}
        />
        <BriefLines
          label={<T>In progress</T>}
          icon={<CircleDotIcon aria-hidden className="size-3.5 text-info-foreground" />}
          lines={inProgress}
          environmentIds={environmentIds}
          threadActions={threadActions}
        />
        <OtherLinkedThreads
          label={hasActiveLines ? <T>Other threads</T> : <T>Threads</T>}
          threads={otherThreads}
          canUnlinkThread={canUnlinkThread}
          unlinkingThreadId={unlinkingThreadId}
          onUnlinkThread={onUnlinkThread}
        />
        <CollapsibleDoneLines
          key={workstream.id}
          lines={doneLines}
          environmentIds={environmentIds}
          threadActions={threadActions}
        />
      </div>
    </CollapsibleWorkstreamSection>
  );
}

function PullRequestRow({
  pullRequest,
  environmentIds,
}: {
  readonly pullRequest: WorkstreamPullRequest;
  readonly environmentIds: ReadonlyMap<string, string>;
}) {
  const m = useMessages();
  const { url, repository, number, title, state, isDraft, review, threads } = pullRequest;
  const reference = `${repository}#${number}`;
  const checks =
    state === "open" && pullRequest.checks !== null
      ? pullRequestChecksStatePresentation(pullRequest.checks, m)
      : null;
  const explicitThreads = threads.flatMap((thread) => {
    const environmentId = environmentIds.get(thread.threadId);
    return environmentId ? [{ environmentId, threadId: thread.threadId, title: thread.title }] : [];
  });
  return (
    <li className="flex items-center gap-2 px-3 py-2 text-xs">
      {state === null ? (
        <PullRequestGlyph.pullRequest
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground"
        />
      ) : (
        <PullRequestStateGlyph state={state} isDraft={isDraft} />
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="min-w-0 truncate font-medium text-foreground hover:underline"
          dir={textDirection(title ?? reference)}
        >
          {title ?? reference}
        </a>
        <span className="truncate text-2xs text-muted-foreground">
          {[...(title === null ? [] : [reference]), ...threads.map((thread) => thread.title)].join(
            " · ",
          )}
        </span>
      </div>
      {state === "open" && review !== null ? (
        <span className="shrink-0 text-2xs text-muted-foreground">
          <PullRequestReviewDecisionGlyph decision={review} labeled />
        </span>
      ) : null}
      {checks ? (
        <SharedTooltipTrigger
          render={<span className="inline-flex shrink-0" />}
          label={checks.label}
        >
          <checks.Icon
            role="img"
            aria-label={checks.label}
            className={cn("size-3.5", checks.toneClassName)}
          />
        </SharedTooltipTrigger>
      ) : null}
      <PullRequestOpenThreadButton
        threads={explicitThreads}
        target={{ url, repository, number }}
        showLabel
      />
    </li>
  );
}

function CollapsiblePullRequestGroup({
  label,
  icon,
  pullRequests,
  environmentIds,
  dataToggleAttr,
  borderTop = true,
}: {
  readonly label: ReactNode;
  readonly icon: ReactNode;
  readonly pullRequests: ReadonlyArray<WorkstreamPullRequest>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly dataToggleAttr: "closed" | "unknown";
  readonly borderTop?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  if (pullRequests.length === 0) return null;
  return (
    <div className={cn("flex flex-col", borderTop && "border-t border-border")}>
      <button
        type="button"
        aria-expanded={expanded}
        data-workstream-pull-requests-closed-toggle={
          dataToggleAttr === "closed" ? "true" : undefined
        }
        data-workstream-pull-requests-unknown-toggle={
          dataToggleAttr === "unknown" ? "true" : undefined
        }
        onClick={() => setExpanded((value) => !value)}
        className="flex w-fit cursor-pointer items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {icon}
        {label}
        <span className="text-2xs tabular-nums">{pullRequests.length}</span>
        {expanded ? (
          <ChevronDownIcon aria-hidden className="size-3.5" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3.5" />
        )}
      </button>
      {expanded ? (
        <ul className="flex flex-col divide-y divide-border border-t border-border">
          {pullRequests.map((pullRequest) => (
            <PullRequestRow
              key={pullRequest.url}
              pullRequest={pullRequest}
              environmentIds={environmentIds}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function WorkstreamPullRequestsSection({
  workstreamId,
  pullRequests,
  environmentIds,
}: {
  readonly workstreamId: string;
  readonly pullRequests: ReadonlyArray<WorkstreamPullRequest>;
  readonly environmentIds: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const openPullRequests = pullRequests.filter(({ state }) => state === "open");
  const unknownPullRequests = pullRequests.filter(({ state }) => state === null);
  const closedPullRequests = pullRequests.filter(
    ({ state }) => state === "merged" || state === "closed",
  );
  const open = openPullRequests.length;
  if (pullRequests.length === 0) return null;
  const hasMerged = closedPullRequests.some(({ state }) => state === "merged");
  const hasClosed = closedPullRequests.some(({ state }) => state === "closed");
  const closedLabel =
    hasMerged && hasClosed ? <T>Merged &amp; closed</T> : hasMerged ? <T>Merged</T> : <T>Closed</T>;
  return (
    <CollapsibleWorkstreamSection
      key={workstreamId}
      dataAttr="pull-requests"
      defaultCollapsed={open === 0}
      heading={<T>Pull requests</T>}
      badge={
        <>
          <Badge variant="secondary" size="sm">
            {pullRequests.length}
          </Badge>
          {open > 0 ? (
            <Badge variant="info" size="sm">
              {gt`${plural(
                { count: open },
                { one: part`${{ count: open }} open`, other: part`${{ count: open }} open` },
              )}`}
            </Badge>
          ) : null}
        </>
      }
    >
      <div className="max-h-80 overflow-y-auto rounded-lg border border-border bg-card">
        {open > 0 ? (
          <>
            <ul className="flex flex-col divide-y divide-border">
              {openPullRequests.map((pullRequest) => (
                <PullRequestRow
                  key={pullRequest.url}
                  pullRequest={pullRequest}
                  environmentIds={environmentIds}
                />
              ))}
            </ul>
            <CollapsiblePullRequestGroup
              key={`${workstreamId}:unknown`}
              dataToggleAttr="unknown"
              label={<T>Status unknown</T>}
              icon={
                <PullRequestGlyph.pullRequest
                  aria-hidden
                  className="size-3.5 text-muted-foreground"
                />
              }
              pullRequests={unknownPullRequests}
              environmentIds={environmentIds}
            />
            <CollapsiblePullRequestGroup
              key={`${workstreamId}:closed`}
              dataToggleAttr="closed"
              label={closedLabel}
              icon={<CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />}
              pullRequests={closedPullRequests}
              environmentIds={environmentIds}
            />
          </>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {[...unknownPullRequests, ...closedPullRequests].map((pullRequest) => (
              <PullRequestRow
                key={pullRequest.url}
                pullRequest={pullRequest}
                environmentIds={environmentIds}
              />
            ))}
          </ul>
        )}
      </div>
    </CollapsibleWorkstreamSection>
  );
}

/** Where the workstream stands, from what its threads reported and what people filed. */
export function WorkstreamBriefSections({
  workstream,
  threads,
  items,
  canUnlinkThread,
  unlinkingThreadId,
  onUnlinkThread,
  linkThreadControl,
  quickThreadComposer,
}: {
  readonly workstream: WorkstreamSummary;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly items: ReadonlyArray<WorkstreamItemRecord>;
  readonly canUnlinkThread: (thread: WorkstreamLinkedThread) => boolean;
  readonly unlinkingThreadId: string | null;
  readonly onUnlinkThread: (threadId: string) => void;
  readonly linkThreadControl?: ReactNode;
  readonly quickThreadComposer?: ReactNode;
}) {
  const activeCoordinatorThreadId =
    workstream.coordinator && workstream.coordinator.leaseState !== "released"
      ? workstream.coordinator.threadId
      : null;
  const memberThreads = threads.filter(
    (thread) =>
      thread.threadId !== activeCoordinatorThreadId &&
      !isWorkstreamCoordinatorThreadId(thread.threadId),
  );
  const visible = memberThreads
    .filter(({ myRole }) => myRole !== "none")
    .map((thread) => ({ ...thread, title: thread.title?.trim() || thread.threadId }));
  const environmentIds = new Map(
    visible.flatMap(({ threadId, environmentId }) =>
      environmentId === null ? [] : [[threadId, environmentId] as const],
    ),
  );
  return (
    <>
      <WorkstreamSummarySection
        workstream={workstream}
        threads={memberThreads}
        items={items.filter(({ filingState }) => filingState !== "pending").map(toBriefItem)}
        canUnlinkThread={canUnlinkThread}
        unlinkingThreadId={unlinkingThreadId}
        onUnlinkThread={onUnlinkThread}
        linkThreadControl={linkThreadControl}
        quickThreadComposer={quickThreadComposer}
      />
      <WorkstreamPullRequestsSection
        workstreamId={workstream.id}
        pullRequests={workstreamPullRequests(visible)}
        environmentIds={environmentIds}
      />
    </>
  );
}
