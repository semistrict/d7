import {
  cloudFindingDecisionLabel,
  cloudFindingSeverityLabel,
  cloudReviewCommitRange,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewTotalFindings,
  cloudReviewTriageSummary,
  formatCloudReviewLocation,
  sortCloudFindings,
  type CloudReviewPullRequestCandidate,
} from "@t3tools/client-runtime/cloud-reviews";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CloudFindingDecision,
  CloudFindingSeverity,
  CloudReview,
  CloudReviewFinding,
  CloudReviewState,
} from "@t3tools/contracts/cloudReviews";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileCode2Icon,
  PanelRightOpenIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState, type MouseEvent as ReactMouseEvent } from "react";

import { cn } from "../../lib/utils";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { CloudReviewDetailDialog } from "./CloudReviewDetailDialog";

const REVIEW_STATE_DOT_CLASS: Record<CloudReviewState, string> = {
  requested: "bg-amber-500",
  in_progress: "bg-info",
  done: "bg-amber-500",
  closed: "bg-emerald-500",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground/50",
};

const SEVERITY_DOT_CLASS: Record<CloudFindingSeverity, string> = {
  important: "bg-amber-500",
  pre_existing: "bg-sky-500",
  nit: "bg-muted-foreground/55",
};

const DECISION_TONE_CLASS: Record<CloudFindingDecision, string> = {
  open: "text-amber-600 dark:text-amber-400",
  accepted: "text-sky-600 dark:text-sky-400",
  fixed: "text-emerald-600 dark:text-emerald-400",
  deferred: "text-muted-foreground",
  wont_fix: "text-muted-foreground",
  invalid: "text-muted-foreground",
  dismissed: "text-muted-foreground",
};

function reviewStatusDotClass(review: CloudReview): string {
  if (review.state === "done" && review.counts.open === 0 && review.counts.accepted === 0) {
    return "bg-emerald-500";
  }
  return REVIEW_STATE_DOT_CLASS[review.state];
}

function CloudFindingRow({
  finding,
  compact = false,
}: {
  readonly finding: CloudReviewFinding;
  readonly compact?: boolean;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const primaryLocation = finding.locations[0];
  const hasDetail = Boolean(
    finding.summary || finding.decisionReason || finding.locations.length > 1,
  );
  const severityLabel = cloudFindingSeverityLabel(finding.severity, m);
  const decisionLabel = cloudFindingDecisionLabel(finding.decision, m);

  return (
    <li className="rounded-md transition-colors hover:bg-muted/40">
      <button
        type="button"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? expanded : undefined}
        onClick={() => {
          if (hasDetail) setExpanded((prev) => !prev);
        }}
        className={cn(
          "flex w-full items-start gap-2 rounded-md text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          compact ? "px-1.5 py-1" : "px-2 py-1.5",
          hasDetail ? "cursor-pointer" : "cursor-default",
        )}
      >
        <span
          aria-label={severityLabel}
          className={cn(
            "mt-1.5 size-1.5 shrink-0 rounded-full",
            SEVERITY_DOT_CLASS[finding.severity],
          )}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 text-xs font-medium leading-4 text-foreground/90",
                !expanded && "truncate",
              )}
              dir={textDirection(finding.title)}
            >
              {finding.title}
            </span>
            <span
              className={cn("shrink-0 text-2xs font-medium", DECISION_TONE_CLASS[finding.decision])}
            >
              {decisionLabel}
            </span>
          </span>
          {primaryLocation ? (
            <span
              dir="ltr"
              className="flex min-w-0 items-center gap-1 font-mono text-2xs text-muted-foreground"
            >
              <FileCode2Icon aria-hidden className="size-3 shrink-0 opacity-70" />
              <span className="truncate">{formatCloudReviewLocation(primaryLocation)}</span>
            </span>
          ) : null}
        </span>
      </button>
      {expanded && hasDetail ? (
        <div
          className={cn(
            "pb-1.5 text-xs text-muted-foreground",
            compact ? "pl-5 pr-1.5" : "pl-5.5 pr-2",
          )}
        >
          {finding.summary ? (
            <p className="leading-relaxed" dir={textDirection(finding.summary)}>
              {finding.summary}
            </p>
          ) : null}
          {finding.decisionReason ? (
            <p
              className="mt-1 text-2xs text-muted-foreground/85"
              dir={textDirection(finding.decisionReason)}
            >
              <span className="font-medium">{decisionLabel}:</span> {finding.decisionReason}
            </p>
          ) : null}
          {finding.locations.length > 1 ? (
            <ul className="mt-1 flex flex-col gap-0.5">
              {finding.locations.slice(1).map((loc) => (
                <li
                  key={`${loc.path}:${loc.startLine ?? 0}:${loc.endLine ?? 0}`}
                  dir="ltr"
                  className="truncate font-mono text-2xs text-muted-foreground/80"
                >
                  {formatCloudReviewLocation(loc)}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function CloudReviewExpandedBody({
  review,
  compact = false,
  onInspect,
}: {
  readonly review: CloudReview;
  readonly compact?: boolean;
  readonly onInspect: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const findings = sortCloudFindings(review.findings);
  const commitRange = cloudReviewCommitRange(review);
  const totalFindings = cloudReviewTotalFindings(review);

  return (
    <div className={cn("border-t border-border/50", compact ? "px-2 py-2" : "px-3 py-2.5")}>
      {review.summary ? (
        <p
          className={cn(
            "text-muted-foreground",
            compact ? "text-xs leading-4" : "text-xs leading-relaxed",
          )}
          dir={textDirection(review.summary)}
        >
          {review.summary}
        </p>
      ) : null}
      {findings.length > 0 ? (
        <ul
          className={cn(
            "m-0 list-none p-0",
            review.summary && "mt-2",
            "flex flex-col gap-0.5",
            compact && "max-h-52 overflow-y-auto",
          )}
        >
          {findings.map((finding) => (
            <CloudFindingRow key={finding.id} finding={finding} compact={compact} />
          ))}
        </ul>
      ) : totalFindings === 0 ? (
        <p className={cn("text-xs text-muted-foreground", review.summary && "mt-1.5")}>
          {review.state === "in_progress" || review.state === "requested" ? (
            <T>Review is still in progress.</T>
          ) : (
            <T>No findings reported.</T>
          )}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-2 text-2xs text-muted-foreground">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span>{cloudReviewStateLabel(review.state, m)}</span>
          {review.model ? <span dir="ltr">{review.model}</span> : null}
          {commitRange ? (
            <span dir="ltr" className="font-mono">
              {commitRange}
            </span>
          ) : null}
          {review.walkthroughSteps ? (
            <span>
              <T>
                Walkthrough (<Var>{review.walkthroughSteps}</Var>)
              </T>
            </span>
          ) : null}
        </span>
        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Inspect review #${{ id: review.number }}`}
          onClick={onInspect}
        >
          <T>Open review</T>
          <PanelRightOpenIcon aria-hidden className="size-3" />
        </Button>
      </div>
    </div>
  );
}

/**
 * Compact expandable D7 cloud review summary attached inline beneath a delegated review subagent
 * row in the chat timeline.
 */
export function CloudReviewInlineCard({
  environmentId,
  review,
  pullRequest,
  onOpenPr,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly review: CloudReview;
  readonly pullRequest?: CloudReviewPullRequestCandidate | null;
  readonly onOpenPr?: ((event: ReactMouseEvent<HTMLElement>, url: string) => void) | undefined;
  readonly onMutated?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const countsSummary = cloudReviewCountsSummary(review, m);
  const triageSummary = cloudReviewTriageSummary(review, m);

  return (
    <>
      <div
        data-cloud-review-card={review.id}
        className="ml-6 mt-1 overflow-hidden rounded-lg border border-border/60 bg-card/45"
      >
        <div className="flex min-w-0 items-center gap-1.5 px-2.5 py-1.5">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-start text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {expanded ? (
              <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", reviewStatusDotClass(review))}
            />
            <span className="shrink-0 font-medium text-foreground/90">
              <T>
                Review #<Var>{review.number}</Var>
              </T>
            </span>
            <span className="min-w-0 truncate text-muted-foreground">{countsSummary}</span>
            {triageSummary ? (
              <span className="shrink-0 rounded bg-muted/70 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                {triageSummary}
              </span>
            ) : null}
          </button>
          {pullRequest && onOpenPr ? (
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Open pull request #${{ number: pullRequest.number }}`}
              onClick={(event) => onOpenPr(event, pullRequest.url)}
            >
              <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
              <span>#{pullRequest.number}</span>
            </Button>
          ) : null}
          <SharedTooltipTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Inspect review #${{ id: review.number }}`}
                onClick={() => setDetailOpen(true)}
              >
                <T>Inspect</T>
                <PanelRightOpenIcon aria-hidden className="size-3" />
              </Button>
            }
            label={<T>Inspect review details and triage findings</T>}
          />
        </div>
        {expanded ? (
          <CloudReviewExpandedBody review={review} onInspect={() => setDetailOpen(true)} />
        ) : null}
      </div>
      {detailOpen ? (
        <CloudReviewDetailDialog
          environmentId={environmentId}
          review={review}
          open={detailOpen}
          onOpenChange={setDetailOpen}
          onMutated={onMutated}
        />
      ) : null}
    </>
  );
}

/**
 * Compact expandable D7 cloud review item for the Thread Details panel and Pull Request summary.
 */
export function CloudReviewDetailsItem({
  environmentId,
  review,
  showBranchTag = false,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly review: CloudReview;
  readonly showBranchTag?: boolean;
  readonly onMutated?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const countsSummary = cloudReviewCountsSummary(review, m);
  const triageSummary = cloudReviewTriageSummary(review, m);
  const subtitle = [countsSummary, triageSummary, showBranchTag ? review.branch : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      <li
        data-cloud-review-item={review.id}
        className={cn(
          "rounded-lg transition-colors",
          expanded && "border border-border/55 bg-card/50",
        )}
      >
        <div className="group flex min-w-0 items-center gap-0.5 rounded-lg px-2 py-1.5 hover:bg-accent/55">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="relative mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">
              <ShieldCheckIcon aria-hidden className="size-3.5 text-muted-foreground" />
              <span
                aria-hidden
                className={cn(
                  "absolute -right-0.5 -top-0.5 size-1.5 rounded-full",
                  reviewStatusDotClass(review),
                )}
              />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span className="shrink-0 text-xs font-medium text-foreground/90">
                  #{review.number}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-xs text-foreground/80"
                  dir={textDirection(review.title)}
                >
                  {review.title}
                </span>
              </span>
              <span className="line-clamp-2 text-2xs leading-3.5 text-muted-foreground">
                {subtitle}
              </span>
            </span>
            {expanded ? (
              <ChevronDownIcon
                aria-hidden
                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
              />
            ) : (
              <ChevronRightIcon
                aria-hidden
                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
              />
            )}
          </button>
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Inspect review #${{ id: review.number }}`}
                onClick={() => setDetailOpen(true)}
              >
                <PanelRightOpenIcon aria-hidden className="size-3" />
              </Button>
            }
            label={<T>Inspect review details</T>}
            side="left"
          />
        </div>
        {expanded ? (
          <CloudReviewExpandedBody review={review} compact onInspect={() => setDetailOpen(true)} />
        ) : null}
      </li>
      {detailOpen ? (
        <CloudReviewDetailDialog
          environmentId={environmentId}
          review={review}
          open={detailOpen}
          onOpenChange={setDetailOpen}
          onMutated={onMutated}
        />
      ) : null}
    </>
  );
}
