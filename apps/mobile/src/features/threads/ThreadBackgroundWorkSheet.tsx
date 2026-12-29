import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  findHotbedPreviewTab,
  hotbedCommandExternalUrl,
  hotbedCommandProgressBar,
  hotbedCommandSubtitle,
  hotbedCommandTitle,
  hotbedSessionExternalUrl,
  sortHotbedThreadCommands,
} from "@t3tools/client-runtime/hotbed-commands";
import {
  formatHotbedReviewLocation,
  groupHotbedReviewsByPullRequest,
  hotbedFindingDecisionLabel,
  hotbedReviewCountsSummary,
  hotbedReviewExternalUrl,
  hotbedReviewTriageSummary,
  sortHotbedFindings,
  type HotbedReviewPullRequestCandidate,
} from "@t3tools/client-runtime/hotbed-reviews";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import {
  presentPendingBackgroundWork,
  watchedThreadStatusSummary,
} from "@t3tools/client-runtime/state/thread-execution";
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
import type {
  HotbedReview,
  HotbedReviewsResult,
  HotbedThreadCommand,
  HotbedThreadCommandsResult,
} from "@t3tools/contracts/hotbed";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  isPullRequestWatchTask,
  pullRequestWatchTaskId,
  watchedThreadDisplayTitle,
  watchedThreadIdFromTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { T, Var, useGT, useMessages, plural, part } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useChildThreadInputs } from "../../state/entities";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview";
import { useReconciledThreadPullRequests } from "../../state/pull-request-observations";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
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

const IDLE_HOTBED_REVIEWS_ATOM = Atom.make(AsyncResult.initial<HotbedReviewsResult, never>()).pipe(
  Atom.withLabel("mobile:background-work:hotbed-reviews:idle"),
);

function HotbedReviewRowMobile({
  review,
  showBranchTag,
  onOpenUrl,
}: {
  readonly review: HotbedReview;
  readonly showBranchTag: boolean;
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
    <View className="py-1.5">
      <View className="min-h-12 flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => {
            void Haptics.selectionAsync();
            setExpanded((prev) => !prev);
          }}
          className="min-w-0 flex-1 flex-row items-center gap-2.5 active:opacity-60"
        >
          <SymbolView
            name="checkmark.shield"
            size={16}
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
            <Text className="font-t3-medium text-sm" numberOfLines={2}>
              #{review.id} {review.title}
            </Text>
            <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
              {[countsSummary, triageSummary, showBranchTag ? review.branch : null]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
        {url ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={gt`Open review #${{ id: review.id }} in Hotbed`}
            onPress={() => onOpenUrl(url)}
            className="min-h-11 min-w-11 items-center justify-center active:opacity-60"
          >
            <SymbolView
              name="arrow.up.right"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        ) : null}
      </View>
      {expanded ? (
        <View className="mt-1 gap-1.5 rounded-lg bg-subtle/50 px-3 py-2">
          {review.summary ? (
            <Text className="text-xs text-foreground-muted">{review.summary}</Text>
          ) : null}
          {findings.map((finding) => {
            const loc = finding.locations[0];
            return (
              <View key={finding.id} className="gap-0.5 border-t border-border/60 pt-1.5">
                <View className="flex-row items-baseline justify-between gap-2">
                  <Text className="min-w-0 flex-1 font-t3-medium text-xs" numberOfLines={2}>
                    {finding.title}
                  </Text>
                  <Text className="shrink-0 text-3xs text-foreground-muted">
                    {hotbedFindingDecisionLabel(finding.decision, m)}
                  </Text>
                </View>
                {loc ? (
                  <Text className="font-mono text-3xs text-foreground-muted" numberOfLines={1}>
                    {formatHotbedReviewLocation(loc)}
                  </Text>
                ) : null}
              </View>
            );
          })}
          {url ? (
            <Pressable
              accessibilityRole="link"
              onPress={() => onOpenUrl(url)}
              className="mt-1 flex-row items-center gap-1 self-end py-1 active:opacity-60"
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

function HotbedCommandSubtitle({
  environmentId,
  command,
}: {
  readonly environmentId: EnvironmentId;
  readonly command: HotbedThreadCommand;
}) {
  const m = useMessages();
  const live = command.state === "running" || command.state === "queued";
  const tickMs = useVisibleSecondClock(live);
  const nowMs = live ? toServerClock(environmentId, tickMs) : null;
  const subtitle = hotbedCommandSubtitle(command, nowMs, m, { includeProgressValue: false });
  if (!subtitle) return null;
  return (
    <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
      {subtitle}
    </Text>
  );
}

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const navigation = useNavigation();
  const openLinkedRead = useOpenLinkedThreadRead();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const target = route.params;
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const detail = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef));
  const supportsHotbed = useAtomValue(
    serverEnvironment.configValueAtom(target.environmentId),
    (config) => config?.environment.capabilities.hotbedCommands === true,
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
  const hotbedCommands = hotbedData ? sortHotbedThreadCommands(hotbedData.commands) : [];
  const hotbedReviewsAtom = serverEnvironment.hotbedThreadReviews({
    environmentId: target.environmentId,
    input: { threadId: target.threadId },
  });
  const hotbedReviewsResult = useAtomValue(
    supportsHotbed ? hotbedReviewsAtom : IDLE_HOTBED_REVIEWS_ATOM,
  );
  const hotbedReviewsData = supportsHotbed
    ? Option.getOrNull(AsyncResult.value(hotbedReviewsResult))
    : null;
  const hotbedReviews = hotbedReviewsData?.reviews ?? [];
  const { tabs: serverBrowserTabs } = useThreadServerBrowserTabs({
    environmentId: target.environmentId,
    threadId: target.threadId,
    enabled:
      serverBrowserEnabled &&
      canOpenPreview &&
      (hotbedCommands.length > 0 || hotbedReviews.length > 0),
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
  const turnItems = detail?.projection.turnItems ?? [];
  const presentation = presentPendingBackgroundWork(pendingTasks, m);
  const requests = useChildThreadInputs(threadRef);
  const streams = useCommandOutputStreaming(target.environmentId);
  const { themeAppearance } = useAppearancePreferences();
  const openPr = useOpenPullRequest({ replace: true, context: thread ?? undefined });
  const links = useReconciledThreadPullRequests(target.environmentId, thread?.pullRequests ?? []);
  const reviewPrCandidates: HotbedReviewPullRequestCandidate[] = links
    .filter((link) => link.source !== "stack-dismissed")
    .map((link, index) => ({
      key: threadPullRequestKeyOf(link),
      number: link.number,
      host: link.host,
      repository: link.repository,
      url: link.url,
      title: link.snapshot?.title ?? null,
      headBranch: link.snapshot?.headBranch ?? null,
      isCurrentBranchPr: index === 0 && (thread?.branch ?? null) !== null,
    }));
  const reviewGroups = groupHotbedReviewsByPullRequest(
    hotbedReviews,
    reviewPrCandidates,
    thread?.branch ?? null,
  );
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
  const watchedThreads = items.flatMap((item) => {
    const watchedThreadId = watchedThreadIdFromTask(item);
    if (watchedThreadId === null) return [];
    const pending = byTask.get(item.taskId);
    return [
      {
        item,
        watchedThreadId,
        fallbackTitle: watchedThreadDisplayTitle(pending ?? item) ?? watchedThreadId,
      },
    ];
  });
  const rows = items
    .filter((item) => !isPullRequestWatchTask(item) && watchedThreadIdFromTask(item) === null)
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
  const stopHotbedCommand = async (command: HotbedThreadCommand) => {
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
          hotbedCommands.length === 0 &&
          hotbedReviews.length === 0 &&
          !hotbedLoading &&
          !hotbedFailed ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Nothing running in the background.</T>
            </Text>
          ) : null}
          {presentation === null && hotbedLoading && hotbedReviews.length === 0 ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Checking Hotbed…</T>
            </Text>
          ) : null}
          {presentation === null &&
          hotbedFailed &&
          hotbedCommands.length === 0 &&
          hotbedReviews.length === 0 ? (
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
              {watchedThreads.map(({ item, watchedThreadId, fallbackTitle }) => (
                <WatchedThreadRow
                  key={item.taskId}
                  environmentId={target.environmentId}
                  watchedThreadId={watchedThreadId}
                  fallbackTitle={fallbackTitle}
                  onOpen={() => {
                    void Haptics.selectionAsync();
                    navigation.dispatch(
                      StackActions.replace("Thread", {
                        environmentId: target.environmentId,
                        threadId: watchedThreadId,
                      }),
                    );
                  }}
                />
              ))}
            </View>
          ) : null}
          {count > 0 ? (
            <View
              className={cn(
                (rows.length > 0 || watchedThreads.length > 0) && "border-t border-border pt-1",
              )}
            >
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
          {hotbedCommands.length > 0 ? (
            <View
              className={cn(
                (rows.length > 0 || watchedThreads.length > 0 || count > 0) &&
                  "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`Hotbed`}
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
              {hotbedCommands.map((command) => {
                const title = hotbedCommandTitle(command);
                const url = hotbedCommandExternalUrl(command);
                const progressBar = hotbedCommandProgressBar(command.progress);
                return (
                  <View key={command.id} className="min-h-14 flex-row items-center gap-2 py-1.5">
                    <Pressable
                      accessibilityRole={url ? "link" : "text"}
                      disabled={!url}
                      onPress={() => {
                        if (url) void openHotbedUrl(url);
                      }}
                      className="min-w-0 flex-1 flex-row items-center gap-2.5 active:opacity-60"
                    >
                      <SymbolView
                        name="terminal"
                        size={16}
                        tintColorClassName={
                          command.state === "running"
                            ? "accent-success"
                            : command.state === "queued"
                              ? "accent-warning"
                              : "accent-foreground-muted"
                        }
                      />
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text className="font-t3-medium text-sm" numberOfLines={2}>
                          {title}
                        </Text>
                        <HotbedCommandSubtitle
                          environmentId={target.environmentId}
                          command={command}
                        />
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
                    {canStopHotbed ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Stop Hotbed command ${{ id: command.id }}`}
                        disabled={stoppingHotbedId !== null}
                        onPress={() => void stopHotbedCommand(command)}
                        className="min-h-11 min-w-11 items-center justify-center active:opacity-60"
                      >
                        <SymbolView name="stop.fill" size={14} tintColorClassName="accent-danger" />
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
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
                (rows.length > 0 ||
                  watchedThreads.length > 0 ||
                  count > 0 ||
                  hotbedCommands.length > 0) &&
                  "border-t border-border pt-1",
              )}
            >
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`Hotbed reviews`}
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
                    <HotbedReviewRowMobile
                      key={review.id}
                      review={review}
                      showBranchTag={group.pullRequest === null}
                      onOpenUrl={(url) => void openHotbedUrl(url)}
                    />
                  ))}
                </View>
              ))}
            </View>
          ) : null}
          {presentation !== null && hotbedFailed && hotbedCommands.length === 0 ? (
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

function WatchedThreadRow({
  environmentId,
  watchedThreadId,
  fallbackTitle,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly watchedThreadId: ThreadId;
  readonly fallbackTitle: string;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const shell = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, watchedThreadId)),
  );
  const title = shell?.title?.trim() || fallbackTitle;
  const status = watchedThreadStatusSummary(shell, m);
  return (
    <Pressable
      accessibilityRole="link"
      onPress={onOpen}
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
