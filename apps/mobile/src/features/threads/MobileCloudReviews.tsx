import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  appendCloudFindingFeedbackToDraft,
  canonicalReviewRepoFromHostAndSlug,
  cloudFindingAvailableActions,
  cloudFindingDecisionLabel,
  cloudFindingFeedbackActionLabel,
  cloudFindingIsDeviation,
  cloudFindingIsShortcut,
  cloudFindingKindLabel,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewTriageSummary,
  cloudReviewVerdictLabel,
  defaultReviewerToModelSelection,
  formatCloudFindingFeedbackPrompt,
  formatCloudReviewLocation,
  matchCloudReviewToSubagent,
  modelSelectionToDefaultReviewer,
  partitionCloudFindings,
  resolveCloudFindingFeedbackEligibility,
  resolveCloudReviewTargetThreadId,
  sortCloudReviews,
  type CloudFindingFeedbackAction,
} from "@t3tools/client-runtime/cloud-reviews";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { cloudProjectRepoInfoFromIdentity } from "@t3tools/contracts/cloudProjects";
import {
  DEFAULT_CLOUD_REVIEWER,
  type CloudFindingQuickAction,
  type CloudReview,
  type CloudReviewDefaultReviewer,
  type CloudReviewDetailResult,
  type CloudReviewFinding,
  type CloudReviewSettingsResult,
  type CloudReviewsResult,
  type CloudReviewSubmissionVerdict,
} from "@t3tools/contracts/cloudReviews";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { buildModelOptions } from "../../lib/modelOptions";
import { uuidv4 } from "../../lib/uuid";
import { CatalogPicker } from "../settings/CatalogPicker";
import { SettingsSection } from "../settings/components/SettingsSection";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("mobile:cloud-reviews:idle"),
);

const IDLE_CLOUD_REVIEW_DETAIL_ATOM = Atom.make(
  AsyncResult.initial<CloudReviewDetailResult, never>(),
).pipe(Atom.withLabel("mobile:cloud-review-detail:idle"));

const IDLE_CLOUD_REVIEW_SETTINGS_ATOM = Atom.make(
  AsyncResult.initial<CloudReviewSettingsResult, never>(),
).pipe(Atom.withLabel("mobile:cloud-review-settings:idle"));

const NULL_THREAD_ATOM = Atom.make(null).pipe(Atom.withLabel("mobile:cloud-reviews:null-thread"));

export interface MobileCloudFindingFeedbackHandlers {
  readonly onAddToComposer?: ((text: string) => boolean) | undefined;
  readonly onSendFeedback?: ((text: string) => Promise<boolean>) | undefined;
}

export function useMobileCloudFindingFeedback(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): MobileCloudFindingFeedbackHandlers {
  const gt = useGT();
  const m = useMessages();
  const canOperate = useEnvironmentScope(
    threadId === null ? null : environmentId,
    AuthOrchestrationOperateScope,
  );
  const threadRef = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const threadShell = useAtomValue(
    threadRef === null ? NULL_THREAD_ATOM : environmentThreadShells.threadShellAtom(threadRef),
  );
  const threadOutline = useAtomValue(
    threadRef === null ? NULL_THREAD_ATOM : environmentThreadDetails.threadOutlineAtom(threadRef),
  );
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });

  const serverThread = threadShell?.source ?? threadOutline?.projection.thread ?? null;
  const handoff = threadShell?.handoff ?? serverThread?.handoff ?? null;
  const composerClosed =
    serverThread !== null &&
    (isProviderNativeSubagentThread(serverThread) || threadHandoffClosesComposer(handoff));

  const eligibility = resolveCloudFindingFeedbackEligibility({
    hasTarget: threadId !== null,
    canOperate,
    hasServerThread: serverThread !== null,
    composerClosed,
  });

  if (threadId === null || serverThread === null || (!eligibility.canAdd && !eligibility.canSend)) {
    return {};
  }

  const onAddToComposer = eligibility.canAdd
    ? (text: string): boolean => {
        const key = scopedThreadKey({ environmentId, threadId });
        const existing = getComposerDraftSnapshot(key).text;
        setComposerDraftText(key, appendCloudFindingFeedbackToDraft(existing, text));
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return true;
      }
    : undefined;

  const onSendFeedback = eligibility.canSend
    ? async (text: string): Promise<boolean> => {
        const key = scopedThreadKey({ environmentId, threadId });
        const draft = getComposerDraftSnapshot(key);
        const runtimeMode = draft.runtimeMode ?? serverThread.runtimeMode ?? DEFAULT_RUNTIME_MODE;
        const interactionMode = serverThread.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE;

        if (draft.runtimeMode !== undefined && draft.runtimeMode !== serverThread.runtimeMode) {
          const modeResult = await setThreadRuntimeMode({
            environmentId,
            input: {
              threadId,
              runtimeMode: draft.runtimeMode,
              createdAt: new Date().toISOString(),
            },
          });
          if (modeResult._tag === "Failure") {
            if (!isAtomCommandInterrupted(modeResult)) {
              const failure = squashAtomCommandFailure(modeResult);
              Dialog.alert(
                gt`Could not send finding feedback`,
                errorDisplayMessage(failure, m) ?? String(failure),
              );
            }
            return false;
          }
        }

        const result = await startTurn({
          environmentId,
          input: {
            threadId,
            message: {
              messageId: MessageId.make(uuidv4()),
              role: "user",
              text,
              attachments: [],
            },
            runtimeMode,
            interactionMode,
            dispatchMode: "queue",
          },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const failure = squashAtomCommandFailure(result);
            Dialog.alert(
              gt`Could not send finding feedback`,
              errorDisplayMessage(failure, m) ?? String(failure),
            );
          }
          return false;
        }
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return true;
      }
    : undefined;

  return { onAddToComposer, onSendFeedback };
}

function MobileCloudFindingRow({
  review,
  finding,
  canOperate,
  busy,
  onQuickAction,
  onReopen,
  findingFeedback,
}: {
  readonly review: CloudReview;
  readonly finding: CloudReviewFinding;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly onQuickAction: (findingId: number, action: CloudFindingQuickAction) => void;
  readonly onReopen: (findingId: number) => void;
  readonly findingFeedback?: MobileCloudFindingFeedbackHandlers | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [composerOpen, setComposerOpen] = useState(false);
  const [selectedAction, setSelectedAction] = useState<CloudFindingFeedbackAction | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmation, setConfirmation] = useState<"added" | "sent" | null>(null);
  const sendSeqRef = useRef(0);

  const loc = finding.locations[0];
  const isUnresolved = finding.decision === "open" || finding.decision === "accepted";
  const canAdd = findingFeedback?.onAddToComposer !== undefined;
  const canSend = findingFeedback?.onSendFeedback !== undefined;
  const canMessageThread = canAdd || canSend;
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

  const isDeviation = cloudFindingIsDeviation(finding);
  const isShortcut = cloudFindingIsShortcut(finding);
  const kindLabel = isDeviation
    ? cloudFindingKindLabel("deviation", m)
    : isShortcut
      ? cloudFindingKindLabel("shortcut", m)
      : null;

  return (
    <View className="gap-1 border-t border-border/40 pt-1.5">
      <View className="flex-row items-baseline justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-baseline gap-1.5">
          {kindLabel ? (
            <Text
              className={
                isDeviation
                  ? "rounded bg-subtle px-1 py-0.5 font-t3-medium text-3xs text-warning-foreground"
                  : "rounded bg-subtle px-1 py-0.5 font-t3-medium text-3xs text-accent"
              }
            >
              {kindLabel}
            </Text>
          ) : null}
          <Text className="min-w-0 flex-1 font-t3-medium text-xs" numberOfLines={2}>
            F{finding.id} {finding.title}
          </Text>
        </View>
        <Text className="shrink-0 text-3xs text-foreground-muted">
          {cloudFindingDecisionLabel(finding.decision, m)}
        </Text>
      </View>
      {loc ? (
        <Text className="font-mono text-3xs text-foreground-muted" numberOfLines={1}>
          {formatCloudReviewLocation(loc)}
        </Text>
      ) : null}
      {loc?.excerpt ? (
        <Text
          className="rounded bg-subtle px-2 py-1 font-mono text-3xs text-foreground-muted"
          numberOfLines={6}
        >
          {loc.excerpt}
        </Text>
      ) : null}
      {finding.summary ? (
        <Text className="text-2xs text-foreground-muted" numberOfLines={4}>
          {finding.summary}
        </Text>
      ) : null}
      {canOperate || canMessageThread ? (
        <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
          {canOperate ? (
            isUnresolved ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => onQuickAction(finding.id, "verify")}
                  className="rounded-md border border-border px-2 py-1 active:opacity-60"
                >
                  <Text className="text-3xs font-t3-medium">{gt`Verify`}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => onQuickAction(finding.id, "fix_if_verified")}
                  className="rounded-md border border-border px-2 py-1 active:opacity-60"
                >
                  <Text className="text-3xs font-t3-medium">{gt`Fix if verified`}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => onQuickAction(finding.id, "wont_fix")}
                  className="rounded-md border border-border px-2 py-1 active:opacity-60"
                >
                  <Text className="text-3xs text-foreground-muted">{gt`Won't fix`}</Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => onReopen(finding.id)}
                className="rounded-md border border-border px-2 py-1 active:opacity-60"
              >
                <Text className="text-3xs text-foreground-muted">{gt`Reopen`}</Text>
              </Pressable>
            )
          ) : null}
          {canMessageThread ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: composerOpen }}
              onPress={() => {
                void Haptics.selectionAsync();
                setComposerOpen((prev) => !prev);
              }}
              className={
                composerOpen
                  ? "rounded-md border border-foreground bg-subtle px-2 py-1 active:opacity-60"
                  : "rounded-md border border-border px-2 py-1 active:opacity-60"
              }
            >
              <Text className="text-3xs font-t3-medium">{gt`Message thread`}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {composerOpen && canMessageThread ? (
        <View className="mt-1 gap-1.5 rounded-lg border border-border/60 bg-subtle/40 p-2">
          <View className="flex-row flex-wrap items-center gap-1.5">
            {actions.map((action) => {
              const isSelected = effectiveAction === action;
              return (
                <Chip
                  key={action}
                  label={cloudFindingFeedbackActionLabel(action, m)}
                  selected={isSelected}
                  disabled={sending}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setSelectedAction(isSelected ? null : action);
                    setConfirmation(null);
                  }}
                />
              );
            })}
            {confirmation !== null ? (
              <Text className="ml-auto font-t3-medium text-3xs text-success">
                {confirmation === "added" ? gt`Added to composer` : gt`Sent`}
              </Text>
            ) : null}
          </View>
          <View className="flex-row items-center gap-1.5">
            <AppTextInput
              value={note}
              editable={!sending}
              placeholder={
                effectiveAction !== null
                  ? gt`Add an optional note...`
                  : gt`Add feedback or pick an action...`
              }
              returnKeyType={canAdd ? "done" : "send"}
              onChangeText={(next) => {
                setNote(next);
                setConfirmation(null);
              }}
              onSubmitEditing={() => {
                if (canAdd) {
                  handleAddToComposer();
                } else if (canSend) {
                  handleSend();
                }
              }}
              className="min-h-8 flex-1 rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground"
            />
            {canAdd ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Add to composer`}
                disabled={!canSubmit}
                onPress={handleAddToComposer}
                className="min-h-8 items-center justify-center rounded-md border border-border bg-card px-2.5 py-1 active:opacity-70 disabled:opacity-40"
              >
                <Text className="font-t3-medium text-2xs">{gt`Add`}</Text>
              </Pressable>
            ) : null}
            {canSend ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Send to thread`}
                disabled={!canSubmit}
                onPress={handleSend}
                className="min-h-8 items-center justify-center rounded-md bg-foreground px-2.5 py-1 active:opacity-70 disabled:opacity-40"
              >
                <Text className="font-t3-medium text-2xs text-background">{gt`Send`}</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function MobileCloudReviewExpandableCard({
  environmentId,
  threadId = null,
  review,
  compact,
  showBranchTag = false,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | null | undefined;
  readonly review: CloudReview;
  readonly compact?: boolean;
  readonly showBranchTag?: boolean;
  readonly onMutated?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const findingFeedback = useMobileCloudFindingFeedback(environmentId, threadId);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<CloudReviewSubmissionVerdict>("comment");
  const [commentDraft, setCommentDraft] = useState("");
  const canOperate = useAtomValue(
    serverEnvironment.triageCloudReview.permissionAtom(environmentId),
  );
  const runTriage = useAtomCommand(serverEnvironment.triageCloudReview, { reportFailure: false });
  const runSubmit = useAtomCommand(serverEnvironment.submitCloudReview, { reportFailure: false });
  const runLifecycle = useAtomCommand(serverEnvironment.lifecycleCloudReview, {
    reportFailure: false,
  });

  const detailAtom = expanded
    ? serverEnvironment.cloudReviewDetail({
        environmentId,
        input: { reviewId: review.id, orgId: review.orgId },
      })
    : IDLE_CLOUD_REVIEW_DETAIL_ATOM;
  const detailResult = useAtomValue(detailAtom);
  const refreshDetail = useAtomRefresh(detailAtom);
  const detail = expanded
    ? (Option.getOrNull(AsyncResult.value(detailResult))?.review ?? null)
    : null;

  const activeReview = detail ?? review;
  const countsSummary = cloudReviewCountsSummary(activeReview, m);
  const triageSummary = cloudReviewTriageSummary(activeReview, m);
  const { codeFindings, deviationFindings, shortcutFindings } = partitionCloudFindings(
    activeReview.findings,
  );
  const hasSpecialFindings = deviationFindings.length > 0 || shortcutFindings.length > 0;
  const responses = detail?.responses ?? [];
  const walkthroughSteps = detail?.walkthrough?.steps ?? [];

  function reportCommandFailure(
    result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) {
    if (isAtomCommandInterrupted(result)) return;
    setErrorText(errorDisplayMessage(squashAtomCommandFailure(result), m) ?? fallback);
  }

  async function handleQuickAction(findingId: number, quickAction: CloudFindingQuickAction) {
    if (busy) return;
    void Haptics.selectionAsync();
    setErrorText(null);
    setBusy(true);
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
      refreshDetail();
      onMutated?.();
    } else {
      reportCommandFailure(result, gt`Could not update finding.`);
    }
  }

  async function handleReopen(findingId: number) {
    if (busy) return;
    void Haptics.selectionAsync();
    setErrorText(null);
    setBusy(true);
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
      refreshDetail();
      onMutated?.();
    } else {
      reportCommandFailure(result, gt`Could not reopen finding.`);
    }
  }

  async function handleSubmitReview() {
    if (busy) return;
    const trimmed = commentDraft.trim();
    if (verdict === "comment" && !trimmed) return;
    void Haptics.selectionAsync();
    setErrorText(null);
    setBusy(true);
    const result = await runSubmit({
      environmentId,
      input: {
        reviewId: activeReview.id,
        orgId: activeReview.orgId,
        verdict,
        ...(trimmed ? { comment: trimmed } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setCommentDraft("");
      refreshDetail();
      onMutated?.();
    } else {
      reportCommandFailure(result, gt`Could not submit review feedback.`);
    }
  }

  async function handleLifecycle(action: "close" | "reopen" | "cancel") {
    if (busy) return;
    void Haptics.selectionAsync();
    setErrorText(null);
    setBusy(true);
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
      refreshDetail();
      onMutated?.();
    } else {
      reportCommandFailure(result, gt`Could not update review state.`);
    }
  }

  const isClosedOrCancelled = activeReview.state === "closed" || activeReview.state === "cancelled";

  return (
    <View
      className={
        compact
          ? "mt-1 ml-6 rounded-lg border border-border/70 bg-subtle/40 px-2.5 py-1.5"
          : "py-1.5"
      }
    >
      <View className="flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => {
            void Haptics.selectionAsync();
            setExpanded((prev) => !prev);
          }}
          className="min-h-10 min-w-0 flex-1 flex-row items-center gap-2 active:opacity-60"
        >
          <SymbolView
            name="checkmark.shield"
            size={14}
            tintColorClassName={
              activeReview.state === "closed"
                ? "accent-success"
                : activeReview.state === "failed"
                  ? "accent-danger"
                  : activeReview.state === "in_progress"
                    ? "accent-info"
                    : "accent-warning"
            }
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="font-t3-medium text-xs" numberOfLines={compact ? 1 : 2}>
              {compact ? `${activeReview.title} · ${countsSummary}` : activeReview.title}
            </Text>
            <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
              {compact
                ? [triageSummary, activeReview.id].filter(Boolean).join(" · ")
                : [
                    activeReview.id,
                    cloudReviewStateLabel(activeReview.state, m),
                    countsSummary,
                    triageSummary,
                    showBranchTag ? activeReview.branch : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </Text>
          </View>
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={11}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      </View>
      {expanded ? (
        <View className="mt-1.5 gap-2 border-t border-border/60 pt-1.5">
          {activeReview.summary ? (
            <Text className="text-xs text-foreground-muted">{activeReview.summary}</Text>
          ) : null}
          {errorText ? <Text className="text-2xs text-danger-foreground">{errorText}</Text> : null}

          {deviationFindings.length > 0 ? (
            <View className="gap-1">
              <Text className="font-t3-medium text-2xs text-warning-foreground">
                {gt`Deviations from user guidance`}
              </Text>
              {deviationFindings.map((finding) => (
                <MobileCloudFindingRow
                  key={`${activeReview.id}:${finding.id}`}
                  review={activeReview}
                  finding={finding}
                  canOperate={canOperate}
                  busy={busy}
                  onQuickAction={(findingId, action) => void handleQuickAction(findingId, action)}
                  onReopen={(findingId) => void handleReopen(findingId)}
                  findingFeedback={findingFeedback}
                />
              ))}
            </View>
          ) : null}

          {shortcutFindings.length > 0 ? (
            <View className="gap-1">
              <Text className="font-t3-medium text-2xs text-accent">
                {gt`Shortcuts & workarounds`}
              </Text>
              {shortcutFindings.map((finding) => (
                <MobileCloudFindingRow
                  key={`${activeReview.id}:${finding.id}`}
                  review={activeReview}
                  finding={finding}
                  canOperate={canOperate}
                  busy={busy}
                  onQuickAction={(findingId, action) => void handleQuickAction(findingId, action)}
                  onReopen={(findingId) => void handleReopen(findingId)}
                  findingFeedback={findingFeedback}
                />
              ))}
            </View>
          ) : null}

          {codeFindings.length > 0 ? (
            <View className="gap-1">
              {hasSpecialFindings ? (
                <Text className="font-t3-medium text-2xs text-foreground-muted">
                  {gt`Code findings`}
                </Text>
              ) : null}
              {codeFindings.map((finding) => (
                <MobileCloudFindingRow
                  key={`${activeReview.id}:${finding.id}`}
                  review={activeReview}
                  finding={finding}
                  canOperate={canOperate}
                  busy={busy}
                  onQuickAction={(findingId, action) => void handleQuickAction(findingId, action)}
                  onReopen={(findingId) => void handleReopen(findingId)}
                  findingFeedback={findingFeedback}
                />
              ))}
            </View>
          ) : null}

          {walkthroughSteps.length > 0 ? (
            <View className="gap-1 border-t border-border/40 pt-1.5">
              <Text className="font-t3-medium text-2xs text-foreground-muted">
                {gt`Walkthrough (${{ count: walkthroughSteps.length }})`}
              </Text>
              {walkthroughSteps.map((step) => (
                <View key={step.index} className="gap-0.5">
                  <Text className="font-t3-medium text-2xs">
                    {step.index}. {step.title}
                  </Text>
                  {step.narrative ? (
                    <Text className="text-3xs text-foreground-muted" numberOfLines={3}>
                      {step.narrative}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {responses.length > 0 ? (
            <View className="gap-1 border-t border-border/40 pt-1.5">
              <Text className="font-t3-medium text-2xs text-foreground-muted">
                {gt`Discussion (${{ count: responses.length }})`}
              </Text>
              {responses.map((entry) => (
                <View key={entry.id} className="gap-0.5 rounded bg-subtle/60 px-2 py-1">
                  <Text className="text-3xs text-foreground-muted">
                    {[
                      entry.actorDisplayName ??
                        entry.actorModel ??
                        (entry.actorKind === "user" ? gt`User` : gt`Agent`),
                      entry.verdict ? cloudReviewVerdictLabel(entry.verdict, m) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <Text className="text-2xs">{entry.body}</Text>
                </View>
              ))}
            </View>
          ) : null}

          {canOperate ? (
            <View className="gap-1.5 border-t border-border/40 pt-1.5">
              <AppTextInput
                multiline
                value={commentDraft}
                onChangeText={setCommentDraft}
                placeholder={gt`Write review feedback…`}
                className="min-h-14 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-foreground"
              />
              <View className="flex-row flex-wrap items-center gap-1.5">
                {(["comment", "request_changes", "approve"] as const).map((option) => (
                  <Pressable
                    key={option}
                    accessibilityRole="button"
                    onPress={() => setVerdict(option)}
                    className={
                      verdict === option
                        ? "rounded-md border border-foreground bg-subtle px-2 py-1"
                        : "rounded-md border border-border px-2 py-1"
                    }
                  >
                    <Text className="text-3xs font-t3-medium">
                      {cloudReviewVerdictLabel(option, m)}
                    </Text>
                  </Pressable>
                ))}
                <Pressable
                  accessibilityRole="button"
                  disabled={busy || (verdict === "comment" && commentDraft.trim().length === 0)}
                  onPress={() => void handleSubmitReview()}
                  className="ml-auto rounded-md bg-foreground px-2.5 py-1 active:opacity-70 disabled:opacity-40"
                >
                  <Text className="font-t3-medium text-3xs text-background">{gt`Submit`}</Text>
                </Pressable>
              </View>
              <View className="flex-row flex-wrap gap-1.5 pt-0.5">
                {isClosedOrCancelled ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void handleLifecycle("reopen")}
                    className="rounded-md border border-border px-2 py-1 active:opacity-60"
                  >
                    <Text className="text-3xs font-t3-medium">{gt`Reopen review`}</Text>
                  </Pressable>
                ) : (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleLifecycle("close")}
                      className="rounded-md border border-border px-2 py-1 active:opacity-60"
                    >
                      <Text className="text-3xs font-t3-medium">{gt`Close review`}</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleLifecycle("cancel")}
                      className="rounded-md border border-border px-2 py-1 active:opacity-60"
                    >
                      <Text className="text-3xs text-foreground-muted">{gt`Cancel review`}</Text>
                    </Pressable>
                  </>
                )}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function MobileSubagentCloudReviewCard({
  environmentId,
  threadId,
  childThreadId,
  subagentTitle,
  startedAtMs,
  completedAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const supportsCloudReviews = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
  if (!supportsCloudReviews) return null;
  return (
    <MobileSubagentCloudReviewCardInner
      environmentId={environmentId}
      threadId={threadId}
      childThreadId={childThreadId}
      subagentTitle={subagentTitle}
      startedAtMs={startedAtMs}
      completedAtMs={completedAtMs}
    />
  );
}

function MobileSubagentCloudReviewCardInner({
  environmentId,
  threadId,
  childThreadId,
  subagentTitle,
  startedAtMs,
  completedAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const queryAtom = serverEnvironment.cloudThreadReviews({
    environmentId,
    input: { threadId },
  });
  const result = useAtomValue(queryAtom);
  const refresh = useAtomRefresh(queryAtom);
  const reviews = Option.getOrNull(AsyncResult.value(result))?.reviews ?? [];
  const review = matchCloudReviewToSubagent(reviews, childThreadId, subagentTitle, {
    startedAtMs,
    completedAtMs,
  });
  if (review === null) return null;
  return (
    <MobileCloudReviewExpandableCard
      key={review.id}
      environmentId={environmentId}
      threadId={threadId}
      review={review}
      compact
      onMutated={refresh}
    />
  );
}

export function MobilePullRequestCloudReviewsSection({
  environmentId,
  host,
  repository,
  headRepository,
  headBranch,
  linkedThreadIds = [],
}: {
  readonly environmentId: EnvironmentId;
  readonly host: string | undefined;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly headBranch: string;
  readonly linkedThreadIds?: ReadonlyArray<ThreadId> | undefined;
}) {
  const supportsCloudReviews = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
  const repo = canonicalReviewRepoFromHostAndSlug(
    host ?? "github.com",
    headRepository ?? repository,
  );
  const enabled = supportsCloudReviews && repo !== null && headBranch.trim().length > 0;
  const activeAtom = enabled
    ? serverEnvironment.cloudPullRequestReviews({
        environmentId,
        input: { repo, branch: headBranch },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  const gt = useGT();
  const reviews = enabled
    ? sortCloudReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;

  return (
    <View className="rounded-xl border border-border bg-grouped-card px-3.5 py-2.5">
      <Text accessibilityRole="header" className="mb-1 font-t3-bold text-xs text-foreground-muted">
        {gt`Reviews`}
      </Text>
      {reviews.map((review) => (
        <MobileCloudReviewExpandableCard
          key={review.id}
          environmentId={environmentId}
          threadId={resolveCloudReviewTargetThreadId(review, linkedThreadIds)}
          review={review}
          onMutated={refresh}
        />
      ))}
    </View>
  );
}

export function MobileDefaultReviewerSection({
  environmentId,
  localProjectId = null,
  repo = null,
  projectScoped = false,
  embedded = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly localProjectId?: ProjectId | null | undefined;
  readonly repo?: string | null | undefined;
  readonly projectScoped?: boolean | undefined;
  readonly embedded?: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const supportsCloudReviews = config?.environment.capabilities.cloudReviews === true;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const input = projectScoped
    ? {
        ...(localProjectId ? { localProjectId } : {}),
        ...(repo ? { repo } : {}),
      }
    : {};
  const settingsAtom = supportsCloudReviews
    ? serverEnvironment.cloudReviewSettings({ environmentId, input })
    : IDLE_CLOUD_REVIEW_SETTINGS_ATOM;
  const result = useAtomValue(settingsAtom);
  const refresh = useAtomRefresh(settingsAtom);
  const runUpdate = useAtomCommand(serverEnvironment.updateCloudReviewSettings, {
    label: "cloud review settings update",
    reportFailure: false,
  });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  if (!supportsCloudReviews) return null;

  const data = Option.getOrNull(AsyncResult.value(result));
  if (data === null && AsyncResult.isFailure(result)) return null;
  const reviewer = data?.defaultReviewer ?? DEFAULT_CLOUD_REVIEWER;
  const inherited = data?.inherited ?? true;
  const resolvedProjectId = data?.projectId ?? null;
  const selection = defaultReviewerToModelSelection(reviewer);
  const modelOptions = buildModelOptions(config, selection, undefined, localProjectId);
  const matched = modelOptions.find(
    (option) =>
      option.selection.instanceId === selection.instanceId &&
      (option.selection.model === selection.model || option.slug === selection.model),
  );
  const descriptors = matched?.capabilities
    ? getProviderOptionDescriptors({
        caps: matched.capabilities,
        selections: selection.options ?? [],
      })
    : [];
  const optionSuffix =
    reviewer.options && Object.keys(reviewer.options).length > 0
      ? Object.values(reviewer.options)
          .filter((value) => value !== null && value !== undefined && value !== false)
          .map((value) => String(value))
          .join(" · ")
      : "";
  const modelSummary = matched
    ? optionSuffix
      ? `${matched.label} · ${optionSuffix}`
      : matched.label
    : optionSuffix
      ? `${reviewer.providerInstanceId} / ${reviewer.model} · ${optionSuffix}`
      : `${reviewer.providerInstanceId} / ${reviewer.model}`;
  const hasProjectTarget = Boolean(resolvedProjectId || repo);
  const canEdit = canWriteSettings && (!projectScoped || hasProjectTarget);

  const saveReviewer = async (next: CloudReviewDefaultReviewer | null) => {
    setSaving(true);
    const outcome = await runUpdate({
      environmentId,
      input: {
        defaultReviewer: next,
        ...(projectScoped
          ? {
              ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
              ...(localProjectId ? { localProjectId } : {}),
              ...(repo ? { repo } : {}),
            }
          : {}),
      },
    });
    setSaving(false);
    if (outcome._tag === "Success") {
      refresh();
      return;
    }
    if (!isAtomCommandInterrupted(outcome)) {
      Dialog.alert(
        next === null
          ? gt`Could not reset default review model`
          : gt`Could not save default review model`,
        errorDisplayMessage(squashAtomCommandFailure(outcome), m),
      );
    }
  };

  const subtitle = projectScoped
    ? !hasProjectTarget
      ? gt`Link this project to a repository to override the organization default reviewer.`
      : inherited
        ? gt`Inheriting organization default`
        : gt`Project override`
    : gt`Default agent and model for code reviews. Projects can override it.`;

  const catalogItems = modelOptions.map((option) => ({
    id: option.key,
    name: option.label,
    subtitle: option.providerLabel,
    option,
  }));
  const currentKey = matched?.key ?? `${selection.instanceId}:${selection.model}`;

  const content = (
    <View className="gap-2">
      <Pressable
        accessibilityRole="button"
        disabled={saving || !canEdit || data === null}
        className="flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70 disabled:opacity-50"
        onPress={() => setPickerOpen((open) => !open)}
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="text-foreground">
            {gt`Default review model`}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {subtitle}
          </Text>
        </View>
        <View className="max-w-[48%] flex-row items-center gap-1.5">
          <Text textRole="footnote" numberOfLines={1} className="text-right text-foreground-muted">
            {data === null ? gt`Loading…` : modelSummary}
          </Text>
          {canEdit && data !== null ? (
            <SymbolView
              name={pickerOpen ? "chevron.down" : "chevron.right"}
              size={14}
              tintColorClassName="accent-chevron"
            />
          ) : null}
        </View>
      </Pressable>
      {data !== null && !inherited && canEdit ? (
        <View className="px-4 pb-2">
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            className="self-start active:opacity-60"
            onPress={() => void saveReviewer(null)}
          >
            <Text className="text-sm font-t3-medium text-primary-text">
              {projectScoped ? gt`Reset to organization default` : gt`Reset to default`}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {pickerOpen && canEdit && data !== null ? (
        <View className="gap-3 border-t border-border-subtle px-3 py-3">
          {descriptors.length > 0 ? (
            <View className="gap-2 px-1">
              {descriptors.map((descriptor) =>
                descriptor.type === "select" ? (
                  <View key={descriptor.id} className="gap-1">
                    <Text className="text-xs font-t3-medium text-foreground-muted">
                      {descriptor.label}
                    </Text>
                    <View className="flex-row flex-wrap gap-1.5">
                      {descriptor.options.map((choice) => {
                        const selected = descriptor.currentValue === choice.id;
                        return (
                          <Chip
                            key={choice.id}
                            label={choice.label}
                            selected={selected}
                            disabled={saving}
                            onPress={() => {
                              const nextOptions = [
                                ...(selection.options ?? []).filter(
                                  (entry) => entry.id !== descriptor.id,
                                ),
                                { id: descriptor.id, value: choice.id },
                              ];
                              void saveReviewer(
                                modelSelectionToDefaultReviewer({
                                  ...selection,
                                  options: nextOptions,
                                }),
                              );
                            }}
                          />
                        );
                      })}
                    </View>
                  </View>
                ) : null,
              )}
            </View>
          ) : null}
          <CatalogPicker
            items={catalogItems}
            value={currentKey}
            disabled={saving}
            searchLabel={gt`Search review models`}
            placeholder={gt`Search models…`}
            empty={gt`No matching models`}
            showAllLabel={(count) => gt`Show all ${{ count }} models`}
            describe={(entry) => `${entry.subtitle} · ${entry.option.selection.model}`}
            onChange={(entry) => {
              void saveReviewer(modelSelectionToDefaultReviewer(entry.option.selection));
              setPickerOpen(false);
            }}
          />
        </View>
      ) : null}
    </View>
  );

  if (embedded) return content;

  return <SettingsSection title={gt`Cloud reviews`}>{content}</SettingsSection>;
}

export function MobileProjectCloudReviewsSection({
  member,
}: {
  readonly member: EnvironmentProject;
}) {
  const gt = useGT();
  const supportsCloudReviews = useAtomValue(
    serverEnvironment.configValueAtom(member.environmentId),
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
  const repoInfo = cloudProjectRepoInfoFromIdentity(member.repositoryIdentity);
  const repo = repoInfo.repoCanonicalKey ?? repoInfo.repoFullName ?? repoInfo.remoteUrl;
  const enabled = supportsCloudReviews && repo !== null;
  const activeAtom = enabled
    ? serverEnvironment.cloudReviewsList({
        environmentId: member.environmentId,
        input: { repo, limit: 20 },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const refresh = useAtomRefresh(activeAtom);
  const reviews = enabled
    ? sortCloudReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (!supportsCloudReviews) return null;

  return (
    <View className="gap-1 py-2.5">
      <Text accessibilityRole="header" className="px-4 font-t3-bold text-xs text-foreground-muted">
        {gt`Reviews`}
      </Text>
      <MobileDefaultReviewerSection
        environmentId={member.environmentId}
        localProjectId={member.id}
        repo={repo}
        projectScoped
        embedded
      />
      {reviews.length > 0 ? (
        <View className="gap-1 px-4">
          {reviews.map((review) => (
            <MobileCloudReviewExpandableCard
              key={review.id}
              environmentId={member.environmentId}
              review={review}
              showBranchTag
              onMutated={refresh}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}
