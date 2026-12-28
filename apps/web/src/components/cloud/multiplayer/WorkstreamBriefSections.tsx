import {
  buildWorkstreamBrief,
  formatWorkstreamHandoff,
  workstreamPullRequests,
  type BriefItem,
  type BriefLine,
  type BriefThread,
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
  HandIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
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

const toMillis = (at: string | number | undefined) =>
  typeof at === "string" ? Date.parse(at) : (at ?? 0);

const toBriefItem = (item: WorkstreamItemRecord): BriefItem => ({
  ...item,
  updatedAt: toMillis(item.updatedAt),
});

function SectionHeading({ children }: { readonly children: ReactNode }) {
  return (
    <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
      {children}
    </h2>
  );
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

function BriefLineList({
  lines,
  environmentIds,
}: {
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
}) {
  const reasonText = useReasonText();
  return (
    <ul className="flex flex-col gap-1.5 ps-5 text-xs">
      {lines.map((line) => {
        const { source, title, detail } = line;
        const threadId = source.type === "thread" ? source.threadId : null;
        const environmentId = threadId === null ? undefined : environmentIds.get(threadId);
        const reason = reasonText(line);
        return (
          <li key={`${source.type === "thread" ? source.threadId : source.itemId}:${line.reason}`}>
            <div className="flex min-w-0 items-baseline gap-2">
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
                  {title}
                </span>
              )}
              {reason === null ? null : (
                <span className="shrink-0 text-2xs text-muted-foreground">{reason}</span>
              )}
            </div>
            {detail === null ? null : (
              <p
                className="leading-relaxed break-words text-muted-foreground"
                dir={textDirection(detail)}
              >
                {detail}
              </p>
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
}: {
  readonly label: ReactNode;
  readonly icon: ReactNode;
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
}) {
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        {icon}
        {label}
      </h3>
      <BriefLineList lines={lines} environmentIds={environmentIds} />
    </div>
  );
}

function CollapsibleDoneLines({
  lines,
  environmentIds,
}: {
  readonly lines: ReadonlyArray<BriefLine>;
  readonly environmentIds: ReadonlyMap<string, string>;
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
      {expanded ? <BriefLineList lines={lines} environmentIds={environmentIds} /> : null}
    </div>
  );
}

function WorkstreamSummarySection({
  workstream,
  threads,
  items,
  environmentIds,
}: {
  readonly workstream: WorkstreamSummary;
  readonly threads: ReadonlyArray<BriefThread>;
  readonly items: ReadonlyArray<BriefItem>;
  readonly environmentIds: ReadonlyMap<string, string>;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const { done, inProgress, blocked, needsYou } = buildWorkstreamBrief(threads, items);
  const isEmpty = [done, inProgress, blocked, needsYou].every(({ length }) => length === 0);
  if (isEmpty && threads.length === 0) return null;

  return (
    <section
      data-workstream-summary="true"
      className="flex flex-col gap-3.5 rounded-lg border border-border bg-card p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <SectionHeading>
          <T>Summary</T>
        </SectionHeading>
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          onClick={() => copyToClipboard(formatWorkstreamHandoff(workstream, threads, items))}
        >
          {isCopied ? <CheckIcon /> : <ClipboardCopyIcon />}
          {isCopied ? <T>Copied</T> : <T>Copy as handoff</T>}
        </Button>
      </div>
      {isEmpty ? (
        <p className="text-xs text-muted-foreground">
          <T>Nothing to report yet. The summary updates when a linked thread finishes a turn.</T>
        </p>
      ) : null}
      <BriefLines
        label={<T>Needs you</T>}
        icon={<HandIcon aria-hidden className="size-3.5 text-warning-foreground" />}
        lines={needsYou}
        environmentIds={environmentIds}
      />
      <BriefLines
        label={<T>Blocked</T>}
        icon={<CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />}
        lines={blocked}
        environmentIds={environmentIds}
      />
      <BriefLines
        label={<T>In progress</T>}
        icon={<CircleDotIcon aria-hidden className="size-3.5 text-info-foreground" />}
        lines={inProgress}
        environmentIds={environmentIds}
      />
      <CollapsibleDoneLines key={workstream.id} lines={done} environmentIds={environmentIds} />
    </section>
  );
}

function PullRequestRow({ pullRequest }: { readonly pullRequest: WorkstreamPullRequest }) {
  const m = useMessages();
  const { url, repository, number, title, state, isDraft, review, threads } = pullRequest;
  const reference = `${repository}#${number}`;
  const checks =
    state === "open" && pullRequest.checks !== null
      ? pullRequestChecksStatePresentation(pullRequest.checks, m)
      : null;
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
    </li>
  );
}

function WorkstreamPullRequestsSection({
  pullRequests,
}: {
  readonly pullRequests: ReadonlyArray<WorkstreamPullRequest>;
}) {
  const gt = useGT();
  const open = pullRequests.filter(({ state }) => state === "open").length;
  if (pullRequests.length === 0) return null;
  return (
    <section data-workstream-pull-requests="true" className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <SectionHeading>
          <T>Pull requests</T>
        </SectionHeading>
        <Badge variant="secondary" size="sm">
          {gt`${plural(
            { count: open },
            { one: part`${{ count: open }} open`, other: part`${{ count: open }} open` },
          )}`}
        </Badge>
      </div>
      <ul className="flex max-h-80 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card">
        {pullRequests.map((pullRequest) => (
          <PullRequestRow key={pullRequest.url} pullRequest={pullRequest} />
        ))}
      </ul>
    </section>
  );
}

/** Where the workstream stands, from what its threads reported and what people filed. */
export function WorkstreamBriefSections({
  workstream,
  threads,
  items,
}: {
  readonly workstream: WorkstreamSummary;
  readonly threads: ReadonlyArray<WorkstreamLinkedThread>;
  readonly items: ReadonlyArray<WorkstreamItemRecord>;
}) {
  const visible = threads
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
        threads={visible}
        items={items.filter(({ filingState }) => filingState !== "pending").map(toBriefItem)}
        environmentIds={environmentIds}
      />
      <WorkstreamPullRequestsSection pullRequests={workstreamPullRequests(visible)} />
    </>
  );
}
