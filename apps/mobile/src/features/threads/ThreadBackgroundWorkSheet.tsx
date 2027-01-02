import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  HOTBED_COMPLETED_INITIAL_COUNT,
  HOTBED_COMPLETED_PAGE_COUNT,
  createHotbedTransitionClock,
  findHotbedPreviewTab,
  hotbedCommandExternalUrl,
  hotbedCommandProgressBar,
  hotbedCommandSubtitle,
  hotbedCommandTitle,
  hotbedSessionExternalUrl,
  isHotbedCommandActive,
  partitionHotbedThreadCommands,
} from "@t3tools/client-runtime/hotbed-commands";
import {
  buildCloudReviewPullRequestCandidates,
  groupCloudReviewsByPullRequest,
} from "@t3tools/client-runtime/cloud-reviews";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import {
  collectEmptyWatchedGroups,
  collectWatchedSelectEvents,
  collectWatchedThreads,
  formatMcpWatchArguments,
  formatTimerRemaining,
  formatTimerTarget,
  makeBackgroundWorkTurnItemsSelector,
  presentPendingBackgroundWork,
  watchedThreadStatusSummary,
  type WatchedTimerEntry,
} from "@t3tools/client-runtime/state/thread-execution";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  subagentThreadTarget,
  type SubagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  pullRequestAuthorPriority,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CloudReviewsResult } from "@t3tools/contracts/cloudReviews";
import type {
  HotbedAnyThreadCommand,
  HotbedCompletedThreadCommand,
  HotbedThreadCommandsResult,
} from "@t3tools/contracts/hotbed";
import type { McpEventWatch } from "@t3tools/contracts/orchestrationV2";
import { MobileCloudReviewExpandableCard } from "./MobileCloudReviews";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  isMcpEventWatchTask,
  isPullRequestWatchTask,
  isThreadGroupWatchTask,
  pullRequestWatchTaskId,
  watchedThreadsFromTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { T, Var, useGT, useMessages, plural, part } from "gt-react-native";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { cn } from "../../lib/cn";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useChildThreadInputs } from "../../state/entities";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview";
import { useReconciledThreadPullRequests } from "../../state/pull-request-observations";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadStructureValue } from "../../state/use-thread-detail";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { PullRequestDiffStats } from "../pull-requests/PullRequestPresentation";
import { pullRequestListReviewStatus } from "../pull-requests/pullRequestList";
import {
  pullRequestChecksStatus,
  pullRequestConflict,
  pullRequestStatus,
} from "../pull-requests/pullRequestStatus";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useSubagentElapsed } from "./ThreadAgentsSheet";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";
import { ThreadCommandOutput, useCommandOutputStreaming } from "./thread-command-output";
import { CommandCodeText } from "./thread-work-log";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { useOpenThreadLink } from "./useOpenThreadLink";

function AgentElapsed({
  environmentId,
  subagent,
}: {
  environmentId: EnvironmentId;
  subagent: Parameters<typeof useSubagentElapsed>[1];
}) {
  const elapsed = useSubagentElapsed(environmentId, subagent, true);
  return elapsed ? (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  ) : null;
}

type BackgroundWorkTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const IDLE_HOTBED_COMMANDS_ATOM = Atom.make(
  AsyncResult.initial<HotbedThreadCommandsResult, never>(),
).pipe(Atom.withLabel("mobile:background-work:hotbed:idle"));
const EMPTY_COMPLETED_HOTBED_COMMANDS: ReadonlyArray<HotbedCompletedThreadCommand> = [];
const EMPTY_MCP_EVENT_WATCHES: ReadonlyArray<McpEventWatch> = [];
const selectMcpEventWatches = (structure: ThreadStructure | null) =>
  structure?.thread.mcpEventWatches ?? EMPTY_MCP_EVENT_WATCHES;

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("mobile:background-work:cloud-reviews:idle"),
);

function WatchedTimerRow({
  environmentId,
  entry,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: WatchedTimerEntry;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const tickMs = useVisibleSecondClock(true);
  const nowMs = toServerClock(environmentId, tickMs);
  const remaining = formatTimerRemaining(entry.at, nowMs, m);
  return (
    <View className="min-h-14 justify-center gap-0.5 py-1.5">
      <View className="flex-row items-center gap-2.5">
        <SymbolView name="clock" size={16} tintColorClassName="accent-foreground-muted" />
        <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm">
          {formatTimerTarget(entry.at, nowMs, locale)}
        </Text>
        {remaining ? (
          <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{remaining}</Text>
        ) : null}
      </View>
      {entry.error ? <Text className="ps-6 text-xs text-danger">{entry.error}</Text> : null}
    </View>
  );
}

function HotbedCommandSubtitle({
  environmentId,
  command,
}: {
  readonly environmentId: EnvironmentId;
  readonly command: HotbedAnyThreadCommand;
}) {
  const m = useMessages();
  const live = command.state === "running" || command.state === "queued";
  const tickMs = useVisibleSecondClock(live);
  const nowMs = live ? toServerClock(environmentId, tickMs) : null;
  const subtitle = hotbedCommandSubtitle(command, nowMs, m, { includeProgressValue: false });
  if (!subtitle) return null;
  return (
    <Text
      className={cn(
        "text-2xs",
        command.state === "failed" ? "text-danger" : "text-foreground-muted",
      )}
      numberOfLines={1}
    >
      {subtitle}
    </Text>
  );
}

function HotbedCommandRow({
  environmentId,
  command,
  canStop,
  stoppingId,
  onOpen,
  onStop,
}: {
  readonly environmentId: EnvironmentId;
  readonly command: HotbedAnyThreadCommand;
  readonly canStop: boolean;
  readonly stoppingId: string | null;
  readonly onOpen: (url: string) => void;
  readonly onStop: (command: HotbedAnyThreadCommand) => void;
}) {
  const gt = useGT();
  const active = isHotbedCommandActive(command);
  const title = hotbedCommandTitle(command);
  const url = hotbedCommandExternalUrl(command);
  const progressBar = active ? hotbedCommandProgressBar(command.progress) : null;
  const symbolName = active
    ? "terminal"
    : command.state === "succeeded"
      ? "checkmark.circle"
      : command.state === "failed"
        ? "xmark.circle"
        : "slash.circle";
  const tintColorClassName =
    command.state === "running" || command.state === "succeeded"
      ? "accent-success"
      : command.state === "queued"
        ? "accent-warning"
        : command.state === "failed"
          ? "accent-danger"
          : "accent-foreground-muted";
  return (
    <View className="min-h-14 flex-row items-center gap-2 py-1.5">
      <Pressable
        accessibilityRole={url ? "link" : "text"}
        disabled={!url}
        onPress={() => {
          if (url) onOpen(url);
        }}
        className="min-w-0 flex-1 flex-row items-center gap-2.5 active:opacity-60"
      >
        <SymbolView name={symbolName} size={16} tintColorClassName={tintColorClassName} />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="font-t3-medium text-sm" numberOfLines={2}>
            {title}
          </Text>
          <HotbedCommandSubtitle environmentId={environmentId} command={command} />
          {progressBar ? (
            <View className="mt-1 flex-row items-center gap-2">
              <View
                importantForAccessibility="no-hide-descendants"
                accessibilityElementsHidden
                className="h-1 min-w-0 flex-1 flex-row overflow-hidden rounded-full bg-subtle"
              >
                {progressBar.percent > 0 ? (
                  <View
                    className={cn(
                      "h-full rounded-full",
                      command.state === "running"
                        ? "bg-adaptive-emerald-600-400"
                        : command.state === "queued"
                          ? "bg-amber-500"
                          : "bg-foreground-muted",
                    )}
                    style={{ flex: progressBar.percent }}
                  />
                ) : null}
                {progressBar.percent < 100 ? (
                  <View style={{ flex: 100 - progressBar.percent }} />
                ) : null}
              </View>
              <Text className="shrink-0 text-3xs tabular-nums text-foreground-muted">
                {progressBar.label}
              </Text>
            </View>
          ) : null}
        </View>
      </Pressable>
      {canStop && active ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Stop Hotbed command ${{ id: command.id }}`}
          disabled={stoppingId !== null}
          onPress={() => onStop(command)}
          className="min-h-11 min-w-11 items-center justify-center active:opacity-60"
        >
          <SymbolView name="stop.fill" size={14} tintColorClassName="accent-danger" />
        </Pressable>
      ) : null}
    </View>
  );
}

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const navigation = useNavigation();
  const openLinkedRead = useOpenLinkedThreadRead();
  const target = route.params;
  const openThreadLink = useOpenThreadLink(target.environmentId);
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const supportsHotbed = useAtomValue(
    serverEnvironment.configValueAtom(target.environmentId),
    (config) => config?.environment.capabilities.hotbedCommands === true,
  );
  const supportsCloudReviews = useAtomValue(
    serverEnvironment.configValueAtom(target.environmentId),
    (config) => config?.environment.capabilities.cloudReviews === true,
  );
  const serverBrowserEnabled = useAtomValue(
    serverEnvironment.configValueAtom(target.environmentId),
    (config) => config?.environment.capabilities.serverBrowser === true,
  );
  const canOpenPreview = useAtomValue(previewEnvironment.open.permissionAtom(target.environmentId));
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const hotbedAtom = serverEnvironment.hotbedThreadCommands({
    environmentId: target.environmentId,
    input: { threadId: target.threadId },
  });
  const activeHotbedAtom = supportsHotbed ? hotbedAtom : IDLE_HOTBED_COMMANDS_ATOM;
  const hotbedResult = useAtomValue(activeHotbedAtom);
  const refreshHotbedCommands = useAtomRefresh(activeHotbedAtom);
  const hotbedData = supportsHotbed ? Option.getOrNull(AsyncResult.value(hotbedResult)) : null;
  const hotbedLoading = supportsHotbed && hotbedResult._tag === "Initial";
  const hotbedFailed = supportsHotbed && hotbedResult._tag === "Failure";
  const [hotbedCompletedExpanded, setHotbedCompletedExpanded] = useState(false);
  const [hotbedCompletedVisibleCount, setHotbedCompletedVisibleCount] = useState(
    HOTBED_COMPLETED_INITIAL_COUNT,
  );
  const [hotbedClock] = useState(createHotbedTransitionClock);
  const completedHotbedInput = hotbedData?.completedCommands ?? EMPTY_COMPLETED_HOTBED_COMMANDS;
  const hotbedNowMs = useSyncExternalStore(
    (listener) =>
      hotbedClock.subscribe(
        completedHotbedInput,
        (localMs) => toServerClock(target.environmentId, localMs),
        listener,
      ),
    hotbedClock.snapshot,
  );
  const { current: currentHotbedCommands, completed: completedHotbedCommands } =
    partitionHotbedThreadCommands(hotbedData, toServerClock(target.environmentId, hotbedNowMs));
  const hotbedCommandsCount = currentHotbedCommands.length + completedHotbedCommands.length;
  const cloudReviewsAtom = serverEnvironment.cloudThreadReviews({
    environmentId: target.environmentId,
    input: { threadId: target.threadId },
  });
  const activeCloudReviewsAtom = supportsCloudReviews ? cloudReviewsAtom : IDLE_CLOUD_REVIEWS_ATOM;
  const cloudReviewsResult = useAtomValue(activeCloudReviewsAtom);
  const refreshCloudReviews = useAtomRefresh(activeCloudReviewsAtom);
  const cloudReviewsData = supportsCloudReviews
    ? Option.getOrNull(AsyncResult.value(cloudReviewsResult))
    : null;
  const cloudReviews = cloudReviewsData?.reviews ?? [];
  const { tabs: serverBrowserTabs } = useThreadServerBrowserTabs({
    environmentId: target.environmentId,
    threadId: target.threadId,
    enabled: serverBrowserEnabled && canOpenPreview && hotbedCommandsCount > 0,
  });
  const hotbedSessionUrl = hotbedSessionExternalUrl(hotbedData?.cockpitUrl);
  const canStopHotbed = useAtomValue(
    serverEnvironment.stopHotbedCommand.permissionAtom(target.environmentId),
  );
  const stopHotbed = useAtomCommand(serverEnvironment.stopHotbedCommand, {
    reportFailure: false,
  });
  const [stoppingHotbedId, setStoppingHotbedId] = useState<string | null>(null);
  const pendingTasks = thread?.pendingBackgroundTasks ?? [];
  const mcpEventWatches = useThreadStructureValue(threadRef, selectMcpEventWatches);
  const selectEvents = collectWatchedSelectEvents(pendingTasks, mcpEventWatches);
  const emptyGroups = collectEmptyWatchedGroups(pendingTasks);
  const hotbedById = new Map<string, HotbedAnyThreadCommand>();
  for (const command of hotbedData?.commands ?? []) hotbedById.set(command.id, command);
  for (const command of hotbedData?.completedCommands ?? []) {
    if (!hotbedById.has(command.id)) hotbedById.set(command.id, command);
  }
  const watchedHotbedIds = new Set(selectEvents.hotbed.map((entry) => entry.commandId));
  const unwatchedCurrentHotbed = currentHotbedCommands.filter(
    (command) => !watchedHotbedIds.has(command.id),
  );
  const unwatchedCompletedHotbed = completedHotbedCommands.filter(
    (command) => !watchedHotbedIds.has(command.id),
  );
  const unwatchedHotbedCount = unwatchedCurrentHotbed.length + unwatchedCompletedHotbed.length;
  const unwatchedFailedCompletedCount = unwatchedCompletedHotbed.filter(
    (cmd) => cmd.state === "failed",
  ).length;
  const unwatchedCompletedHiddenCount = Math.max(
    0,
    unwatchedCompletedHotbed.length - hotbedCompletedVisibleCount,
  );
  const turnItems = useThreadStructureValue(
    threadRef,
    makeBackgroundWorkTurnItemsSelector(pendingTasks),
  );
  const presentation = presentPendingBackgroundWork(pendingTasks, m);
  const requests = useChildThreadInputs(threadRef);
  const streams = useCommandOutputStreaming(target.environmentId);
  const { themeAppearance } = useAppearancePreferences();
  const openPr = useOpenPullRequest({ replace: true, context: thread ?? undefined });
  const links = useReconciledThreadPullRequests(target.environmentId, thread?.pullRequests ?? []);
  const reviewPrCandidates = buildCloudReviewPullRequestCandidates(links, threadPullRequestKeyOf);
  const reviewGroups = groupCloudReviewsByPullRequest(cloudReviews, reviewPrCandidates);
  const hasReviewPrGroup = reviewGroups.some((group) => group.pullRequest !== null);
  const [expanded, setExpanded] = useState(true);
  const byTask = new Map(pendingTasks.map((task) => [task.taskId, task]));
  const byWatch = new Map(links.map((link) => [pullRequestWatchTaskId(link), link]));
  const items = presentation?.items ?? [];
  const watches = items
    .filter(isPullRequestWatchTask)
    .map((item) => {
      const link = byWatch.get(item.taskId);
      return {
        item,
        link,
        priority: link?.snapshot ? pullRequestAuthorPriority(link.snapshot) : Infinity,
      };
    })
    .sort((a, b) => a.priority - b.priority);
  const count = watches.length;
  const showRepository = new Set(watches.map(({ link }) => link?.repository)).size > 1;
  const watchedThreads = collectWatchedThreads(
    pendingTasks.filter((task) => !isPullRequestWatchTask(task)),
    target.environmentId,
  );
  const rows = items
    .filter((item) => {
      if (isPullRequestWatchTask(item)) return false;
      const pending = byTask.get(item.taskId);
      const candidate = pending ?? item;
      if (isMcpEventWatchTask(candidate) || isThreadGroupWatchTask(candidate)) return false;
      return watchedThreadsFromTask(candidate).length === 0;
    })
    .map((item) => {
      const pending = byTask.get(item.taskId);
      const itemKey = pending?.nativeItemId ?? item.taskId;
      const turnItem = turnItems.findLast((candidate) =>
        pending?.itemId === undefined
          ? candidate.id === itemKey ||
            candidate.nativeItemRef?.nativeId === itemKey ||
            (candidate.type === "subagent" && candidate.subagentId === item.taskId)
          : candidate.id === pending.itemId,
      );
      const agent = turnItem?.type === "subagent" ? turnItem : undefined;
      const childThreadId = item.childThreadId ?? agent?.childThreadId ?? null;
      const remoteChild = agent?.remoteChild;
      const request = requests.find(
        (child) =>
          child.environmentId === (remoteChild?.environmentId ?? target.environmentId) &&
          child.id === (remoteChild?.threadId ?? childThreadId),
      );
      return { item, pending, turnItem, agent, childThreadId, remoteChild, request };
    });
  const agents = rows
    .filter((row) => row.item.kind === "subagent")
    .sort((a, b) => Number(!!b.request) - Number(!!a.request));
  const work = rows.filter((row) => row.item.kind !== "subagent");
  const reach = useLinkedThreadReach(target.environmentId, agents);
  const hasSelectSectionsBeforePr =
    rows.length > 0 ||
    watchedThreads.length > 0 ||
    emptyGroups.length > 0 ||
    selectEvents.hotbed.length > 0 ||
    selectEvents.timers.length > 0 ||
    selectEvents.mcpEvents.length > 0;
  const openThread = (child: SubagentThreadTarget, title: string) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      openLinkedRead(child, child.linked, title, { source: target, replace: true });
      return;
    }
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };
  const openHotbedUrl = async (url: string) => {
    void Haptics.selectionAsync();
    if (!serverBrowserEnabled || !canOpenPreview) {
      void tryOpenExternalUrl(url);
      return;
    }
    const existingTab = findHotbedPreviewTab(serverBrowserTabs, url);
    if (existingTab !== null) {
      navigation.dispatch(
        StackActions.replace("ThreadBrowserPreview", {
          environmentId: target.environmentId,
          threadId: target.threadId,
          tabId: existingTab.tabId,
        }),
      );
      return;
    }
    const result = await openPreview({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        url,
        runtime: "server",
        presentation: "embedded",
        colorScheme: themeAppearance,
      },
    });
    if (result._tag === "Success") {
      navigation.dispatch(
        StackActions.replace("ThreadBrowserPreview", {
          environmentId: target.environmentId,
          threadId: target.threadId,
          tabId: result.value.tabId,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      void tryOpenExternalUrl(url);
    }
  };
  const stopHotbedCommand = async (command: HotbedAnyThreadCommand) => {
    if (stoppingHotbedId !== null) return;
    void Haptics.selectionAsync();
    setStoppingHotbedId(command.id);
    const result = await stopHotbed({
      environmentId: target.environmentId,
      input: {
        commandId: command.id,
        ...(hotbedData?.sessionId ? { sessionId: hotbedData.sessionId } : {}),
      },
    });
    setStoppingHotbedId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not stop Hotbed command`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not stop Hotbed command`,
      );
      return;
    }
    refreshHotbedCommands();
  };
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Background work`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {presentation === null &&
          hotbedCommandsCount === 0 &&
          cloudReviews.length === 0 &&
          !hotbedLoading &&
          !hotbedFailed ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Nothing running in the background.</T>
            </Text>
          ) : null}
          {presentation === null && hotbedLoading && cloudReviews.length === 0 ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Checking Hotbed…</T>
            </Text>
          ) : null}
          {presentation === null &&
          hotbedFailed &&
          hotbedCommandsCount === 0 &&
          cloudReviews.length === 0 ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Could not load Hotbed commands.</T>
            </Text>
          ) : null}
          {agents.length > 0 ? (
            <View className="pb-2">
              <Text
                accessibilityRole="header"
                className="py-1.5 font-t3-bold text-sm"
              >{gt`Subagents`}</Text>
              {agents.map((row) => {
                const { agent, request, item } = row;
                const child = subagentThreadTarget(
                  row,
                  target.environmentId,
                  reach.ownConnection,
                  reach.isLinked,
                );
                const info = agent ? resolveSubagentRowPresentation(agent, !!child, m) : null;
                const title = agent?.title ? info?.title : item.label;
                const progress = subagentCardDetail(info?.detail || agent?.prompt.slice(0, 500));
                const status =
                  request && child
                    ? request.hasPendingApprovals
                      ? gt`Open approval`
                      : gt`Open question`
                    : info?.statusLabel;
                return (
                  <Pressable
                    key={item.taskId}
                    disabled={!child}
                    accessibilityRole={child ? "link" : "text"}
                    onPress={() => {
                      if (child) openThread(child, item.label);
                    }}
                    className="min-h-14 justify-center gap-0.5 py-1.5 active:opacity-60"
                  >
                    <View className="flex-row items-center gap-2">
                      <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm">
                        {title}
                      </Text>
                      {status ? (
                        <Text
                          className={cn(
                            "text-xs",
                            request ? "text-adaptive-sky-600-400" : "text-foreground-muted",
                          )}
                        >
                          {status}
                        </Text>
                      ) : null}
                      {agent?.startedAt ? (
                        <AgentElapsed environmentId={target.environmentId} subagent={agent} />
                      ) : null}
                    </View>
                    {progress && progress !== title ? (
                      <Text numberOfLines={1} className="text-xs text-foreground-muted">
                        {progress}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {work.length ? (
            <View className={cn("gap-3 py-3", agents.length > 0 && "border-t border-border")}>
              {work.map(({ item, pending, turnItem }) => {
                const execution = turnItem?.type === "command_execution" ? turnItem : null;
                const command = commandDisplayText(pending?.command ?? execution?.input ?? "");
                const title =
                  command && (!pending?.description || command === item.label) ? null : item.label;
                const showHeader = !!title || item.needsUserAction;
                const elapsed = execution?.startedAt ? (
                  <AgentElapsed environmentId={target.environmentId} subagent={execution} />
                ) : null;
                const actionLabel =
                  title ?? gt({ context: "noun, a running shell command" })`Command`;
                return (
                  <View key={item.taskId} className="gap-1.5">
                    {showHeader ? (
                      <View className="flex-row items-center gap-2">
                        {item.needsUserAction ? (
                          <SymbolView
                            name="user.exclamation"
                            size={15}
                            tintColorClassName="accent-foreground"
                          />
                        ) : null}
                        <Text className="min-w-0 flex-1 font-t3-medium text-sm" numberOfLines={2}>
                          {item.needsUserAction ? (
                            <T>
                              Waiting on you · <Var>{actionLabel}</Var>
                            </T>
                          ) : (
                            title
                          )}
                        </Text>
                        {elapsed}
                      </View>
                    ) : null}
                    {command || execution ? (
                      <View className="overflow-hidden rounded-xl border border-border">
                        {command ? (
                          <BackgroundCommand
                            command={command}
                            theme={themeAppearance}
                            elapsed={showHeader ? null : elapsed}
                          />
                        ) : null}
                        {streams && execution?.status === "running" ? (
                          <ThreadCommandOutput
                            environmentId={target.environmentId}
                            threadId={pending?.sourceThreadId ?? execution.threadId}
                            itemId={execution.id}
                            themeAppearance={themeAppearance}
                            resizeLabel={title ?? command.slice(0, 100)}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {watchedThreads.length > 0 ? (
            <View className={cn(rows.length > 0 && "border-t border-border pt-1")}>
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`${plural({ count: watchedThreads.length }, { one: part`Watching ${{ count: watchedThreads.length }} thread`, other: part`Watching ${{ count: watchedThreads.length }} threads` })}`}
                </Text>
              </View>
              {watchedThreads.map((entry) => {
                const entryEnvId = entry.environmentId;
                return (
                  <WatchedThreadRow
                    key={entry.key}
                    environmentId={entryEnvId}
                    watchedThreadId={entry.threadId}
                    fallbackTitle={entry.fallbackTitle}
                    onOpen={
                      entryEnvId === null
                        ? null
                        : (title) => {
                            void Haptics.selectionAsync();
                            if (entryEnvId === target.environmentId) {
                              navigation.dispatch(
                                StackActions.replace("Thread", {
                                  environmentId: entryEnvId,
                                  threadId: entry.threadId,
                                }),
                              );
                              return;
                            }
                            navigation.goBack();
                            openThreadLink(
                              { environmentId: entryEnvId, threadId: entry.threadId },
                              title,
                            );
                          }
                    }
                  />
                );
              })}
            </View>
          ) : null}
          {emptyGroups.length > 0 ? (
            <View
              className={cn(
                (rows.length > 0 || watchedThreads.length > 0) && "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`${plural({ count: emptyGroups.length }, { one: part`Watching ${{ count: emptyGroups.length }} thread group`, other: part`Watching ${{ count: emptyGroups.length }} thread groups` })}`}
                </Text>
              </View>
              {emptyGroups.map((entry) => (
                <View key={entry.taskId} className="min-h-14 flex-row items-center gap-2.5 py-1.5">
                  <SymbolView
                    name="person.2"
                    size={16}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm">
                    {entry.name ?? entry.groupId}
                  </Text>
                  <Text className="shrink-0 text-xs text-foreground-muted">
                    {gt`Waiting for threads`}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
          {selectEvents.hotbed.length > 0 ? (
            <View
              className={cn(
                (rows.length > 0 || watchedThreads.length > 0 || emptyGroups.length > 0) &&
                  "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`${plural({ count: selectEvents.hotbed.length }, { one: part`Watching ${{ count: selectEvents.hotbed.length }} Hotbed command`, other: part`Watching ${{ count: selectEvents.hotbed.length }} Hotbed commands` })}`}
                </Text>
                {hotbedData?.sessionId && hotbedSessionUrl ? (
                  <Pressable
                    accessibilityRole="link"
                    onPress={() => void openHotbedUrl(hotbedSessionUrl)}
                    className="min-h-11 flex-row items-center justify-center gap-1 active:opacity-60"
                  >
                    <Text className="text-xs text-foreground-muted">{hotbedData.sessionId}</Text>
                    <SymbolView
                      name="arrow.up.right"
                      size={11}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                ) : null}
              </View>
              {selectEvents.hotbed.map((entry) => {
                const command = hotbedById.get(entry.commandId);
                if (command !== undefined) {
                  return (
                    <View key={entry.taskId}>
                      <HotbedCommandRow
                        environmentId={target.environmentId}
                        command={command}
                        canStop={canStopHotbed}
                        stoppingId={stoppingHotbedId}
                        onOpen={(url) => void openHotbedUrl(url)}
                        onStop={(cmd) => void stopHotbedCommand(cmd)}
                      />
                      {entry.error ? (
                        <Text className="pb-1.5 ps-6 text-xs text-danger">{entry.error}</Text>
                      ) : null}
                    </View>
                  );
                }
                return (
                  <View key={entry.taskId} className="min-h-14 justify-center gap-0.5 py-1.5">
                    <View className="flex-row items-center gap-2.5">
                      <SymbolView
                        name="terminal"
                        size={16}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text numberOfLines={1} className="min-w-0 flex-1 font-mono text-sm">
                        {entry.commandId}
                      </Text>
                      <Text className="shrink-0 text-xs text-foreground-muted">
                        {hotbedLoading
                          ? gt`Loading…`
                          : hotbedFailed
                            ? gt`Status unavailable`
                            : gt({ context: "status of background work" })`Waiting`}
                      </Text>
                    </View>
                    {entry.error ? (
                      <Text className="ps-6 text-xs text-danger">{entry.error}</Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {selectEvents.timers.length > 0 ? (
            <View
              className={cn(
                (rows.length > 0 ||
                  watchedThreads.length > 0 ||
                  emptyGroups.length > 0 ||
                  selectEvents.hotbed.length > 0) &&
                  "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`${plural({ count: selectEvents.timers.length }, { one: part`Watching ${{ count: selectEvents.timers.length }} timer`, other: part`Watching ${{ count: selectEvents.timers.length }} timers` })}`}
                </Text>
              </View>
              {selectEvents.timers.map((entry) => (
                <WatchedTimerRow
                  key={entry.taskId}
                  environmentId={target.environmentId}
                  entry={entry}
                />
              ))}
            </View>
          ) : null}
          {selectEvents.mcpEvents.length > 0 ? (
            <View
              className={cn(
                (rows.length > 0 ||
                  watchedThreads.length > 0 ||
                  emptyGroups.length > 0 ||
                  selectEvents.hotbed.length > 0 ||
                  selectEvents.timers.length > 0) &&
                  "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`${plural({ count: selectEvents.mcpEvents.length }, { one: part`Watching ${{ count: selectEvents.mcpEvents.length }} MCP event`, other: part`Watching ${{ count: selectEvents.mcpEvents.length }} MCP events` })}`}
                </Text>
              </View>
              {selectEvents.mcpEvents.map((entry) => {
                const title = entry.event ? `${entry.server} · ${entry.event}` : entry.server;
                const args = formatMcpWatchArguments(entry.arguments);
                const mode = [
                  entry.background
                    ? gt({ context: "watch mode" })`Background`
                    : gt({ context: "status of background work" })`Waiting`,
                  entry.once === undefined
                    ? null
                    : entry.once
                      ? gt({ context: "watch mode" })`One-shot`
                      : gt({ context: "watch mode" })`Repeating`,
                  entry.owner === "identity" ? gt({ context: "watch owner" })`Inherited` : null,
                ]
                  .filter((part): part is string => part !== null)
                  .join(" · ");
                return (
                  <View key={entry.taskId} className="min-h-14 justify-center gap-0.5 py-1.5">
                    <View className="flex-row items-center gap-2.5">
                      <SymbolView
                        name="eye"
                        size={16}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm">
                        {title}
                      </Text>
                      <Text className="shrink-0 text-xs text-foreground-muted">{mode}</Text>
                    </View>
                    {args ? (
                      <Text
                        numberOfLines={2}
                        className="ps-6 font-mono text-2xs text-foreground-muted"
                      >
                        {args}
                      </Text>
                    ) : null}
                    {entry.error ? (
                      <Text className="ps-6 text-xs text-danger">{entry.error}</Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {count > 0 ? (
            <View className={cn(hasSelectSectionsBeforePr && "border-t border-border pt-1")}>
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`${plural({ count }, { one: part`Watching ${{ count }} pull request`, other: part`Watching ${{ count }} pull requests` })}`}
                </Text>
                {count > 3 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded }}
                    className="min-h-14 justify-center active:opacity-60"
                    onPress={() => setExpanded(!expanded)}
                  >
                    <Text className="text-xs text-foreground-muted">
                      {expanded ? gt`Show less` : gt`Show ${{ count: count - 3 }} more`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {(expanded ? watches : watches.slice(0, 3)).map(({ link, item }) =>
                link ? (
                  <WatchRow
                    key={item.taskId}
                    link={link}
                    showRepository={showRepository}
                    onOpen={openPr}
                  />
                ) : (
                  <Text key={item.taskId} className="py-2 text-sm">
                    {item.label}
                  </Text>
                ),
              )}
            </View>
          ) : null}
          {unwatchedHotbedCount > 0 ? (
            <View
              className={cn(
                (hasSelectSectionsBeforePr || count > 0) && "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`Hotbed Commands`}
                </Text>
                {hotbedData?.sessionId && hotbedSessionUrl ? (
                  <Pressable
                    accessibilityRole="link"
                    onPress={() => void openHotbedUrl(hotbedSessionUrl)}
                    className="min-h-11 flex-row items-center gap-1 justify-center active:opacity-60"
                  >
                    <Text className="text-xs text-foreground-muted">{hotbedData.sessionId}</Text>
                    <SymbolView
                      name="arrow.up.right"
                      size={11}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                ) : null}
              </View>
              {unwatchedCurrentHotbed.map((command) => (
                <HotbedCommandRow
                  key={command.id}
                  environmentId={target.environmentId}
                  command={command}
                  canStop={canStopHotbed}
                  stoppingId={stoppingHotbedId}
                  onOpen={(url) => void openHotbedUrl(url)}
                  onStop={(cmd) => void stopHotbedCommand(cmd)}
                />
              ))}
              {unwatchedCompletedHotbed.length > 0 ? (
                <View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: hotbedCompletedExpanded }}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setHotbedCompletedExpanded((prev) => !prev);
                    }}
                    className="min-h-11 flex-row items-center gap-2 py-1.5 active:opacity-60"
                  >
                    <SymbolView
                      name="terminal"
                      size={15}
                      tintColorClassName="accent-foreground-muted"
                    />
                    <Text className="min-w-0 flex-1 font-t3-medium text-sm text-foreground-muted">
                      <T>Completed</T>
                    </Text>
                    {unwatchedFailedCompletedCount > 0 ? (
                      <Text className="text-xs text-danger">
                        <T>
                          <Var>{unwatchedFailedCompletedCount}</Var> failed
                        </T>
                      </Text>
                    ) : null}
                    {hotbedCompletedExpanded ? null : (
                      <Text className="text-xs tabular-nums text-foreground-muted">
                        {unwatchedCompletedHotbed.length}
                      </Text>
                    )}
                    <SymbolView
                      name={hotbedCompletedExpanded ? "chevron.down" : "chevron.right"}
                      size={12}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                  {hotbedCompletedExpanded ? (
                    <View>
                      {unwatchedCompletedHotbed
                        .slice(0, hotbedCompletedVisibleCount)
                        .map((command) => (
                          <HotbedCommandRow
                            key={command.id}
                            environmentId={target.environmentId}
                            command={command}
                            canStop={false}
                            stoppingId={null}
                            onOpen={(url) => void openHotbedUrl(url)}
                            onStop={() => {}}
                          />
                        ))}
                      {unwatchedCompletedHiddenCount > 0 ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            setHotbedCompletedVisibleCount(
                              (prev) => prev + HOTBED_COMPLETED_PAGE_COUNT,
                            )
                          }
                          className="min-h-11 justify-center py-1 active:opacity-60"
                        >
                          <Text className="text-xs text-foreground-muted">
                            {gt`Show ${{ count: Math.min(unwatchedCompletedHiddenCount, HOTBED_COMPLETED_PAGE_COUNT) }} more`}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : null}
              {hotbedFailed ? (
                <Text className="pt-1 text-2xs text-foreground-muted">
                  <T>Could not refresh Hotbed status.</T>
                </Text>
              ) : null}
            </View>
          ) : null}
          {reviewGroups.length > 0 ? (
            <View
              className={cn(
                (hasSelectSectionsBeforePr || count > 0 || unwatchedHotbedCount > 0) &&
                  "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`Reviews`}
                </Text>
              </View>
              {reviewGroups.map((group) => (
                <View key={group.pullRequest ? group.pullRequest.key : "unattached"}>
                  {group.pullRequest ? (
                    <Text className="pt-1 text-2xs font-t3-medium text-foreground-muted">
                      <T>
                        PR #<Var>{group.pullRequest.number}</Var>
                      </T>
                    </Text>
                  ) : hasReviewPrGroup || reviewPrCandidates.length > 0 ? (
                    <Text className="pt-1 text-2xs font-t3-medium text-foreground-muted">
                      <T>Not on a PR</T>
                    </Text>
                  ) : null}
                  {group.reviews.map((review) => (
                    <MobileCloudReviewExpandableCard
                      key={review.id}
                      environmentId={target.environmentId}
                      threadId={target.threadId}
                      review={review}
                      showBranchTag={group.pullRequest === null}
                      onMutated={refreshCloudReviews}
                    />
                  ))}
                </View>
              ))}
            </View>
          ) : null}
          {presentation !== null && hotbedFailed && hotbedCommandsCount === 0 ? (
            <View className="border-t border-border pt-2">
              <Text className="text-xs text-foreground-muted">
                <T>Could not load Hotbed commands.</T>
              </Text>
            </View>
          ) : null}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}

const IDLE_THREAD_SHELL_ATOM = Atom.make<null>(null).pipe(
  Atom.withLabel("mobile:background-work:watched-thread:empty"),
);

function WatchedThreadRow({
  environmentId,
  watchedThreadId,
  fallbackTitle,
  onOpen,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly watchedThreadId: ThreadId;
  readonly fallbackTitle: string;
  readonly onOpen: ((title: string) => void) | null;
}) {
  const m = useMessages();
  const shell = useAtomValue(
    environmentId !== null
      ? environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, watchedThreadId))
      : IDLE_THREAD_SHELL_ATOM,
  );
  const title = shell?.title?.trim() || fallbackTitle;
  const status = watchedThreadStatusSummary(shell, m);
  return (
    <Pressable
      disabled={onOpen === null}
      accessibilityRole={onOpen === null ? "text" : "link"}
      onPress={() => onOpen?.(title)}
      className="min-h-14 flex-row items-center gap-2 py-1.5 active:opacity-60"
    >
      <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm">
        {title}
      </Text>
      {status ? (
        <Text
          className={cn(
            "text-xs",
            status.needsUser ? "text-adaptive-sky-600-400" : "text-foreground-muted",
          )}
        >
          {status.label}
        </Text>
      ) : null}
    </Pressable>
  );
}

function BackgroundCommand({
  command,
  theme,
  elapsed,
}: {
  command: string;
  theme: "light" | "dark";
  elapsed: ReactNode;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const toggleLabel = expanded ? gt`Show less` : gt`Show more`;
  return (
    <View className="flex-row items-start gap-2 bg-row-hover px-3 py-2">
      <Pressable
        disabled={!clipped}
        accessibilityRole={clipped ? "button" : "text"}
        accessibilityLabel={clipped ? [toggleLabel, command.slice(0, 100)].join(", ") : command}
        accessibilityState={clipped ? { expanded } : {}}
        onPress={() => setExpanded(!expanded)}
        className="min-w-0 flex-1 flex-row gap-2 active:opacity-70"
      >
        <Text className="font-mono text-2xs leading-normal text-foreground-muted">$</Text>
        <View className="min-w-0 flex-1">
          <CommandCodeText
            command={command}
            theme={theme}
            numberOfLines={clipped && !expanded ? 4 : undefined}
            onTextLayout={
              clipped && !expanded
                ? undefined
                : (event) => setClipped(event.nativeEvent.lines.length > 4)
            }
          />
          {clipped ? (
            <Text className="pt-1 text-xs text-foreground-muted">{toggleLabel}</Text>
          ) : null}
        </View>
      </Pressable>
      {elapsed}
    </View>
  );
}

function WatchRow({
  link,
  showRepository,
  onOpen,
}: {
  link: ThreadPullRequestLink;
  showRepository: boolean;
  onOpen: (url: string) => Promise<boolean>;
}) {
  const m = useMessages();
  const gt = useGT();
  const pr = link.snapshot;
  const state = pr ? pullRequestStatus(pr, m) : null;
  const checks =
    pr?.state === "open" && pr.checksState ? pullRequestChecksStatus(pr.checksState) : null;
  const conflict = pr ? pullRequestConflict(pr, m) : null;
  const review =
    pr?.state === "open" && pr.reviewDecision
      ? pullRequestListReviewStatus(
          { reviewDecision: pr.reviewDecision, viewerReviewRequested: false },
          m,
        )
      : null;
  const reviewLabel =
    pr?.reviewDecision === "changes-requested" ? review?.accessibleLabel : review?.label;
  const title = pr?.title ?? `${link.repository} #${link.number}`;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => void onOpen(link.url)}
      accessibilityLabel={[
        title,
        link.repository,
        state?.label,
        conflict?.label,
        review?.accessibleLabel,
        checks
          ? pr?.checksState === "passing"
            ? gt`checks passing`
            : pr?.checksState === "failing"
              ? gt`checks failing`
              : gt`checks pending`
          : null,
      ]
        .filter(Boolean)
        .join(", ")}
      className="min-h-14 flex-row items-center gap-2.5 py-1.5 active:opacity-60"
    >
      {state ? <SymbolView name={state.icon} size={16} tintColorClassName={state.tint} /> : null}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-sm" numberOfLines={2}>
          {title}
        </Text>
        <View className="flex-row items-center gap-2">
          <PullRequestDiffStats
            additions={pr?.additions ?? 0}
            deletions={pr?.deletions ?? 0}
            compact
          />
          {showRepository && pr?.title ? (
            <Text className="shrink text-2xs text-foreground-muted" numberOfLines={1}>
              {link.repository}
            </Text>
          ) : null}
          {conflict || review ? (
            <Text
              numberOfLines={1}
              className={cn(
                "shrink text-2xs",
                conflict ? "text-danger-foreground" : "text-foreground-muted",
              )}
            >
              {conflict?.label ?? reviewLabel}
            </Text>
          ) : null}
        </View>
      </View>
      {checks ? <SymbolView name={checks.icon} size={15} tintColorClassName={checks.tint} /> : null}
    </Pressable>
  );
}
