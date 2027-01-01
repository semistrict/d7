import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import type {
  EnvironmentThreadShell,
  ThreadStructure,
  ThreadStructureTurnItem,
} from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  collectEmptyWatchedGroups,
  collectWatchedSelectEvents,
  collectWatchedThreads,
  formatMcpWatchArguments,
  formatTimerRemaining,
  formatTimerTarget,
  makeBackgroundWorkTurnItemsSelector,
  type PendingBackgroundWorkItem,
  presentPendingBackgroundWork,
  splitPendingBackgroundWork,
  watchedThreadStatusSummary,
  type WatchedTimerEntry,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  type SubagentThreadTarget,
  subagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  pullRequestAuthorPriority,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { CloudReviewsResult } from "@t3tools/contracts/cloudReviews";
import type {
  HotbedAnyThreadCommand,
  HotbedCompletedThreadCommand,
  HotbedThreadCommandsResult,
} from "@t3tools/contracts/hotbed";
import { NitroCloudReviewExpandableCard } from "./NitroCloudReviews.tsx";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  type McpEventWatch,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  isMcpEventWatchTask,
  isPullRequestWatchTask,
  isThreadGroupWatchTask,
  type PendingBackgroundWorkTask,
  pullRequestWatchTaskId,
  watchedThreadsFromTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import {
  m as mNow,
  type MessageResolver,
  useFormattingLocale,
  useMessages,
} from "../../i18n/messages.ts";
import { useElapsedClock, useSecondClock } from "../../lib/useSecondClock.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview.ts";
import { useReconciledThreadPullRequests } from "../../state/pullRequestObservations.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { TABULAR_FONT, useAppearanceTypography } from "../../ui/fonts.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  pullRequestListChecks,
  pullRequestStatus,
  toneColor,
} from "../pull-requests/pullRequestPresentation.ts";
import { DiffStats } from "../pull-requests/PullRequestUI.tsx";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation.ts";
import { useLinkedThreadReach } from "./ThreadAgentsScreen.tsx";
import { openThreadLink } from "./MessageMarkdown.tsx";

const REVIEW_LABELS = {
  "changes-requested": msg("Changes requested"),
  approved: msg({ context: "review status badge" })`Approved`,
  "review-required": msg({ context: "review status badge: review required" })`Review`,
} as const;

const NO_TASKS: ReadonlyArray<PendingBackgroundWorkTask> = [];
const EMPTY_MCP_EVENT_WATCHES: ReadonlyArray<McpEventWatch> = [];
const selectMcpEventWatches = (structure: ThreadStructure | null) =>
  structure?.thread.mcpEventWatches ?? EMPTY_MCP_EVENT_WATCHES;
const EMPTY_COMPLETED_HOTBED_COMMANDS: ReadonlyArray<HotbedCompletedThreadCommand> = [];
const IDLE_HOTBED_COMMANDS_ATOM = Atom.make(
  AsyncResult.initial<HotbedThreadCommandsResult, never>(),
).pipe(Atom.withLabel("mobile-nitro:background-work:hotbed:idle"));

const IDLE_CLOUD_REVIEWS_ATOM = Atom.make(AsyncResult.initial<CloudReviewsResult, never>()).pipe(
  Atom.withLabel("mobile-nitro:background-work:cloud-reviews:idle"),
);

function WatchedTimerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: WatchedTimerEntry;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const tickMs = useSecondClock(true);
  const nowMs = toServerClock(props.environmentId, tickMs);
  const remaining = formatTimerRemaining(props.entry.at, nowMs, m);
  return (
    <View layout={{ minHeight: 52, justifyContent: "center", gap: 2, paddingVertical: 6 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Icon name="clock" size={16} color={theme.muted} />
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {formatTimerTarget(props.entry.at, nowMs, locale)}
        </Text>
        {remaining ? (
          <Text font={TABULAR_FONT} fontSize={12} color={theme.muted}>
            {remaining}
          </Text>
        ) : null}
      </View>
      {props.entry.error ? (
        <Text fontSize={12} color={theme.danger} layout={{ marginLeft: 26 }}>
          {props.entry.error}
        </Text>
      ) : null}
    </View>
  );
}

function HotbedCommandSubtitle(props: {
  readonly environmentId: EnvironmentId;
  readonly command: HotbedAnyThreadCommand;
}) {
  const theme = useTheme();
  const m = useMessages();
  const live = props.command.state === "running" || props.command.state === "queued";
  const tickMs = useSecondClock(live);
  const nowMs = live ? toServerClock(props.environmentId, tickMs) : null;
  const subtitle = hotbedCommandSubtitle(props.command, nowMs, m, { includeProgressValue: false });
  if (!subtitle) return null;
  return (
    <Text
      fontSize={12}
      color={props.command.state === "failed" ? theme.danger : theme.muted}
      numberOfLines={1}
    >
      {subtitle}
    </Text>
  );
}

function HotbedCommandRow(props: {
  readonly environmentId: EnvironmentId;
  readonly command: HotbedAnyThreadCommand;
  readonly canStop: boolean;
  readonly stoppingId: string | null;
  readonly onOpen: (url: string) => void;
  readonly onStop: (command: HotbedAnyThreadCommand) => void;
}) {
  const theme = useTheme();
  const { command } = props;
  const active = isHotbedCommandActive(command);
  const title = hotbedCommandTitle(command);
  const url = hotbedCommandExternalUrl(command);
  const progressBar = active ? hotbedCommandProgressBar(command.progress) : null;
  const iconName = active
    ? "terminal"
    : command.state === "succeeded"
      ? "checkmark.circle"
      : command.state === "failed"
        ? "xmark.circle"
        : "slash.circle";
  const iconColor =
    command.state === "running" || command.state === "succeeded"
      ? theme.done
      : command.state === "queued"
        ? theme.warning
        : command.state === "failed"
          ? theme.danger
          : theme.muted;
  return (
    <View
      layout={{
        minHeight: 52,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 6,
      }}
    >
      <Pressable
        disabled={url === null}
        onPress={() => {
          if (url) props.onOpen(url);
        }}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}
      >
        <Icon name={iconName} size={16} color={iconColor} />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {title}
          </Text>
          <HotbedCommandSubtitle environmentId={props.environmentId} command={command} />
          {progressBar ? (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                marginTop: 2,
              }}
            >
              <View
                layout={{
                  flex: 1,
                  height: 4,
                  overflow: "hidden",
                  flexDirection: "row",
                }}
                style={{ background: theme.subtle, cornerRadius: 2 }}
              >
                {progressBar.percent > 0 ? (
                  <View
                    layout={{ flex: progressBar.percent }}
                    style={{
                      background:
                        command.state === "running"
                          ? theme.done
                          : command.state === "queued"
                            ? theme.warning
                            : theme.muted,
                      cornerRadius: 2,
                    }}
                  />
                ) : null}
                {progressBar.percent < 100 ? (
                  <View layout={{ flex: 100 - progressBar.percent }} />
                ) : null}
              </View>
              <Text fontSize={11} color={theme.muted}>
                {progressBar.label}
              </Text>
            </View>
          ) : null}
        </View>
      </Pressable>
      {props.canStop && active ? (
        <Pressable
          disabled={props.stoppingId !== null}
          onPress={() => props.onStop(command)}
          layout={{
            minHeight: 40,
            minWidth: 40,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="stop.fill" size={14} color={theme.danger} />
        </Pressable>
      ) : null}
    </View>
  );
}
const COLLAPSED_WATCHES = 3;
const COMMAND_LINES = 4;
const COMMAND_CHARS = 160;
const OUTPUT_LINES = 12;
const OUTPUT_CHARS = 2000;

function usePendingBackgroundWork(threadRef: ScopedThreadRef, resolve: MessageResolver) {
  const tasks = useAtomValue(
    environmentThreadShells.threadShellAtom(threadRef),
    (shell) => shell?.pendingBackgroundTasks,
  );
  return { tasks: tasks ?? [], presentation: presentPendingBackgroundWork(tasks ?? [], resolve) };
}

/** The sheet's three sections: agents (those asking for input first), other work, watched pull requests. */
function backgroundWorkSections(input: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<PendingBackgroundWorkItem>;
  readonly tasks: ReadonlyArray<PendingBackgroundWorkTask>;
  readonly turnItems: ReadonlyArray<ThreadStructureTurnItem>;
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
  readonly requests: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const byTask = new Map(input.tasks.map((task) => [task.taskId, task]));
  const byWatch = new Map(input.links.map((link) => [pullRequestWatchTaskId(link), link]));
  const watches = input.items
    .filter(isPullRequestWatchTask)
    .map((item) => {
      const link = byWatch.get(item.taskId);
      return {
        item,
        link,
        priority: link?.snapshot ? pullRequestAuthorPriority(link.snapshot) : Infinity,
      };
    })
    .sort((left, right) => left.priority - right.priority);
  const watchedThreads = collectWatchedThreads(
    input.tasks.filter((task) => !isPullRequestWatchTask(task)),
    input.environmentId,
  );
  const rows = input.items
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
      const turnItem = input.turnItems.findLast((candidate) =>
        pending?.itemId === undefined
          ? candidate.id === itemKey ||
            candidate.nativeItemRef?.nativeId === itemKey ||
            (candidate.type === "subagent" && candidate.subagentId === item.taskId)
          : candidate.id === pending.itemId,
      );
      const agent = turnItem?.type === "subagent" ? turnItem : undefined;
      const childThreadId = item.childThreadId ?? agent?.childThreadId ?? null;
      const remoteChild = agent?.remoteChild;
      const request = input.requests.find(
        (child) =>
          child.environmentId === (remoteChild?.environmentId ?? input.environmentId) &&
          child.id === (remoteChild?.threadId ?? childThreadId),
      );
      return { item, pending, turnItem, agent, childThreadId, remoteChild, request };
    });
  return {
    agents: rows
      .filter((row) => row.item.kind === "subagent")
      .sort((left, right) => Number(!!right.request) - Number(!!left.request)),
    work: rows.filter((row) => row.item.kind !== "subagent"),
    watchedThreads,
    watches,
    showRepository: new Set(watches.map(({ link }) => link?.repository)).size > 1,
  };
}

type Sections = ReturnType<typeof backgroundWorkSections>;

/**
 * The last `lines` lines as plain text, bounded so one endless line cannot fill the sheet. Only
 * those lines are stripped of escapes, so a chunk does not cost the whole buffer.
 */
function commandOutputTail(text: string, lines: number) {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end -= 1;
  let cut = end;
  for (let line = 0; line < lines && cut >= 0; line += 1) {
    cut = cut === 0 ? -1 : text.lastIndexOf("\n", cut - 1);
  }
  const plain = terminalOutputPlainText(text.slice(cut + 1, end)).replaceAll("\t", "    ");
  return { text: plain.slice(-OUTPUT_CHARS), clipped: cut >= 0 || plain.length > OUTPUT_CHARS };
}

/** Ticks alone, so a running row's clock re-renders nothing around it. */
function LiveElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAtMs: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = useElapsedClock(props.environmentId, props.startedAtMs);
  return (
    <Text font={TABULAR_FONT} fontSize={12} color={theme.muted}>
      {formatLiveDuration(Math.max(0, nowMs - props.startedAtMs), m, locale)}
    </Text>
  );
}

function Elapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly timing: Pick<ThreadStructureTurnItem, "status" | "startedAt" | "completedAt">;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { status, startedAt, completedAt } = props.timing;
  if (startedAt === null) return null;
  const startedAtMs = DateTime.toEpochMillis(startedAt);
  if (isOrchestrationV2WorkActive(status))
    return <LiveElapsed environmentId={props.environmentId} startedAtMs={startedAtMs} />;
  const durationMs = completedAt === null ? 0 : DateTime.toEpochMillis(completedAt) - startedAtMs;
  return durationMs <= 0 ? null : (
    <Text fontSize={12} color={theme.muted}>
      {formatDuration(durationMs, m)}
    </Text>
  );
}

function SectionTitle(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      fontWeight="bold"
      color={theme.foreground}
      numberOfLines={1}
      layout={{ flexShrink: 1 }}
    >
      {props.text}
    </Text>
  );
}

function AgentRow(props: {
  readonly row: Sections["agents"][number];
  readonly environmentId: EnvironmentId;
  readonly target: SubagentThreadTarget | null;
  readonly onOpen: (target: SubagentThreadTarget, title: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { row, target } = props;
  const { agent, request, item } = row;
  const info = agent ? resolveSubagentRowPresentation(agent, target !== null, m) : null;
  const title = (agent?.title ? info?.title : undefined) ?? item.label;
  const progress = subagentCardDetail(info?.detail || agent?.prompt.slice(0, 500));
  const status =
    request && target
      ? request.hasPendingApprovals
        ? m(msg("Open approval"))
        : m(msg("Open question"))
      : info?.statusLabel;
  const body = (
    <View
      layout={{ minHeight: 56, justifyContent: "center", gap: 2, paddingTop: 6, paddingBottom: 6 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {title}
        </Text>
        {status ? (
          <Text fontSize={12} color={request ? theme.working : theme.muted}>
            {status}
          </Text>
        ) : null}
        {agent ? <Elapsed environmentId={props.environmentId} timing={agent} /> : null}
      </View>
      {progress && progress !== title ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {progress}
        </Text>
      ) : null}
    </View>
  );
  return target === null ? (
    body
  ) : (
    <Pressable onPress={() => props.onOpen(target, item.label)}>{body}</Pressable>
  );
}

/**
 * A running command's output, live. It alone subscribes, so each chunk re-renders this one text
 * and nothing else in the sheet; unmounting ends the subscription.
 */
function CommandOutput(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { monoFont } = useAppearanceTypography();
  const result = useAtomValue(
    orchestrationEnvironment.v2.commandOutput({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId },
    }),
  );
  const view = AsyncResult.getOrElse(result, () => null);
  const tail = commandOutputTail(view?.output.text ?? "", OUTPUT_LINES);
  const text =
    tail.text !== ""
      ? view?.output.truncated || tail.clipped
        ? `…\n${tail.text}`
        : tail.text
      : AsyncResult.isFailure(result)
        ? m(msg("Couldn't load output."))
        : view === null
          ? m(msg("Loading output…"))
          : view.running
            ? null
            : m(msg("No output."));
  return text === null ? null : (
    <View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      <Text
        fontSize={11}
        lineHeight={16}
        color={theme.muted}
        numberOfLines={0}
        layout={{ marginLeft: 12, marginRight: 12, marginTop: 8, marginBottom: 8 }}
        {...(monoFont === undefined ? {} : { font: monoFont })}
      >
        {text}
      </Text>
    </View>
  );
}

function WorkRow(props: {
  readonly row: Sections["work"][number];
  readonly environmentId: EnvironmentId;
  readonly streams: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { monoFont } = useAppearanceTypography();
  const [expanded, setExpanded] = useState(false);
  const { item, pending, turnItem } = props.row;
  const execution = turnItem?.type === "command_execution" ? turnItem : null;
  const command = commandDisplayText(pending?.command ?? execution?.input ?? "");
  const title = command && (!pending?.description || command === item.label) ? null : item.label;
  const showHeader = title !== null || item.needsUserAction;
  const elapsed = execution ? (
    <Elapsed environmentId={props.environmentId} timing={execution} />
  ) : null;
  const clipped =
    command.length > COMMAND_CHARS || command.split("\n", COMMAND_LINES + 1).length > COMMAND_LINES;
  const mono = monoFont === undefined ? {} : { font: monoFont };
  return (
    <View layout={{ gap: 6 }}>
      {showHeader ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {item.needsUserAction ? (
            <Icon name="user.exclamation" size={15} color={theme.foreground} />
          ) : null}
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={2}
            layout={{ flex: 1 }}
          >
            {item.needsUserAction
              ? m(
                  msg`Waiting on you · ${{ kind: title ?? m(msg({ context: "noun, a running shell command" })`Command`) }}`,
                )
              : (title ?? "")}
          </Text>
          {elapsed}
        </View>
      ) : null}
      {command || execution ? (
        <View
          layout={{ overflow: "hidden", borderWidth: 1 }}
          style={{ background: theme.subtle, borderColor: theme.border, cornerRadius: 12 }}
        >
          {command ? (
            <Pressable
              disabled={!clipped}
              onPress={() => setExpanded(!expanded)}
              layout={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 8,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 8,
                paddingBottom: 8,
              }}
            >
              <Text fontSize={12} lineHeight={17} color={theme.muted} {...mono}>
                $
              </Text>
              <View layout={{ flex: 1, gap: 4 }}>
                <Text
                  fontSize={12}
                  lineHeight={17}
                  color={theme.foreground}
                  numberOfLines={clipped && !expanded ? COMMAND_LINES : 0}
                  {...mono}
                >
                  {command}
                </Text>
                {clipped ? (
                  <Text fontSize={12} color={theme.muted}>
                    {expanded ? m(msg("Show less")) : m(msg("Show more"))}
                  </Text>
                ) : null}
              </View>
              {showHeader ? null : elapsed}
            </Pressable>
          ) : null}
          {props.streams && execution?.status === "running" ? (
            <CommandOutput
              environmentId={props.environmentId}
              threadId={pending?.sourceThreadId ?? execution.threadId}
              itemId={execution.id}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const WatchRow = memo(function WatchRow(props: {
  readonly link: ThreadPullRequestLink;
  readonly showRepository: boolean;
  readonly onOpen: (link: ThreadPullRequestLink) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { link } = props;
  const pr = link.snapshot;
  const status = pr === null ? null : pullRequestStatus(pr);
  const open = pr?.state === "open";
  const checks = open ? pullRequestListChecks(pr.checksState ?? undefined) : null;
  const conflict =
    open && !pr.isDraft && pr.mergeability === "conflicting"
      ? m(msg`Conflicts with ${{ branch: pr.baseBranch }}`)
      : null;
  const review = open && pr.reviewDecision ? m(REVIEW_LABELS[pr.reviewDecision]) : null;
  const note = conflict ?? review;
  return (
    <Pressable
      onPress={() => props.onOpen(link)}
      layout={{
        minHeight: 56,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      {status === null ? null : (
        <Icon name={status.icon} size={16} color={toneColor(theme, status.tone)} />
      )}
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {pr?.title ?? `${link.repository} #${link.number}`}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <DiffStats additions={pr?.additions ?? 0} deletions={pr?.deletions ?? 0} />
          {props.showRepository && pr !== null ? (
            <Text fontSize={11} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
              {link.repository}
            </Text>
          ) : null}
          {note === null ? null : (
            <Text
              fontSize={11}
              color={conflict === null ? theme.muted : theme.danger}
              numberOfLines={1}
              layout={{ flexShrink: 1 }}
            >
              {note}
            </Text>
          )}
        </View>
      </View>
      {checks === null ? null : (
        <Icon name={checks.icon} size={15} color={toneColor(theme, checks.tone)} />
      )}
    </Pressable>
  );
});

const IDLE_THREAD_SHELL_ATOM = Atom.make<null>(null).pipe(
  Atom.withLabel("mobile-nitro:background-work:watched-thread:empty"),
);

function WatchedThreadRow(props: {
  readonly environmentId: EnvironmentId | null;
  readonly watchedThreadId: ThreadId;
  readonly fallbackTitle: string;
  readonly onOpen: ((threadId: ThreadId, title: string) => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const shell = useAtomValue(
    props.environmentId !== null
      ? environmentThreadShells.threadShellAtom({
          environmentId: props.environmentId,
          threadId: props.watchedThreadId,
        })
      : IDLE_THREAD_SHELL_ATOM,
  );
  const title = shell?.title?.trim() || props.fallbackTitle;
  const status = watchedThreadStatusSummary(shell, m);
  const content = (
    <View
      layout={{
        minHeight: 56,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flex: 1 }}
      >
        {title}
      </Text>
      {status ? (
        <Text fontSize={12} color={status.needsUser ? theme.working : theme.muted}>
          {status.label}
        </Text>
      ) : null}
    </View>
  );
  if (props.onOpen === null) return content;
  return (
    <Pressable onPress={() => props.onOpen?.(props.watchedThreadId, title)}>{content}</Pressable>
  );
}

function WatchedPullRequests(props: {
  readonly watches: Sections["watches"];
  readonly showRepository: boolean;
  readonly divided: boolean;
  readonly onOpen: (link: ThreadPullRequestLink) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(true);
  const count = props.watches.length;
  const hidden = count - COLLAPSED_WATCHES;
  return (
    <View>
      {props.divided ? (
        <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
      ) : null}
      <View
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <SectionTitle
          text={m(
            msg`${plural({ count }, { one: part`Watching ${{ count }} pull request`, other: part`Watching ${{ count }} pull requests` })}`,
          )}
        />
        {hidden > 0 ? (
          <Pressable
            onPress={() => setExpanded(!expanded)}
            layout={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text fontSize={12} color={theme.muted}>
              {expanded ? m(msg("Show less")) : m(msg`Show ${{ count: hidden }} more`)}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {(expanded ? props.watches : props.watches.slice(0, COLLAPSED_WATCHES)).map(
        ({ link, item }) =>
          link === undefined ? (
            <Text
              key={item.taskId}
              fontSize={14}
              color={theme.foreground}
              layout={{ paddingTop: 8, paddingBottom: 8 }}
            >
              {item.label}
            </Text>
          ) : (
            <WatchRow
              key={item.taskId}
              link={link}
              showRepository={props.showRepository}
              onOpen={props.onOpen}
            />
          ),
      )}
    </View>
  );
}

/** apps/mobile's ThreadBackgroundWorkSheet: what the thread still runs after its turn ended. */
export function ThreadBackgroundWorkScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadBackgroundWork"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const { environmentId } = threadRef;
  const shellAtom = environmentThreadShells.threadShellAtom(threadRef);
  const tasks = useAtomValue(shellAtom, (shell) => shell?.pendingBackgroundTasks) ?? NO_TASKS;
  const projectId = useAtomValue(shellAtom, (shell) => shell?.projectId);
  const links = useReconciledThreadPullRequests(
    environmentId,
    useAtomValue(shellAtom, (shell) => shell?.pullRequests),
  );
  const selectTurnItems = useMemo(() => makeBackgroundWorkTurnItemsSelector(tasks), [tasks]);
  const turnItems = useAtomValue(
    environmentThreadDetails.structureValueAtom(threadRef, selectTurnItems),
  );
  const mcpEventWatches = useAtomValue(
    environmentThreadDetails.structureValueAtom(threadRef, selectMcpEventWatches),
  );
  const selectEvents = useMemo(
    () => collectWatchedSelectEvents(tasks, mcpEventWatches),
    [tasks, mcpEventWatches],
  );
  const emptyGroups = useMemo(() => collectEmptyWatchedGroups(tasks), [tasks]);
  const { monoFont } = useAppearanceTypography();
  const requests = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const streams = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      configs.get(environmentId)?.environment.capabilities.commandOutputStreaming === true,
  );
  const supportsHotbed = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.hotbedCommands === true,
  );
  const supportsCloudReviews = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.cloudReviews === true,
  );
  const serverBrowserEnabled = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.serverBrowser === true,
  );
  const canOpenPreview = useAtomValue(previewEnvironment.open.permissionAtom(environmentId));
  const hotbedAtom = serverEnvironment.hotbedThreadCommands({
    environmentId,
    input: { threadId: threadRef.threadId },
  });
  const hotbedResult = useAtomValue(supportsHotbed ? hotbedAtom : IDLE_HOTBED_COMMANDS_ATOM);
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
        (localMs) => toServerClock(environmentId, localMs),
        listener,
      ),
    hotbedClock.snapshot,
  );
  const { current: currentHotbedCommands, completed: completedHotbedCommands } =
    partitionHotbedThreadCommands(hotbedData, toServerClock(environmentId, hotbedNowMs));
  const hotbedById = useMemo(() => {
    const map = new Map<string, HotbedAnyThreadCommand>();
    for (const command of hotbedData?.commands ?? []) map.set(command.id, command);
    for (const command of hotbedData?.completedCommands ?? []) {
      if (!map.has(command.id)) map.set(command.id, command);
    }
    return map;
  }, [hotbedData]);
  const watchedHotbedIds = useMemo(
    () => new Set(selectEvents.hotbed.map((entry) => entry.commandId)),
    [selectEvents.hotbed],
  );
  const unwatchedCurrentHotbed = useMemo(
    () => currentHotbedCommands.filter((command) => !watchedHotbedIds.has(command.id)),
    [currentHotbedCommands, watchedHotbedIds],
  );
  const unwatchedCompletedHotbed = useMemo(
    () => completedHotbedCommands.filter((command) => !watchedHotbedIds.has(command.id)),
    [completedHotbedCommands, watchedHotbedIds],
  );
  const hotbedCommandsCount = currentHotbedCommands.length + completedHotbedCommands.length;
  const unwatchedHotbedCount = unwatchedCurrentHotbed.length + unwatchedCompletedHotbed.length;
  const failedCompletedHotbedCount = unwatchedCompletedHotbed.filter(
    (cmd) => cmd.state === "failed",
  ).length;
  const completedHotbedHiddenCount = Math.max(
    0,
    unwatchedCompletedHotbed.length - hotbedCompletedVisibleCount,
  );
  const cloudReviewsAtom = serverEnvironment.cloudThreadReviews({
    environmentId,
    input: { threadId: threadRef.threadId },
  });
  const activeCloudReviewsAtom = supportsCloudReviews ? cloudReviewsAtom : IDLE_CLOUD_REVIEWS_ATOM;
  const cloudReviewsResult = useAtomValue(activeCloudReviewsAtom);
  const cloudReviewsData = supportsCloudReviews
    ? Option.getOrNull(AsyncResult.value(cloudReviewsResult))
    : null;
  const cloudReviews = cloudReviewsData?.reviews ?? [];
  const reviewPrCandidates = useMemo(
    () => buildCloudReviewPullRequestCandidates(links, threadPullRequestKeyOf),
    [links],
  );
  const reviewGroups = useMemo(
    () => groupCloudReviewsByPullRequest(cloudReviews, reviewPrCandidates),
    [cloudReviews, reviewPrCandidates],
  );
  const hasReviewPrGroup = reviewGroups.some((group) => group.pullRequest !== null);
  const { tabs: serverBrowserTabs } = useThreadServerBrowserTabs({
    environmentId,
    threadId: threadRef.threadId,
    enabled: serverBrowserEnabled && canOpenPreview && hotbedCommandsCount > 0,
  });
  const hotbedSessionUrl = hotbedSessionExternalUrl(hotbedData?.cockpitUrl);
  const canStopHotbed = useAtomValue(
    serverEnvironment.stopHotbedCommand.permissionAtom(environmentId),
  );
  const [stoppingHotbedId, setStoppingHotbedId] = useState<string | null>(null);
  const openHotbedUrl = useCallback(
    async (url: string) => {
      if (!serverBrowserEnabled || !canOpenPreview) {
        openUrl(url);
        return;
      }
      const existingTab = findHotbedPreviewTab(serverBrowserTabs, url);
      if (existingTab !== null) {
        navigation.replace("ThreadBrowserPreview", {
          environmentId,
          threadId: threadRef.threadId,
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
            threadId: threadRef.threadId,
            url,
            runtime: "server",
            presentation: "embedded",
            colorScheme: theme.appearance,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        navigation.replace("ThreadBrowserPreview", {
          environmentId,
          threadId: threadRef.threadId,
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
      threadRef.threadId,
    ],
  );
  const stopHotbedCommand = useCallback(
    async (command: HotbedAnyThreadCommand) => {
      if (stoppingHotbedId !== null) return;
      setStoppingHotbedId(command.id);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.stopHotbedCommand,
        {
          environmentId,
          input: {
            commandId: command.id,
            ...(hotbedData?.sessionId ? { sessionId: hotbedData.sessionId } : {}),
          },
        },
        { reportFailure: false },
      );
      setStoppingHotbedId(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        void showAlert(
          mNow(msg("Could not stop Hotbed command")),
          errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
            mNow(msg("Could not stop Hotbed command")),
        );
        return;
      }
      appAtomRegistry.refresh(hotbedAtom);
    },
    [environmentId, hotbedAtom, hotbedData?.sessionId, stoppingHotbedId],
  );
  const { empty, agents, work, watchedThreads, watches, showRepository } = useMemo(() => {
    const items = presentPendingBackgroundWork(tasks, m)?.items;
    return {
      empty:
        items === undefined &&
        hotbedCommandsCount === 0 &&
        cloudReviews.length === 0 &&
        !hotbedLoading &&
        !hotbedFailed,
      ...backgroundWorkSections({
        environmentId,
        items: items ?? [],
        tasks,
        turnItems,
        links,
        requests,
      }),
    };
  }, [
    environmentId,
    hotbedCommandsCount,
    cloudReviews.length,
    hotbedFailed,
    hotbedLoading,
    tasks,
    m,
    turnItems,
    links,
    requests,
  ]);
  const reach = useLinkedThreadReach(environmentId, agents);

  const openThread = (target: SubagentThreadTarget, title: string) => {
    if (target.linked !== undefined) {
      navigation.replace("LinkedThread", {
        viaEnvironmentId: target.linked.viaEnvironmentId,
        environmentId: target.environmentId,
        threadId: target.threadId,
        label: target.linked.label,
        title,
      });
      return;
    }
    navigation.replace("Thread", {
      environmentId: target.environmentId,
      threadId: target.threadId,
      title,
      subtitle: "",
    });
  };
  const openPullRequest = useCallback(
    (link: ThreadPullRequestLink) => {
      if (projectId === undefined) return;
      navigation.replace("PullRequest", {
        environmentId,
        projectId,
        fromLinkedList: true,
        host: link.host,
        repository: link.repository,
        number: link.number,
        title: link.snapshot?.title ?? `#${link.number}`,
      });
    },
    [environmentId, navigation, projectId],
  );

  const selectSectionCount =
    emptyGroups.length +
    selectEvents.hotbed.length +
    selectEvents.timers.length +
    selectEvents.mcpEvents.length;
  const beforePrCount = agents.length + work.length + watchedThreads.length + selectSectionCount;
  const beforeHotbedCount = beforePrCount + watches.length;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Background work")) }} />
      <ScrollPage paddingHorizontal={20} paddingTop={8} paddingBottom={24}>
        {empty ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("Nothing running in the background."))}
          </Text>
        ) : null}
        {beforeHotbedCount === 0 && hotbedLoading && cloudReviews.length === 0 ? (
          <Text
            key="hotbed-loading"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("Checking Hotbed…"))}
          </Text>
        ) : null}
        {beforeHotbedCount === 0 &&
        hotbedFailed &&
        hotbedCommandsCount === 0 &&
        cloudReviews.length === 0 ? (
          <Text
            key="hotbed-error"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("Could not load Hotbed commands."))}
          </Text>
        ) : null}
        {agents.length > 0 ? (
          <View key="agents" layout={{ paddingBottom: 8 }}>
            <View layout={{ minHeight: 32, justifyContent: "center" }}>
              <SectionTitle text={m(msg("Subagents"))} />
            </View>
            {agents.map((row) => (
              <AgentRow
                key={row.item.taskId}
                row={row}
                environmentId={environmentId}
                target={subagentThreadTarget(
                  row,
                  environmentId,
                  reach.ownConnection,
                  reach.isLinked,
                )}
                onOpen={openThread}
              />
            ))}
          </View>
        ) : null}
        {work.length > 0 ? (
          <View
            key="work"
            layout={{ gap: 12, paddingTop: agents.length > 0 ? 0 : 12, paddingBottom: 12 }}
          >
            {agents.length > 0 ? (
              <View layout={{ height: 1 }} style={{ background: theme.border }} />
            ) : null}
            {work.map((row) => (
              <WorkRow
                key={row.item.taskId}
                row={row}
                environmentId={environmentId}
                streams={streams}
              />
            ))}
          </View>
        ) : null}
        {watchedThreads.length > 0 ? (
          <View key="watched-threads">
            {agents.length + work.length > 0 ? (
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
            ) : null}
            <View layout={{ minHeight: 44, justifyContent: "center" }}>
              <SectionTitle
                text={m(
                  msg`${plural({ count: watchedThreads.length }, { one: part`Watching ${{ count: watchedThreads.length }} thread`, other: part`Watching ${{ count: watchedThreads.length }} threads` })}`,
                )}
              />
            </View>
            {watchedThreads.map((entry) => (
              <WatchedThreadRow
                key={entry.key}
                environmentId={entry.environmentId}
                watchedThreadId={entry.threadId}
                fallbackTitle={entry.fallbackTitle}
                onOpen={
                  entry.environmentId === null
                    ? null
                    : (threadId, title) => {
                        if (entry.environmentId === environmentId) {
                          navigation.replace("Thread", {
                            environmentId,
                            threadId,
                            title,
                            subtitle: "",
                          });
                          return;
                        }
                        openThreadLink(navigation, threadRef, {
                          environmentId: entry.environmentId,
                          threadId,
                        });
                      }
                }
              />
            ))}
          </View>
        ) : null}
        {emptyGroups.length > 0 ? (
          <View key="watched-groups">
            {agents.length + work.length + watchedThreads.length > 0 ? (
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
            ) : null}
            <View layout={{ minHeight: 44, justifyContent: "center" }}>
              <SectionTitle
                text={m(
                  msg`${plural({ count: emptyGroups.length }, { one: part`Watching ${{ count: emptyGroups.length }} thread group`, other: part`Watching ${{ count: emptyGroups.length }} thread groups` })}`,
                )}
              />
            </View>
            {emptyGroups.map((entry) => (
              <View
                key={entry.taskId}
                layout={{
                  minHeight: 52,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingVertical: 6,
                }}
              >
                <Icon name="person.2" size={16} color={theme.muted} />
                <Text
                  fontSize={14}
                  fontWeight="medium"
                  color={theme.foreground}
                  numberOfLines={1}
                  layout={{ flex: 1 }}
                >
                  {entry.name ?? entry.groupId}
                </Text>
                <Text fontSize={12} color={theme.muted}>
                  {m(msg("Waiting for threads"))}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {selectEvents.hotbed.length > 0 ? (
          <View key="watched-hotbed">
            {agents.length + work.length + watchedThreads.length + emptyGroups.length > 0 ? (
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
            ) : null}
            <View
              layout={{
                minHeight: 44,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <SectionTitle
                text={m(
                  msg`${plural({ count: selectEvents.hotbed.length }, { one: part`Watching ${{ count: selectEvents.hotbed.length }} Hotbed command`, other: part`Watching ${{ count: selectEvents.hotbed.length }} Hotbed commands` })}`,
                )}
              />
              {hotbedData?.sessionId && hotbedSessionUrl ? (
                <Pressable
                  onPress={() => void openHotbedUrl(hotbedSessionUrl)}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingVertical: 6,
                  }}
                >
                  <Text fontSize={12} color={theme.muted}>
                    {hotbedData.sessionId}
                  </Text>
                  <Icon name="arrow.up.right" size={11} color={theme.muted} />
                </Pressable>
              ) : null}
            </View>
            {selectEvents.hotbed.map((entry) => {
              const command = hotbedById.get(entry.commandId);
              if (command !== undefined) {
                return (
                  <View key={entry.taskId}>
                    <HotbedCommandRow
                      environmentId={environmentId}
                      command={command}
                      canStop={canStopHotbed}
                      stoppingId={stoppingHotbedId}
                      onOpen={(url) => void openHotbedUrl(url)}
                      onStop={(cmd) => void stopHotbedCommand(cmd)}
                    />
                    {entry.error ? (
                      <Text
                        fontSize={12}
                        color={theme.danger}
                        layout={{ marginLeft: 26, paddingBottom: 6 }}
                      >
                        {entry.error}
                      </Text>
                    ) : null}
                  </View>
                );
              }
              return (
                <View
                  key={entry.taskId}
                  layout={{ minHeight: 52, justifyContent: "center", gap: 2, paddingVertical: 6 }}
                >
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <Icon name="terminal" size={16} color={theme.muted} />
                    <Text
                      fontSize={14}
                      color={theme.foreground}
                      numberOfLines={1}
                      layout={{ flex: 1 }}
                      {...(monoFont === undefined ? {} : { font: monoFont })}
                    >
                      {entry.commandId}
                    </Text>
                    <Text fontSize={12} color={theme.muted}>
                      {hotbedLoading
                        ? m(msg("Loading…"))
                        : hotbedFailed
                          ? m(msg("Status unavailable"))
                          : m(msg({ context: "status of background work" })`Waiting`)}
                    </Text>
                  </View>
                  {entry.error ? (
                    <Text fontSize={12} color={theme.danger} layout={{ marginLeft: 26 }}>
                      {entry.error}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
        {selectEvents.timers.length > 0 ? (
          <View key="watched-timers">
            {agents.length +
              work.length +
              watchedThreads.length +
              emptyGroups.length +
              selectEvents.hotbed.length >
            0 ? (
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
            ) : null}
            <View layout={{ minHeight: 44, justifyContent: "center" }}>
              <SectionTitle
                text={m(
                  msg`${plural({ count: selectEvents.timers.length }, { one: part`Watching ${{ count: selectEvents.timers.length }} timer`, other: part`Watching ${{ count: selectEvents.timers.length }} timers` })}`,
                )}
              />
            </View>
            {selectEvents.timers.map((entry) => (
              <WatchedTimerRow key={entry.taskId} environmentId={environmentId} entry={entry} />
            ))}
          </View>
        ) : null}
        {selectEvents.mcpEvents.length > 0 ? (
          <View key="watched-mcp-events">
            {agents.length +
              work.length +
              watchedThreads.length +
              emptyGroups.length +
              selectEvents.hotbed.length +
              selectEvents.timers.length >
            0 ? (
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
            ) : null}
            <View layout={{ minHeight: 44, justifyContent: "center" }}>
              <SectionTitle
                text={m(
                  msg`${plural({ count: selectEvents.mcpEvents.length }, { one: part`Watching ${{ count: selectEvents.mcpEvents.length }} MCP event`, other: part`Watching ${{ count: selectEvents.mcpEvents.length }} MCP events` })}`,
                )}
              />
            </View>
            {selectEvents.mcpEvents.map((entry) => {
              const title = entry.event ? `${entry.server} · ${entry.event}` : entry.server;
              const args = formatMcpWatchArguments(entry.arguments);
              const mode = [
                entry.background
                  ? m(msg({ context: "watch mode" })`Background`)
                  : m(msg({ context: "status of background work" })`Waiting`),
                entry.once === undefined
                  ? null
                  : entry.once
                    ? m(msg({ context: "watch mode" })`One-shot`)
                    : m(msg({ context: "watch mode" })`Repeating`),
                entry.owner === "identity" ? m(msg({ context: "watch owner" })`Inherited`) : null,
              ]
                .filter((part): part is string => part !== null)
                .join(" · ");
              return (
                <View
                  key={entry.taskId}
                  layout={{ minHeight: 52, justifyContent: "center", gap: 2, paddingVertical: 6 }}
                >
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <Icon name="eye" size={16} color={theme.muted} />
                    <Text
                      fontSize={14}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                      layout={{ flex: 1 }}
                    >
                      {title}
                    </Text>
                    <Text fontSize={12} color={theme.muted}>
                      {mode}
                    </Text>
                  </View>
                  {args ? (
                    <Text
                      fontSize={11}
                      color={theme.muted}
                      numberOfLines={2}
                      layout={{ marginLeft: 26 }}
                      {...(monoFont === undefined ? {} : { font: monoFont })}
                    >
                      {args}
                    </Text>
                  ) : null}
                  {entry.error ? (
                    <Text fontSize={12} color={theme.danger} layout={{ marginLeft: 26 }}>
                      {entry.error}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
        {watches.length > 0 ? (
          <WatchedPullRequests
            key="watches"
            watches={watches}
            showRepository={showRepository}
            divided={beforePrCount > 0}
            onOpen={openPullRequest}
          />
        ) : null}
        {unwatchedHotbedCount > 0 ? (
          <View
            key="hotbed"
            layout={{
              gap: 6,
              paddingTop: beforeHotbedCount > 0 ? 12 : 4,
              paddingBottom: 12,
            }}
          >
            {beforeHotbedCount > 0 ? (
              <View layout={{ height: 1 }} style={{ background: theme.border }} />
            ) : null}
            <View
              layout={{
                minHeight: 32,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <SectionTitle text={m(msg("Hotbed Commands"))} />
              {hotbedData?.sessionId && hotbedSessionUrl ? (
                <Pressable
                  onPress={() => void openHotbedUrl(hotbedSessionUrl)}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingVertical: 6,
                  }}
                >
                  <Text fontSize={12} color={theme.muted}>
                    {hotbedData.sessionId}
                  </Text>
                  <Icon name="arrow.up.right" size={11} color={theme.muted} />
                </Pressable>
              ) : null}
            </View>
            {unwatchedCurrentHotbed.map((command) => (
              <HotbedCommandRow
                key={command.id}
                environmentId={environmentId}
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
                  onPress={() => setHotbedCompletedExpanded((prev) => !prev)}
                  layout={{
                    minHeight: 44,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingVertical: 6,
                  }}
                >
                  <Icon name="terminal" size={15} color={theme.muted} />
                  <Text
                    fontSize={14}
                    fontWeight="medium"
                    color={theme.muted}
                    numberOfLines={1}
                    layout={{ flex: 1 }}
                  >
                    {m(msg("Completed"))}
                  </Text>
                  {failedCompletedHotbedCount > 0 ? (
                    <Text fontSize={12} color={theme.danger}>
                      {m(msg`${{ count: failedCompletedHotbedCount }} failed`)}
                    </Text>
                  ) : null}
                  {hotbedCompletedExpanded ? null : (
                    <Text fontSize={12} color={theme.muted}>
                      {String(unwatchedCompletedHotbed.length)}
                    </Text>
                  )}
                  <Icon
                    name={hotbedCompletedExpanded ? "chevron.down" : "chevron.right"}
                    size={12}
                    color={theme.muted}
                  />
                </Pressable>
                {hotbedCompletedExpanded ? (
                  <View>
                    {unwatchedCompletedHotbed
                      .slice(0, hotbedCompletedVisibleCount)
                      .map((command) => (
                        <HotbedCommandRow
                          key={command.id}
                          environmentId={environmentId}
                          command={command}
                          canStop={false}
                          stoppingId={null}
                          onOpen={(url) => void openHotbedUrl(url)}
                          onStop={() => {}}
                        />
                      ))}
                    {completedHotbedHiddenCount > 0 ? (
                      <Pressable
                        onPress={() =>
                          setHotbedCompletedVisibleCount(
                            (prev) => prev + HOTBED_COMPLETED_PAGE_COUNT,
                          )
                        }
                        layout={{ minHeight: 44, justifyContent: "center" }}
                      >
                        <Text fontSize={12} color={theme.muted}>
                          {m(
                            msg`Show ${{ count: Math.min(completedHotbedHiddenCount, HOTBED_COMPLETED_PAGE_COUNT) }} more`,
                          )}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}
            {hotbedFailed ? (
              <Text fontSize={12} color={theme.muted} layout={{ paddingTop: 4 }}>
                {m(msg("Could not refresh Hotbed status."))}
              </Text>
            ) : null}
          </View>
        ) : null}
        {reviewGroups.length > 0 ? (
          <View
            key="cloud-reviews"
            layout={{
              gap: 6,
              paddingTop: beforeHotbedCount + unwatchedHotbedCount > 0 ? 12 : 4,
              paddingBottom: 12,
            }}
          >
            {beforeHotbedCount + unwatchedHotbedCount > 0 ? (
              <View layout={{ height: 1 }} style={{ background: theme.border }} />
            ) : null}
            <View layout={{ minHeight: 32, justifyContent: "center" }}>
              <SectionTitle text={m(msg("Reviews"))} />
            </View>
            {reviewGroups.map((group) => (
              <View
                key={group.pullRequest ? group.pullRequest.key : "unattached"}
                layout={{ gap: 2 }}
              >
                {group.pullRequest ? (
                  <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                    {m(msg`PR #${{ number: group.pullRequest.number }}`)}
                  </Text>
                ) : hasReviewPrGroup || reviewPrCandidates.length > 0 ? (
                  <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                    {m(msg("Not on a PR"))}
                  </Text>
                ) : null}
                {group.reviews.map((review) => (
                  <NitroCloudReviewExpandableCard
                    key={review.id}
                    environmentId={environmentId}
                    threadId={threadRef.threadId}
                    review={review}
                    showBranchTag={group.pullRequest === null}
                    onMutated={() => {
                      if (supportsCloudReviews) appAtomRegistry.refresh(cloudReviewsAtom);
                    }}
                  />
                ))}
              </View>
            ))}
          </View>
        ) : null}
        {beforeHotbedCount > 0 && hotbedFailed && hotbedCommandsCount === 0 ? (
          <View key="hotbed-inline-error" layout={{ gap: 8, paddingTop: 12, paddingBottom: 12 }}>
            <View layout={{ height: 1 }} style={{ background: theme.border }} />
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Could not load Hotbed commands."))}
            </Text>
          </View>
        ) : null}
      </ScrollPage>
    </View>
  );
}

/**
 * apps/mobile's background status lines above the composer: work only the user can finish, then
 * (while `showBackground`) what still runs, each opening the list. One Stop interrupts the whole
 * run, so both lines share its state and only one offers it. An accepted Stop stays pending
 * while those tasks are listed, for a while.
 */
export function BackgroundWorkLines(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
  readonly showBackground: boolean;
  readonly onClose: (() => void) | null;
}) {
  const m = useMessages();
  const { tasks } = usePendingBackgroundWork(props.threadRef, m);
  const { userAction, background } = splitPendingBackgroundWork(tasks, m);
  const [stop, setStop] = useState<{
    readonly taskIds: ReadonlyArray<string>;
    readonly accepted: boolean;
  } | null>(null);
  const accepted = stop?.accepted === true;
  // An accepted Stop gives up waiting after a while, so a task that keeps running can be stopped again.
  useEffect(() => {
    if (!accepted) return;
    const timer = setTimeout(() => setStop(null), BACKGROUND_WORK_STOP_RETRY_AFTER_MS);
    return () => clearTimeout(timer);
  }, [accepted]);
  const pending =
    stop !== null && (!stop.accepted || tasks.some((task) => stop.taskIds.includes(task.taskId)));

  const runStop = async () => {
    if (pending || !props.canOperate) return;
    setStop({ taskIds: tasks.map((task) => task.taskId), accepted: false });
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.interruptTurn,
      {
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      setStop((current) => (current === null ? null : { ...current, accepted: true }));
      return;
    }
    setStop(null);
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      void showAlert(
        mNow(msg("Could not update thread")),
        errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")),
      );
    }
  };
  const showBackground = props.showBackground && background !== null;
  const stopControl = { pending, canOperate: props.canOperate, onStop: () => void runStop() };

  return (
    <>
      {userAction === null ? null : (
        <BackgroundWorkLine
          threadRef={props.threadRef}
          icon="user.exclamation"
          title={userAction.title}
          stop={showBackground ? null : stopControl}
          onClose={null}
        />
      )}
      {showBackground ? (
        <BackgroundWorkLine
          threadRef={props.threadRef}
          icon={background.waiting ? "person.2" : "terminal"}
          title={background.title}
          stop={stopControl}
          onClose={props.onClose}
        />
      ) : null}
    </>
  );
}

function BackgroundWorkLine(props: {
  readonly threadRef: ScopedThreadRef;
  readonly icon: string;
  readonly title: string;
  readonly stop: {
    readonly pending: boolean;
    readonly canOperate: boolean;
    readonly onStop: () => void;
  } | null;
  readonly onClose: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { stop } = props;
  return (
    <GlassSurface
      cornerRadius={22}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 44,
        paddingLeft: 14,
        paddingRight: 6,
      }}
    >
      {props.onClose ? (
        <Pressable
          onPress={props.onClose}
          accessibilityTitle={m(msg("Close"))}
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => {
          props.onClose?.();
          navigation.push("ThreadBackgroundWork", props.threadRef);
        }}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
      >
        <Icon name={props.icon} size={13} color={theme.foreground} />
        <Text
          fontSize={13}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.title}
        </Text>
      </Pressable>
      {stop === null ? null : (
        <Pressable
          onPress={stop.onStop}
          layout={{ height: 32, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
          style={{
            background: theme.secondaryButton,
            cornerRadius: 16,
            opacity: !stop.canOperate || stop.pending ? 0.4 : 1,
          }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.secondaryButtonForeground}>
            {stop.pending ? m(msg("Stopping...")) : m(msg({ context: "verb, button" })`Stop`)}
          </Text>
        </Pressable>
      )}
    </GlassSurface>
  );
}
