import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ThreadShell,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadPullRequest,
  type OrchestratorMcpThreadStatus,
  type OrchestratorMcpThreadUnwatchInput,
  type OrchestratorMcpThreadUnwatchResult,
  type OrchestratorMcpThreadWatchInput,
  type OrchestratorMcpThreadWatchResult,
  type OrchestratorMcpThreadWatchTargetStatus,
} from "@t3tools/contracts/orchestratorMcp";
import { type ThreadWatch, threadWatchTargetKey } from "@t3tools/contracts/threadWatch";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { visibleThreadPullRequests } from "../sourceControl/threadPullRequests.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  baselineObservation,
  snapshotFromThreadShell,
  truncateSnippet,
  type ThreadWatchTargetSnapshot,
} from "./threadWatch.ts";

const MAX_LISTED_PRS = 5;
const LATEST_MESSAGE_MAX_CHARS = 300;

function mcpFailure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

function mcpThreadStatus(shell: OrchestrationV2ThreadShell): OrchestratorMcpThreadStatus {
  return shell.status === "queued" ? "idle" : shell.status;
}

function targetPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
): ReadonlyArray<OrchestratorMcpThreadPullRequest> | undefined {
  const visible = visibleThreadPullRequests(links ?? []);
  if (visible.length === 0) return undefined;
  // Surface already-completed (merged/closed) PRs first so capping at MAX_LISTED_PRS never hides them on registration.
  const ordered = [
    ...visible.filter((link) => link.snapshot !== null && link.snapshot.state !== "open"),
    ...visible.filter((link) => link.snapshot === null || link.snapshot.state === "open"),
  ];
  return ordered.slice(0, MAX_LISTED_PRS).map((link) => ({
    host: link.host,
    repository: link.repository,
    number: link.number,
    url: link.url,
    source: link.source,
    state: link.snapshot?.state ?? null,
    ...(link.snapshot !== null ? { isDraft: link.snapshot.isDraft } : {}),
    watching: link.watch !== undefined,
    watchStartedAt: link.watch?.startedAt ?? null,
  }));
}

type LatestMessageSnippet = NonNullable<OrchestratorMcpThreadWatchTargetStatus["latestMessage"]>;

function targetStatusFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  alreadyWatching: boolean,
  resolvedLatestMessage?: LatestMessageSnippet,
): OrchestratorMcpThreadWatchTargetStatus {
  const pullRequests = targetPullRequests(shell.pullRequests);
  const latestMessage =
    resolvedLatestMessage ??
    (shell.latestVisibleMessage !== null && shell.latestVisibleMessage.text.trim().length > 0
      ? {
          role: shell.latestVisibleMessage.role,
          text: truncateSnippet(shell.latestVisibleMessage.text, LATEST_MESSAGE_MAX_CHARS),
          updatedAt: DateTime.formatIso(shell.latestVisibleMessage.updatedAt),
        }
      : undefined);
  return {
    threadId: shell.id,
    title: shell.title,
    link: formatThreadLink({ environmentId: scope.environmentId, threadId: shell.id }, shell.title),
    status: mcpThreadStatus(shell),
    settled: shell.settledOverride === "settled" || shell.settledAt !== null,
    latestRunId: shell.latestRunId,
    waitingForInput: shell.pendingRuntimeRequest !== null,
    ...(shell.pendingRuntimeRequest === null
      ? {}
      : {
          pendingRequest: {
            requestId: shell.pendingRuntimeRequest.id,
            kind: shell.pendingRuntimeRequest.kind,
            ...(shell.pendingRuntimeRequest.blocking === undefined
              ? {}
              : { blocking: shell.pendingRuntimeRequest.blocking }),
            ...(shell.pendingRuntimeRequest.userOnly === undefined
              ? {}
              : { userOnly: shell.pendingRuntimeRequest.userOnly }),
          },
        }),
    ...(shell.lastError ? { lastError: truncateSnippet(shell.lastError, 500) } : {}),
    ...(shell.lastErrorClass ? { lastErrorClass: shell.lastErrorClass } : {}),
    ...(shell.lastErrorCode ? { lastErrorCode: shell.lastErrorCode } : {}),
    ...(pullRequests === undefined ? {} : { pullRequests }),
    ...(latestMessage === undefined ? {} : { latestMessage }),
    alreadyWatching,
  };
}

export class ThreadWatchService extends Context.Service<
  ThreadWatchService,
  {
    readonly watch: (
      scope: McpInvocationScope,
      input: Omit<OrchestratorMcpThreadWatchInput, "environmentId">,
    ) => Effect.Effect<OrchestratorMcpThreadWatchResult, OrchestratorMcpFailure>;
    readonly unwatch: (
      scope: McpInvocationScope,
      input: Omit<OrchestratorMcpThreadUnwatchInput, "environmentId">,
    ) => Effect.Effect<OrchestratorMcpThreadUnwatchResult, OrchestratorMcpFailure>;
  }
>()("t3/orchestration-v2/ThreadWatchService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  const mapEngineError = (message: string) => (error: unknown) =>
    mcpFailure(
      "orchestration_error",
      error instanceof Error && error.message.length > 0 ? error.message : message,
    );

  const resolveWatcherThread = Effect.fn("ThreadWatchService.resolveWatcherThread")(function* (
    scope: McpInvocationScope,
    requested: ThreadId | undefined,
    operation: string,
  ) {
    const watcherThreadId = requested ?? scope.thread?.threadId;
    if (watcherThreadId === undefined) {
      return yield* mcpFailure(
        "thread_credential_required",
        `Pass watcherThreadId: ${operation} requires a watching thread, and this MCP client is not running inside one.`,
      );
    }
    const records = yield* threads.getThreadRecords(watcherThreadId, []).pipe(
      Effect.catchTags({
        OrchestratorProjectionError: () =>
          Effect.fail(mcpFailure("thread_not_found", `Thread ${watcherThreadId} was not found.`)),
      }),
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure"
          ? error
          : mapEngineError(`Could not load watching thread ${watcherThreadId}.`)(error),
      ),
    );
    if (records.thread.deletedAt !== null) {
      return yield* mcpFailure("thread_not_found", `Thread ${watcherThreadId} was not found.`);
    }
    return records.thread;
  });

  const pendingRequestIdsFor = Effect.fn("ThreadWatchService.pendingRequestIdsFor")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    if (shell.pendingRuntimeRequest === null) return [] as ReadonlyArray<string>;
    return yield* threads.getThreadRecords(shell.id, ["runtimeRequests"]).pipe(
      Effect.map(({ runtimeRequests }) =>
        runtimeRequests.filter((req) => req.status === "pending").map((req) => req.id),
      ),
      Effect.orElseSucceed(() =>
        shell.pendingRuntimeRequest === null ? [] : [shell.pendingRuntimeRequest.id],
      ),
    );
  });

  const latestMessageFor = Effect.fn("ThreadWatchService.latestMessageFor")(function* (
    shell: OrchestrationV2ThreadShell,
  ): Effect.fn.Return<LatestMessageSnippet | undefined> {
    if (shell.latestVisibleMessage !== null && shell.latestVisibleMessage.text.trim().length > 0) {
      return {
        role: shell.latestVisibleMessage.role,
        text: truncateSnippet(shell.latestVisibleMessage.text, LATEST_MESSAGE_MAX_CHARS),
        updatedAt: DateTime.formatIso(shell.latestVisibleMessage.updatedAt),
      };
    }
    return yield* threads.getThreadRecords(shell.id, ["messages"], { recentMessageLimit: 1 }).pipe(
      Effect.map(({ messages }) => {
        const latest = messages.at(-1);
        if (latest === undefined || latest.text.trim().length === 0) return undefined;
        return {
          role: latest.role,
          text: truncateSnippet(latest.text, LATEST_MESSAGE_MAX_CHARS),
          updatedAt: DateTime.formatIso(latest.updatedAt),
        } satisfies LatestMessageSnippet;
      }),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const snapshotOf = Effect.fn("ThreadWatchService.snapshotOf")(function* (
    scope: McpInvocationScope,
    shell: OrchestrationV2ThreadShell,
  ): Effect.fn.Return<ThreadWatchTargetSnapshot> {
    const pendingRequestIds = yield* pendingRequestIdsFor(shell);
    return snapshotFromThreadShell(shell, {
      environmentId: scope.environmentId,
      pendingRequestIds,
    });
  });

  const collectExplicitThreadIds = (input: {
    readonly threadId?: ThreadId | undefined;
    readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
  }): ReadonlyArray<ThreadId> => {
    const ordered: Array<ThreadId> = [];
    const seen = new Set<ThreadId>();
    for (const id of [
      ...(input.threadId === undefined ? [] : [input.threadId]),
      ...(input.threadIds ?? []),
    ]) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    return ordered;
  };

  const watch: ThreadWatchService["Service"]["watch"] = Effect.fn("ThreadWatchService.watch")(
    function* (scope, input) {
      const explicitIds = collectExplicitThreadIds(input);
      if (explicitIds.length === 0 && input.groupId === undefined) {
        return yield* mcpFailure(
          "invalid_request",
          "Pass threadId, threadIds, or groupId to watch.",
        );
      }
      if (input.groupId !== undefined && scope.threadGroups !== true) {
        return yield* mcpFailure(
          "invalid_request",
          "Thread groups is off on this machine. Turn it on in its Settings → Labs.",
        );
      }

      const watcher = yield* resolveWatcherThread(scope, input.watcherThreadId, "t3_thread_watch");
      if (
        scope.thread?.subagent === true ||
        watcher.lineage.relationshipToParent === "subagent" ||
        isProviderNativeSubagentThread(watcher)
      ) {
        return yield* mcpFailure(
          "invalid_request",
          "This thread is a subagent, so it cannot watch other threads. Finish your task and report back to your parent thread instead.",
        );
      }
      if (
        watcher.archivedAt !== null ||
        watcher.settledOverride === "settled" ||
        watcher.settledAt !== null
      ) {
        return yield* mcpFailure(
          "invalid_request",
          `Thread ${watcher.id} is settled or archived and cannot watch threads.`,
        );
      }
      if (explicitIds.includes(watcher.id)) {
        return yield* mcpFailure("invalid_request", "A thread cannot watch itself.");
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      const existingWatches = watcher.threadWatches ?? [];
      const existingByKey = new Map(
        existingWatches.map((entry) => [threadWatchTargetKey(entry.target), entry] as const),
      );

      const upsert: Array<ThreadWatch> = [];
      const targetStatuses: Array<OrchestratorMcpThreadWatchTargetStatus> = [];
      const reportedTargetIds = new Set<ThreadId>();
      let hasCompletedPrOnTarget = false;

      if (explicitIds.length > 0) {
        const snapshot = yield* threads
          .getShellSnapshot({ location: "active", threadIds: [...explicitIds] })
          .pipe(Effect.mapError(mapEngineError("Could not read target threads.")));
        const activeShellsById = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
        for (const targetId of explicitIds) {
          let shell = activeShellsById.get(targetId) ?? null;
          if (shell === null) {
            shell = yield* threads
              .getThreadShell(targetId)
              .pipe(Effect.mapError(mapEngineError(`Could not read thread ${targetId}.`)));
          }
          if (shell === null || shell.deletedAt !== null) {
            return yield* mcpFailure("thread_not_found", `Thread ${targetId} was not found.`);
          }
          if (shell.archivedAt !== null) {
            return yield* mcpFailure(
              "invalid_request",
              `Thread ${targetId} is archived and cannot be watched.`,
            );
          }

          const key = `thread:${targetId}`;
          const existing = existingByKey.get(key);
          const alreadyWatching = existing !== undefined;
          const targetSnap = yield* snapshotOf(scope, shell);
          const latestMessage = yield* latestMessageFor(shell);
          const title = shell.title.trim();
          const watchEntry: ThreadWatch =
            existing !== undefined
              ? {
                  ...existing,
                  target: { kind: "thread", threadId: targetId, ...(title ? { title } : {}) },
                  ...(input.stallAfterMinutes !== undefined
                    ? { stallAfterMinutes: input.stallAfterMinutes }
                    : existing.stallAfterMinutes !== undefined
                      ? { stallAfterMinutes: existing.stallAfterMinutes }
                      : {}),
                }
              : {
                  startedAt: nowIso,
                  target: { kind: "thread", threadId: targetId, ...(title ? { title } : {}) },
                  ...(input.stallAfterMinutes !== undefined
                    ? { stallAfterMinutes: input.stallAfterMinutes }
                    : {}),
                  observed: [baselineObservation(targetSnap, nowIso)],
                };
          upsert.push(watchEntry);
          reportedTargetIds.add(targetId);
          if (
            visibleThreadPullRequests(shell.pullRequests ?? []).some(
              (link) => link.snapshot?.state === "merged" || link.snapshot?.state === "closed",
            )
          ) {
            hasCompletedPrOnTarget = true;
          }
          targetStatuses.push(targetStatusFromShell(scope, shell, alreadyWatching, latestMessage));
        }
      }

      const watchedGroups: Array<{
        readonly groupId: string;
        readonly groupName?: string;
        readonly threadCount: number;
      }> = [];

      if (input.groupId !== undefined) {
        const activeThreads = yield* threads
          .listProjectThreads({ includeSubagents: true })
          .pipe(Effect.mapError(mapEngineError("Could not list active threads for group.")));
        const groupThreadIds = activeThreads
          .filter((thread) => thread.group?.id === input.groupId && thread.id !== watcher.id)
          .map((thread) => thread.id);
        const groupName =
          activeThreads.find((thread) => thread.group?.id === input.groupId)?.group?.name ??
          (watcher.group?.id === input.groupId ? watcher.group.name : undefined);

        const groupShells =
          groupThreadIds.length === 0
            ? []
            : (yield* threads
                .getShellSnapshot({ location: "active", threadIds: groupThreadIds })
                .pipe(Effect.mapError(mapEngineError("Could not read group thread shells."))))
                .threads;
        const key = `group:${input.groupId}`;
        const existing = existingByKey.get(key);
        const alreadyWatching = existing !== undefined;
        const snapshots = yield* Effect.forEach(groupShells, (shell) => snapshotOf(scope, shell));
        const watchEntry: ThreadWatch =
          existing !== undefined
            ? {
                ...existing,
                target: {
                  kind: "group",
                  groupId: input.groupId,
                  ...(groupName ? { groupName } : {}),
                },
                ...(input.stallAfterMinutes !== undefined
                  ? { stallAfterMinutes: input.stallAfterMinutes }
                  : existing.stallAfterMinutes !== undefined
                    ? { stallAfterMinutes: existing.stallAfterMinutes }
                    : {}),
              }
            : {
                startedAt: nowIso,
                target: {
                  kind: "group",
                  groupId: input.groupId,
                  ...(groupName ? { groupName } : {}),
                },
                ...(input.stallAfterMinutes !== undefined
                  ? { stallAfterMinutes: input.stallAfterMinutes }
                  : {}),
                observed: snapshots.map((snap) => baselineObservation(snap, nowIso)),
              };
        upsert.push(watchEntry);
        watchedGroups.push({
          groupId: input.groupId,
          ...(groupName ? { groupName } : {}),
          threadCount: groupShells.length,
        });
        for (const shell of groupShells) {
          if (reportedTargetIds.has(shell.id)) continue;
          reportedTargetIds.add(shell.id);
          if (
            visibleThreadPullRequests(shell.pullRequests ?? []).some(
              (link) => link.snapshot?.state === "merged" || link.snapshot?.state === "closed",
            )
          ) {
            hasCompletedPrOnTarget = true;
          }
          const latestMessage = yield* latestMessageFor(shell);
          targetStatuses.push(targetStatusFromShell(scope, shell, alreadyWatching, latestMessage));
        }
      }

      const uuid = yield* random.uuidV4().pipe(Effect.orDie);
      yield* threads
        .dispatch({
          type: "thread.watch.set",
          commandId: CommandId.make(`server:mcp-thread-watch:${watcher.id}:${uuid}`),
          threadId: watcher.id,
          upsert,
        })
        .pipe(
          Effect.mapError((error) => {
            const detail =
              error._tag === "OrchestratorDispatchError" && typeof error.cause === "string"
                ? error.cause
                : error.message;
            return mcpFailure(
              error._tag === "OrchestratorDispatchError"
                ? "invalid_request"
                : "orchestration_error",
              detail,
            );
          }),
        );

      const updated = yield* resolveWatcherThread(scope, watcher.id, "t3_thread_watch");
      const watchingCount = updated.threadWatches?.length ?? 0;
      const needsImmediateAttention =
        hasCompletedPrOnTarget ||
        targetStatuses.some(
          (target) =>
            target.status === "completed" ||
            target.status === "failed" ||
            target.status === "interrupted" ||
            target.status === "cancelled" ||
            target.waitingForInput ||
            target.settled === true,
        );
      const next = needsImmediateAttention
        ? "Check the finished or blocked targets now. Watches wake you only on later changes. Unwatch when done."
        : "End your turn to wait for updates. T3 Code will wake you automatically on failures, completions, input requests, PR links/state changes (merged, closed, ready), or thread settlement. Call t3_thread_unwatch before handing back to the user.";

      return {
        watcherThreadId: watcher.id,
        watchingCount,
        targets: targetStatuses,
        ...(watchedGroups.length > 0 ? { watchedGroups } : {}),
        next,
      };
    },
  );

  const unwatch: ThreadWatchService["Service"]["unwatch"] = Effect.fn("ThreadWatchService.unwatch")(
    function* (scope, input) {
      const explicitIds = collectExplicitThreadIds(input);
      if (input.all !== true && explicitIds.length === 0 && input.groupId === undefined) {
        return yield* mcpFailure(
          "invalid_request",
          "Pass threadId, threadIds, groupId, or all: true to stop watching.",
        );
      }
      if (input.groupId !== undefined && scope.threadGroups !== true) {
        return yield* mcpFailure(
          "invalid_request",
          "Thread groups is off on this machine. Turn it on in its Settings → Labs.",
        );
      }

      const watcher = yield* resolveWatcherThread(
        scope,
        input.watcherThreadId,
        "t3_thread_unwatch",
      );
      const existingWatches = watcher.threadWatches ?? [];
      const beforeCount = existingWatches.length;

      const removeTargetKeys: Array<string> = explicitIds.map((id) => `thread:${id}`);
      if (input.groupId !== undefined) {
        removeTargetKeys.push(`group:${input.groupId}`);
        // Also remove individual thread watches whose thread is currently in this group.
        const individualThreadIds = existingWatches.flatMap((entry) =>
          entry.target.kind === "thread" ? [entry.target.threadId] : [],
        );
        if (individualThreadIds.length > 0) {
          const snapshot = yield* threads
            .getShellSnapshot({ location: "active", threadIds: individualThreadIds })
            .pipe(
              Effect.orElseSucceed(() => ({
                threads: [] as ReadonlyArray<OrchestrationV2ThreadShell>,
              })),
            );
          for (const shell of snapshot.threads) {
            if (shell.group?.id === input.groupId) {
              removeTargetKeys.push(`thread:${shell.id}`);
            }
          }
        }
      }

      if (beforeCount > 0) {
        const uuid = yield* random.uuidV4().pipe(Effect.orDie);
        yield* threads
          .dispatch({
            type: "thread.watch.set",
            commandId: CommandId.make(`server:mcp-thread-unwatch:${watcher.id}:${uuid}`),
            threadId: watcher.id,
            ...(input.all === true ? { clearAll: true } : { removeTargetKeys }),
          })
          .pipe(Effect.mapError(mapEngineError("Could not update thread watches.")));
      }

      const after = yield* resolveWatcherThread(scope, watcher.id, "t3_thread_unwatch");
      const remainingCount = after.threadWatches?.length ?? 0;
      const removedCount = Math.max(0, beforeCount - remainingCount);
      const now = yield* DateTime.now;
      const snoozedUntil =
        after.snoozedUntil != null && DateTime.isGreaterThan(after.snoozedUntil, now)
          ? DateTime.formatIso(after.snoozedUntil)
          : undefined;
      const next =
        snoozedUntil !== undefined
          ? `This thread stays snoozed until ${snoozedUntil}, so it is not back in the user's inbox. If you hand the work back, say the thread is snoozed rather than in their inbox.`
          : undefined;

      return {
        watcherThreadId: watcher.id,
        removedCount,
        remainingCount,
        ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
        ...(next === undefined ? {} : { next }),
      };
    },
  );

  return ThreadWatchService.of({ watch, unwatch });
});

export const layer = Layer.effect(ThreadWatchService, make);
