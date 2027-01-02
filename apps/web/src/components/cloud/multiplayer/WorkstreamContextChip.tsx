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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { BookOpenIcon, CircleHelpIcon, PanelRightOpenIcon, ShieldCheckIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";

import { RichContent } from "../../richContent";
import { isDockyardCloud } from "~/cloud/publicConfig";
import { configuredHostedAppUrl } from "~/hostedPairing";
import {
  DOCKYARD_ORIGIN,
  getDockyardContextSnapshot,
  type DockyardContext,
} from "~/lib/dockyardApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { readPreparedConnection } from "~/state/session";
import { useUserQuestionById } from "~/state/userQuestions";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipLabel } from "../../ContextChip";
import { ContextChipPopover } from "../../contextChipParts";
import { WorkstreamItemLink, WorkstreamLink } from "../../entityLinks/EntityLink";
import { useLocalDockyardLinkState } from "../../settings/DockyardMachines";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { PopoverClose } from "../../ui/popover";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import {
  loadCloudReviews,
  useCloudMemoryById,
  useCloudReviewById,
  useWorkstreamById,
  useWorkstreamItemById,
  useWorkstreamMergedInto,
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
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import {
  WorkstreamChipHoverCard,
  WorkstreamItemIcon,
  workstreamItemMetaLabel,
} from "./WorkstreamHoverCards";

export { WorkstreamChipHoverCard };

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

  const label = props.label?.trim();
  // The task or note itself is not loaded, so only the link's own text names it.
  const title = (props.itemId && label) || workstream.title.trim() || label || props.workstreamId;
  const copyMarkdown =
    props.copyMarkdown ??
    formatWorkstreamMarkdownLink({
      workstreamId: workstream.id,
      ...(props.itemId ? { itemId: props.itemId } : {}),
      title,
      origin: resolveDockyardShareOrigin(context, linkState?.origin),
    });

  return (
    <WorkstreamLink
      workstreamId={workstream.id}
      itemId={props.itemId}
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
  );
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

  const { item, workstreamId } = resolved;
  const title = item.title.trim() || props.label?.trim() || item.id;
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
    <WorkstreamItemLink
      itemId={item.id}
      workstreamId={workstreamId}
      label={props.label}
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
          <RichContent className="text-xs text-muted-foreground">{memory.summary}</RichContent>
        ) : null}
        {memory.body.trim() ? (
          <RichContent className="max-h-56 overflow-y-auto text-xs leading-relaxed text-foreground/90">
            {memory.body}
          </RichContent>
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
            <RichContent className="line-clamp-3 text-xs leading-relaxed text-foreground/90">
              {review.summary}
            </RichContent>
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
            <RichContent className="line-clamp-3 text-xs text-muted-foreground">
              {promptText}
            </RichContent>
          ) : null}
          {selectionSummary ? (
            <RichContent className="line-clamp-2 text-xs leading-relaxed text-foreground/90">
              {selectionSummary}
            </RichContent>
          ) : null}
          {record.assumption?.reasoning && record.status === "assumed" ? (
            <RichContent className="line-clamp-2 text-2xs text-muted-foreground">
              {record.assumption.reasoning}
            </RichContent>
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
