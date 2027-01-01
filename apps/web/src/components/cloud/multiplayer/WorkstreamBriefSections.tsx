import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  buildWorkstreamHomeData,
  type WorkstreamHomeData,
  type WorkstreamHomeSectionFilter,
} from "@t3tools/client-runtime/workstreams";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkstreamThreadStatus } from "@t3tools/contracts/workstreams";
import {
  formatWorkstreamHandoff,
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
import { useContext, useState, type MouseEvent, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { pullRequestLinkPanelTarget, useOpenPrLink } from "~/lib/openPullRequestLink";
import { cn } from "~/lib/utils";
import {
  selectActiveRightPanelSurface,
  useRightPanelStore,
  type PullRequestSurface,
} from "~/rightPanelStore";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { textDirection } from "~/textDirection";
import { preloadPullRequestDetailPanel } from "../../chat/rightPanelSurfacePreload";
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
import { WorkstreamPanelRefContext } from "./WorkstreamPullRequestPanel";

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

/** Opens what the line is about: its thread, or its task in the Tasks tab. */
function BriefLineTitle({
  line: { source, title, reason },
  workstreamId,
  environmentId,
}: {
  readonly line: BriefLine;
  readonly workstreamId: string;
  readonly environmentId: string | undefined;
}) {
  const dir = textDirection(title);
  if (source.type === "thread") {
    return environmentId === undefined ? (
      <span className="min-w-0 truncate text-foreground" dir={dir}>
        {title}
      </span>
    ) : (
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId, threadId: source.threadId }}
        className="min-w-0 truncate text-foreground hover:underline"
        dir={dir}
      >
        {title}
      </Link>
    );
  }
  // No tab lists checks, so there is nowhere to take the reader.
  if (reason === "check-failing") {
    return (
      <span className="min-w-0 truncate text-foreground" dir={dir}>
        <WorkstreamMarkdown text={title} inline />
      </span>
    );
  }
  return (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId }}
      search={{ item: source.itemId }}
      // Like the tabs, this moves within the page, so Back still leaves it.
      replace
      className="min-w-0 truncate text-foreground hover:underline"
      dir={dir}
    >
      <WorkstreamMarkdown text={title} inline inert />
    </Link>
  );
}

function BriefLineList({
  workstreamId,
  lines,
  environmentIds,
  threadActions,
}: {
  readonly workstreamId: string;
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly threadActions?: ThreadRowActions;
}) {
  const gt = useGT();
  const reasonText = useReasonText();
  return (
    <ul className="flex flex-col gap-1.5 ps-5 text-xs">
      {lines.map((line) => {
        const { source, detail } = line;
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
                <BriefLineTitle
                  line={line}
                  workstreamId={workstreamId}
                  environmentId={environmentId}
                />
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
  workstreamId,
  label,
  icon,
  lines,
  environmentIds,
  threadActions,
}: {
  readonly workstreamId: string;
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
      <BriefLineList
        workstreamId={workstreamId}
        lines={lines}
        environmentIds={environmentIds}
        threadActions={threadActions}
      />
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
  workstreamId,
  lines,
  environmentIds,
  threadActions,
  forceExpanded = false,
}: {
  readonly workstreamId: string;
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly threadActions: ThreadRowActions;
  readonly forceExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const isExpanded = forceExpanded || expanded;
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        disabled={forceExpanded}
        aria-expanded={isExpanded}
        data-workstream-summary-done-toggle="true"
        onClick={() => {
          if (forceExpanded) return;
          setExpanded((value) => !value);
        }}
        className={cn(
          "flex w-fit items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors",
          !forceExpanded && "cursor-pointer hover:text-foreground",
        )}
      >
        <CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />
        <T>Done</T>
        <span className="text-2xs tabular-nums">{lines.length}</span>
        {forceExpanded ? null : isExpanded ? (
          <ChevronDownIcon aria-hidden className="size-3.5" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3.5" />
        )}
      </button>
      {isExpanded ? (
        <BriefLineList
          workstreamId={workstreamId}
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
  data,
  canUnlinkThread,
  unlinkingThreadId,
  onUnlinkThread,
  linkThreadControl,
  quickThreadComposer,
  onClearFilters,
}: {
  readonly workstream: WorkstreamSummary;
  readonly data: WorkstreamHomeData;
  readonly canUnlinkThread: (thread: WorkstreamLinkedThread) => boolean;
  readonly unlinkingThreadId: string | null;
  readonly onUnlinkThread: (threadId: string) => void;
  readonly linkThreadControl?: ReactNode;
  readonly quickThreadComposer?: ReactNode;
  readonly onClearFilters?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const {
    memberThreads: threads,
    visible,
    briefItems: items,
    environmentIds,
    threadsById,
    needsYou,
    blocked,
    inProgress,
    doneLines,
    otherThreads,
    hasAnySummaryContent,
    hasFiltersApplied,
    autoExpandDone,
  } = data;
  const hasVisibleLines =
    needsYou.length > 0 ||
    blocked.length > 0 ||
    inProgress.length > 0 ||
    doneLines.length > 0 ||
    otherThreads.length > 0;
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
          {hasAnySummaryContent || visible.length > 0 ? (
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
        {!hasVisibleLines ? (
          hasFiltersApplied ? (
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                <T>No summary items match the current search or filters.</T>
              </span>
              {onClearFilters ? (
                <Button type="button" size="xs" variant="ghost-muted" onClick={onClearFilters}>
                  <T>Clear filters</T>
                </Button>
              ) : null}
            </div>
          ) : threads.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No threads linked to this workstream yet.</T>
            </p>
          ) : null
        ) : null}
        <BriefLines
          workstreamId={workstream.id}
          label={<T>Needs you</T>}
          icon={<HandIcon aria-hidden className="size-3.5 text-warning-foreground" />}
          lines={needsYou}
          environmentIds={environmentIds}
          threadActions={threadActions}
        />
        <BriefLines
          workstreamId={workstream.id}
          label={<T>Blocked</T>}
          icon={<CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />}
          lines={blocked}
          environmentIds={environmentIds}
          threadActions={threadActions}
        />
        <BriefLines
          workstreamId={workstream.id}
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
          workstreamId={workstream.id}
          lines={doneLines}
          environmentIds={environmentIds}
          threadActions={threadActions}
          forceExpanded={autoExpandDone}
        />
      </div>
    </CollapsibleWorkstreamSection>
  );
}

function matchesPullRequestSurface(
  surface: PullRequestSurface,
  pullRequest: Pick<WorkstreamPullRequest, "url" | "repository" | "number">,
): boolean {
  if (surface.url === pullRequest.url) return true;
  if (
    surface.number !== pullRequest.number ||
    surface.repository.toLowerCase() !== pullRequest.repository.toLowerCase()
  ) {
    return false;
  }
  const link = sourceControlClients.parseChangeRequestUrl(pullRequest.url)?.link;
  const pullRequestHost = (link?.authority ?? link?.host)?.toLowerCase();
  return (
    surface.host === undefined ||
    pullRequestHost === undefined ||
    surface.host.toLowerCase() === pullRequestHost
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
  const panelRef = useContext(WorkstreamPanelRefContext);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const openPrLink = useOpenPrLink(undefined, panelRef ?? undefined);
  const { url, repository, number, title, state, isDraft, review, threads } = pullRequest;
  const reference = `${repository}#${number}`;
  const isActive = useRightPanelStore((store) => {
    const surface = selectActiveRightPanelSurface(store.byThreadKey, panelRef);
    return surface?.kind === "pull-request" && matchesPullRequestSurface(surface, pullRequest);
  });
  const checks =
    state === "open" && pullRequest.checks !== null
      ? pullRequestChecksStatePresentation(pullRequest.checks, m)
      : null;
  const explicitThreads = threads.flatMap((thread) => {
    const environmentId = environmentIds.get(thread.threadId);
    return environmentId ? [{ environmentId, threadId: thread.threadId, title: thread.title }] : [];
  });
  const handleOpenPullRequest = (event: MouseEvent<HTMLAnchorElement>) => {
    // Prefer a linked thread's own environment when it is connected with this repository;
    // otherwise leave environment unset so teammates' PRs resolve through the viewer's client.
    const preferredEnvironmentId = explicitThreads
      .map((thread) => EnvironmentId.make(thread.environmentId))
      .find(
        (environmentId) =>
          pullRequestLinkPanelTarget({
            url,
            environmentId,
            projectId: undefined,
            primaryEnvironmentId,
            lendHostProject: false,
          }) !== null,
      );
    openPrLink(event, url, undefined, preferredEnvironmentId);
  };
  return (
    <li
      className={cn(
        "flex items-center gap-2 px-3 py-2 text-xs transition-colors hover:bg-accent/40",
        isActive && "bg-accent/60",
      )}
    >
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        aria-current={isActive ? "true" : undefined}
        onPointerEnter={preloadPullRequestDetailPanel}
        onFocus={preloadPullRequestDetailPanel}
        onClick={handleOpenPullRequest}
        className="group flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {state === null ? (
          <PullRequestGlyph.pullRequest
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        ) : (
          <PullRequestStateGlyph state={state} isDraft={isDraft} />
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span
            className="min-w-0 truncate font-medium text-foreground group-hover:underline"
            dir={textDirection(title ?? reference)}
          >
            {title ?? reference}
          </span>
          <span className="truncate text-2xs text-muted-foreground">
            {[
              ...(title === null ? [] : [reference]),
              ...threads.map((thread) => thread.title),
            ].join(" · ")}
          </span>
        </span>
      </a>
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
  forceExpanded = false,
}: {
  readonly label: ReactNode;
  readonly icon: ReactNode;
  readonly pullRequests: ReadonlyArray<WorkstreamPullRequest>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly dataToggleAttr: "closed" | "unknown";
  readonly borderTop?: boolean;
  readonly forceExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const isExpanded = forceExpanded || expanded;
  if (pullRequests.length === 0) return null;
  return (
    <div className={cn("flex flex-col", borderTop && "border-t border-border")}>
      <button
        type="button"
        disabled={forceExpanded}
        aria-expanded={isExpanded}
        data-workstream-pull-requests-closed-toggle={
          dataToggleAttr === "closed" ? "true" : undefined
        }
        data-workstream-pull-requests-unknown-toggle={
          dataToggleAttr === "unknown" ? "true" : undefined
        }
        onClick={() => {
          if (forceExpanded) return;
          setExpanded((value) => !value);
        }}
        className={cn(
          "flex w-fit items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          !forceExpanded && "cursor-pointer hover:text-foreground",
        )}
      >
        {icon}
        {label}
        <span className="text-2xs tabular-nums">{pullRequests.length}</span>
        {forceExpanded ? null : isExpanded ? (
          <ChevronDownIcon aria-hidden className="size-3.5" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3.5" />
        )}
      </button>
      {isExpanded ? (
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
  forceExpanded = false,
}: {
  readonly workstreamId: string;
  readonly pullRequests: ReadonlyArray<WorkstreamPullRequest>;
  readonly environmentIds: ReadonlyMap<string, string>;
  readonly forceExpanded?: boolean;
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
      defaultCollapsed={!forceExpanded && open === 0}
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
              forceExpanded={forceExpanded}
            />
            <CollapsiblePullRequestGroup
              key={`${workstreamId}:closed`}
              dataToggleAttr="closed"
              label={closedLabel}
              icon={<CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />}
              pullRequests={closedPullRequests}
              environmentIds={environmentIds}
              forceExpanded={forceExpanded}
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
  homeData,
  canUnlinkThread,
  unlinkingThreadId,
  onUnlinkThread,
  linkThreadControl,
  quickThreadComposer,
  searchQuery,
  sectionFilters,
  onClearFilters,
}: {
  readonly workstream: WorkstreamSummary;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly items: ReadonlyArray<WorkstreamItemRecord>;
  readonly homeData?: WorkstreamHomeData | undefined;
  readonly canUnlinkThread: (thread: WorkstreamLinkedThread) => boolean;
  readonly unlinkingThreadId: string | null;
  readonly onUnlinkThread: (threadId: string) => void;
  readonly linkThreadControl?: ReactNode;
  readonly quickThreadComposer?: ReactNode;
  readonly searchQuery?: string | undefined;
  readonly sectionFilters?: ReadonlySet<WorkstreamHomeSectionFilter> | undefined;
  readonly onClearFilters?: (() => void) | undefined;
}) {
  const data =
    homeData ??
    buildWorkstreamHomeData(workstream, threads, items, {
      searchQuery,
      sectionFilters,
    });
  return (
    <>
      <WorkstreamSummarySection
        workstream={workstream}
        data={data}
        canUnlinkThread={canUnlinkThread}
        unlinkingThreadId={unlinkingThreadId}
        onUnlinkThread={onUnlinkThread}
        linkThreadControl={linkThreadControl}
        quickThreadComposer={quickThreadComposer}
        onClearFilters={onClearFilters}
      />
      <WorkstreamPullRequestsSection
        workstreamId={workstream.id}
        pullRequests={data.pullRequests}
        environmentIds={data.environmentIds}
        forceExpanded={data.autoExpandPullRequests}
      />
    </>
  );
}
