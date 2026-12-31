import {
  cloudFindingDecisionLabel,
  cloudReviewCommitRange,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewTriageSummary,
  sortCloudFindings,
} from "@t3tools/client-runtime/cloud-reviews";
import {
  formatWorkstreamMarkdownLink,
  type DockyardEntityReference,
} from "@t3tools/client-runtime/dockyard-references";
import { formatUserQuestionSelectionSummary } from "@t3tools/client-runtime/user-question";
import {
  deriveWorkstreamHoverSummary,
  type WorkstreamHoverCoordinatorSummary,
  type WorkstreamHoverHighlight,
  type WorkstreamSummary,
} from "@t3tools/client-runtime/workstreams";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  BookOpenIcon,
  BotIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleHelpIcon,
  ClockIcon,
  EyeIcon,
  FolderGit2Icon,
  HandIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  PanelRightOpenIcon,
  ShieldCheckIcon,
  StickyNoteIcon,
  UsersIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";

import { isDockyardCloud } from "~/cloud/publicConfig";
import { configuredHostedAppUrl } from "~/hostedPairing";
import {
  DOCKYARD_ORIGIN,
  getDockyardContextSnapshot,
  type DockyardContext,
} from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { readPreparedConnection } from "~/state/session";
import { useUserQuestionById } from "~/state/userQuestions";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipLabel } from "../../ContextChip";
import { ContextChipPopover } from "../../contextChipParts";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import { useLocalDockyardLinkState } from "../../settings/DockyardMachines";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../../ThreadHoverCard";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { PopoverClose } from "../../ui/popover";
import { Tooltip, TooltipTrigger } from "../../ui/tooltip";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import {
  loadCloudReviews,
  loadWorkstreamDetail,
  useCloudMemoryById,
  useCloudReviewById,
  useWorkstreamById,
  useWorkstreamDetail,
  useWorkstreamItemById,
  useWorkstreamMergedInto,
  useWorkstreamPeers,
  type ResolvedWorkstreamItem,
} from "./multiplayerLiveStore";

const LazyCloudReviewDetailDialog = lazy(() =>
  import("../../chat/CloudReviewDetailDialog").then((mod) => ({
    default: mod.CloudReviewDetailDialog,
  })),
);

const LazyUserQuestionDetailDialog = lazy(() =>
  import("../../chat/UserQuestionDetailDialog").then((mod) => ({
    default: mod.UserQuestionDetailDialog,
  })),
);
import { TaskPriorityBadge } from "./TaskPriorityBadge";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

/** Shareable Dockyard origin for workstream and thread links. */
export function resolveDockyardShareOrigin(
  context: DockyardContext | null,
  linkOrigin?: string | null,
): string {
  if (isDockyardCloud()) return window.location.origin;
  if (linkOrigin && linkOrigin !== DOCKYARD_ORIGIN) return linkOrigin;
  if (context?.activeOrg.slug) return `https://${context.activeOrg.slug}.d7.semistrict.com`;
  return DOCKYARD_ORIGIN;
}

/** Origins whose `/workstreams/ws_…` routes render as workstream chips. */
export function workstreamLinkOrigins(
  environmentId: EnvironmentId | null,
  linkedDockyardOrigin?: string | null,
): ReadonlyArray<string> {
  return [
    window.location.origin,
    DOCKYARD_ORIGIN,
    configuredHostedAppUrl(),
    ...(linkedDockyardOrigin ? [linkedDockyardOrigin] : []),
    ...(environmentId ? [readPreparedConnection(environmentId)?.httpBaseUrl ?? ""] : []),
  ];
}

function workstreamStatusPresentation(
  status: WorkstreamSummary["status"],
  gt: ReturnType<typeof useGT>,
): {
  readonly label: string;
  readonly variant: "info" | "warning" | "success" | "secondary";
} {
  switch (status) {
    case "active":
      return { label: gt({ context: "workstream status" })`Active`, variant: "info" };
    case "paused":
      return { label: gt`Paused`, variant: "warning" };
    case "completed":
      return { label: gt`Completed`, variant: "success" };
    case "archived":
      return { label: gt`Archived`, variant: "secondary" };
  }
}

function workstreamCoordinatorLabel(
  coordinator: WorkstreamHoverCoordinatorSummary,
  gt: ReturnType<typeof useGT>,
): string {
  const owner = coordinator.ownerDisplayName;
  const queued = coordinator.queuedEvents;
  switch (coordinator.state) {
    case "working":
      return owner ? gt`Coordinator working · ${{ owner }}` : gt`Coordinator working`;
    case "needs-user":
      return owner
        ? gt`Coordinator waiting for answer · ${{ owner }}`
        : gt`Coordinator waiting for answer`;
    case "failed":
      return owner ? gt`Coordinator failed · ${{ owner }}` : gt`Coordinator failed`;
    case "offline":
      if (queued > 0) {
        return gt`Coordinator offline · ${plural(
          { count: queued },
          {
            one: part`${{ count: queued }} queued event`,
            other: part`${{ count: queued }} queued events`,
          },
        )}`;
      }
      return owner ? gt`Coordinator offline · ${{ owner }}` : gt`Coordinator offline`;
    case "available":
      if (queued > 0) {
        return gt`Coordinator ready to resume · ${plural(
          { count: queued },
          {
            one: part`${{ count: queued }} queued event`,
            other: part`${{ count: queued }} queued events`,
          },
        )}`;
      }
      return gt`Coordinator ready to resume`;
    case "stopped":
      return owner ? gt`Coordinator stopped · ${{ owner }}` : gt`Coordinator stopped`;
    case "watching":
      return owner ? gt`Coordinator watching · ${{ owner }}` : gt`Coordinator watching`;
  }
}

function WorkstreamHighlightRow({ item }: { readonly item: WorkstreamHoverHighlight }) {
  return (
    <li className="flex min-w-0 items-start gap-2">
      {item.kind === "needs-you" ? (
        <HandIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-warning-foreground" />
      ) : item.kind === "blocked" ? (
        <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-destructive" />
      ) : (
        <CircleDotIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-info-foreground" />
      )}
      <span className="sr-only">
        {item.kind === "needs-you" ? (
          <T>Needs you: </T>
        ) : item.kind === "blocked" ? (
          <T>Blocked: </T>
        ) : (
          <T>In progress: </T>
        )}
      </span>
      <span className="min-w-0 truncate text-foreground/85" dir={textDirection(item.title)}>
        {item.title}
      </span>
    </li>
  );
}

export function WorkstreamChipHoverCard(props: { readonly workstream: WorkstreamSummary }) {
  const gt = useGT();
  const { workstream } = props;
  const detailState = useWorkstreamDetail(workstream.id);
  const peers = useWorkstreamPeers(workstream.id);
  const localShells = useQuietThreadShells();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes stale or failed workstream detail once when a hover card opens
  useEffect(() => {
    if (getDockyardContextSnapshot() === null) return;
    void loadWorkstreamDetail(workstream.id);
  }, [workstream.id]);

  const summary = deriveWorkstreamHoverSummary({
    workstream: detailState.detail?.workstream ?? workstream,
    detail: detailState.detail,
    localShells,
    connectedEnvironmentIds: new Set(connectedEnvironmentIds),
  });

  const statusBadge = workstreamStatusPresentation(summary.status, gt);
  const { tasks, checks, threads, pullRequests, coordinator, repos } = summary;
  const totalPrs =
    pullRequests.open + pullRequests.merged + pullRequests.closed + pullRequests.unknown;

  const repoText =
    repos.names.length > 0
      ? repos.overflowCount > 0
        ? gt`${{ repos: repos.names.join(" · ") }} +${{ count: repos.overflowCount }}`
        : repos.names.join(" · ")
      : null;

  const tasksText =
    tasks.total > 0
      ? tasks.done === tasks.total
        ? gt`${{ done: tasks.done }}/${{ total: tasks.total }} ${plural(
            { count: tasks.total },
            { one: "task", other: "tasks" },
          )} done`
        : tasks.inReview > 0
          ? gt`${{ done: tasks.done }}/${{ total: tasks.total }} ${plural(
              { count: tasks.total },
              { one: "task", other: "tasks" },
            )} · ${{ inReview: tasks.inReview }} in review`
          : tasks.inProgress > 0
            ? gt`${{ done: tasks.done }}/${{ total: tasks.total }} ${plural(
                { count: tasks.total },
                { one: "task", other: "tasks" },
              )} · ${{ inProgress: tasks.inProgress }} in progress`
            : tasks.ready > 0
              ? gt`${{ done: tasks.done }}/${{ total: tasks.total }} ${plural(
                  { count: tasks.total },
                  { one: "task", other: "tasks" },
                )} · ${{ ready: tasks.ready }} ready`
              : gt`${{ done: tasks.done }}/${{ total: tasks.total }} ${plural(
                  { count: tasks.total },
                  { one: "task", other: "tasks" },
                )}`
      : null;

  const checksText =
    checks.total > 0
      ? checks.failing > 0
        ? checks.failing === checks.total
          ? gt`${plural(
              { count: checks.failing },
              {
                one: part`${{ count: checks.failing }} failing check`,
                other: part`${{ count: checks.failing }} failing checks`,
              },
            )}`
          : gt`${{ failing: checks.failing }}/${{ total: checks.total }} ${plural(
              { count: checks.total },
              { one: "check", other: "checks" },
            )} failing`
        : checks.passing === checks.total
          ? gt`${{ passing: checks.passing }}/${{ total: checks.total }} ${plural(
              { count: checks.total },
              { one: "check", other: "checks" },
            )} passing`
          : checks.passing === 0
            ? gt`${plural(
                { count: checks.total },
                {
                  one: part`${{ count: checks.total }} check pending`,
                  other: part`${{ count: checks.total }} checks pending`,
                },
              )}`
            : gt`${{ passing: checks.passing }}/${{ total: checks.total }} ${plural(
                { count: checks.total },
                { one: "check", other: "checks" },
              )} passing`
      : null;

  const threadsText =
    threads.total > 0
      ? threads.needsUser > 0
        ? gt`${plural(
            { count: threads.total },
            {
              one: part`${{ count: threads.total }} thread`,
              other: part`${{ count: threads.total }} threads`,
            },
          )} · ${plural(
            { needsUser: threads.needsUser },
            {
              one: part`${{ needsUser: threads.needsUser }} needs you`,
              other: part`${{ needsUser: threads.needsUser }} need you`,
            },
          )}`
        : threads.failed > 0
          ? gt`${plural(
              { count: threads.total },
              {
                one: part`${{ count: threads.total }} thread`,
                other: part`${{ count: threads.total }} threads`,
              },
            )} · ${{ failed: threads.failed }} failed`
          : threads.working > 0
            ? gt`${plural(
                { count: threads.total },
                {
                  one: part`${{ count: threads.total }} thread`,
                  other: part`${{ count: threads.total }} threads`,
                },
              )} · ${{ working: threads.working }} working`
            : threads.allSettled
              ? gt`${plural(
                  { count: threads.total },
                  {
                    one: part`${{ count: threads.total }} thread`,
                    other: part`${{ count: threads.total }} threads`,
                  },
                )} · all settled`
              : gt`${plural(
                  { count: threads.total },
                  {
                    one: part`${{ count: threads.total }} thread`,
                    other: part`${{ count: threads.total }} threads`,
                  },
                )}`
      : null;

  const pullRequestsText =
    totalPrs > 0
      ? pullRequests.open > 0 && pullRequests.openChecksFailing > 0
        ? gt`${plural(
            { count: pullRequests.open },
            {
              one: part`${{ count: pullRequests.open }} open PR`,
              other: part`${{ count: pullRequests.open }} open PRs`,
            },
          )} · checks failing`
        : pullRequests.open > 0 && pullRequests.merged > 0
          ? gt`${plural(
              { count: pullRequests.open },
              {
                one: part`${{ count: pullRequests.open }} open PR`,
                other: part`${{ count: pullRequests.open }} open PRs`,
              },
            )} · ${{ merged: pullRequests.merged }} merged`
          : pullRequests.open > 0
            ? gt`${plural(
                { count: pullRequests.open },
                {
                  one: part`${{ count: pullRequests.open }} open PR`,
                  other: part`${{ count: pullRequests.open }} open PRs`,
                },
              )}`
            : pullRequests.merged > 0
              ? gt`${plural(
                  { count: pullRequests.merged },
                  {
                    one: part`${{ count: pullRequests.merged }} merged PR`,
                    other: part`${{ count: pullRequests.merged }} merged PRs`,
                  },
                )}`
              : pullRequests.closed > 0
                ? gt`${plural(
                    { count: pullRequests.closed },
                    {
                      one: part`${{ count: pullRequests.closed }} closed PR`,
                      other: part`${{ count: pullRequests.closed }} closed PRs`,
                    },
                  )}`
                : gt`${plural(
                    { count: pullRequests.unknown },
                    {
                      one: part`${{ count: pullRequests.unknown }} PR`,
                      other: part`${{ count: pullRequests.unknown }} PRs`,
                    },
                  )}`
      : null;

  const peersLabel =
    peers.length === 1
      ? gt`${{ name: peers[0]!.displayName }} viewing`
      : peers.length === 2
        ? gt`${{ first: peers[0]!.displayName }}, ${{ second: peers[1]!.displayName }} viewing`
        : peers.length > 2
          ? gt`${{ first: peers[0]!.displayName }} +${{ count: peers.length - 1 }} viewing`
          : null;

  const coordinatorToneClass =
    coordinator === null
      ? ""
      : coordinator.state === "failed"
        ? "text-destructive"
        : coordinator.state === "needs-user" || coordinator.state === "offline"
          ? "text-warning-foreground"
          : coordinator.state === "working"
            ? "text-info-foreground"
            : "text-foreground/75";

  const footer =
    summary.highlights.length > 0 ? (
      <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
        <ul className="flex flex-col gap-1">
          {summary.highlights.map((item) => (
            <WorkstreamHighlightRow key={item.key} item={item} />
          ))}
        </ul>
        {summary.highlightsOverflowCount > 0 ? (
          <div className="mt-1 pl-5 text-2xs tabular-nums text-muted-foreground">
            {gt`+${{ count: summary.highlightsOverflowCount }} more`}
          </div>
        ) : null}
      </div>
    ) : summary.focusNote ? (
      <div className="border-t border-border/60 pt-2 pl-0.5">
        <p
          dir={textDirection(summary.focusNote)}
          className="line-clamp-2 wrap-break-word text-2xs leading-relaxed text-muted-foreground"
        >
          {summary.focusNote}
        </p>
      </div>
    ) : null;

  return (
    <ThreadHoverCard
      title={workstream.title}
      leading={<WorkstreamAvatar workstream={workstream} size={24} />}
      footer={footer}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={statusBadge.variant} size="sm">
          {statusBadge.label}
        </Badge>
        {summary.teamSlug ? (
          <span className="inline-flex items-center gap-1 text-foreground/75">
            <UsersIcon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />@
            {summary.teamSlug}
          </span>
        ) : null}
        {peersLabel ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-foreground/75">
            <EyeIcon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
            <span className="truncate">{peersLabel}</span>
          </span>
        ) : null}
      </div>
      {summary.description ? (
        <p
          dir={textDirection(summary.description)}
          className="line-clamp-2 wrap-break-word text-xs leading-relaxed text-foreground/85"
        >
          {summary.description}
        </p>
      ) : null}
      {repoText ? (
        <div className="flex min-w-0 items-center gap-2">
          <FolderGit2Icon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
          <div dir="ltr" className="min-w-0 truncate text-foreground/75">
            {repoText}
          </div>
        </div>
      ) : null}
      {tasksText ? (
        <div className="flex min-w-0 items-center gap-2">
          <ListChecksIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0",
              tasks.done === tasks.total ? "text-success" : "stroke-muted-foreground",
            )}
          />
          <div className="min-w-0 truncate text-foreground/75 tabular-nums">{tasksText}</div>
        </div>
      ) : null}
      {checksText ? (
        <div className="flex min-w-0 items-center gap-2">
          {checks.failing > 0 ? (
            <CircleAlertIcon aria-hidden className="size-3 shrink-0 text-destructive" />
          ) : checks.passing === checks.total ? (
            <CircleCheckIcon aria-hidden className="size-3 shrink-0 text-success" />
          ) : (
            <CircleDashedIcon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
          )}
          <div
            className={cn(
              "min-w-0 truncate tabular-nums",
              checks.failing > 0 ? "text-destructive" : "text-foreground/75",
            )}
          >
            {checksText}
          </div>
        </div>
      ) : null}
      {threadsText ? (
        <div className="flex min-w-0 items-center gap-2">
          <MessagesSquareIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0",
              threads.needsUser > 0
                ? "text-warning-foreground"
                : threads.failed > 0
                  ? "text-destructive"
                  : threads.working > 0
                    ? "text-info-foreground"
                    : "stroke-muted-foreground",
            )}
          />
          <div
            className={cn(
              "min-w-0 truncate tabular-nums",
              threads.needsUser > 0
                ? "text-warning-foreground"
                : threads.failed > 0
                  ? "text-destructive"
                  : "text-foreground/75",
            )}
          >
            {threadsText}
          </div>
        </div>
      ) : null}
      {pullRequestsText ? (
        <div className="flex min-w-0 items-center gap-2">
          {pullRequests.open > 0 ? (
            <PullRequestGlyph.pullRequest
              aria-hidden
              className={cn(
                "size-3 shrink-0",
                pullRequests.openChecksFailing > 0 ? "text-destructive" : "text-muted-foreground",
              )}
            />
          ) : pullRequests.merged > 0 ? (
            <PullRequestGlyph.merged
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground"
            />
          ) : pullRequests.closed > 0 ? (
            <PullRequestGlyph.closed
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground"
            />
          ) : (
            <PullRequestGlyph.pullRequest
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground"
            />
          )}
          <div
            className={cn(
              "min-w-0 truncate tabular-nums",
              pullRequests.openChecksFailing > 0 ? "text-destructive" : "text-foreground/75",
            )}
          >
            {pullRequestsText}
          </div>
        </div>
      ) : null}
      {coordinator ? (
        <div className="flex min-w-0 items-center gap-2">
          <BotIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0",
              coordinator.state === "failed"
                ? "text-destructive"
                : coordinator.state === "needs-user" || coordinator.state === "offline"
                  ? "text-warning-foreground"
                  : coordinator.state === "working"
                    ? "text-info-foreground"
                    : "stroke-muted-foreground",
            )}
          />
          <div className={cn("min-w-0 truncate", coordinatorToneClass)}>
            {workstreamCoordinatorLabel(coordinator, gt)}
          </div>
        </div>
      ) : null}
      {summary.isEmpty ? (
        <div className="text-muted-foreground">
          <T>No tasks, checks, or threads yet.</T>
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}

export function WorkstreamContextChip(props: {
  readonly workstreamId: string;
  readonly itemId?: string | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly label?: string | null | undefined;
  readonly copyMarkdown?: string | undefined;
  /** Rendered when the workstream id is not found in the active org (e.g. plain code/text or original anchor). */
  readonly fallback?: ReactNode;
}) {
  const gt = useGT();
  const context = useDockyardContext();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const linkState = useLocalDockyardLinkState(props.environmentId ?? primaryEnvironmentId);
  const mergedTargetId = useWorkstreamMergedInto(props.workstreamId);
  const resolvedId = mergedTargetId ?? props.workstreamId;
  const workstream = useWorkstreamById(resolvedId);

  if (!workstream) {
    return <>{props.fallback ?? null}</>;
  }

  const title = workstream.title.trim() || props.label?.trim() || props.workstreamId;
  const copyMarkdown =
    props.copyMarkdown ??
    formatWorkstreamMarkdownLink({
      workstreamId: workstream.id,
      ...(props.itemId ? { itemId: props.itemId } : {}),
      title,
      origin: resolveDockyardShareOrigin(context, linkState?.origin),
    });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="workstream"
            render={
              <Link
                to="/workstreams/$workstreamId"
                params={{ workstreamId: workstream.id }}
                {...(props.itemId ? { search: { item: props.itemId } } : {})}
                draggable={false}
              />
            }
            aria-label={gt`Workstream, ${{ title }}`}
            data-markdown-copy={copyMarkdown}
            data-workstream-chip={workstream.id}
            className="no-underline"
          >
            <WorkstreamAvatar
              workstream={workstream}
              size={14}
              className="size-[1em] self-center rounded-xs"
            />
            <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
          </ContextChip>
        }
      />
      <ThreadHoverCardPopup side="top">
        <WorkstreamChipHoverCard workstream={workstream} />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}

function WorkstreamItemIcon(props: { readonly item: ResolvedWorkstreamItem["item"] }) {
  const { kind, status } = props.item;
  if (kind === "note") return <StickyNoteIcon />;
  if (kind === "check") {
    if (status === "passing") return <CircleCheckIcon />;
    if (status === "failing") return <CircleAlertIcon />;
    return <CircleDashedIcon />;
  }
  if (status === "done") return <CheckCircle2Icon />;
  if (status === "in_progress" || status === "review") return <ClockIcon />;
  return <CircleDashedIcon />;
}

function workstreamItemMetaLabel(
  item: ResolvedWorkstreamItem["item"],
  gt: ReturnType<typeof useGT>,
): string {
  if (item.kind === "note") return gt`Note`;
  if (item.kind === "check") {
    if (item.status === "passing") return gt`Check · Passing`;
    if (item.status === "failing") return gt`Check · Failing`;
    return gt`Check · Pending`;
  }
  if (item.status === "done") return gt`Task · Done`;
  if (item.status === "in_progress") return gt`Task · In progress`;
  if (item.status === "review") return gt`Task · In review`;
  return gt`Task · To do`;
}

export function WorkstreamItemContextChip(props: {
  readonly itemId: string;
  readonly workstreamId?: string | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly label?: string | null | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly fallback?: ReactNode;
}) {
  const gt = useGT();
  const context = useDockyardContext();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const linkState = useLocalDockyardLinkState(props.environmentId ?? primaryEnvironmentId);
  const resolved = useWorkstreamItemById(props.itemId);

  if (!resolved) {
    if (props.workstreamId) {
      return (
        <WorkstreamContextChip
          workstreamId={props.workstreamId}
          itemId={props.itemId}
          environmentId={props.environmentId}
          label={props.label}
          copyMarkdown={props.copyMarkdown}
          fallback={props.fallback}
        />
      );
    }
    return <>{props.fallback ?? null}</>;
  }

  const { item, workstreamId, workstreamTitle, workstream } = resolved;
  const title = item.title.trim() || props.label?.trim() || item.id;
  const body = item.body.trim();
  const metaLabel = workstreamItemMetaLabel(item, gt);
  const copyMarkdown =
    props.copyMarkdown ??
    formatWorkstreamMarkdownLink({
      workstreamId,
      itemId: item.id,
      title,
      origin: resolveDockyardShareOrigin(context, linkState?.origin),
    });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="workstream"
            render={
              <Link
                to="/workstreams/$workstreamId"
                params={{ workstreamId }}
                search={{ item: item.id }}
                draggable={false}
              />
            }
            aria-label={gt`${{ kind: metaLabel }}, ${{ title }}`}
            data-markdown-copy={copyMarkdown}
            data-workstream-item-chip={item.id}
            className="no-underline"
          >
            <WorkstreamItemIcon item={item} />
            <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
          </ContextChip>
        }
      />
      <ThreadHoverCardPopup side="top">
        <ThreadHoverCard title={title}>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" size="sm">
              {metaLabel}
            </Badge>
            {item.priority ? <TaskPriorityBadge priority={item.priority} /> : null}
          </div>
          {body ? (
            <p
              dir={textDirection(body)}
              className="line-clamp-3 wrap-break-word text-xs leading-relaxed text-foreground/85"
            >
              {body}
            </p>
          ) : null}
          <div className="flex min-w-0 items-center gap-2">
            {workstream ? (
              <WorkstreamAvatar workstream={workstream} size={12} className="size-3" />
            ) : (
              <WorkstreamAvatar workstreamId={workstreamId} size={12} className="size-3" />
            )}
            <div
              className="min-w-0 truncate text-foreground/75"
              dir={textDirection(workstreamTitle)}
            >
              {workstreamTitle}
            </div>
          </div>
        </ThreadHoverCard>
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}

function CloudMemoryContextChip(props: {
  readonly memoryId: string;
  readonly copyMarkdown?: string | undefined;
  readonly fallback?: ReactNode;
}) {
  const gt = useGT();
  const memory = useCloudMemoryById(props.memoryId);

  if (!memory) {
    return <>{props.fallback ?? null}</>;
  }

  const scopeLabel =
    memory.scope === "user" ? gt`User` : memory.scope === "project" ? gt`Project` : gt`Org`;

  return (
    <ContextChipPopover
      kind="memory"
      icon={<BookOpenIcon />}
      label={memory.slug}
      accessibleLabel={gt`Memory ${{ slug: memory.slug }}`}
      copyMarkdown={props.copyMarkdown ?? memory.id}
    >
      <div className="space-y-2 p-2 text-sm" data-cloud-memory-popover={memory.id}>
        <div className="flex items-center justify-between gap-2">
          <p className="min-w-0 truncate font-medium text-foreground">{memory.slug}</p>
          <Badge variant="secondary" size="sm" className="shrink-0">
            {scopeLabel}
          </Badge>
        </div>
        {memory.summary.trim() ? (
          <p dir={textDirection(memory.summary)} className="text-xs text-muted-foreground">
            {memory.summary}
          </p>
        ) : null}
        {memory.body.trim() ? (
          <p
            dir={textDirection(memory.body)}
            className="max-h-56 overflow-y-auto whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-foreground/90"
          >
            {memory.body}
          </p>
        ) : null}
        {memory.authorDisplayName ? (
          <p className="text-2xs text-muted-foreground">
            <T>
              Saved by <Var>{memory.authorDisplayName}</Var>
            </T>
          </p>
        ) : null}
      </div>
    </ContextChipPopover>
  );
}

function inlineQuestionStatusLabel(
  status: UserQuestionRecord["status"],
  gt: ReturnType<typeof useGT>,
): string {
  switch (status) {
    case "pending":
      return gt`Waiting`;
    case "awaiting_user":
      return gt`Needs answer`;
    case "unanswered":
      return gt`Unanswered`;
    case "assumed":
      return gt`Assumed`;
    case "accepted":
      return gt`Accepted`;
    case "answered":
      return gt`Answered`;
    case "dismissed":
      return gt`Dismissed`;
  }
}

function inlineQuestionStatusVariant(
  status: UserQuestionRecord["status"],
): "warning" | "info" | "success" | "secondary" {
  switch (status) {
    case "pending":
    case "awaiting_user":
    case "unanswered":
      return "warning";
    case "assumed":
      return "info";
    case "accepted":
    case "answered":
      return "success";
    case "dismissed":
      return "secondary";
  }
}

function CloudReviewContextChip(props: {
  readonly reviewId: string;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly fallback?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const effectiveEnvironmentId = props.environmentId ?? primaryEnvironmentId;
  const review = useCloudReviewById(props.reviewId);
  const [detailOpen, setDetailOpen] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates cloud reviews once when an inline review id chip renders before the list is loaded
  useEffect(() => {
    if (review !== null || getDockyardContextSnapshot() === null) return;
    void loadCloudReviews();
  }, [review]);

  if (!review) {
    return <>{props.fallback ?? null}</>;
  }

  const label = review.title.trim() || review.id;
  const countsSummary = cloudReviewCountsSummary(review, m);
  const triageSummary = cloudReviewTriageSummary(review, m);
  const commitRange = cloudReviewCommitRange(review);
  const topFindings = sortCloudFindings(review.findings).slice(0, 3);
  const stateVariant: "info" | "warning" | "success" | "error" | "secondary" =
    review.state === "closed"
      ? "success"
      : review.state === "failed"
        ? "error"
        : review.state === "in_progress"
          ? "info"
          : review.state === "cancelled"
            ? "secondary"
            : "warning";

  return (
    <>
      <ContextChipPopover
        kind="review"
        icon={<ShieldCheckIcon />}
        label={label}
        accessibleLabel={gt`Review ${{ title: label }}`}
        copyMarkdown={props.copyMarkdown ?? review.id}
      >
        <div className="space-y-2 p-2 text-sm" data-cloud-review-popover={review.id}>
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 font-medium text-foreground" dir={textDirection(label)}>
              {label}
            </p>
            <Badge variant={stateVariant} size="sm" className="shrink-0">
              {cloudReviewStateLabel(review.state, m)}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
            <span>{countsSummary}</span>
            {triageSummary ? (
              <>
                <span>·</span>
                <span>{triageSummary}</span>
              </>
            ) : null}
            {review.model ? (
              <>
                <span>·</span>
                <span dir="ltr">{review.model}</span>
              </>
            ) : null}
            {commitRange ? (
              <>
                <span>·</span>
                <span dir="ltr" className="font-mono">
                  {commitRange}
                </span>
              </>
            ) : null}
          </div>
          {review.summary?.trim() ? (
            <p
              dir={textDirection(review.summary)}
              className="line-clamp-3 whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-foreground/90"
            >
              {review.summary}
            </p>
          ) : null}
          {topFindings.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1 border-t border-border/50 pt-1.5 p-0 text-xs">
              {topFindings.map((finding) => (
                <li key={finding.id} className="flex items-baseline justify-between gap-2">
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      F{finding.id}
                    </span>
                    <span
                      className="min-w-0 truncate text-foreground/90"
                      dir={textDirection(finding.title)}
                    >
                      {finding.title}
                    </span>
                  </span>
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {cloudFindingDecisionLabel(finding.decision, m)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
            <span dir="ltr" className="truncate font-mono text-2xs text-muted-foreground">
              {review.id}
            </span>
            {effectiveEnvironmentId ? (
              <PopoverClose
                render={<Button variant="outline" size="xs" />}
                onClick={() => setDetailOpen(true)}
              >
                <T>Open review</T>
                <PanelRightOpenIcon aria-hidden className="size-3" />
              </PopoverClose>
            ) : null}
          </div>
        </div>
      </ContextChipPopover>
      {detailOpen && effectiveEnvironmentId ? (
        <Suspense fallback={null}>
          <LazyCloudReviewDetailDialog
            environmentId={effectiveEnvironmentId}
            review={review}
            open={detailOpen}
            onOpenChange={setDetailOpen}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function UserQuestionContextChip(props: {
  readonly questionId: string;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly fallback?: ReactNode;
}) {
  const gt = useGT();
  const scoped = useUserQuestionById(props.questionId, props.environmentId);
  const [detailOpen, setDetailOpen] = useState(false);

  if (!scoped) {
    return <>{props.fallback ?? null}</>;
  }

  const record = scoped.question;
  const firstQuestion = record.questions[0];
  const label = firstQuestion?.header.trim() || firstQuestion?.question.trim() || record.id;
  const promptText = firstQuestion?.question.trim() ?? "";
  const selectionRecord = record.answer?.answers ?? record.assumption?.selections ?? null;
  const selectionSummary =
    selectionRecord && firstQuestion
      ? formatUserQuestionSelectionSummary(selectionRecord[firstQuestion.id])
      : "";

  return (
    <>
      <ContextChipPopover
        kind="question"
        icon={<CircleHelpIcon />}
        label={label}
        accessibleLabel={gt`Question ${{ label }}`}
        copyMarkdown={props.copyMarkdown ?? record.id}
      >
        <div className="space-y-2 p-2 text-sm" data-user-question-popover={record.id}>
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 font-medium text-foreground" dir={textDirection(label)}>
              {label}
            </p>
            <Badge
              variant={inlineQuestionStatusVariant(record.status)}
              size="sm"
              className="shrink-0"
            >
              {inlineQuestionStatusLabel(record.status, gt)}
            </Badge>
          </div>
          {promptText && promptText !== label ? (
            <p
              dir={textDirection(promptText)}
              className="line-clamp-3 whitespace-pre-wrap wrap-break-word text-xs text-muted-foreground"
            >
              {promptText}
            </p>
          ) : null}
          {selectionSummary ? (
            <p
              dir={textDirection(selectionSummary)}
              className="line-clamp-2 whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-foreground/90"
            >
              {selectionSummary}
            </p>
          ) : null}
          {record.assumption?.reasoning && record.status === "assumed" ? (
            <p
              dir={textDirection(record.assumption.reasoning)}
              className="line-clamp-2 whitespace-pre-wrap wrap-break-word text-2xs text-muted-foreground"
            >
              {record.assumption.reasoning}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
            <span dir="ltr" className="truncate font-mono text-2xs text-muted-foreground">
              {record.id}
            </span>
            <PopoverClose
              render={<Button variant="outline" size="xs" />}
              onClick={() => setDetailOpen(true)}
            >
              <T>Open question</T>
              <PanelRightOpenIcon aria-hidden className="size-3" />
            </PopoverClose>
          </div>
        </div>
      </ContextChipPopover>
      {detailOpen ? (
        <Suspense fallback={null}>
          <LazyUserQuestionDetailDialog
            target={{
              kind: "record",
              environmentId: scoped.environmentId,
              question: record,
              showThreadLink: true,
            }}
            onClose={() => setDetailOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export function DockyardInlineEntityChip(props: {
  readonly reference: DockyardEntityReference;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly copyMarkdown?: string | undefined;
  readonly fallback: ReactNode;
}) {
  switch (props.reference.kind) {
    case "workstream":
      return (
        <WorkstreamContextChip
          workstreamId={props.reference.id}
          environmentId={props.environmentId}
          copyMarkdown={props.copyMarkdown}
          fallback={props.fallback}
        />
      );
    case "workstream-item":
      return (
        <WorkstreamItemContextChip
          itemId={props.reference.id}
          environmentId={props.environmentId}
          copyMarkdown={props.copyMarkdown}
          fallback={props.fallback}
        />
      );
    case "memory":
      return (
        <CloudMemoryContextChip
          memoryId={props.reference.id}
          copyMarkdown={props.copyMarkdown}
          fallback={props.fallback}
        />
      );
    case "review":
      return (
        <CloudReviewContextChip
          reviewId={props.reference.id}
          environmentId={props.environmentId}
          copyMarkdown={props.copyMarkdown}
          fallback={props.fallback}
        />
      );
    case "question":
      return (
        <UserQuestionContextChip
          questionId={props.reference.id}
          environmentId={props.environmentId}
          copyMarkdown={props.copyMarkdown}
          fallback={props.fallback}
        />
      );
  }
}
