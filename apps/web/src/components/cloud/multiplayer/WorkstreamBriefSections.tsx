import {
  buildWorkstreamHomeData,
  type WorkstreamHomeData,
  type WorkstreamHomeEntry,
  type WorkstreamHomeSectionFilter,
} from "@t3tools/client-runtime/workstreams";
import {
  formatWorkstreamHandoff,
  type BriefLine,
  type WorkstreamPullRequest,
} from "@t3tools/shared/workstreamBrief";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  ClipboardCopyIcon,
  HandIcon,
  ListTodoIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import { PullRequestLink } from "../../entityLinks/EntityLink";
import { PullRequestOpenThreadButton } from "../../pullRequest/PullRequestOpenThreadButton";
import { PullRequestReviewDecisionGlyph } from "../../pullRequest/pullRequestPresentation";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import type {
  WorkstreamItemRecord,
  WorkstreamLinkedThread,
  WorkstreamSummary,
} from "./multiplayerApi";
import { useWorkstreamPullRequest } from "./useWorkstreamPullRequest";
import { WorkstreamItemTitle } from "./WorkstreamItemTitle";
import { RichText } from "../../RichText";
import {
  WorkstreamPullRequestChecks,
  WorkstreamPullRequestGlyph,
} from "./WorkstreamPullRequestGlyphs";
import { WorkstreamThreadRow } from "./WorkstreamThreadRow";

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

function useItemReasonText() {
  const gt = useGT();
  return ({ reason, person }: BriefLine): string | null => {
    switch (reason) {
      case "claimed":
        return person === null ? null : gt`${{ person }} has it`;
      case "check-failing":
        return gt`Check fails`;
      case "in-review":
        return gt`Ready for review`;
      default:
        // The detail says it, or the reason is one of a thread, which shows a badge instead.
        return null;
    }
  };
}

/** A task or check people filed, which has no thread of its own to show. */
function ItemRow({
  line,
  workstreamId,
}: {
  readonly line: BriefLine;
  readonly workstreamId: string;
}) {
  const reason = useItemReasonText()(line);
  const { detail } = line;
  return (
    <li className="flex gap-2 px-3 py-2 text-xs">
      <ListTodoIcon aria-hidden className="mt-px size-3.5 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <WorkstreamItemTitle
            line={line}
            workstreamId={workstreamId}
            className="min-w-0 truncate"
          />
          {reason === null ? null : (
            <span className="shrink-0 text-2xs text-muted-foreground">{reason}</span>
          )}
        </div>
        {detail === null ? null : (
          <RichText
            text={detail}
            className="max-w-3xl text-xs leading-relaxed text-muted-foreground"
          />
        )}
      </div>
    </li>
  );
}

interface ThreadRowActions {
  readonly expandedThreadIds: ReadonlySet<string>;
  readonly onToggleThread: (threadId: string) => void;
  readonly canUnlinkThread: (thread: WorkstreamLinkedThread) => boolean;
  readonly unlinkingThreadId: string | null;
  readonly onUnlinkThread: (threadId: string) => void;
}

function SummaryGroup({
  workstreamId,
  label,
  icon,
  entries,
  threadActions,
  collapse,
}: {
  readonly workstreamId: string;
  readonly label: ReactNode;
  readonly icon: ReactNode;
  readonly entries: ReadonlyArray<WorkstreamHomeEntry>;
  readonly threadActions: ThreadRowActions;
  /** For a group that stays closed until someone wants it. */
  readonly collapse?: { readonly forceExpanded: boolean } | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  if (entries.length === 0) return null;
  const forceExpanded = collapse === undefined || collapse.forceExpanded;
  const isExpanded = forceExpanded || expanded;
  const heading = (
    <>
      {icon}
      {label}
      <span className="text-2xs font-normal text-muted-foreground tabular-nums">
        {entries.length}
      </span>
    </>
  );
  return (
    <section className="border-t border-border first:border-t-0">
      <h3 className="bg-muted/40 text-xs font-medium text-foreground">
        {collapse === undefined ? (
          <span className="flex items-center gap-1.5 px-3 py-1.5">{heading}</span>
        ) : (
          <button
            type="button"
            disabled={forceExpanded}
            aria-expanded={isExpanded}
            data-workstream-summary-done-toggle="true"
            onClick={() => setExpanded((value) => !value)}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 transition-colors enabled:cursor-pointer enabled:hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {heading}
            {forceExpanded ? null : isExpanded ? (
              <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
            ) : (
              <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
            )}
          </button>
        )}
      </h3>
      {isExpanded ? (
        <ul className="divide-y divide-border/60 border-t border-border/60">
          {entries.map((entry) => {
            if (entry.type === "item") {
              const { source, reason } = entry.line;
              const id = source.type === "item" ? source.itemId : source.threadId;
              return (
                <ItemRow key={`${id}:${reason}`} line={entry.line} workstreamId={workstreamId} />
              );
            }
            const { thread } = entry;
            return (
              <WorkstreamThreadRow
                key={thread.threadId}
                workstreamId={workstreamId}
                entry={entry}
                isExpanded={threadActions.expandedThreadIds.has(thread.threadId)}
                onToggle={() => threadActions.onToggleThread(thread.threadId)}
                canUnlink={threadActions.canUnlinkThread(thread)}
                isUnlinking={threadActions.unlinkingThreadId === thread.threadId}
                onUnlink={() => threadActions.onUnlinkThread(thread.threadId)}
              />
            );
          })}
        </ul>
      ) : null}
    </section>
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
    needsYou,
    blocked,
    inProgress,
    done,
    otherThreads,
    hasAnySummaryContent,
    hasFiltersApplied,
    autoExpandDone,
  } = data;
  // Kept above the groups, so that a thread stays open when its state moves it to another one.
  const [expandedThreadIds, setExpandedThreadIds] = useState<ReadonlySet<string>>(new Set());
  const hasActiveEntries = needsYou.length + blocked.length + inProgress.length > 0;
  const hasEntries = hasActiveEntries || done.length + otherThreads.length > 0;
  const threadActions: ThreadRowActions = {
    expandedThreadIds,
    onToggleThread: (threadId) =>
      setExpandedThreadIds((current) => {
        const next = new Set(current);
        if (!next.delete(threadId)) next.add(threadId);
        return next;
      }),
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
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {quickThreadComposer}
        {hasEntries ? null : hasFiltersApplied ? (
          <div className="flex items-center justify-between gap-2 border-t border-border p-3 text-xs text-muted-foreground first:border-t-0">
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
          <p className="border-t border-border p-3 text-xs text-muted-foreground first:border-t-0">
            <T>No threads linked to this workstream yet.</T>
          </p>
        ) : null}
        <SummaryGroup
          workstreamId={workstream.id}
          label={<T>Needs you</T>}
          icon={<HandIcon aria-hidden className="size-3.5 text-warning-foreground" />}
          entries={needsYou}
          threadActions={threadActions}
        />
        <SummaryGroup
          workstreamId={workstream.id}
          label={<T>Blocked</T>}
          icon={<CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />}
          entries={blocked}
          threadActions={threadActions}
        />
        <SummaryGroup
          workstreamId={workstream.id}
          label={<T>In progress</T>}
          icon={<CircleDotIcon aria-hidden className="size-3.5 text-info-foreground" />}
          entries={inProgress}
          threadActions={threadActions}
        />
        <SummaryGroup
          workstreamId={workstream.id}
          label={hasActiveEntries ? <T>Other threads</T> : <T>Threads</T>}
          icon={<MessageSquareIcon aria-hidden className="size-3.5 text-muted-foreground" />}
          entries={otherThreads}
          threadActions={threadActions}
        />
        <SummaryGroup
          key={workstream.id}
          workstreamId={workstream.id}
          label={<T>Done</T>}
          icon={<CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />}
          entries={done}
          threadActions={threadActions}
          collapse={{ forceExpanded: autoExpandDone }}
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
  const { url, repository, number, title, state, review, threads } = pullRequest;
  const reference = `${repository}#${number}`;
  const explicitThreads = threads.flatMap((thread) => {
    const environmentId = environmentIds.get(thread.threadId);
    return environmentId ? [{ environmentId, threadId: thread.threadId, title: thread.title }] : [];
  });
  const { isActive, linkProps } = useWorkstreamPullRequest(
    pullRequest,
    explicitThreads.map(({ environmentId }) => environmentId),
  );
  return (
    <li
      className={cn(
        "flex items-center gap-2 px-3 py-2 text-xs transition-colors hover:bg-accent/40",
        isActive && "bg-accent/60",
      )}
    >
      <PullRequestLink
        {...linkProps}
        className="group flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <WorkstreamPullRequestGlyph pullRequest={pullRequest} />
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
      </PullRequestLink>
      {state === "open" && review !== null ? (
        <span className="shrink-0 text-2xs text-muted-foreground">
          <PullRequestReviewDecisionGlyph decision={review} labeled />
        </span>
      ) : null}
      <WorkstreamPullRequestChecks pullRequest={pullRequest} />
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
