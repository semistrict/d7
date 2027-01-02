import {
  deriveWorkstreamHoverSummary,
  type WorkstreamHoverCoordinatorSummary,
  type WorkstreamHoverHighlight,
  type WorkstreamSummary,
} from "@t3tools/client-runtime/workstreams";
import { part, plural, T, useGT } from "gt-react";
import {
  BotIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  ClockIcon,
  EyeIcon,
  FolderGit2Icon,
  HandIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  StickyNoteIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect } from "react";

import { getDockyardContextSnapshot } from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import { ThreadHoverCard } from "../../ThreadHoverCard";
import { Badge } from "../../ui/badge";
import {
  loadWorkstreamDetail,
  useWorkstreamDetail,
  useWorkstreamPeers,
  type ResolvedWorkstreamItem,
} from "./multiplayerLiveStore";
import { TaskPriorityBadge } from "./TaskPriorityBadge";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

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

export function WorkstreamItemIcon(props: { readonly item: ResolvedWorkstreamItem["item"] }) {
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

export function workstreamItemMetaLabel(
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

export function WorkstreamItemHoverCard(props: {
  readonly resolved: ResolvedWorkstreamItem;
  readonly fallbackLabel?: string | null | undefined;
}) {
  const gt = useGT();
  const { item, workstreamId, workstreamTitle, workstream } = props.resolved;
  const title = item.title.trim() || props.fallbackLabel?.trim() || item.id;
  const body = item.body.trim();
  const metaLabel = workstreamItemMetaLabel(item, gt);

  return (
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
        <div className="min-w-0 truncate text-foreground/75" dir={textDirection(workstreamTitle)}>
          {workstreamTitle}
        </div>
      </div>
    </ThreadHoverCard>
  );
}
