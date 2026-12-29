import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { type ThreadWatch, threadWatchTargetKey } from "@t3tools/contracts/threadWatch";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";
import { hasEndedThreadWaits } from "./threadWaits.ts";
import {
  evaluateThreadWatch,
  formatThreadWatchWake,
  snapshotFromThreadShell,
  truncateSnippet,
  type ThreadWatchTargetReport,
  type ThreadWatchTargetSnapshot,
} from "./threadWatch.ts";

const SWEEP_INTERVAL = Duration.minutes(1);
const DEFAULT_THREAD_WATCH_DEBOUNCE_MS = 1_500;

/** Configurable debounce window for coalescing rapid thread-watch events; tests may override. */
export const ThreadWatchDebounceMs = Context.Reference<number>(
  "t3/orchestration-v2/ThreadWatchReactor/DebounceMs",
  { defaultValue: () => DEFAULT_THREAD_WATCH_DEBOUNCE_MS },
);

const logFailure =
  (message: string, fields: Record<string, unknown>) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...fields, cause });

export class ThreadWatchReactor extends Context.Service<
  ThreadWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
    readonly evaluateWatcher: (watcherThreadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadWatchReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const debounceMs = yield* ThreadWatchDebounceMs;
  const environmentIdentity = yield* Effect.serviceOption(
    ServerEnvironment.ServerEnvironmentIdentity,
  );
  const environmentId: EnvironmentId | null = Option.isSome(environmentIdentity)
    ? yield* environmentIdentity.value.getEnvironmentId
    : null;

  const watcherLocks = yield* KeyedLock.make<ThreadId>();

  // Lightweight reverse indexes so unrelated domain events exit in O(1) without DB reads.
  const watchesByWatcher = new Map<ThreadId, ReadonlyArray<ThreadWatch>>();
  const watchersByTargetThread = new Map<ThreadId, Set<ThreadId>>();
  const watchersByGroupId = new Map<string, Set<ThreadId>>();
  const liveActivityByThread = new Map<ThreadId, string>();

  const removeFromSetMap = <K>(map: Map<K, Set<ThreadId>>, key: K, watcherId: ThreadId) => {
    const set = map.get(key);
    if (set === undefined) return;
    set.delete(watcherId);
    if (set.size === 0) map.delete(key);
  };

  const addToSetMap = <K>(map: Map<K, Set<ThreadId>>, key: K, watcherId: ThreadId) => {
    let set = map.get(key);
    if (set === undefined) {
      set = new Set<ThreadId>();
      map.set(key, set);
    }
    set.add(watcherId);
  };

  const reindexWatcher = (watcherId: ThreadId, watches: ReadonlyArray<ThreadWatch>) => {
    const previous = watchesByWatcher.get(watcherId);
    if (previous !== undefined) {
      for (const watch of previous) {
        if (watch.target.kind === "thread") {
          removeFromSetMap(watchersByTargetThread, watch.target.threadId, watcherId);
        } else {
          removeFromSetMap(watchersByGroupId, watch.target.groupId, watcherId);
          for (const obs of watch.observed) {
            removeFromSetMap(watchersByTargetThread, obs.threadId, watcherId);
          }
        }
      }
    }
    if (watches.length === 0) {
      watchesByWatcher.delete(watcherId);
      return;
    }
    watchesByWatcher.set(watcherId, watches);
    for (const watch of watches) {
      if (watch.target.kind === "thread") {
        addToSetMap(watchersByTargetThread, watch.target.threadId, watcherId);
      } else {
        addToSetMap(watchersByGroupId, watch.target.groupId, watcherId);
        for (const obs of watch.observed) {
          addToSetMap(watchersByTargetThread, obs.threadId, watcherId);
        }
      }
    }
  };

  const watchersInterestedIn = (
    threadId: ThreadId,
    groupId?: string | null,
  ): ReadonlyArray<ThreadId> => {
    const result = new Set<ThreadId>();
    const direct = watchersByTargetThread.get(threadId);
    if (direct !== undefined) {
      for (const watcherId of direct) result.add(watcherId);
    }
    if (groupId != null) {
      const byGroup = watchersByGroupId.get(groupId);
      if (byGroup !== undefined) {
        for (const watcherId of byGroup) {
          if (watcherId !== threadId) result.add(watcherId);
        }
      }
    }
    return [...result];
  };

  const isThreadWatched = (threadId: ThreadId): boolean =>
    watchersByTargetThread.has(threadId) || watchersByGroupId.size > 0;

  const pendingRequestIdsFor = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
    if (shell.pendingRuntimeRequest === null) return [] as ReadonlyArray<string>;
    return yield* projections.getThreadRecords(shell.id, ["runtimeRequests"]).pipe(
      Effect.map(({ runtimeRequests }) =>
        runtimeRequests
          .filter((request) => request.status === "pending")
          .map((request) => request.id),
      ),
      Effect.orElseSucceed(() =>
        shell.pendingRuntimeRequest === null ? [] : [shell.pendingRuntimeRequest.id],
      ),
    );
  });

  const buildSnapshot = Effect.fnUntraced(function* (
    initialShell: OrchestrationV2ThreadShell,
  ): Effect.fn.Return<ThreadWatchTargetSnapshot> {
    let shell = initialShell;
    let appThread = yield* projections.findThread(shell.id).pipe(Effect.orElseSucceed(() => null));
    const sameLifecycleRevision = (
      s: OrchestrationV2ThreadShell,
      a: NonNullable<typeof appThread> | null,
    ) =>
      a !== null &&
      Equal.equals(s.archivedAt, a.archivedAt) &&
      Equal.equals(s.deletedAt, a.deletedAt) &&
      s.settledOverride === a.settledOverride &&
      Equal.equals(s.settledAt, a.settledAt) &&
      Equal.equals(s.updatedAt, a.updatedAt);

    if (appThread !== null && !sameLifecycleRevision(shell, appThread)) {
      const refreshedShell = yield* projections
        .getThreadShell(shell.id)
        .pipe(Effect.orElseSucceed(() => null));
      if (refreshedShell !== null) {
        shell = refreshedShell;
        appThread = yield* projections.findThread(shell.id).pipe(Effect.orElseSucceed(() => null));
      }
    }
    const lifecycleActorThreadId = sameLifecycleRevision(shell, appThread)
      ? appThread?.lifecycleActorThreadId
      : undefined;
    const pendingRequestIds = yield* pendingRequestIdsFor(shell);
    const liveActivityAtIso = liveActivityByThread.get(shell.id);
    let stoppedByThreadId: ThreadId | undefined;
    if (shell.status === "interrupted" && shell.latestRunId !== null) {
      const turnItems = yield* projections
        .getThreadRecords(shell.id, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request"],
          turnItemRunIds: [shell.latestRunId],
        })
        .pipe(
          Effect.map((result) => result.turnItems),
          Effect.orElseSucceed(() => []),
        );
      for (const item of turnItems) {
        if (item.type === "run_interrupt_request" && item.stoppedBy !== undefined) {
          stoppedByThreadId = item.stoppedBy.threadId;
        }
      }
    }
    return snapshotFromThreadShell(shell, {
      environmentId,
      pendingRequestIds,
      ...(liveActivityAtIso === undefined ? {} : { liveActivityAtIso }),
      ...(lifecycleActorThreadId === undefined ? {} : { lifecycleActorThreadId }),
      ...(stoppedByThreadId === undefined ? {} : { stoppedByThreadId }),
    });
  });

  const evaluateWatcherInternal = Effect.fn("ThreadWatchReactor.evaluateWatcher")(function* (
    watcherThreadId: ThreadId,
  ) {
    const rows = yield* projections.getThreadsWithThreadWatches(watcherThreadId, {
      includeArchived: true,
    });
    const watcher = rows[0];
    const watches = watcher?.threadWatches ?? [];
    if (watcher === undefined || watches.length === 0) {
      reindexWatcher(watcherThreadId, []);
      return;
    }
    reindexWatcher(watcherThreadId, watches);

    const expectedWatches = watches.map((watch) => ({
      targetKey: threadWatchTargetKey(watch.target),
      startedAt: watch.startedAt,
    }));

    if (hasEndedThreadWaits(watcher)) {
      const uuid = yield* random.uuidV4().pipe(Effect.orDie);
      yield* engine
        .dispatch({
          type: "thread.watch.sync",
          commandId: CommandId.make(`server:thread-watch-cleanup:${watcherThreadId}:${uuid}`),
          threadId: watcherThreadId,
          expectedWatches,
          watches: [],
        })
        .pipe(
          Effect.tap(() => Effect.sync(() => reindexWatcher(watcherThreadId, []))),
          Effect.catchCause(
            logFailure("thread watch cleanup failed", { threadId: watcherThreadId }),
          ),
        );
      return;
    }

    // Survive a failed handoff without waking the source during departure.
    if (watcher.handoff?.state === "departing") return;

    const watchedGroupIds = new Set(
      watches.flatMap((watch) => (watch.target.kind === "group" ? [watch.target.groupId] : [])),
    );
    const neededIds = new Set<ThreadId>();
    for (const watch of watches) {
      if (watch.target.kind === "thread") {
        neededIds.add(watch.target.threadId);
      }
      for (const obs of watch.observed) {
        neededIds.add(obs.threadId);
      }
    }

    const groupMemberIdsByGroup = new Map<string, Array<ThreadId>>();
    if (watchedGroupIds.size > 0) {
      const activeThreads = yield* projections.listActiveThreads();
      for (const thread of activeThreads) {
        if (
          thread.id === watcherThreadId ||
          thread.group == null ||
          !watchedGroupIds.has(thread.group.id)
        ) {
          continue;
        }
        neededIds.add(thread.id);
        const list = groupMemberIdsByGroup.get(thread.group.id) ?? [];
        list.push(thread.id);
        groupMemberIdsByGroup.set(thread.group.id, list);
      }
    }

    const snapshotsById = new Map<ThreadId, ThreadWatchTargetSnapshot>();
    const idList = [...neededIds];
    if (idList.length > 0) {
      const activeSnapshot = yield* projections.getShellSnapshot({
        location: "active",
        threadIds: idList,
      });
      const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>(
        activeSnapshot.threads.map((shell) => [shell.id, shell] as const),
      );
      for (const targetId of idList) {
        let shell = shellsById.get(targetId) ?? null;
        if (shell === null) {
          shell = yield* projections
            .getThreadShell(targetId)
            .pipe(Effect.orElseSucceed(() => null));
        }
        if (shell !== null) {
          snapshotsById.set(targetId, yield* buildSnapshot(shell));
        }
      }
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const allReports: Array<ThreadWatchTargetReport> = [];
    const nextWatches: Array<ThreadWatch> = [];
    let anyChanged = false;

    for (const watch of watches) {
      const groupMembers =
        watch.target.kind === "group"
          ? (groupMemberIdsByGroup.get(watch.target.groupId) ?? []).flatMap((id) => {
              const snap = snapshotsById.get(id);
              return snap === undefined ? [] : [snap];
            })
          : [];
      const evaluated = evaluateThreadWatch({
        watch,
        snapshotsById,
        groupMembers,
        nowMs,
        environmentId,
        watcherThreadId,
      });
      if (evaluated.changedBaseline) anyChanged = true;
      allReports.push(...evaluated.reports);
      if (evaluated.nextWatch !== null) {
        nextWatches.push(evaluated.nextWatch);
      }
    }

    if (allReports.length === 0 && !anyChanged) {
      return;
    }

    const enrichedReports =
      allReports.length === 0
        ? allReports
        : yield* Effect.forEach(
            allReports,
            (report) =>
              report.latestAssistantSnippet !== null || report.status === "deleted"
                ? Effect.succeed(report)
                : projections
                    .getThreadRecords(report.threadId, ["messages"], {
                      messageRoles: ["assistant"],
                      recentMessageLimit: 1,
                    })
                    .pipe(
                      Effect.map(({ messages }) => {
                        const latest = messages.at(-1);
                        const snippet =
                          latest !== undefined && latest.text.trim().length > 0
                            ? truncateSnippet(latest.text)
                            : null;
                        return snippet === null
                          ? report
                          : { ...report, latestAssistantSnippet: snippet };
                      }),
                      Effect.orElseSucceed(() => report),
                    ),
            { concurrency: 4 },
          );

    const wake =
      enrichedReports.length > 0
        ? formatThreadWatchWake(enrichedReports, nextWatches.length)
        : undefined;
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    const earliestStartedAt =
      watches
        .map((watch) => watch.startedAt)
        .toSorted()
        .at(0) ?? DateTime.formatIso(DateTime.makeUnsafe(nowMs));

    yield* engine
      .dispatch({
        type: "thread.watch.sync",
        commandId: CommandId.make(`server:thread-watch:${watcherThreadId}:${uuid}`),
        threadId: watcherThreadId,
        expectedWatches,
        watches: nextWatches,
        ...(wake === undefined
          ? {}
          : {
              wake: {
                messageId: MessageId.make(`message:thread-watch:${uuid}`),
                text: wake.text,
                notification: wake.notification,
                watchedThreadIds: [...wake.watchedThreadIds],
                watchStartedAt: earliestStartedAt,
              },
            }),
      })
      .pipe(
        Effect.tap(() => Effect.sync(() => reindexWatcher(watcherThreadId, nextWatches))),
        Effect.catchCause(logFailure("thread watch sync failed", { threadId: watcherThreadId })),
      );
  });

  const evaluateWatcher: ThreadWatchReactor["Service"]["evaluateWatcher"] = (watcherThreadId) =>
    watcherLocks
      .withLock(watcherThreadId, evaluateWatcherInternal(watcherThreadId))
      .pipe(
        Effect.catchCause(
          logFailure("thread watch evaluation failed", { threadId: watcherThreadId }),
        ),
      );

  const sweep: ThreadWatchReactor["Service"]["sweep"] = Effect.gen(function* () {
    const watchers = yield* projections.getThreadsWithThreadWatches(undefined, {
      includeArchived: true,
    });
    const present = new Set<ThreadId>();
    for (const watcher of watchers) {
      present.add(watcher.id);
      reindexWatcher(watcher.id, watcher.threadWatches ?? []);
    }
    for (const staleId of watchesByWatcher.keys()) {
      if (!present.has(staleId)) {
        reindexWatcher(staleId, []);
      }
    }
    for (const threadId of liveActivityByThread.keys()) {
      if (!isThreadWatched(threadId)) {
        liveActivityByThread.delete(threadId);
      }
    }
    yield* Effect.forEach(watchers, (watcher) => evaluateWatcher(watcher.id), {
      concurrency: 4,
      discard: true,
    });
  }).pipe(
    Effect.catchCause(logFailure("thread watch sweep failed", {})),
    Effect.withSpan("ThreadWatchReactor.sweep"),
  );

  const start: ThreadWatchReactor["Service"]["start"] = Effect.fn("ThreadWatchReactor.start")(
    function* () {
      const pendingFlushes = yield* FiberMap.make<ThreadId>();
      const flushing = new Set<ThreadId>();
      const dirtyWhileFlushing = new Set<ThreadId>();

      const scheduleWatcher = (watcherId: ThreadId): Effect.Effect<void> => {
        if (flushing.has(watcherId)) {
          dirtyWhileFlushing.add(watcherId);
          return Effect.void;
        }
        return FiberMap.run(pendingFlushes, watcherId, { onlyIfMissing: true })(
          Effect.gen(function* () {
            if (debounceMs > 0) {
              yield* Effect.sleep(Duration.millis(debounceMs));
            }
            while (true) {
              flushing.add(watcherId);
              dirtyWhileFlushing.delete(watcherId);
              yield* evaluateWatcher(watcherId).pipe(
                Effect.ensuring(Effect.sync(() => flushing.delete(watcherId))),
              );
              if (!dirtyWhileFlushing.delete(watcherId)) break;
              if (debounceMs > 0) {
                yield* Effect.sleep(Duration.millis(debounceMs));
              }
            }
          }),
        );
      };

      const scheduleWatchers = (watcherIds: ReadonlyArray<ThreadId>) =>
        Effect.forEach(watcherIds, scheduleWatcher, { discard: true });

      const handleEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
        switch (event.type) {
          case "thread.watch-updated": {
            reindexWatcher(event.threadId, event.payload.threadWatches ?? []);
            return;
          }
          case "thread.archived":
          case "thread.deleted": {
            reindexWatcher(event.threadId, []);
            const watchers = watchersInterestedIn(event.threadId, event.payload.group?.id);
            if (watchers.length > 0) yield* scheduleWatchers(watchers);
            return;
          }
          case "thread.settled": {
            reindexWatcher(event.threadId, []);
            const watchers = watchersInterestedIn(event.threadId, event.payload.group?.id);
            if (watchers.length > 0) yield* scheduleWatchers(watchers);
            return;
          }
          case "thread.unsettled": {
            const watchers = watchersInterestedIn(event.threadId, event.payload.group?.id);
            if (watchers.length > 0) yield* scheduleWatchers(watchers);
            return;
          }
          case "run.updated": {
            const watchers = watchersInterestedIn(event.threadId);
            if (watchers.length === 0 && watchersByGroupId.size === 0) return;
            liveActivityByThread.set(event.threadId, DateTime.formatIso(event.occurredAt));
            if (!isTerminalRunStatus(event.payload.status)) return;
            if (watchers.length > 0) {
              yield* scheduleWatchers(watchers);
            } else if (watchersByGroupId.size > 0) {
              // Newly grouped thread not yet in reverse index: check its group once.
              const thread = yield* projections
                .findThread(event.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (thread?.group != null) {
                yield* scheduleWatchers(watchersInterestedIn(event.threadId, thread.group.id));
              }
            }
            return;
          }
          case "runtime-request.updated": {
            const watchers = watchersInterestedIn(event.threadId);
            if (watchers.length > 0) {
              yield* scheduleWatchers(watchers);
            } else if (watchersByGroupId.size > 0) {
              const thread = yield* projections
                .findThread(event.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (thread?.group != null) {
                yield* scheduleWatchers(watchersInterestedIn(event.threadId, thread.group.id));
              }
            }
            return;
          }
          case "thread.pull-request-synced":
          case "thread.pull-request-link-updated": {
            const groupId =
              event.type === "thread.pull-request-synced" ? event.payload.group?.id : undefined;
            const watchers = watchersInterestedIn(event.threadId, groupId);
            if (watchers.length > 0) {
              yield* scheduleWatchers(watchers);
            } else if (watchersByGroupId.size > 0 && groupId === undefined) {
              const thread = yield* projections
                .findThread(event.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (thread?.group != null) {
                yield* scheduleWatchers(watchersInterestedIn(event.threadId, thread.group.id));
              }
            }
            return;
          }
          case "thread.tags-updated":
          case "thread.created": {
            if (watchersByGroupId.size === 0) return;
            const watchers = watchersInterestedIn(event.threadId, event.payload.group?.id);
            if (watchers.length > 0) {
              yield* scheduleWatchers(watchers);
            }
            return;
          }
          case "turn-item.updated": {
            if (!isThreadWatched(event.threadId)) return;
            liveActivityByThread.set(event.threadId, DateTime.formatIso(event.occurredAt));
            if (turnItemUpdateCanEndBackgroundWork(event.payload)) {
              const watchers = watchersInterestedIn(event.threadId);
              if (watchers.length > 0) yield* scheduleWatchers(watchers);
            }
            return;
          }
          case "provider-thread.updated": {
            if (!isThreadWatched(event.threadId)) return;
            const watchers = watchersInterestedIn(event.threadId);
            if (watchers.length > 0) yield* scheduleWatchers(watchers);
            return;
          }
          case "message.updated":
          case "node.updated": {
            if (isThreadWatched(event.threadId)) {
              liveActivityByThread.set(event.threadId, DateTime.formatIso(event.occurredAt));
            }
            return;
          }
          default:
            return;
        }
      });

      // Hydrate index and catch up any transitions that occurred across server restart.
      yield* sweep;

      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          handleEvent(event).pipe(
            Effect.catchCause(
              logFailure("thread watch event handler failed", {
                threadId: event.threadId,
                eventType: event.type,
              }),
            ),
          ),
        ).pipe(Effect.catchCause(logFailure("thread watch event stream failed", {}))),
      );

      yield* forkParked(
        sweep.pipe(
          Effect.delay(SWEEP_INTERVAL),
          Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
          Effect.asVoid,
        ),
      );
    },
  );

  return { start, sweep, evaluateWatcher } satisfies ThreadWatchReactor["Service"];
});

export const layer = Layer.effect(ThreadWatchReactor, make);
