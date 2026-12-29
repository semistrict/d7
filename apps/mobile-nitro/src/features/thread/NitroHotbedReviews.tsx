import { useAtomValue } from "@effect/atom-react";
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
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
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
import { msg } from "gt-i18n";
import { useCallback, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl, randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { queueComposerDraft } from "./Composer.tsx";

const IDLE_HOTBED_REVIEWS_ATOM = Atom.make(AsyncResult.initial<HotbedReviewsResult, never>()).pipe(
  Atom.withLabel("mobile-nitro:hotbed-reviews:idle"),
);

const NULL_THREAD_ATOM = Atom.make(null).pipe(
  Atom.withLabel("mobile-nitro:hotbed-reviews:null-thread"),
);

export interface NitroHotbedFindingFeedbackHandlers {
  readonly onAddToComposer?: ((text: string) => boolean) | undefined;
  readonly onSendFeedback?: ((text: string) => Promise<boolean>) | undefined;
}

export function useNitroHotbedFindingFeedback(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): NitroHotbedFindingFeedbackHandlers {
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

  const eligibility = resolveHotbedFindingFeedbackEligibility({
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
      const next = appendHotbedFindingFeedbackToDraft(existing, text);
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

function useOpenNitroHotbedUrl(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const theme = useTheme();
  const serverBrowserEnabled = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.serverBrowser === true,
  );
  const canOpenPreview = useAtomValue(previewEnvironment.open.permissionAtom(environmentId));
  const { tabs: serverBrowserTabs } = useThreadServerBrowserTabs({
    environmentId,
    threadId: threadId ?? ("" as ThreadId),
    enabled: threadId !== null && serverBrowserEnabled && canOpenPreview,
  });

  return useCallback(
    async (url: string) => {
      if (threadId === null || !serverBrowserEnabled || !canOpenPreview) {
        openUrl(url);
        return;
      }
      const existingTab = findHotbedPreviewTab(serverBrowserTabs, url);
      if (existingTab !== null) {
        navigation.push("ThreadBrowserPreview", {
          environmentId,
          threadId,
          tabId: existingTab.tabId,
        });
        return;
      }
      const result = await runAtomCommand(
        appAtomRegistry,
        previewEnvironment.open,
        {
          environmentId,
          input: {
            threadId,
            url,
            runtime: "server",
            presentation: "embedded",
            colorScheme: theme.appearance,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        navigation.push("ThreadBrowserPreview", {
          environmentId,
          threadId,
          tabId: result.value.tabId,
        });
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        openUrl(url);
      }
    },
    [
      canOpenPreview,
      environmentId,
      navigation,
      serverBrowserEnabled,
      serverBrowserTabs,
      theme.appearance,
      threadId,
    ],
  );
}

function NitroHotbedFindingRow(props: {
  readonly review: HotbedReview;
  readonly finding: HotbedReviewFinding;
  readonly findingFeedback?: NitroHotbedFindingFeedbackHandlers | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [selectedAction, setSelectedAction] = useState<HotbedFindingActionKind | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmation, setConfirmation] = useState<"added" | "sent" | null>(null);
  const inputRef = useRef<TextInputRef>(null);
  const sendSeqRef = useRef(0);

  const primaryLocation = props.finding.locations[0];
  const hasDetail = Boolean(
    props.finding.summary || props.finding.decisionReason || props.finding.locations.length > 1,
  );
  const canAdd = props.findingFeedback?.onAddToComposer !== undefined;
  const canSend = props.findingFeedback?.onSendFeedback !== undefined;
  const canInteract = canAdd || canSend;
  const canExpand = hasDetail || canInteract;
  const decisionLabel = hotbedFindingDecisionLabel(props.finding.decision, m);
  const actions = hotbedFindingAvailableActions(props.finding);
  if (selectedAction !== null && !actions.includes(selectedAction)) {
    setSelectedAction(null);
  }
  const effectiveAction =
    selectedAction !== null && actions.includes(selectedAction) ? selectedAction : null;
  const payload = formatHotbedFindingFeedbackPrompt({
    review: props.review,
    finding: props.finding,
    action: effectiveAction,
    note,
  });
  const canSubmit = payload !== null && !sending;

  const resetDraft = () => {
    setSelectedAction(null);
    setNote("");
    inputRef.current?.setText("");
  };

  const handleAddToComposer = () => {
    if (!payload || !props.findingFeedback?.onAddToComposer || sending) return;
    dismissKeyboard();
    if (props.findingFeedback.onAddToComposer(payload)) {
      resetDraft();
      setConfirmation("added");
    }
  };

  const handleSend = () => {
    if (!payload || !props.findingFeedback?.onSendFeedback || sending) return;
    dismissKeyboard();
    const seq = ++sendSeqRef.current;
    setSending(true);
    void props.findingFeedback.onSendFeedback(payload).then(
      (ok) => {
        if (sendSeqRef.current !== seq) return;
        setSending(false);
        if (ok) {
          resetDraft();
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
      ? m(msg`Optional note for ${{ action: hotbedFindingActionLabel(effectiveAction, m) }}…`)
      : m(msg("Add a note about this finding…"));

  return (
    <View layout={{ gap: 4, paddingTop: 4 }}>
      <Pressable
        disabled={!canExpand}
        onPress={() => {
          if (canExpand) setExpanded((prev) => !prev);
        }}
        layout={{ gap: 2, paddingVertical: 2 }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "baseline",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={expanded ? undefined : 2}
            layout={{ flex: 1 }}
          >
            {props.finding.title}
          </Text>
          <Text fontSize={11} color={theme.muted}>
            {decisionLabel}
          </Text>
        </View>
        {primaryLocation ? (
          <Text fontSize={11} color={theme.muted} numberOfLines={1}>
            {formatHotbedReviewLocation(primaryLocation)}
          </Text>
        ) : null}
      </Pressable>
      {expanded && canExpand ? (
        <View layout={{ gap: 6, paddingBottom: 4 }}>
          {props.finding.summary ? (
            <Text fontSize={12} color={theme.muted}>
              {props.finding.summary}
            </Text>
          ) : null}
          {props.finding.decisionReason ? (
            <Text fontSize={11} color={theme.muted}>
              {`${decisionLabel}: ${props.finding.decisionReason}`}
            </Text>
          ) : null}
          {props.finding.locations.length > 1 ? (
            <View layout={{ gap: 2 }}>
              {props.finding.locations.slice(1).map((loc) => (
                <Text
                  key={`${loc.path}:${loc.startLine ?? 0}:${loc.endLine ?? 0}`}
                  fontSize={11}
                  color={theme.muted}
                  numberOfLines={1}
                >
                  {formatHotbedReviewLocation(loc)}
                </Text>
              ))}
            </View>
          ) : null}
          {canInteract ? (
            <View layout={{ gap: 6, paddingTop: 4 }}>
              <View
                layout={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 6,
                }}
              >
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
                      layout={{
                        paddingHorizontal: 10,
                        paddingVertical: 4,
                        minHeight: 28,
                        justifyContent: "center",
                        borderWidth: isSelected ? 0 : 1,
                      }}
                      style={{
                        background: isSelected ? theme.primary : theme.groupedCard,
                        borderColor: theme.border,
                        cornerRadius: 14,
                        opacity: sending ? 0.5 : 1,
                      }}
                    >
                      <Text
                        fontSize={11}
                        fontWeight="medium"
                        color={isSelected ? theme.primaryForeground : theme.muted}
                      >
                        {hotbedFindingActionLabel(action, m)}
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
              <TextInput
                ref={inputRef}
                defaultValue={note}
                placeholder={placeholder}
                onTextChanged={(change) => {
                  setNote(change.text);
                  setConfirmation(null);
                }}
                onBeforeTextChange={(edit) => (sending ? edit.text : edit.proposedText)}
                layout={{
                  minHeight: 36,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.screen,
                  borderColor: theme.border,
                  cornerRadius: 8,
                }}
              />
              <View
                layout={{
                  flexDirection: "row",
                  justifyContent: "flex-end",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                {canAdd ? (
                  <Pressable
                    disabled={!canSubmit}
                    onPress={handleAddToComposer}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      minHeight: 32,
                      paddingHorizontal: 10,
                      borderWidth: 1,
                    }}
                    style={{
                      background: theme.groupedCard,
                      borderColor: theme.border,
                      cornerRadius: 8,
                      opacity: canSubmit ? 1 : 0.45,
                    }}
                  >
                    <Icon name="plus" size={11} color={theme.foreground} />
                    <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                      {m(msg({ context: "verb, add finding feedback to composer" })`Add`)}
                    </Text>
                  </Pressable>
                ) : null}
                {canSend ? (
                  <Pressable
                    disabled={!canSubmit}
                    onPress={handleSend}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      minHeight: 32,
                      paddingHorizontal: 10,
                    }}
                    style={{
                      background: theme.primary,
                      cornerRadius: 8,
                      opacity: canSubmit ? 1 : 0.45,
                    }}
                  >
                    <Icon name="arrow.up" size={11} color={theme.primaryForeground} />
                    <Text fontSize={12} fontWeight="medium" color={theme.primaryForeground}>
                      {m(msg({ context: "verb, send finding feedback" })`Send`)}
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

export function NitroHotbedReviewExpandableCard(props: {
  readonly review: HotbedReview;
  readonly compact?: boolean;
  readonly showBranchTag?: boolean;
  readonly findingFeedback?: NitroHotbedFindingFeedbackHandlers | undefined;
  readonly onOpenUrl: (url: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const url = hotbedReviewExternalUrl(props.review);
  const countsSummary = hotbedReviewCountsSummary(props.review, m);
  const triageSummary = hotbedReviewTriageSummary(props.review, m);
  const findings = sortHotbedFindings(props.review.findings);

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
              props.review.state === "closed"
                ? theme.done
                : props.review.state === "failed"
                  ? theme.danger
                  : props.review.state === "in_progress"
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
              {props.compact
                ? `#${props.review.id} · ${countsSummary}`
                : `#${props.review.id} ${props.review.title}`}
            </Text>
            <Text fontSize={11} color={theme.muted} numberOfLines={1}>
              {props.compact
                ? (triageSummary ?? props.review.title)
                : [countsSummary, triageSummary, props.showBranchTag ? props.review.branch : null]
                    .filter(Boolean)
                    .join(" · ")}
            </Text>
          </View>
          <Icon name={expanded ? "chevron.down" : "chevron.right"} size={11} color={theme.muted} />
        </Pressable>
        {url ? (
          <Pressable
            onPress={() => props.onOpenUrl(url)}
            layout={{ minHeight: 36, minWidth: 36, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="arrow.up.right" size={12} color={theme.muted} />
          </Pressable>
        ) : null}
      </View>
      {expanded ? (
        <View layout={{ gap: 6, paddingTop: 6 }}>
          {props.review.summary ? (
            <Text fontSize={12} color={theme.muted}>
              {props.review.summary}
            </Text>
          ) : null}
          {findings.map((finding) => (
            <NitroHotbedFindingRow
              key={`${props.review.id}:${finding.id}`}
              review={props.review}
              finding={finding}
              findingFeedback={props.findingFeedback}
            />
          ))}
          {url ? (
            <Pressable
              onPress={() => props.onOpenUrl(url)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                alignSelf: "flex-end",
                gap: 4,
                paddingVertical: 4,
              }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {m(msg("Open in Hotbed"))}
              </Text>
              <Icon name="arrow.up.right" size={11} color={theme.foreground} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function NitroSubagentHotbedReviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const supportsHotbed = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.hotbedCommands === true,
  );
  if (!supportsHotbed) return null;
  return <NitroSubagentHotbedReviewCardInner {...props} />;
}

function NitroSubagentHotbedReviewCardInner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly childThreadId: string | null | undefined;
  readonly subagentTitle: string | null | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}) {
  const result = useAtomValue(
    serverEnvironment.hotbedThreadReviews({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const openHotbedUrl = useOpenNitroHotbedUrl(props.environmentId, props.threadId);
  const findingFeedback = useNitroHotbedFindingFeedback(props.environmentId, props.threadId);
  const reviews = Option.getOrNull(AsyncResult.value(result))?.reviews ?? [];
  const review = matchHotbedReviewToSubagent(reviews, props.childThreadId, props.subagentTitle, {
    startedAtMs: props.startedAtMs,
    completedAtMs: props.completedAtMs,
  });
  if (review === null) return null;
  return (
    <NitroHotbedReviewExpandableCard
      key={review.id}
      review={review}
      compact
      findingFeedback={findingFeedback}
      onOpenUrl={(url) => void openHotbedUrl(url)}
    />
  );
}

function NitroPullRequestHotbedReviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly review: HotbedReview;
  readonly linkedThreadIds: ReadonlyArray<ThreadId>;
}) {
  const targetThreadId = resolveHotbedReviewTargetThreadId(props.review, props.linkedThreadIds);
  const openHotbedUrl = useOpenNitroHotbedUrl(props.environmentId, targetThreadId);
  const findingFeedback = useNitroHotbedFindingFeedback(props.environmentId, targetThreadId);
  return (
    <NitroHotbedReviewExpandableCard
      review={props.review}
      findingFeedback={findingFeedback}
      onOpenUrl={(url) => void openHotbedUrl(url)}
    />
  );
}

const EMPTY_THREAD_IDS: ReadonlyArray<ThreadId> = [];

export function NitroPullRequestHotbedReviewsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly host: string | undefined;
  readonly repository: string;
  readonly headRepository?: string | null | undefined;
  readonly headBranch: string;
  readonly linkedThreadIds?: ReadonlyArray<ThreadId> | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const supportsHotbed = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(props.environmentId)?.environment.capabilities.hotbedCommands === true,
  );
  const repo = canonicalHotbedRepoFromHostAndSlug(
    props.host ?? "github.com",
    props.headRepository ?? props.repository,
  );
  const enabled = supportsHotbed && repo !== null && props.headBranch.trim().length > 0;
  const result = useAtomValue(
    enabled
      ? serverEnvironment.hotbedPullRequestReviews({
          environmentId: props.environmentId,
          input: { repo, branch: props.headBranch },
        })
      : IDLE_HOTBED_REVIEWS_ATOM,
  );
  const reviews = enabled
    ? sortHotbedReviews(Option.getOrNull(AsyncResult.value(result))?.reviews ?? [])
    : [];
  if (reviews.length === 0) return null;
  const linkedThreadIds = props.linkedThreadIds ?? EMPTY_THREAD_IDS;

  return (
    <View
      layout={{ marginTop: 12, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, gap: 4 }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 12 }}
    >
      <Text fontSize={12} fontWeight="bold" color={theme.muted}>
        {m(msg("Hotbed reviews"))}
      </Text>
      {reviews.map((review) => (
        <NitroPullRequestHotbedReviewCard
          key={review.id}
          environmentId={props.environmentId}
          review={review}
          linkedThreadIds={linkedThreadIds}
        />
      ))}
    </View>
  );
}
