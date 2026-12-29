import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { findHotbedPreviewTab } from "@t3tools/client-runtime/hotbed-commands";
import {
  appendHotbedFindingFeedbackToDraft,
  canonicalHotbedRepoFromHostAndSlug,
  formatHotbedFindingFeedbackPrompt,
  formatHotbedReviewLocation,
  hotbedFindingActionLabel,
  hotbedFindingAvailableActions,
  hotbedFindingDecisionLabel,
  hotbedReviewCountsSummary,
  hotbedReviewExternalUrl,
  hotbedReviewTriageSummary,
  matchHotbedReviewToSubagent,
  resolveHotbedFindingFeedbackEligibility,
  resolveHotbedReviewTargetThreadId,
  sortHotbedFindings,
  sortHotbedReviews,
  type HotbedFindingActionKind,
} from "@t3tools/client-runtime/hotbed-reviews";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HotbedReview,
  HotbedReviewFinding,
  HotbedReviewsResult,
} from "@t3tools/contracts/hotbed";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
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
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { uuidv4 } from "../../lib/uuid";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const IDLE_HOTBED_REVIEWS_ATOM = Atom.make(AsyncResult.initial<HotbedReviewsResult, never>()).pipe(
  Atom.withLabel("mobile:hotbed-reviews:idle"),
);

const NULL_THREAD_ATOM = Atom.make(null).pipe(Atom.withLabel("mobile:hotbed-reviews:null-thread"));

export interface MobileHotbedFindingFeedbackHandlers {
  readonly onAddToComposer?: ((text: string) => boolean) | undefined;
  readonly onSendFeedback?: ((text: string) => Promise<boolean>) | undefined;
}

export function useMobileHotbedFindingFeedback(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): MobileHotbedFindingFeedbackHandlers {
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

  const eligibility = resolveHotbedFindingFeedbackEligibility({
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
        setComposerDraftText(key, appendHotbedFindingFeedbackToDraft(existing, text));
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

function useOpenMobileHotbedUrl(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const navigation = useNavigation();
  const { themeAppearance } = useAppearancePreferences();
  const serverBrowserEnabled = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.serverBrowser === true,
  );
  const canOpenPreview = useAtomValue(previewEnvironment.open.permissionAtom(environmentId));
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const { tabs: serverBrowserTabs } = useThreadServerBrowserTabs({
    environmentId,
    threadId: threadId ?? ("" as ThreadId),
    enabled: threadId !== null && serverBrowserEnabled && canOpenPreview,
  });

  return async (url: string) => {
    void Haptics.selectionAsync();
    if (threadId === null || !serverBrowserEnabled || !canOpenPreview) {
      void tryOpenExternalUrl(url);
      return;
    }
    const existingTab = findHotbedPreviewTab(serverBrowserTabs, url);
    if (existingTab !== null) {
      navigation.dispatch(
        StackActions.push("ThreadBrowserPreview", {
          environmentId,
          threadId,
          tabId: existingTab.tabId,
        }),
      );
      return;
    }
    const result = await openPreview({
      environmentId,
      input: {
        threadId,
        url,
        runtime: "server",
        presentation: "embedded",
        colorScheme: themeAppearance,
      },
    });
    if (result._tag === "Success") {
      navigation.dispatch(
        StackActions.push("ThreadBrowserPreview", {
          environmentId,
          threadId,
          tabId: result.value.tabId,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      void tryOpenExternalUrl(url);
    }
  };
}

function MobileHotbedFindingRow({
  review,
  finding,
  findingFeedback,
}: {
  readonly review: HotbedReview;
  readonly finding: HotbedReviewFinding;
  readonly findingFeedback?: MobileHotbedFindingFeedbackHandlers | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [selectedAction, setSelectedAction] = useState<HotbedFindingActionKind | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmation, setConfirmation] = useState<"added" | "sent" | null>(null);
  const sendSeqRef = useRef(0);

  const primaryLocation = finding.locations[0];
  const hasDetail = Boolean(
    finding.summary || finding.decisionReason || finding.locations.length > 1,
  );
  const canAdd = findingFeedback?.onAddToComposer !== undefined;
  const canSend = findingFeedback?.onSendFeedback !== undefined;
  const canInteract = canAdd || canSend;
  const canExpand = hasDetail || canInteract;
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
    <View className="gap-1 border-t border-border/40 pt-1.5">
      <Pressable
        accessibilityRole={canExpand ? "button" : undefined}
        accessibilityState={canExpand ? { expanded } : undefined}
        disabled={!canExpand}
        onPress={() => {
          if (!canExpand) return;
          void Haptics.selectionAsync();
          setExpanded((prev) => !prev);
        }}
        className="gap-0.5 py-0.5 active:opacity-60"
      >
        <View className="flex-row items-baseline justify-between gap-2">
          <Text
            className="min-w-0 flex-1 font-t3-medium text-xs"
            numberOfLines={expanded ? undefined : 2}
          >
            {finding.title}
          </Text>
          <Text className="shrink-0 text-3xs text-foreground-muted">{decisionLabel}</Text>
        </View>
        {primaryLocation ? (
          <Text className="font-mono text-3xs text-foreground-muted" numberOfLines={1}>
            {formatHotbedReviewLocation(primaryLocation)}
          </Text>
        ) : null}
      </Pressable>
      {expanded && canExpand ? (
        <View className="gap-2 pb-1 pt-0.5">
          {finding.summary ? (
            <Text className="text-xs leading-4 text-foreground-muted">{finding.summary}</Text>
          ) : null}
          {finding.decisionReason ? (
            <Text className="text-2xs text-foreground-muted">
              {`${decisionLabel}: ${finding.decisionReason}`}
            </Text>
          ) : null}
          {finding.locations.length > 1 ? (
            <View className="gap-0.5">
              {finding.locations.slice(1).map((loc) => (
                <Text
                  key={`${loc.path}:${loc.startLine ?? 0}:${loc.endLine ?? 0}`}
                  className="font-mono text-3xs text-foreground-muted"
                  numberOfLines={1}
                >
                  {formatHotbedReviewLocation(loc)}
                </Text>
              ))}
            </View>
          ) : null}
          {canInteract ? (
            <View className="gap-2 border-t border-border/40 pt-2">
              <View className="flex-row flex-wrap items-center gap-1.5">
                {actions.map((action) => {
                  const isSelected = effectiveAction === action;
                  return (
                    <Chip
                      key={action}
                      size="small"
                      label={hotbedFindingActionLabel(action, m)}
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
                  <Text className="ml-auto text-2xs font-t3-medium text-success">
                    {confirmation === "added" ? gt`Added to composer` : gt`Sent`}
                  </Text>
                ) : null}
              </View>
              <AppTextInput
                value={note}
                editable={!sending}
                placeholder={placeholder}
                accessibilityLabel={gt`Feedback for finding ${{ title: finding.title }}`}
                returnKeyType={canAdd ? "done" : "send"}
                onChangeText={(value) => {
                  setNote(value);
                  setConfirmation(null);
                }}
                onSubmitEditing={() => {
                  if (canAdd) handleAddToComposer();
                  else if (canSend) handleSend();
                }}
                className="min-h-9 rounded-xl px-3 py-2 text-xs"
              />
              <View className="flex-row items-center justify-end gap-2">
                {canAdd ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Add to composer`}
                    disabled={!canSubmit}
                    onPress={handleAddToComposer}
                    className={`min-h-8 flex-row items-center gap-1 rounded-lg border border-border bg-grouped-card px-2.5 py-1 ${
                      canSubmit ? "active:opacity-60" : "opacity-45"
                    }`}
                  >
                    <SymbolView name="plus" size={11} tintColorClassName="accent-foreground" />
                    <Text className="font-t3-medium text-xs">
                      {gt({ context: "verb, add finding feedback to composer" })`Add`}
                    </Text>
                  </Pressable>
                ) : null}
                {canSend ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Send to thread`}
                    disabled={!canSubmit}
                    onPress={handleSend}
                    className={`min-h-8 flex-row items-center gap-1 rounded-lg bg-primary px-2.5 py-1 ${
                      canSubmit ? "active:opacity-60" : "opacity-45"
                    }`}
                  >
                    <SymbolView
                      name="arrow.up"
                      size={11}
                      tintColorClassName="accent-primary-foreground"
                    />
                    <Text className="font-t3-medium text-xs text-primary-foreground">
                      {gt({ context: "verb, send finding feedback" })`Send`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function MobileHotbedReviewExpandableCard({
  review,
  compact,
  showBranchTag = false,
  findingFeedback,
  onOpenUrl,
}: {
  readonly review: HotbedReview;
  readonly compact?: boolean;
  readonly showBranchTag?: boolean;
  readonly findingFeedback?: MobileHotbedFindingFeedbackHandlers | undefined;
  readonly onOpenUrl: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const url = hotbedReviewExternalUrl(review);
  const countsSummary = hotbedReviewCountsSummary(review, m);
  const triageSummary = hotbedReviewTriageSummary(review, m);
  const findings = sortHotbedFindings(review.findings);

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
              review.state === "closed"
                ? "accent-success"
                : review.state === "failed"
                  ? "accent-danger"
                  : review.state === "in_progress"
                    ? "accent-info"
                    : "accent-warning"
            }
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="font-t3-medium text-xs" numberOfLines={compact ? 1 : 2}>
              {compact ? `#${review.id} · ${countsSummary}` : `#${review.id} ${review.title}`}
            </Text>
            <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
              {compact
                ? (triageSummary ?? review.title)
                : [countsSummary, triageSummary, showBranchTag ? review.branch : null]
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
        {url ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={gt`Open review #${{ id: review.id }} in Hotbed`}
            onPress={() => onOpenUrl(url)}
            className="min-h-10 min-w-10 items-center justify-center active:opacity-60"
          >
            <SymbolView
              name="arrow.up.right"
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        ) : null}
      </View>
      {expanded ? (
        <View className="mt-1.5 gap-1.5 border-t border-border/60 pt-1.5">
          {review.summary ? (
            <Text className="text-xs text-foreground-muted">{review.summary}</Text>
          ) : null}
          {findings.map((finding) => (
            <MobileHotbedFindingRow
              key={`${review.id}:${finding.id}`}
              review={review}
              finding={finding}
              findingFeedback={findingFeedback}
            />
          ))}
          {url ? (
            <Pressable
              accessibilityRole="link"
              onPress={() => onOpenUrl(url)}
              className="mt-0.5 flex-row items-center gap-1 self-end py-1 active:opacity-60"
            >
              <Text className="text-xs font-t3-medium text-foreground">{gt`Open in Hotbed`}</Text>
              <SymbolView name="arrow.up.right" size={11} tintColorClassName="accent-foreground" />
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function MobileSubagentHotbedReviewCard({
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
  const supportsHotbed = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.hotbedCommands === true,
  );
  if (!supportsHotbed) return null;
  return (
    <MobileSubagentHotbedReviewCardInner
      environmentId={environmentId}
      threadId={threadId}
      childThreadId={childThreadId}
      subagentTitle={subagentTitle}
      startedAtMs={startedAtMs}
      completedAtMs={completedAtMs}
    />
  );
}

function MobileSubagentHotbedReviewCardInner({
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
  const result = useAtomValue(
    serverEnvironment.hotbedThreadReviews({
      environmentId,
      input: { threadId },
    }),
  );
  const openHotbedUrl = useOpenMobileHotbedUrl(environmentId, threadId);
  const findingFeedback = useMobileHotbedFindingFeedback(environmentId, threadId);
  const reviews = Option.getOrNull(AsyncResult.value(result))?.reviews ?? [];
  const review = matchHotbedReviewToSubagent(reviews, childThreadId, subagentTitle, {
    startedAtMs,
    completedAtMs,
  });
  if (review === null) return null;
  return (
    <MobileHotbedReviewExpandableCard
      key={review.id}
      review={review}
      compact
      findingFeedback={findingFeedback}
      onOpenUrl={(url) => void openHotbedUrl(url)}
    />
  );
}

function MobilePullRequestHotbedReviewCard({
  environmentId,
  review,
  linkedThreadIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly review: HotbedReview;
  readonly linkedThreadIds: ReadonlyArray<ThreadId>;
}) {
  const targetThreadId = resolveHotbedReviewTargetThreadId(review, linkedThreadIds);
  const openHotbedUrl = useOpenMobileHotbedUrl(environmentId, targetThreadId);
  const findingFeedback = useMobileHotbedFindingFeedback(environmentId, targetThreadId);
  return (
    <MobileHotbedReviewExpandableCard
      review={review}
      findingFeedback={findingFeedback}
      onOpenUrl={(url) => void openHotbedUrl(url)}
    />
  );
}

const EMPTY_THREAD_IDS: ReadonlyArray<ThreadId> = [];

export function MobilePullRequestHotbedReviewsSection({
  environmentId,
  host,
  repository,
  headRepository,
  headBranch,
  linkedThreadIds = EMPTY_THREAD_IDS,
}: {
  readonly environmentId: EnvironmentId;
  readonly host: string | undefined;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly headBranch: string;
  readonly linkedThreadIds?: ReadonlyArray<ThreadId> | undefined;
}) {
  const supportsHotbed = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.hotbedCommands === true,
  );
  const repo = canonicalHotbedRepoFromHostAndSlug(
    host ?? "github.com",
    headRepository ?? repository,
  );
  const enabled = supportsHotbed && repo !== null && headBranch.trim().length > 0;
  const result = useAtomValue(
    enabled
      ? serverEnvironment.hotbedPullRequestReviews({
          environmentId,
          input: { repo, branch: headBranch },
        })
      : IDLE_HOTBED_REVIEWS_ATOM,
  );
  const gt = useGT();
  const reviews = enabled
    ? sortHotbedReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;

  return (
    <View className="rounded-xl border border-border bg-grouped-card px-3.5 py-2.5">
      <Text accessibilityRole="header" className="mb-1 font-t3-bold text-xs text-foreground-muted">
        {gt`Hotbed reviews`}
      </Text>
      {reviews.map((review) => (
        <MobilePullRequestHotbedReviewCard
          key={review.id}
          environmentId={environmentId}
          review={review}
          linkedThreadIds={linkedThreadIds}
        />
      ))}
    </View>
  );
}
