import { useAtomValue } from "@effect/atom-react";
import {
  appendCloudFindingFeedbackToDraft,
  canonicalReviewRepoFromHostAndSlug,
  cloudFindingAvailableActions,
  cloudFindingDecisionLabel,
  cloudFindingFeedbackActionLabel,
  cloudFindingIsDeviation,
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
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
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
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useCallback, useRef, useState } from "react";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import { queueComposerDraft } from "./Composer.tsx";

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("mobile-nitro:cloud-reviews:idle"),
);

const IDLE_CLOUD_REVIEW_DETAIL_ATOM = Atom.make(
  AsyncResult.initial<CloudReviewDetailResult, never>(),
).pipe(Atom.withLabel("mobile-nitro:cloud-review-detail:idle"));

const IDLE_CLOUD_REVIEW_SETTINGS_ATOM = Atom.make(
  AsyncResult.initial<CloudReviewSettingsResult, never>(),
).pipe(Atom.withLabel("mobile-nitro:cloud-review-settings:idle"));

const NULL_THREAD_ATOM = Atom.make(null).pipe(
  Atom.withLabel("mobile-nitro:cloud-reviews:null-thread"),
);

export interface NitroCloudFindingFeedbackHandlers {
  readonly onAddToComposer?: ((text: string) => boolean) | undefined;
  readonly onSendFeedback?: ((text: string) => Promise<boolean>) | undefined;
}

export function useNitroCloudFindingFeedback(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): NitroCloudFindingFeedbackHandlers {
  const m = useMessages();
  const canOperate = useEnvironmentScope(
    threadId === null ? null : environmentId,
    AuthOrchestrationOperateScope,
  );
  const threadRef = threadId === null ? null : { environmentId, threadId };
  const threadShell = useAtomValue(
    threadRef === null ? NULL_THREAD_ATOM : environmentThreadShells.threadShellAtom(threadRef),
  );
  const threadOutline = useAtomValue(
    threadRef === null ? NULL_THREAD_ATOM : environmentThreadDetails.threadOutlineAtom(threadRef),
  );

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

  const onAddToComposer = useCallback(
    (text: string): boolean => {
      if (threadId === null) return false;
      const key = `${environmentId}:${threadId}`;
      const existing = readComposerDraft(key).text;
      const next = appendCloudFindingFeedbackToDraft(existing, text);
      queueComposerDraft({ environmentId, threadId }, next, "append");
      return true;
    },
    [environmentId, threadId],
  );

  const onSendFeedback = useCallback(
    async (text: string): Promise<boolean> => {
      if (threadId === null || serverThread === null) return false;
      const settings = appAtomRegistry.get(composerSettingsAtom({ environmentId, threadId }));
      const runtimeMode = settings.runtimeMode ?? serverThread.runtimeMode ?? DEFAULT_RUNTIME_MODE;
      const interactionMode = serverThread.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE;

      if (settings.runtimeMode !== undefined && settings.runtimeMode !== serverThread.runtimeMode) {
        const modeResult = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setRuntimeMode,
          {
            environmentId,
            input: {
              threadId,
              runtimeMode: settings.runtimeMode,
              createdAt: new Date().toISOString(),
            },
          },
          { reportFailure: false },
        );
        if (modeResult._tag === "Failure") {
          if (!isAtomCommandInterrupted(modeResult)) {
            alert(
              m(msg("Could not send finding feedback")),
              atomCommandFailureMessage(modeResult, m) ?? m(msg("Please try again.")),
            );
          }
          return false;
        }
      }

      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId,
          input: {
            threadId,
            message: {
              messageId: MessageId.make(randomUUID()),
              role: "user",
              text,
              attachments: [],
            },
            runtimeMode,
            interactionMode,
            dispatchMode: "queue",
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          alert(
            m(msg("Could not send finding feedback")),
            atomCommandFailureMessage(result, m) ?? m(msg("Please try again.")),
          );
        }
        return false;
      }
      return true;
    },
    [environmentId, m, serverThread, threadId],
  );

  if (threadId === null || serverThread === null || (!eligibility.canAdd && !eligibility.canSend)) {
    return {};
  }

  return {
    onAddToComposer: eligibility.canAdd ? onAddToComposer : undefined,
    onSendFeedback: eligibility.canSend ? onSendFeedback : undefined,
  };
}

function NitroCloudFindingRow(props: {
  readonly review: CloudReview;
  readonly finding: CloudReviewFinding;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly onQuickAction: (findingId: number, action: CloudFindingQuickAction) => void;
  readonly onReopen: (findingId: number) => void;
  readonly findingFeedback?: NitroCloudFindingFeedbackHandlers | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [composerOpen, setComposerOpen] = useState(false);
  const [selectedAction, setSelectedAction] = useState<CloudFindingFeedbackAction | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmation, setConfirmation] = useState<"added" | "sent" | null>(null);
  const inputRef = useRef<TextInputRef>(null);
  const sendSeqRef = useRef(0);

  const loc = props.finding.locations[0];
  const isUnresolved = props.finding.decision === "open" || props.finding.decision === "accepted";
  const canAdd = props.findingFeedback?.onAddToComposer !== undefined;
  const canSend = props.findingFeedback?.onSendFeedback !== undefined;
  const canMessageThread = canAdd || canSend;
  const actions = cloudFindingAvailableActions(props.finding);
  if (selectedAction !== null && !actions.includes(selectedAction)) {
    setSelectedAction(null);
  }
  const effectiveAction =
    selectedAction !== null && actions.includes(selectedAction) ? selectedAction : null;
  const payload = formatCloudFindingFeedbackPrompt({
    review: props.review,
    finding: props.finding,
    action: effectiveAction,
    note,
  });
  const canSubmit = payload !== null && !sending;

  const handleAddToComposer = () => {
    if (!payload || !props.findingFeedback?.onAddToComposer || sending) return;
    if (props.findingFeedback.onAddToComposer(payload)) {
      setSelectedAction(null);
      setNote("");
      inputRef.current?.setText("");
      setConfirmation("added");
      dismissKeyboard();
    }
  };

  const handleSend = () => {
    if (!payload || !props.findingFeedback?.onSendFeedback || sending) return;
    const seq = ++sendSeqRef.current;
    setSending(true);
    void props.findingFeedback.onSendFeedback(payload).then(
      (ok) => {
        if (sendSeqRef.current !== seq) return;
        setSending(false);
        if (ok) {
          setSelectedAction(null);
          setNote("");
          inputRef.current?.setText("");
          setConfirmation("sent");
          dismissKeyboard();
        }
      },
      () => {
        if (sendSeqRef.current !== seq) return;
        setSending(false);
      },
    );
  };

  const isDeviation = cloudFindingIsDeviation(props.finding);
  const kindLabel = isDeviation ? cloudFindingKindLabel("deviation", m) : null;

  return (
    <View layout={{ gap: 4, paddingTop: 4 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View
          layout={{
            flex: 1,
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "baseline",
            gap: 6,
          }}
        >
          {kindLabel ? (
            <View
              layout={{ paddingHorizontal: 5, paddingVertical: 1 }}
              style={{ background: theme.subtle, cornerRadius: 4 }}
            >
              <Text fontSize={10} fontWeight="medium" color={theme.primary}>
                {kindLabel}
              </Text>
            </View>
          ) : null}
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={2}
            layout={{ flex: 1 }}
          >
            {`F${props.finding.id} ${props.finding.title}`}
          </Text>
        </View>
        <Text fontSize={11} color={theme.muted}>
          {cloudFindingDecisionLabel(props.finding.decision, m)}
        </Text>
      </View>
      {loc ? (
        <Text fontSize={11} color={theme.muted} numberOfLines={1}>
          {formatCloudReviewLocation(loc)}
        </Text>
      ) : null}
      {loc?.excerpt ? (
        <View
          layout={{ paddingHorizontal: 8, paddingVertical: 4 }}
          style={{ background: theme.subtle, cornerRadius: 6 }}
        >
          <Text fontSize={10} color={theme.muted} numberOfLines={6}>
            {loc.excerpt}
          </Text>
        </View>
      ) : null}
      {props.finding.summary ? (
        <Text fontSize={11} color={theme.muted} numberOfLines={4}>
          {props.finding.summary}
        </Text>
      ) : null}
      {props.canOperate || canMessageThread ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
          {props.canOperate ? (
            isUnresolved ? (
              <>
                <Pressable
                  disabled={props.busy}
                  onPress={() => props.onQuickAction(props.finding.id, "verify")}
                  layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                  style={{ borderColor: theme.border, cornerRadius: 6 }}
                >
                  <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                    {m(msg("Verify"))}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={props.busy}
                  onPress={() => props.onQuickAction(props.finding.id, "fix_if_verified")}
                  layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                  style={{ borderColor: theme.border, cornerRadius: 6 }}
                >
                  <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                    {m(msg("Fix if verified"))}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={props.busy}
                  onPress={() => props.onQuickAction(props.finding.id, "wont_fix")}
                  layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                  style={{ borderColor: theme.border, cornerRadius: 6 }}
                >
                  <Text fontSize={11} color={theme.muted}>
                    {m(msg("Won't fix"))}
                  </Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                disabled={props.busy}
                onPress={() => props.onReopen(props.finding.id)}
                layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                style={{ borderColor: theme.border, cornerRadius: 6 }}
              >
                <Text fontSize={11} color={theme.muted}>
                  {m(msg("Reopen"))}
                </Text>
              </Pressable>
            )
          ) : null}
          {canMessageThread ? (
            <Pressable
              onPress={() => setComposerOpen((prev) => !prev)}
              layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
              style={{
                borderColor: composerOpen ? theme.foreground : theme.border,
                background: composerOpen ? theme.subtle : undefined,
                cornerRadius: 6,
              }}
            >
              <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                {m(msg("Message thread"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {composerOpen && canMessageThread ? (
        <View
          layout={{ gap: 6, marginTop: 4, padding: 8, borderWidth: 1 }}
          style={{ background: theme.subtle, borderColor: theme.border, cornerRadius: 8 }}
        >
          <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {actions.map((action) => {
              const isSelected = effectiveAction === action;
              return (
                <Pressable
                  key={action}
                  disabled={sending}
                  onPress={() => {
                    setSelectedAction(isSelected ? null : action);
                    setConfirmation(null);
                  }}
                  layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                  style={{
                    borderColor: isSelected ? theme.primary : theme.border,
                    background: isSelected ? theme.primary : theme.groupedCard,
                    cornerRadius: 999,
                  }}
                >
                  <Text
                    fontSize={11}
                    fontWeight="medium"
                    color={isSelected ? theme.primaryForeground : theme.foreground}
                  >
                    {cloudFindingFeedbackActionLabel(action, m)}
                  </Text>
                </Pressable>
              );
            })}
            {confirmation !== null ? (
              <Text fontSize={11} fontWeight="medium" color={theme.done}>
                {confirmation === "added" ? m(msg("Added to composer")) : m(msg("Sent"))}
              </Text>
            ) : null}
          </View>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View
              layout={{ flex: 1, paddingHorizontal: 8, paddingVertical: 5, borderWidth: 1 }}
              style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 6 }}
            >
              <TextInput
                ref={inputRef}
                defaultValue={note}
                placeholder={
                  effectiveAction !== null
                    ? m(msg("Add an optional note..."))
                    : m(msg("Add feedback or pick an action..."))
                }
                onTextChanged={(change) => {
                  setNote(change.text);
                  setConfirmation(null);
                }}
                layout={{ minHeight: 22 }}
              />
            </View>
            {canAdd ? (
              <Pressable
                disabled={!canSubmit}
                onPress={handleAddToComposer}
                layout={{ paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1 }}
                style={{
                  background: theme.groupedCard,
                  borderColor: theme.border,
                  cornerRadius: 6,
                  opacity: canSubmit ? 1 : 0.4,
                }}
              >
                <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                  {m(msg({ context: "verb, add finding feedback to composer" })`Add`)}
                </Text>
              </Pressable>
            ) : null}
            {canSend ? (
              <Pressable
                disabled={!canSubmit}
                onPress={handleSend}
                layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
                style={{
                  background: theme.primary,
                  cornerRadius: 6,
                  opacity: canSubmit ? 1 : 0.4,
                }}
              >
                <Text fontSize={11} fontWeight="medium" color={theme.primaryForeground}>
                  {m(msg({ context: "verb, send finding feedback" })`Send`)}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function NitroCloudReviewExpandableCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | null | undefined;
  readonly review: CloudReview;
  readonly compact?: boolean;
  readonly showBranchTag?: boolean;
  readonly onMutated?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const findingFeedback = useNitroCloudFindingFeedback(props.environmentId, props.threadId ?? null);
  const [expanded, setExpanded] = useState(false);
  const [showUserGuidance, setShowUserGuidance] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<CloudReviewSubmissionVerdict>("comment");
  const [commentDraft, setCommentDraft] = useState("");
  const [draftNonce, setDraftNonce] = useState(0);
  const canOperate = useAtomValue(
    serverEnvironment.triageCloudReview.permissionAtom(props.environmentId),
  );

  const detailAtom = expanded
    ? serverEnvironment.cloudReviewDetail({
        environmentId: props.environmentId,
        input: { reviewId: props.review.id, orgId: props.review.orgId },
      })
    : IDLE_CLOUD_REVIEW_DETAIL_ATOM;
  const detailResult = useAtomValue(detailAtom);
  const detail = expanded
    ? (Option.getOrNull(AsyncResult.value(detailResult))?.review ?? null)
    : null;

  const activeReview = detail ?? props.review;
  const countsSummary = cloudReviewCountsSummary(activeReview, m);
  const triageSummary = cloudReviewTriageSummary(activeReview, m);
  const { codeFindings, deviationFindings } = partitionCloudFindings(activeReview.findings);
  const responses = detail?.responses ?? [];
  const walkthroughSteps = detail?.walkthrough?.steps ?? [];

  const handleQuickAction = useCallback(
    async (findingId: number, quickAction: CloudFindingQuickAction) => {
      if (busy) return;
      setErrorText(null);
      setBusy(true);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.triageCloudReview,
        {
          environmentId: props.environmentId,
          input: {
            reviewId: activeReview.id,
            orgId: activeReview.orgId,
            findingIds: [findingId],
            quickAction,
          },
        },
        { reportFailure: false },
      );
      setBusy(false);
      if (result._tag === "Success") {
        if (expanded) appAtomRegistry.refresh(detailAtom);
        props.onMutated?.();
      } else if (!isAtomCommandInterrupted(result)) {
        setErrorText(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("Could not update finding.")),
        );
      }
    },
    [activeReview.id, activeReview.orgId, busy, detailAtom, expanded, m, props],
  );

  const handleReopen = useCallback(
    async (findingId: number) => {
      if (busy) return;
      setErrorText(null);
      setBusy(true);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.triageCloudReview,
        {
          environmentId: props.environmentId,
          input: {
            reviewId: activeReview.id,
            orgId: activeReview.orgId,
            findingIds: [findingId],
            decision: "open",
          },
        },
        { reportFailure: false },
      );
      setBusy(false);
      if (result._tag === "Success") {
        if (expanded) appAtomRegistry.refresh(detailAtom);
        props.onMutated?.();
      } else if (!isAtomCommandInterrupted(result)) {
        setErrorText(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("Could not reopen finding.")),
        );
      }
    },
    [activeReview.id, activeReview.orgId, busy, detailAtom, expanded, m, props],
  );

  const handleSubmitReview = useCallback(async () => {
    if (busy) return;
    const trimmed = commentDraft.trim();
    if (verdict === "comment" && !trimmed) return;
    setErrorText(null);
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.submitCloudReview,
      {
        environmentId: props.environmentId,
        input: {
          reviewId: activeReview.id,
          orgId: activeReview.orgId,
          verdict,
          ...(trimmed ? { comment: trimmed } : {}),
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Success") {
      setCommentDraft("");
      setDraftNonce((n) => n + 1);
      if (expanded) appAtomRegistry.refresh(detailAtom);
      props.onMutated?.();
    } else if (!isAtomCommandInterrupted(result)) {
      setErrorText(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Could not submit review feedback.")),
      );
    }
  }, [
    activeReview.id,
    activeReview.orgId,
    busy,
    commentDraft,
    detailAtom,
    expanded,
    m,
    props,
    verdict,
  ]);

  const handleLifecycle = useCallback(
    async (action: "close" | "reopen" | "cancel") => {
      if (busy) return;
      setErrorText(null);
      setBusy(true);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.lifecycleCloudReview,
        {
          environmentId: props.environmentId,
          input: {
            reviewId: activeReview.id,
            orgId: activeReview.orgId,
            action,
          },
        },
        { reportFailure: false },
      );
      setBusy(false);
      if (result._tag === "Success") {
        if (expanded) appAtomRegistry.refresh(detailAtom);
        props.onMutated?.();
      } else if (!isAtomCommandInterrupted(result)) {
        setErrorText(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("Could not update review state.")),
        );
      }
    },
    [activeReview.id, activeReview.orgId, busy, detailAtom, expanded, m, props],
  );

  const isClosedOrCancelled = activeReview.state === "closed" || activeReview.state === "cancelled";

  return (
    <View
      layout={
        props.compact
          ? {
              marginLeft: 26,
              marginBottom: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderWidth: 1,
            }
          : { paddingVertical: 6 }
      }
      style={
        props.compact
          ? { background: theme.subtle, borderColor: theme.border, cornerRadius: 8 }
          : undefined
      }
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable
          onPress={() => setExpanded((prev) => !prev)}
          layout={{ flex: 1, minHeight: 36, flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          <Icon
            name="checkmark.shield"
            size={14}
            color={
              activeReview.state === "closed"
                ? theme.done
                : activeReview.state === "failed"
                  ? theme.danger
                  : activeReview.state === "in_progress"
                    ? theme.working
                    : theme.warning
            }
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={12}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={props.compact ? 1 : 2}
            >
              {props.compact ? `${activeReview.title} · ${countsSummary}` : activeReview.title}
            </Text>
            <Text fontSize={11} color={theme.muted} numberOfLines={1}>
              {props.compact
                ? [triageSummary, activeReview.id].filter(Boolean).join(" · ")
                : [
                    activeReview.id,
                    cloudReviewStateLabel(activeReview.state, m),
                    countsSummary,
                    triageSummary,
                    props.showBranchTag ? activeReview.branch : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </Text>
          </View>
          <Icon name={expanded ? "chevron.down" : "chevron.right"} size={11} color={theme.muted} />
        </Pressable>
      </View>
      {expanded ? (
        <View layout={{ gap: 8, paddingTop: 6 }}>
          {activeReview.summary ? (
            <Text fontSize={12} color={theme.muted}>
              {activeReview.summary}
            </Text>
          ) : null}
          {errorText ? (
            <Text fontSize={11} color={theme.danger}>
              {errorText}
            </Text>
          ) : null}

          {deviationFindings.length > 0 ? (
            <View layout={{ gap: 4 }}>
              <Text fontSize={11} fontWeight="medium" color={theme.primary}>
                {m(msg("Deviations from user guidance"))}
              </Text>
              {deviationFindings.map((finding) => (
                <NitroCloudFindingRow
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
            <View layout={{ gap: 4 }}>
              {deviationFindings.length > 0 ? (
                <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                  {m(msg("Code findings"))}
                </Text>
              ) : null}
              {codeFindings.map((finding) => (
                <NitroCloudFindingRow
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

          {detail?.userGuidance ? (
            <View layout={{ gap: 4, paddingTop: 4 }}>
              <Pressable
                onPress={() => setShowUserGuidance((prev) => !prev)}
                layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                <Icon
                  name={showUserGuidance ? "chevron.down" : "chevron.right"}
                  size={10}
                  color={theme.muted}
                />
                <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                  {detail.userGuidanceTruncated
                    ? m(msg("User guidance (truncated)"))
                    : m(msg("User guidance"))}
                </Text>
              </Pressable>
              {showUserGuidance ? (
                <View
                  layout={{ paddingHorizontal: 8, paddingVertical: 6 }}
                  style={{ background: theme.subtle, cornerRadius: 6 }}
                >
                  <Text fontSize={11} color={theme.muted}>
                    {detail.userGuidance}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {walkthroughSteps.length > 0 ? (
            <View layout={{ gap: 4, paddingTop: 4 }}>
              <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                {m(msg`Walkthrough (${{ count: walkthroughSteps.length }})`)}
              </Text>
              {walkthroughSteps.map((step) => (
                <View key={step.index} layout={{ gap: 2 }}>
                  <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                    {`${step.index}. ${step.title}`}
                  </Text>
                  {step.narrative ? (
                    <Text fontSize={11} color={theme.muted} numberOfLines={3}>
                      {step.narrative}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {responses.length > 0 ? (
            <View layout={{ gap: 4, paddingTop: 4 }}>
              <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                {m(msg`Discussion (${{ count: responses.length }})`)}
              </Text>
              {responses.map((entry) => (
                <View
                  key={entry.id}
                  layout={{ gap: 2, paddingHorizontal: 8, paddingVertical: 4 }}
                  style={{ background: theme.subtle, cornerRadius: 6 }}
                >
                  <Text fontSize={10} color={theme.muted}>
                    {[
                      entry.actorDisplayName ??
                        entry.actorModel ??
                        (entry.actorKind === "user" ? m(msg("User")) : m(msg("Agent"))),
                      entry.verdict ? cloudReviewVerdictLabel(entry.verdict, m) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <Text fontSize={11} color={theme.foreground}>
                    {entry.body}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {canOperate ? (
            <View layout={{ gap: 6, paddingTop: 4 }}>
              <View
                layout={{ paddingHorizontal: 8, paddingVertical: 6, borderWidth: 1 }}
                style={{
                  background: theme.groupedCard,
                  borderColor: theme.border,
                  cornerRadius: 8,
                }}
              >
                <TextInput
                  key={draftNonce}
                  multiline
                  defaultValue=""
                  placeholder={m(msg("Write review feedback…"))}
                  onTextChanged={(change) => setCommentDraft(change.text)}
                  layout={{ minHeight: 52, maxHeight: 140 }}
                />
              </View>
              <View
                layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
              >
                {(["comment", "request_changes", "approve"] as const).map((option) => (
                  <Pressable
                    key={option}
                    onPress={() => setVerdict(option)}
                    layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                    style={{
                      borderColor: verdict === option ? theme.foreground : theme.border,
                      background: verdict === option ? theme.subtle : undefined,
                      cornerRadius: 6,
                    }}
                  >
                    <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                      {cloudReviewVerdictLabel(option, m)}
                    </Text>
                  </Pressable>
                ))}
                <Pressable
                  disabled={busy || (verdict === "comment" && commentDraft.trim().length === 0)}
                  onPress={() => void handleSubmitReview()}
                  layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
                  style={{ background: theme.primary, cornerRadius: 6 }}
                >
                  <Text fontSize={11} fontWeight="medium" color={theme.primaryForeground}>
                    {m(msg("Submit"))}
                  </Text>
                </Pressable>
              </View>
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {isClosedOrCancelled ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => void handleLifecycle("reopen")}
                    layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                    style={{ borderColor: theme.border, cornerRadius: 6 }}
                  >
                    <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                      {m(msg("Reopen review"))}
                    </Text>
                  </Pressable>
                ) : (
                  <>
                    <Pressable
                      disabled={busy}
                      onPress={() => void handleLifecycle("close")}
                      layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                      style={{ borderColor: theme.border, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={theme.foreground}>
                        {m(msg("Close review"))}
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={busy}
                      onPress={() => void handleLifecycle("cancel")}
                      layout={{ paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
                      style={{ borderColor: theme.border, cornerRadius: 6 }}
                    >
                      <Text fontSize={11} color={theme.muted}>
                        {m(msg("Cancel review"))}
                      </Text>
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

export function NitroSubagentCloudReviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const supportsCloudReviews = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.cloudReviews === true,
  );
  if (!supportsCloudReviews) return null;
  return <NitroSubagentCloudReviewCardInner {...props} />;
}

function NitroSubagentCloudReviewCardInner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const queryAtom = serverEnvironment.cloudThreadReviews({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  const result = useAtomValue(queryAtom);
  const reviews = Option.getOrNull(AsyncResult.value(result))?.reviews ?? [];
  const review = matchCloudReviewToSubagent(reviews, props.childThreadId, props.subagentTitle, {
    startedAtMs: props.startedAtMs,
    completedAtMs: props.completedAtMs,
  });
  if (review === null) return null;
  return (
    <NitroCloudReviewExpandableCard
      key={review.id}
      environmentId={props.environmentId}
      threadId={props.threadId}
      review={review}
      compact
      onMutated={() => appAtomRegistry.refresh(queryAtom)}
    />
  );
}

export function NitroPullRequestCloudReviewsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly host: string | undefined;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly headBranch: string;
  readonly linkedThreadIds?: ReadonlyArray<ThreadId> | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const supportsCloudReviews = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.cloudReviews === true,
  );
  const repo = canonicalReviewRepoFromHostAndSlug(
    props.host ?? "github.com",
    props.headRepository ?? props.repository,
  );
  const enabled = supportsCloudReviews && repo !== null && props.headBranch.trim().length > 0;
  const activeAtom = enabled
    ? serverEnvironment.cloudPullRequestReviews({
        environmentId: props.environmentId,
        input: { repo, branch: props.headBranch },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const reviews = enabled
    ? sortCloudReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;

  return (
    <View
      layout={{ marginTop: 12, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, gap: 4 }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 12 }}
    >
      <Text fontSize={12} fontWeight="bold" color={theme.muted}>
        {m(msg("Reviews"))}
      </Text>
      {reviews.map((review) => (
        <NitroCloudReviewExpandableCard
          key={review.id}
          environmentId={props.environmentId}
          threadId={resolveCloudReviewTargetThreadId(review, props.linkedThreadIds ?? [])}
          review={review}
          onMutated={() => {
            if (enabled) appAtomRegistry.refresh(activeAtom);
          }}
        />
      ))}
    </View>
  );
}

export function NitroDefaultReviewerSection(props: {
  readonly environmentId: EnvironmentId;
  readonly localProjectId?: ProjectId | null | undefined;
  readonly repo?: string | null | undefined;
  readonly projectScoped?: boolean | undefined;
  readonly embedded?: boolean | undefined;
}) {
  const m = useMessages();
  const theme = useTheme();
  const config = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId) ?? null,
  );
  const supportsCloudReviews = config?.environment.capabilities.cloudReviews === true;
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const projectScoped = props.projectScoped === true;
  const input = projectScoped
    ? {
        ...(props.localProjectId ? { localProjectId: props.localProjectId } : {}),
        ...(props.repo ? { repo: props.repo } : {}),
      }
    : {};
  const settingsAtom = supportsCloudReviews
    ? serverEnvironment.cloudReviewSettings({ environmentId: props.environmentId, input })
    : IDLE_CLOUD_REVIEW_SETTINGS_ATOM;
  const result = useAtomValue(settingsAtom);
  const [saving, setSaving] = useState(false);

  if (!supportsCloudReviews) return null;

  const data = Option.getOrNull(AsyncResult.value(result));
  if (data === null && AsyncResult.isFailure(result)) return null;
  const reviewer = data?.defaultReviewer ?? DEFAULT_CLOUD_REVIEWER;
  const inherited = data?.inherited ?? true;
  const resolvedProjectId = data?.projectId ?? null;
  const selection = defaultReviewerToModelSelection(reviewer);
  const options = buildModelOptions(config, selection, props.localProjectId ?? null);
  const matched = findModelOption(config, options, selection);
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
  const hasProjectTarget = Boolean(resolvedProjectId || props.repo);
  const canEdit = canWriteSettings && (!projectScoped || hasProjectTarget);

  const saveReviewer = async (next: CloudReviewDefaultReviewer | null) => {
    setSaving(true);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateCloudReviewSettings,
      {
        environmentId: props.environmentId,
        input: {
          defaultReviewer: next,
          ...(projectScoped
            ? {
                ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
                ...(props.localProjectId ? { localProjectId: props.localProjectId } : {}),
                ...(props.repo ? { repo: props.repo } : {}),
              }
            : {}),
        },
      },
      { reportFailure: false },
    );
    setSaving(false);
    if (outcome._tag === "Success") {
      appAtomRegistry.refresh(settingsAtom);
      return;
    }
    if (!isAtomCommandInterrupted(outcome)) {
      alert(
        next === null
          ? m(msg("Could not reset default review model"))
          : m(msg("Could not save default review model")),
        atomCommandFailureMessage(outcome) ?? m(msg("Please try again.")),
      );
    }
  };

  const subtitle = projectScoped
    ? !hasProjectTarget
      ? m(msg("Link this project to a repository to override the organization default reviewer."))
      : inherited
        ? m(msg("Inheriting organization default"))
        : m(msg("Project override"))
    : m(msg("Default agent and model for code reviews. Projects can override it."));

  const row = (
    <View layout={{ paddingHorizontal: 16, paddingVertical: 12, gap: 6 }}>
      <Pressable
        disabled={saving || !canEdit || data === null}
        onPress={() =>
          openModelPickerForDraft({
            environmentId: props.environmentId,
            projectId: props.localProjectId ?? null,
            selection,
            hideRuntimeMode: true,
            onSelectModel: (nextSelection) => {
              void saveReviewer(modelSelectionToDefaultReviewer(nextSelection));
            },
          })
        }
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={16} color={theme.foreground}>
            {m(msg("Default review model"))}
          </Text>
          <Text fontSize={13} color={theme.muted}>
            {subtitle}
          </Text>
        </View>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text fontSize={14} color={theme.muted} numberOfLines={1}>
            {data === null ? m(msg("Loading…")) : modelSummary}
          </Text>
          {canEdit && data !== null ? (
            <Icon name="chevron.right" size={14} color={theme.muted} />
          ) : null}
        </View>
      </Pressable>
      {data !== null && !inherited && canEdit ? (
        <View layout={{ alignItems: "flex-start" }}>
          <Button
            label={
              projectScoped ? m(msg("Reset to organization default")) : m(msg("Reset to default"))
            }
            tone="text"
            disabled={saving}
            onPress={() => void saveReviewer(null)}
          />
        </View>
      ) : null}
    </View>
  );

  if (props.embedded) return row;

  return <GroupedSection title={m(msg("Cloud reviews"))}>{row}</GroupedSection>;
}

export function NitroProjectCloudReviewsSection(props: { readonly member: EnvironmentProject }) {
  const m = useMessages();
  const supportsCloudReviews = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      configs.get(props.member.environmentId)?.environment.capabilities.cloudReviews === true,
  );
  const repoInfo = cloudProjectRepoInfoFromIdentity(props.member.repositoryIdentity);
  const repo = repoInfo.repoCanonicalKey ?? repoInfo.repoFullName ?? repoInfo.remoteUrl;
  const enabled = supportsCloudReviews && repo !== null;
  const activeAtom = enabled
    ? serverEnvironment.cloudReviewsList({
        environmentId: props.member.environmentId,
        input: { repo, limit: 20 },
      })
    : IDLE_CLOUD_REVIEWS_ATOM;
  const result = useAtomValue(activeAtom);
  const reviews = enabled
    ? sortCloudReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (!supportsCloudReviews) return null;

  return (
    <GroupedSection title={m(msg("Cloud reviews"))}>
      <NitroDefaultReviewerSection
        environmentId={props.member.environmentId}
        localProjectId={props.member.id}
        repo={repo}
        projectScoped
        embedded
      />
      {reviews.length > 0 ? (
        <View layout={{ paddingHorizontal: 14, paddingVertical: 6 }}>
          {reviews.map((review) => (
            <NitroCloudReviewExpandableCard
              key={review.id}
              environmentId={props.member.environmentId}
              review={review}
              showBranchTag
              onMutated={() => {
                if (enabled) appAtomRegistry.refresh(activeAtom);
              }}
            />
          ))}
        </View>
      ) : null}
    </GroupedSection>
  );
}
