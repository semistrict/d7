import {
  formatWorkstreamMarkdownLink,
  type DockyardEntityReference,
} from "@t3tools/client-runtime/dockyard-references";
import type { WorkstreamSummary } from "@t3tools/client-runtime/workstreams";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  BookOpenIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  ClockIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  StickyNoteIcon,
  UsersIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { isDockyardCloud } from "~/cloud/publicConfig";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { DOCKYARD_ORIGIN, type DockyardContext } from "~/lib/dockyardApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { readPreparedConnection } from "~/state/session";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipLabel } from "../../ContextChip";
import { ContextChipPopover } from "../../contextChipParts";
import { useLocalDockyardLinkState } from "../../settings/DockyardMachines";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../../ThreadHoverCard";
import { Badge } from "../../ui/badge";
import { Tooltip, TooltipTrigger } from "../../ui/tooltip";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import {
  useCloudMemoryById,
  useWorkstreamById,
  useWorkstreamItemById,
  useWorkstreamMergedInto,
  type ResolvedWorkstreamItem,
} from "./multiplayerLiveStore";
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

function workstreamStatusLabel(
  status: WorkstreamSummary["status"],
  gt: ReturnType<typeof useGT>,
): string | null {
  switch (status) {
    case "paused":
      return gt`Paused`;
    case "completed":
      return gt`Completed`;
    case "archived":
      return gt`Archived`;
    case "active":
      return null;
  }
}

export function WorkstreamChipHoverCard(props: { readonly workstream: WorkstreamSummary }) {
  const gt = useGT();
  const { workstream } = props;
  const statusLabel = workstreamStatusLabel(workstream.status, gt);
  const goal = workstream.goal.trim();
  const totalTasks = workstream.taskCount ?? 0;
  const doneTasks = workstream.doneTaskCount ?? 0;
  const totalChecks = workstream.checkCount ?? 0;
  const passingChecks = workstream.passingCheckCount ?? 0;
  const failingChecks = workstream.failingCheckCount ?? 0;
  const threadCount = workstream.threadCount ?? 0;

  return (
    <ThreadHoverCard
      title={workstream.title}
      leading={<WorkstreamAvatar workstream={workstream} size={24} />}
    >
      {statusLabel || workstream.teamSlug ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {statusLabel ? (
            <Badge variant="secondary" size="sm">
              {statusLabel}
            </Badge>
          ) : null}
          {workstream.teamSlug ? (
            <span className="inline-flex items-center gap-1 text-foreground/75">
              <UsersIcon className="size-3 shrink-0 stroke-muted-foreground" />@
              {workstream.teamSlug}
            </span>
          ) : null}
        </div>
      ) : null}
      {goal ? (
        <p
          dir={textDirection(goal)}
          className="line-clamp-3 wrap-break-word text-xs leading-relaxed text-foreground/85"
        >
          {goal}
        </p>
      ) : null}
      {totalTasks > 0 ? (
        <div className="flex min-w-0 items-center gap-2">
          <ListChecksIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <div className="min-w-0 truncate text-foreground/75 tabular-nums">
            {gt`${{ done: doneTasks }}/${{ total: totalTasks }} ${plural(
              { count: totalTasks },
              { one: "task", other: "tasks" },
            )}`}
          </div>
        </div>
      ) : null}
      {totalChecks > 0 ? (
        <div className="flex min-w-0 items-center gap-2">
          {failingChecks > 0 ? (
            <CircleAlertIcon className="size-3 shrink-0 text-destructive" />
          ) : passingChecks === totalChecks ? (
            <CircleCheckIcon className="size-3 shrink-0 text-success" />
          ) : (
            <CircleDashedIcon className="size-3 shrink-0 stroke-muted-foreground" />
          )}
          <div
            className={
              failingChecks > 0
                ? "min-w-0 truncate text-destructive tabular-nums"
                : "min-w-0 truncate text-foreground/75 tabular-nums"
            }
          >
            {failingChecks > 0
              ? gt`${plural(
                  { count: failingChecks },
                  {
                    one: part`${{ count: failingChecks }} failing check`,
                    other: part`${{ count: failingChecks }} failing checks`,
                  },
                )}`
              : gt`${{ passing: passingChecks }}/${{ total: totalChecks }} ${plural(
                  { count: totalChecks },
                  { one: "check", other: "checks" },
                )}`}
          </div>
        </div>
      ) : null}
      {threadCount > 0 ? (
        <div className="flex min-w-0 items-center gap-2">
          <MessagesSquareIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <div className="min-w-0 truncate text-foreground/75 tabular-nums">
            {gt`${plural(
              { count: threadCount },
              {
                one: part`${{ count: threadCount }} thread`,
                other: part`${{ count: threadCount }} threads`,
              },
            )}`}
          </div>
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
  }
}
