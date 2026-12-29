import {
  formatHotbedFindingFeedbackPrompt,
  formatHotbedReviewLocation,
  hotbedFindingActionLabel,
  hotbedFindingAvailableActions,
  hotbedFindingDecisionLabel,
  hotbedFindingSeverityLabel,
  hotbedReviewCommitRange,
  hotbedReviewCountsSummary,
  hotbedReviewExternalUrl,
  hotbedReviewStateLabel,
  hotbedReviewTotalFindings,
  hotbedReviewTriageSummary,
  sortHotbedFindings,
  type HotbedFindingActionKind,
  type HotbedReviewPullRequestCandidate,
} from "@t3tools/client-runtime/hotbed-reviews";
import type {
  HotbedFindingDecision,
  HotbedFindingSeverity,
  HotbedReview,
  HotbedReviewFinding,
  HotbedReviewState,
} from "@t3tools/contracts/hotbed";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileCode2Icon,
  PlusIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import type { HotbedFindingFeedbackHandlers } from "../../hooks/useHotbedFindingFeedback";
import type { HotbedUrlClickEvent } from "../../hooks/useOpenHotbedUrl";
import { cn, isMacPlatform } from "../../lib/utils";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const REVIEW_STATE_DOT_CLASS: Record<HotbedReviewState, string> = {
  requested: "bg-amber-500",
  in_progress: "bg-info",
  done: "bg-amber-500",
  closed: "bg-emerald-500",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground/50",
};

const SEVERITY_DOT_CLASS: Record<HotbedFindingSeverity, string> = {
  important: "bg-amber-500",
  pre_existing: "bg-sky-500",
  nit: "bg-muted-foreground/55",
};

const DECISION_TONE_CLASS: Record<HotbedFindingDecision, string> = {
  open: "text-amber-600 dark:text-amber-400",
  accepted: "text-sky-600 dark:text-sky-400",
  fixed: "text-emerald-600 dark:text-emerald-400",
  deferred: "text-muted-foreground",
  wont_fix: "text-muted-foreground",
  invalid: "text-muted-foreground",
  dismissed: "text-muted-foreground",
};

function reviewStatusDotClass(review: HotbedReview): string {
  if (review.state === "done" && review.counts.open === 0 && review.counts.accepted === 0) {
    return "bg-emerald-500";
  }
  return REVIEW_STATE_DOT_CLASS[review.state];
}

function HotbedFindingRow({
  review,
  finding,
  compact = false,
  findingFeedback,
}: {
  readonly review: HotbedReview;
  readonly finding: HotbedReviewFinding;
  readonly compact?: boolean;
  readonly findingFeedback?: HotbedFindingFeedbackHandlers | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [selectedAction, setSelectedAction] = useState<HotbedFindingActionKind | null>(null);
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
  const severityLabel = hotbedFindingSeverityLabel(finding.severity, m);
  const decisionLabel = hotbedFindingDecisionLabel(finding.decision, m);
  const actions = hotbedFindingAvailableActions(finding);
  if (selectedAction !== null && !actions.includes(selectedAction)) {
    setSelectedAction(null);
  }
  const effectiveAction =
    selectedAction !== null && actions.includes(selectedAction) ? selectedAction : null;
  const payload = formatHotbedFindingFeedbackPrompt({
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
    effectiveAction !== null
      ? gt`Optional note for ${{ action: hotbedFindingActionLabel(effectiveAction, m) }}…`
      : gt`Add a note about this finding…`;

  return (
    <li
      data-hotbed-finding-id={finding.id}
      className="rounded-md transition-colors hover:bg-muted/40"
    >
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
                "min-w-0 flex-1 font-medium text-foreground/90",
                compact ? "text-xs leading-4" : "text-xs leading-4",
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
              <span className="truncate">{formatHotbedReviewLocation(primaryLocation)}</span>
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
                  {formatHotbedReviewLocation(loc)}
                </li>
              ))}
            </ul>
          ) : null}
          {canInteract ? (
            <div
              data-hotbed-finding-actions={finding.id}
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
                      {hotbedFindingActionLabel(action, m)}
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

function HotbedReviewExpandedBody({
  review,
  compact = false,
  findingFeedback,
  onOpenUrl,
  onOpenExternal,
}: {
  readonly review: HotbedReview;
  readonly compact?: boolean;
  readonly findingFeedback?: HotbedFindingFeedbackHandlers | undefined;
  readonly onOpenUrl: (url: string, event?: HotbedUrlClickEvent) => void;
  readonly onOpenExternal: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const url = hotbedReviewExternalUrl(review);
  const findings = sortHotbedFindings(review.findings);
  const commitRange = hotbedReviewCommitRange(review);
  const totalFindings = hotbedReviewTotalFindings(review);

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
            compact && "max-h-72 overflow-y-auto",
          )}
        >
          {findings.map((finding) => (
            <HotbedFindingRow
              key={`${review.id}:${finding.id}`}
              review={review}
              finding={finding}
              compact={compact}
              findingFeedback={findingFeedback}
            />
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
          <span>{hotbedReviewStateLabel(review.state, m)}</span>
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
        {url ? (
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Open review #${{ id: review.id }} in Hotbed`}
            onClick={(event) => onOpenUrl(url, event)}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                onOpenExternal(url);
              }
            }}
          >
            <T>Open in Hotbed</T>
            <ArrowUpRightIcon aria-hidden className="size-3" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Compact expandable Hotbed review summary attached inline beneath a delegated review subagent
 * row in the chat timeline.
 */
export function HotbedReviewInlineCard({
  review,
  pullRequest,
  findingFeedback,
  onOpenPr,
  onOpenUrl,
  onOpenExternal,
}: {
  readonly review: HotbedReview;
  readonly pullRequest?: HotbedReviewPullRequestCandidate | null;
  readonly findingFeedback?: HotbedFindingFeedbackHandlers | undefined;
  readonly onOpenPr?: ((event: ReactMouseEvent<HTMLElement>, url: string) => void) | undefined;
  readonly onOpenUrl: (url: string, event?: HotbedUrlClickEvent) => void;
  readonly onOpenExternal: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const url = hotbedReviewExternalUrl(review);
  const countsSummary = hotbedReviewCountsSummary(review, m);
  const triageSummary = hotbedReviewTriageSummary(review, m);

  return (
    <div
      data-hotbed-review-card={review.id}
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
              Hotbed #<Var>{review.id}</Var>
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
        {url ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Open review #${{ id: review.id }} in Hotbed`}
                onClick={(event) => onOpenUrl(url, event)}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    onOpenExternal(url);
                  }
                }}
              >
                <T>Hotbed</T>
                <ArrowUpRightIcon aria-hidden className="size-3" />
              </Button>
            }
            label={<T>Open review in Hotbed side panel</T>}
          />
        ) : null}
      </div>
      {expanded ? (
        <HotbedReviewExpandedBody
          review={review}
          findingFeedback={findingFeedback}
          onOpenUrl={onOpenUrl}
          onOpenExternal={onOpenExternal}
        />
      ) : null}
    </div>
  );
}

/**
 * Compact expandable Hotbed review item for the Thread Details panel and Pull Request summary.
 */
export function HotbedReviewDetailsItem({
  review,
  showBranchTag = false,
  findingFeedback,
  onOpenUrl,
  onOpenExternal,
}: {
  readonly review: HotbedReview;
  readonly showBranchTag?: boolean;
  readonly findingFeedback?: HotbedFindingFeedbackHandlers | undefined;
  readonly onOpenUrl: (url: string, event?: HotbedUrlClickEvent) => void;
  readonly onOpenExternal: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const url = hotbedReviewExternalUrl(review);
  const countsSummary = hotbedReviewCountsSummary(review, m);
  const triageSummary = hotbedReviewTriageSummary(review, m);
  const subtitle = [countsSummary, triageSummary, showBranchTag ? review.branch : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <li
      data-hotbed-review-item={review.id}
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
              <span className="shrink-0 text-xs font-medium text-foreground/90">#{review.id}</span>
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
        {url ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Open review #${{ id: review.id }} in Hotbed`}
                onClick={(event) => onOpenUrl(url, event)}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    onOpenExternal(url);
                  }
                }}
              >
                <ArrowUpRightIcon aria-hidden className="size-3" />
              </Button>
            }
            label={<T>Open review in Hotbed side panel</T>}
            side="left"
          />
        ) : null}
      </div>
      {expanded ? (
        <HotbedReviewExpandedBody
          review={review}
          compact
          findingFeedback={findingFeedback}
          onOpenUrl={onOpenUrl}
          onOpenExternal={onOpenExternal}
        />
      ) : null}
    </li>
  );
}
