import { useAtomValue } from "@effect/atom-react";
import {
  cloudFindingDecisionLabel,
  cloudFindingIsDeviation,
  cloudFindingIsShortcut,
  cloudFindingKindLabel,
  cloudFindingQuickActionLabel,
  cloudFindingSeverityLabel,
  cloudReviewCommitRange,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewVerdictLabel,
  formatCloudReviewLocation,
  partitionCloudFindings,
} from "@t3tools/client-runtime/cloud-reviews";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CloudFindingDecision,
  CloudFindingQuickAction,
  CloudFindingSeverity,
  CloudReview,
  CloudReviewFinding,
  CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileCode2Icon,
  HistoryIcon,
  MessageSquareIcon,
  SendIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState } from "react";

import {
  useCloudReviewDetail,
  useSupportsServerCloudReviews,
} from "../../hooks/useThreadCloudReviews";
import { proseTextQuoteContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { RichText } from "../RichText";
import { CiteableProseRegion } from "./ProseSelectionScope";
import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import { WorkstreamItemContextChip } from "../cloud/multiplayer/WorkstreamContextChip";
import {
  lifecycleCloudReview,
  respondCloudReview,
  submitCloudReview,
  triageCloudReview,
} from "../cloud/multiplayer/multiplayerApi";
import { reviewCommentFromRecord } from "../../lib/composerContextRecords";
import { cn, randomUUID } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "~/textDirection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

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

type DetailTab = "findings" | "walkthrough" | "discussion";

function FindingDetailCard({
  finding,
  workstreamId,
  canOperate,
  busy,
  onQuickAction,
  onReopen,
  onReply,
}: {
  readonly finding: CloudReviewFinding;
  readonly workstreamId: string | undefined;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly onQuickAction: (findingId: number, action: CloudFindingQuickAction) => void;
  readonly onReopen: (findingId: number) => void;
  readonly onReply: (findingId: number, body: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const [sendingReply, setSendingReply] = useState(false);

  const isDeviation = cloudFindingIsDeviation(finding);
  const isShortcut = cloudFindingIsShortcut(finding);
  const severityLabel = cloudFindingSeverityLabel(finding.severity, m);
  const kindLabel = isDeviation
    ? cloudFindingKindLabel("deviation", m)
    : isShortcut
      ? cloudFindingKindLabel("shortcut", m)
      : null;
  const decisionLabel = cloudFindingDecisionLabel(finding.decision, m);
  const isUnresolved = finding.decision === "open" || finding.decision === "accepted";

  async function handleSendReply() {
    const trimmed = replyDraft.trim();
    if (!trimmed || sendingReply) return;
    setSendingReply(true);
    const ok = await onReply(finding.id, trimmed);
    setSendingReply(false);
    if (ok) {
      setReplyDraft("");
      setReplyOpen(false);
    }
  }

  return (
    <li className="rounded-lg border border-border/60 bg-card/50 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span
            aria-label={kindLabel ? `${kindLabel} (${severityLabel})` : severityLabel}
            className={cn(
              "mt-1.5 size-2 shrink-0 rounded-full",
              isDeviation
                ? "bg-warning"
                : isShortcut
                  ? "bg-info"
                  : SEVERITY_DOT_CLASS[finding.severity],
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-2xs font-mono text-muted-foreground">F{finding.id}</span>
              <RichText
                text={finding.title}
                inline
                className="text-sm font-medium text-foreground"
              />
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              {kindLabel ? (
                <Badge variant={isDeviation ? "warning" : "info"} size="sm">
                  {kindLabel}
                </Badge>
              ) : null}
              <Badge variant="outline" size="sm">
                {severityLabel}
              </Badge>
              {finding.verdict ? (
                <Badge variant="outline" size="sm">
                  {finding.verdict.toUpperCase()}
                </Badge>
              ) : null}
              {finding.category ? <span>{finding.category}</span> : null}
              {finding.quickAction ? (
                <Badge variant="secondary" size="sm">
                  {cloudFindingQuickActionLabel(finding.quickAction, m)}
                </Badge>
              ) : null}
              {finding.workstreamTaskId ? (
                <WorkstreamItemContextChip
                  itemId={finding.workstreamTaskId}
                  workstreamId={workstreamId}
                  label={gt`Task filed`}
                  fallback={
                    <Badge variant="outline" size="sm">
                      <T>Task filed</T>
                    </Badge>
                  }
                />
              ) : null}
            </div>
          </div>
        </div>
        <span className={cn("shrink-0 text-xs font-medium", DECISION_TONE_CLASS[finding.decision])}>
          {decisionLabel}
        </span>
      </div>

      {finding.summary ? (
        <RichText
          text={finding.summary}
          className="mt-2 text-xs leading-relaxed text-foreground/85"
        />
      ) : null}

      {finding.failureScenario ? (
        <div className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
          <span className="font-medium text-foreground/80">
            <T>Failure scenario:</T>
          </span>
          <RichText
            text={finding.failureScenario}
            className="text-xs leading-relaxed text-muted-foreground"
          />
        </div>
      ) : null}

      {finding.locations.length > 0 ? (
        <div className="mt-2 flex flex-col gap-1.5">
          {finding.locations.map((loc) => (
            <div
              key={`${loc.path}:${loc.startLine ?? 0}:${loc.endLine ?? 0}`}
              className="rounded-md border border-border/50 bg-muted/35 p-2"
            >
              <div
                dir="ltr"
                className="flex items-center gap-1.5 font-mono text-2xs text-muted-foreground"
              >
                <FileCode2Icon aria-hidden className="size-3 shrink-0 opacity-75" />
                <span className="truncate">{formatCloudReviewLocation(loc)}</span>
              </div>
              {loc.excerpt ? (
                <pre
                  dir="ltr"
                  className="mt-1.5 max-h-40 overflow-auto whitespace-pre font-mono text-2xs leading-relaxed text-foreground/85"
                >
                  {loc.excerpt}
                </pre>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {finding.decisionReason || finding.fixedCommit || finding.invalidEvidence ? (
        <div className="mt-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-2xs text-muted-foreground">
          {finding.decisionReason ? (
            <p dir={textDirection(finding.decisionReason)}>
              <span className="font-medium text-foreground/80">{decisionLabel}:</span>{" "}
              <RichText text={finding.decisionReason} inline />
            </p>
          ) : null}
          {finding.fixedCommit ? (
            <p dir="ltr" className="mt-0.5 font-mono">
              {finding.fixedCommit.slice(0, 12)}
              {finding.fixedWhere ? ` · ${finding.fixedWhere}` : ""}
              {finding.fixedNotes ? `: ${finding.fixedNotes}` : ""}
            </p>
          ) : null}
          {finding.invalidEvidence ? (
            <RichText text={finding.invalidEvidence} className="mt-0.5" />
          ) : null}
        </div>
      ) : null}

      {canOperate ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/40 pt-2">
          {isUnresolved ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onQuickAction(finding.id, "verify")}
              >
                <T>Verify</T>
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onQuickAction(finding.id, "fix_if_verified")}
              >
                <T>Fix if verified</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => onQuickAction(finding.id, "wont_fix")}
              >
                <T>Won&apos;t fix</T>
              </Button>
            </>
          ) : (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => onReopen(finding.id)}>
              <T>Reopen</T>
            </Button>
          )}
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => setReplyOpen((prev) => !prev)}
          >
            <MessageSquareIcon aria-hidden className="size-3" />
            <T>Comment</T>
          </Button>
        </div>
      ) : null}

      {replyOpen ? (
        <div className="mt-2 flex flex-col gap-1.5">
          <Textarea
            size="sm"
            placeholder={gt`Leave a comment on finding F${{ id: finding.id }}…`}
            value={replyDraft}
            onChange={(event) => setReplyDraft(event.target.value)}
            rows={2}
          />
          <div className="flex justify-end gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setReplyOpen(false);
                setReplyDraft("");
              }}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              disabled={sendingReply || replyDraft.trim().length === 0}
              onClick={() => void handleSendReply()}
            >
              <SendIcon aria-hidden className="size-3" />
              <T>Post comment</T>
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function CloudReviewDetailDialog({
  environmentId,
  review,
  open,
  onOpenChange,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly review: CloudReview;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onMutated?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const serverSupported = useSupportsServerCloudReviews(environmentId);
  const connected = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection.phase === "connected",
  );
  const dockyardContext = useDockyardContext();
  const useDirectCloud = (!serverSupported || !connected) && dockyardContext !== null;
  const { detail, loading, refresh } = useCloudReviewDetail(
    environmentId,
    review.id,
    open,
    review.orgId,
  );
  const serverCanOperate = useAtomValue(
    serverEnvironment.triageCloudReview.permissionAtom(environmentId),
  );
  const cloudCanOperate = Boolean(
    dockyardContext &&
    (dockyardContext.activeOrg.isAdmin ||
      dockyardContext.activeOrg.permissions.includes("threads:write")),
  );
  const canOperate = useDirectCloud ? cloudCanOperate : serverCanOperate;
  const runTriage = useAtomCommand(serverEnvironment.triageCloudReview, {
    label: "cloud review triage",
    reportFailure: false,
  });
  const runRespond = useAtomCommand(serverEnvironment.respondCloudReview, {
    label: "cloud review respond",
    reportFailure: false,
  });
  const runSubmit = useAtomCommand(serverEnvironment.submitCloudReview, {
    label: "cloud review submit",
    reportFailure: false,
  });
  const runLifecycle = useAtomCommand(serverEnvironment.lifecycleCloudReview, {
    label: "cloud review lifecycle",
    reportFailure: false,
  });

  const [tab, setTab] = useState<DetailTab>("findings");
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [verdict, setVerdict] = useState<CloudReviewSubmissionVerdict>("comment");
  const [submitComment, setSubmitComment] = useState("");
  const [panelViewport, setPanelViewport] = useState<HTMLDivElement | null>(null);

  const activeReview = detail ?? review;
  const { codeFindings, deviationFindings, shortcutFindings } = partitionCloudFindings(
    activeReview.findings,
  );
  const findingsCount = codeFindings.length + deviationFindings.length + shortcutFindings.length;
  const hasSpecialFindings = deviationFindings.length > 0 || shortcutFindings.length > 0;
  const commitRange = cloudReviewCommitRange(activeReview);
  const hasWalkthrough = Boolean(detail?.walkthrough && detail.walkthrough.steps.length > 0);
  const responses = detail?.responses ?? [];
  const events = detail?.events ?? [];

  function reportError(error: unknown, title: string) {
    toastManager.add({
      type: "error",
      title,
      description: errorDisplayMessage(error, m) ?? String(error),
    });
  }

  async function handleQuickAction(findingId: number, quickAction: CloudFindingQuickAction) {
    setBusy(true);
    if (useDirectCloud) {
      const res = await triageCloudReview(activeReview.id, {
        findingIds: [findingId],
        quickAction,
        orgId: activeReview.orgId,
      });
      setBusy(false);
      if (res.ok) {
        refresh();
        onMutated?.();
      } else {
        reportError(res.error, gt`Could not update finding`);
      }
      return;
    }
    const result = await runTriage({
      environmentId,
      input: {
        reviewId: activeReview.id,
        orgId: activeReview.orgId,
        findingIds: [findingId],
        quickAction,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      refresh();
      onMutated?.();
    } else if (!isAtomCommandInterrupted(result)) {
      reportError(squashAtomCommandFailure(result), gt`Could not update finding`);
    }
  }

  async function handleReopenFinding(findingId: number) {
    setBusy(true);
    if (useDirectCloud) {
      const res = await triageCloudReview(activeReview.id, {
        findingIds: [findingId],
        decision: "open",
        orgId: activeReview.orgId,
      });
      setBusy(false);
      if (res.ok) {
        refresh();
        onMutated?.();
      } else {
        reportError(res.error, gt`Could not reopen finding`);
      }
      return;
    }
    const result = await runTriage({
      environmentId,
      input: {
        reviewId: activeReview.id,
        orgId: activeReview.orgId,
        findingIds: [findingId],
        decision: "open",
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      refresh();
      onMutated?.();
    } else if (!isAtomCommandInterrupted(result)) {
      reportError(squashAtomCommandFailure(result), gt`Could not reopen finding`);
    }
  }

  async function handleReplyFinding(findingId: number, body: string): Promise<boolean> {
    if (useDirectCloud) {
      const res = await respondCloudReview(activeReview.id, {
        findingId,
        body,
        orgId: activeReview.orgId,
      });
      if (res.ok) {
        refresh();
        onMutated?.();
        return true;
      }
      reportError(res.error, gt`Could not post comment`);
      return false;
    }
    const result = await runRespond({
      environmentId,
      input: {
        reviewId: activeReview.id,
        orgId: activeReview.orgId,
        findingId,
        body,
      },
    });
    if (result._tag === "Success") {
      refresh();
      onMutated?.();
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(squashAtomCommandFailure(result), gt`Could not post comment`);
    }
    return false;
  }

  async function handleSubmitReview() {
    setBusy(true);
    if (useDirectCloud) {
      const res = await submitCloudReview(activeReview.id, {
        verdict,
        ...(submitComment.trim() ? { comment: submitComment.trim() } : {}),
        orgId: activeReview.orgId,
      });
      setBusy(false);
      if (res.ok) {
        setSubmitComment("");
        refresh();
        onMutated?.();
      } else {
        reportError(res.error, gt`Could not submit review`);
      }
      return;
    }
    const result = await runSubmit({
      environmentId,
      input: {
        reviewId: activeReview.id,
        orgId: activeReview.orgId,
        verdict,
        ...(submitComment.trim() ? { comment: submitComment.trim() } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setSubmitComment("");
      refresh();
      onMutated?.();
    } else if (!isAtomCommandInterrupted(result)) {
      reportError(squashAtomCommandFailure(result), gt`Could not submit review`);
    }
  }

  async function handleLifecycle(action: "close" | "reopen" | "cancel") {
    setBusy(true);
    if (useDirectCloud) {
      const res = await lifecycleCloudReview(activeReview.id, {
        action,
        orgId: activeReview.orgId,
      });
      setBusy(false);
      if (res.ok) {
        refresh();
        onMutated?.();
      } else {
        reportError(res.error, gt`Could not update review state`);
      }
      return;
    }
    const result = await runLifecycle({
      environmentId,
      input: {
        reviewId: activeReview.id,
        orgId: activeReview.orgId,
        action,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      refresh();
      onMutated?.();
    } else if (!isAtomCommandInterrupted(result)) {
      reportError(squashAtomCommandFailure(result), gt`Could not update review state`);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <span className="flex flex-wrap items-center gap-2">
              <ShieldCheckIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1" dir={textDirection(activeReview.title)}>
                {activeReview.title}
              </span>
            </span>
          </DialogTitle>
          <DialogDescription>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span dir="ltr" className="font-mono">
                {activeReview.id}
              </span>
              <span>·</span>
              <span>{cloudReviewStateLabel(activeReview.state, m)}</span>
              <span>·</span>
              <span>{cloudReviewCountsSummary(activeReview, m)}</span>
              {activeReview.model ? (
                <>
                  <span>·</span>
                  <span dir="ltr">{activeReview.model}</span>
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
              {activeReview.branch ? (
                <>
                  <span>·</span>
                  <span dir="ltr" className="font-mono">
                    {activeReview.branch}
                  </span>
                </>
              ) : null}
            </span>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel viewportRef={setPanelViewport}>
          <CiteableProseRegion
            viewport={panelViewport}
            environmentId={environmentId}
            buildQuote={({ text, sourceLabel }) =>
              reviewCommentFromRecord(
                proseTextQuoteContext({
                  id: `cloud-review-quote:${activeReview.id}:${randomUUID()}`,
                  sectionId: `cloud-review:${activeReview.id}`,
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- context record sent to the agent
                  title: `Review #${activeReview.number}`,
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- context record sent to the agent
                  sourceLabel: sourceLabel || "Review",
                  quote: text,
                }),
              )
            }
          >
            <div className="flex flex-col gap-3">
              {activeReview.summary ? (
                <RichText
                  text={activeReview.summary}
                  className="rounded-lg border border-border/50 bg-muted/30 px-3 py-2 text-xs leading-relaxed text-foreground/85"
                />
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 pb-2">
                <Button
                  size="xs"
                  variant={tab === "findings" ? "secondary" : "ghost"}
                  onClick={() => setTab("findings")}
                >
                  <T>
                    Findings (<Var>{findingsCount}</Var>)
                  </T>
                </Button>
                {hasWalkthrough ? (
                  <Button
                    size="xs"
                    variant={tab === "walkthrough" ? "secondary" : "ghost"}
                    onClick={() => setTab("walkthrough")}
                  >
                    <T>
                      Walkthrough (<Var>{detail?.walkthrough?.steps.length ?? 0}</Var>)
                    </T>
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant={tab === "discussion" ? "secondary" : "ghost"}
                  onClick={() => setTab("discussion")}
                >
                  <T>
                    Discussion (<Var>{responses.length}</Var>)
                  </T>
                </Button>
                {loading ? (
                  <span className="ml-auto inline-flex">
                    <Spinner aria-hidden />
                  </span>
                ) : null}
              </div>

              {tab === "findings" ? (
                findingsCount > 0 ? (
                  <div className="flex flex-col gap-3">
                    {deviationFindings.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        <h4 className="text-xs font-medium text-warning-foreground">
                          <T>
                            Deviations from user guidance (<Var>{deviationFindings.length}</Var>)
                          </T>
                        </h4>
                        <ul className="m-0 flex list-none flex-col gap-2 p-0">
                          {deviationFindings.map((finding) => (
                            <FindingDetailCard
                              key={finding.id}
                              finding={finding}
                              workstreamId={activeReview.workstreamId}
                              canOperate={canOperate}
                              busy={busy}
                              onQuickAction={(id, action) => void handleQuickAction(id, action)}
                              onReopen={(id) => void handleReopenFinding(id)}
                              onReply={handleReplyFinding}
                            />
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {shortcutFindings.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        <h4 className="text-xs font-medium text-info-foreground">
                          <T>
                            Shortcuts &amp; workarounds (<Var>{shortcutFindings.length}</Var>)
                          </T>
                        </h4>
                        <ul className="m-0 flex list-none flex-col gap-2 p-0">
                          {shortcutFindings.map((finding) => (
                            <FindingDetailCard
                              key={finding.id}
                              finding={finding}
                              workstreamId={activeReview.workstreamId}
                              canOperate={canOperate}
                              busy={busy}
                              onQuickAction={(id, action) => void handleQuickAction(id, action)}
                              onReopen={(id) => void handleReopenFinding(id)}
                              onReply={handleReplyFinding}
                            />
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {codeFindings.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        {hasSpecialFindings ? (
                          <h4 className="text-xs font-medium text-muted-foreground">
                            <T>
                              Code findings (<Var>{codeFindings.length}</Var>)
                            </T>
                          </h4>
                        ) : null}
                        <ul className="m-0 flex list-none flex-col gap-2 p-0">
                          {codeFindings.map((finding) => (
                            <FindingDetailCard
                              key={finding.id}
                              finding={finding}
                              workstreamId={activeReview.workstreamId}
                              canOperate={canOperate}
                              busy={busy}
                              onQuickAction={(id, action) => void handleQuickAction(id, action)}
                              onReopen={(id) => void handleReopenFinding(id)}
                              onReply={handleReplyFinding}
                            />
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="flex items-center gap-2 rounded-lg border border-border/50 bg-muted/25 px-3 py-4 text-xs text-muted-foreground">
                    <CheckCircle2Icon aria-hidden className="size-4 text-success" />
                    {activeReview.state === "requested" || activeReview.state === "in_progress" ? (
                      <T>Review is still in progress.</T>
                    ) : (
                      <T>No findings reported.</T>
                    )}
                  </div>
                )
              ) : null}

              {tab === "walkthrough" && detail?.walkthrough ? (
                <div className="flex flex-col gap-3">
                  {detail.walkthrough.overview ? (
                    <p
                      className="text-xs leading-relaxed text-foreground/85"
                      dir={textDirection(detail.walkthrough.overview)}
                    >
                      {detail.walkthrough.overview}
                    </p>
                  ) : null}
                  {detail.walkthrough.steps.map((step) => (
                    <div
                      key={step.index}
                      className="rounded-lg border border-border/60 bg-card/50 p-3"
                    >
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" size="sm">
                          {step.index}
                        </Badge>
                        <RichText text={step.title} inline className="text-sm font-medium" />
                        <Badge variant="secondary" size="sm">
                          {step.kind}
                        </Badge>
                      </div>
                      {step.narrative ? (
                        <RichText
                          text={step.narrative}
                          className="mt-1.5 text-xs leading-relaxed text-muted-foreground"
                        />
                      ) : null}
                      {step.hunks.length > 0 ? (
                        <div className="mt-2 flex flex-col gap-1.5">
                          {step.hunks.map((hunk) => (
                            <div
                              key={`${step.index}:${hunk.hunkId}`}
                              className="rounded-md border border-border/50 bg-muted/30 p-2"
                            >
                              <div className="flex flex-wrap items-center gap-2 font-mono text-2xs text-muted-foreground">
                                <span>{hunk.hunkId}</span>
                                {hunk.path ? <span dir="ltr">{hunk.path}</span> : null}
                                {hunk.startLine ? (
                                  <span dir="ltr">
                                    L{hunk.startLine}
                                    {hunk.endLine && hunk.endLine > hunk.startLine
                                      ? `-${hunk.endLine}`
                                      : ""}
                                  </span>
                                ) : null}
                              </div>
                              {hunk.note ? (
                                <RichText
                                  text={hunk.note}
                                  className="mt-1 text-xs text-foreground/80"
                                />
                              ) : null}
                              {hunk.diff ? (
                                <pre
                                  dir="ltr"
                                  className="mt-1.5 max-h-56 overflow-auto whitespace-pre font-mono text-2xs leading-relaxed text-foreground/85"
                                >
                                  {hunk.diff}
                                </pre>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}

              {tab === "discussion" ? (
                <div className="flex flex-col gap-3">
                  {responses.length > 0 ? (
                    <ul className="m-0 flex list-none flex-col gap-2 p-0">
                      {responses.map((entry) => (
                        <li
                          key={entry.id}
                          className="rounded-lg border border-border/60 bg-card/50 p-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                            <span className="font-medium text-foreground/85">
                              {entry.actorDisplayName ??
                                entry.actorModel ??
                                (entry.actorKind === "user" ? gt`User` : gt`Agent`)}
                            </span>
                            <div className="flex items-center gap-1.5">
                              {entry.findingId ? (
                                <span className="font-mono">
                                  <T>
                                    Finding F<Var>{entry.findingId}</Var>
                                  </T>
                                </span>
                              ) : null}
                              {entry.verdict ? (
                                <Badge variant="outline" size="sm">
                                  {cloudReviewVerdictLabel(entry.verdict, m)}
                                </Badge>
                              ) : null}
                            </div>
                          </div>
                          <RichText
                            text={entry.body}
                            className="mt-1 leading-relaxed text-foreground/90"
                          />
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>No review comments yet.</T>
                    </p>
                  )}

                  {canOperate ? (
                    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/25 p-3">
                      <Textarea
                        size="sm"
                        placeholder={gt`Write review feedback to send to the thread…`}
                        value={submitComment}
                        onChange={(event) => setSubmitComment(event.target.value)}
                        rows={3}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Select
                          value={verdict}
                          onValueChange={(value) => {
                            if (
                              value === "comment" ||
                              value === "request_changes" ||
                              value === "approve"
                            ) {
                              setVerdict(value);
                            }
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={gt`Review verdict`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="comment">{gt`Comment`}</SelectItem>
                            <SelectItem value="request_changes">{gt`Request changes`}</SelectItem>
                            <SelectItem value="approve">{gt`Approve`}</SelectItem>
                          </SelectPopup>
                        </Select>
                        <Button
                          size="sm"
                          disabled={
                            busy || (verdict === "comment" && submitComment.trim().length === 0)
                          }
                          onClick={() => void handleSubmitReview()}
                        >
                          <SendIcon aria-hidden className="size-3.5" />
                          <T>Submit review</T>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {events.length > 0 ? (
                <div className="border-t border-border/50 pt-2">
                  <button
                    type="button"
                    aria-expanded={showHistory}
                    onClick={() => setShowHistory((prev) => !prev)}
                    className="flex cursor-pointer items-center gap-1.5 text-2xs font-medium text-muted-foreground hover:text-foreground"
                  >
                    {showHistory ? (
                      <ChevronDownIcon aria-hidden className="size-3.5" />
                    ) : (
                      <ChevronRightIcon aria-hidden className="size-3.5" />
                    )}
                    <HistoryIcon aria-hidden className="size-3" />
                    <T>
                      Event history (<Var>{events.length}</Var>)
                    </T>
                  </button>
                  {showHistory ? (
                    <ul className="mt-1.5 flex list-none flex-col gap-1 p-0 text-2xs text-muted-foreground">
                      {events.map((ev) => (
                        <li key={ev.id} className="flex items-baseline gap-2">
                          <span className="shrink-0 font-mono opacity-70">#{ev.id}</span>
                          <RichText text={ev.summary} inline />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          </CiteableProseRegion>
        </DialogPanel>

        <DialogFooter>
          {canOperate ? (
            <div className="mr-auto flex items-center gap-1.5">
              {activeReview.state === "closed" || activeReview.state === "cancelled" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleLifecycle("reopen")}
                >
                  <T>Reopen review</T>
                </Button>
              ) : (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleLifecycle("close")}
                  >
                    <T>Close review</T>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleLifecycle("cancel")}
                  >
                    <T>Cancel review</T>
                  </Button>
                </>
              )}
            </div>
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => onOpenChange(false)}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
