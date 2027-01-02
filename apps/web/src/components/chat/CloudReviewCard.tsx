import {
  cloudFindingAvailableActions,
  cloudFindingDecisionLabel,
  cloudFindingFeedbackActionLabel,
  cloudFindingIsDeviation,
  cloudFindingIsShortcut,
  cloudFindingKindLabel,
  cloudFindingSeverityLabel,
  cloudReviewCommitRange,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewTotalFindings,
  cloudReviewTriageSummary,
  formatCloudFindingFeedbackPrompt,
  formatCloudReviewLocation,
  partitionCloudFindings,
  type CloudFindingFeedbackAction,
  type CloudReviewPullRequestCandidate,
} from "@t3tools/client-runtime/cloud-reviews";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  CloudFindingDecision,
  CloudFindingSeverity,
  CloudReview,
  CloudReviewFinding,
  CloudReviewState,
} from "@t3tools/contracts/cloudReviews";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileCode2Icon,
  PanelRightOpenIcon,
  PlusIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import type { CloudFindingFeedbackHandlers } from "../../hooks/useCloudFindingFeedback";
import { cn, isMacPlatform } from "../../lib/utils";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { PullRequestLink } from "../entityLinks/EntityLink";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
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
  review,
  finding,
  compact = false,
  findingFeedback,
}: {
  readonly review: CloudReview;
  readonly finding: CloudReviewFinding;
  readonly compact?: boolean;
  readonly findingFeedback?: CloudFindingFeedbackHandlers | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [selectedAction, setSelectedAction] = useState<CloudFindingFeedbackAction | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmation, setConfirmation] = useState<"added" | "sent" | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const primaryLocation = finding.locations[0];
  const hasDetail = Boolean(
    finding.summary || finding.decisionReason || finding.locations.length > 1,
  );
  const canAdd = findingFeedback?.onAddToComposer !== undefined;
  const canSend = findingFeedback?.onSendFeedback !== undefined;
  const canInteract = canAdd || canSend;
  const canExpand = hasDetail || canInteract;
  const isDeviation = cloudFindingIsDeviation(finding);
  const isShortcut = cloudFindingIsShortcut(finding);
  const severityLabel = cloudFindingSeverityLabel(finding.severity, m);
  const kindLabel = isDeviation
    ? cloudFindingKindLabel("deviation", m)
    : isShortcut
      ? cloudFindingKindLabel("shortcut", m)
      : null;
  const decisionLabel = cloudFindingDecisionLabel(finding.decision, m);
  const actions = cloudFindingAvailableActions(finding);
  if (selectedAction !== null && !actions.includes(selectedAction)) {
    setSelectedAction(null);
  }
  const effectiveAction =
    selectedAction !== null && actions.includes(selectedAction) ? selectedAction : null;
  const payload = formatCloudFindingFeedbackPrompt({
    review,
    finding,
    action: effectiveAction,
    note,
  });
  const canSubmit = payload !== null && !sending;
  const sendSeqRef = useRef(0);
  const sendShortcut =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform) ? "⌘↵" : "Ctrl+↵";
  const addShortcut = "↵";

  const handleAddToComposer = () => {
    if (!payload || !findingFeedback?.onAddToComposer || sending) return;
    if (findingFeedback.onAddToComposer(payload)) {
      setSelectedAction(null);
      setNote("");
      setConfirmation("added");
    }
  };

  const handleSend = () => {
    if (!payload || !findingFeedback?.onSendFeedback || sending) return;
    const seq = ++sendSeqRef.current;
    setSending(true);
    void findingFeedback.onSendFeedback(payload).then(
      (ok) => {
        if (sendSeqRef.current !== seq) return;
        setSending(false);
        if (ok) {
          setSelectedAction(null);
          setNote("");
          setConfirmation("sent");
        }
      },
      () => {
        if (sendSeqRef.current !== seq) return;
        setSending(false);
      },
    );
  };

  const placeholder =
    effectiveAction !== null ? gt`Add an optional note...` : gt`Add feedback or pick an action...`;

  return (
    <li className="rounded-md transition-colors hover:bg-muted/40">
      <button
        type="button"
        disabled={!canExpand}
        aria-expanded={canExpand ? expanded : undefined}
        onClick={() => {
          if (canExpand) setExpanded((prev) => !prev);
        }}
        className={cn(
          "flex w-full items-start gap-2 rounded-md text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          compact ? "px-1.5 py-1" : "px-2 py-1.5",
          canExpand ? "cursor-pointer" : "cursor-default",
        )}
      >
        <span
          aria-label={kindLabel ? `${kindLabel} (${severityLabel})` : severityLabel}
          className={cn(
            "mt-1.5 size-1.5 shrink-0 rounded-full",
            isDeviation
              ? "bg-warning"
              : isShortcut
                ? "bg-info"
                : SEVERITY_DOT_CLASS[finding.severity],
          )}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2">
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
              {kindLabel ? (
                <span
                  className={cn(
                    "shrink-0 rounded px-1 py-0 text-2xs font-medium",
                    isDeviation
                      ? "bg-warning-surface text-warning-foreground"
                      : "bg-info/10 text-info-foreground dark:bg-info/16",
                  )}
                >
                  {kindLabel}
                </span>
              ) : null}
              <span
                className={cn(
                  "min-w-0 flex-1 text-xs font-medium leading-4 text-foreground/90",
                  !expanded && "truncate",
                )}
                dir={textDirection(finding.title)}
              >
                {finding.title}
              </span>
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
      {expanded && canExpand ? (
        <div
          className={cn(
            "pb-2 text-xs text-muted-foreground",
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
          {canInteract ? (
            <div
              data-cloud-finding-actions={finding.id}
              className={cn(
                "flex flex-col gap-1.5",
                hasDetail && "mt-2 border-t border-border/40 pt-2",
              )}
            >
              <div className="flex flex-wrap items-center gap-1">
                {actions.map((action) => {
                  const isSelected = effectiveAction === action;
                  return (
                    <Button
                      key={action}
                      size="micro"
                      variant={isSelected ? "default" : "outline"}
                      aria-pressed={isSelected}
                      disabled={sending}
                      onClick={() => {
                        const next = isSelected ? null : action;
                        setSelectedAction(next);
                        setConfirmation(null);
                        if (next !== null) {
                          inputRef.current?.focus();
                        }
                      }}
                    >
                      {cloudFindingFeedbackActionLabel(action, m)}
                    </Button>
                  );
                })}
                {confirmation !== null ? (
                  <span
                    role="status"
                    className="ml-auto inline-flex items-center gap-1 text-2xs font-medium text-success"
                  >
                    <CheckIcon aria-hidden className="size-3 shrink-0" />
                    {confirmation === "added" ? <T>Added to composer</T> : <T>Sent</T>}
                  </span>
                ) : null}
              </div>
              <div className="flex min-w-0 items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <Input
                    ref={inputRef}
                    size="compact"
                    value={note}
                    disabled={sending}
                    placeholder={placeholder}
                    aria-label={gt`Feedback for finding ${{ title: finding.title }}`}
                    onChange={(event) => {
                      setNote(event.target.value);
                      setConfirmation(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        event.stopPropagation();
                        if ((event.metaKey || event.ctrlKey) && canSend) {
                          handleSend();
                        } else if (canAdd) {
                          handleAddToComposer();
                        } else if (canSend) {
                          handleSend();
                        }
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        if (note.length > 0 || selectedAction !== null) {
                          setNote("");
                          setSelectedAction(null);
                        } else {
                          event.currentTarget.blur();
                        }
                      }
                    }}
                  />
                </div>
                {canAdd ? (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size={compact ? "icon-sm" : "compact"}
                        variant="outline"
                        disabled={!canSubmit}
                        aria-label={gt`Add to composer`}
                        onClick={handleAddToComposer}
                      >
                        <PlusIcon aria-hidden className="size-3" />
                        {compact ? null : (
                          <T context="verb, add finding feedback to composer">Add</T>
                        )}
                      </Button>
                    }
                    label={
                      <T>
                        Add to composer (<Var>{addShortcut}</Var>)
                      </T>
                    }
                  />
                ) : null}
                {canSend ? (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size={compact ? "icon-sm" : "compact"}
                        variant="default"
                        disabled={!canSubmit}
                        aria-label={gt`Send to thread`}
                        onClick={handleSend}
                      >
                        <ArrowUpIcon aria-hidden className="size-3" />
                        {compact ? null : <T context="verb, send finding feedback">Send</T>}
                      </Button>
                    }
                    label={
                      <T>
                        Send to thread (<Var>{sendShortcut}</Var>)
                      </T>
                    }
                  />
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function CloudReviewExpandedBody({
  review,
  compact = false,
  findingFeedback,
  onInspect,
}: {
  readonly review: CloudReview;
  readonly compact?: boolean;
  readonly findingFeedback?: CloudFindingFeedbackHandlers | undefined;
  readonly onInspect: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { codeFindings, deviationFindings, shortcutFindings } = partitionCloudFindings(
    review.findings,
  );
  const hasFindings =
    codeFindings.length > 0 || deviationFindings.length > 0 || shortcutFindings.length > 0;
  const hasSpecialFindings = deviationFindings.length > 0 || shortcutFindings.length > 0;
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
      {hasFindings ? (
        <div
          className={cn(
            review.summary && "mt-2",
            "flex flex-col gap-2",
            compact && "max-h-72 overflow-y-auto",
          )}
        >
          {deviationFindings.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              <p className="px-1.5 text-2xs font-medium text-warning-foreground">
                <T>Deviations from user guidance</T>
              </p>
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {deviationFindings.map((finding) => (
                  <CloudFindingRow
                    key={`${review.id}:${finding.id}`}
                    review={review}
                    finding={finding}
                    compact={compact}
                    findingFeedback={findingFeedback}
                  />
                ))}
              </ul>
            </div>
          ) : null}
          {shortcutFindings.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              <p className="px-1.5 text-2xs font-medium text-info-foreground">
                <T>Shortcuts &amp; workarounds</T>
              </p>
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {shortcutFindings.map((finding) => (
                  <CloudFindingRow
                    key={`${review.id}:${finding.id}`}
                    review={review}
                    finding={finding}
                    compact={compact}
                    findingFeedback={findingFeedback}
                  />
                ))}
              </ul>
            </div>
          ) : null}
          {codeFindings.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              {hasSpecialFindings ? (
                <p className="px-1.5 text-2xs font-medium text-muted-foreground">
                  <T>Code findings</T>
                </p>
              ) : null}
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {codeFindings.map((finding) => (
                  <CloudFindingRow
                    key={`${review.id}:${finding.id}`}
                    review={review}
                    finding={finding}
                    compact={compact}
                    findingFeedback={findingFeedback}
                  />
                ))}
              </ul>
            </div>
          ) : null}
        </div>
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
          <span dir="ltr" className="font-mono">
            {review.id}
          </span>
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
          aria-label={gt`Inspect review ${{ title: review.title || review.id }}`}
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
  threadRef,
  review,
  pullRequest,
  findingFeedback,
  onOpenPr,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly review: CloudReview;
  readonly pullRequest?: CloudReviewPullRequestCandidate | null;
  readonly findingFeedback?: CloudFindingFeedbackHandlers | undefined;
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
            <span
              className="min-w-0 truncate font-medium text-foreground/90"
              dir={textDirection(review.title)}
            >
              {review.title || <T>Review</T>}
            </span>
            <span className="shrink-0 text-muted-foreground">{countsSummary}</span>
            {triageSummary ? (
              <span className="shrink-0 rounded bg-muted/70 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                {triageSummary}
              </span>
            ) : null}
          </button>
          {pullRequest && (threadRef || onOpenPr) ? (
            <PullRequestLink
              url={pullRequest.url}
              environmentId={environmentId}
              threadRef={threadRef}
              onOpen={onOpenPr}
              render={<Button size="xs" variant="ghost" />}
              aria-label={gt`Open pull request #${{ number: pullRequest.number }}`}
            >
              <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
              <span>#{pullRequest.number}</span>
            </PullRequestLink>
          ) : null}
          <SharedTooltipTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Inspect review ${{ title: review.title || review.id }}`}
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
          <CloudReviewExpandedBody
            review={review}
            findingFeedback={findingFeedback}
            onInspect={() => setDetailOpen(true)}
          />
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
  findingFeedback,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly review: CloudReview;
  readonly showBranchTag?: boolean;
  readonly findingFeedback?: CloudFindingFeedbackHandlers | undefined;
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
              <span
                className="min-w-0 truncate text-xs font-medium text-foreground/90"
                dir={textDirection(review.title)}
              >
                {review.title}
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
                aria-label={gt`Inspect review ${{ title: review.title || review.id }}`}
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
          <CloudReviewExpandedBody
            review={review}
            compact
            findingFeedback={findingFeedback}
            onInspect={() => setDetailOpen(true)}
          />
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
