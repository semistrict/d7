import {
  CommandId,
  MessageId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  type CloudCall,
  type CloudCallResult,
  type CloudFrame,
  type Delivery,
  type DeliveryOutcome,
  type RetireCoordinator,
  type SettleThread,
  type StartCoordinator,
  launchThreadId,
  type DescribedThread,
  DOCKYARD_PROTOCOL_VERSION,
  WORKSTREAM_PR_PREFIX,
  WORKSTREAM_WATCH_PREFIX,
  type FinishedTurn,
  type MachineFrame,
  type ThreadAbout,
  type ThreadRecap,
  type ThreadState,
} from "@t3tools/contracts/dockyardProtocol";
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { threadHoldsEqual, type ThreadHold } from "@t3tools/contracts/threadHold";
import {
  formatWorkstreamCoordinatorDescription,
  formatWorkstreamCoordinatorName,
  workstreamCoordinatorAvatarSeed,
} from "@t3tools/contracts/workstreams";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isCoordinatorProviderUsable, replaceHiddenModel } from "@t3tools/shared/listedModels";
import { formatLegacyNotificationDetail } from "@t3tools/shared/orchestrationV2NotificationDetail";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { assertSendableThread, assertTargetWithinLimits } from "../mcp/threadAccess.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import { hasEndedThreadWaits } from "../orchestration-v2/threadWaits.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import {
  deferNotice,
  deliveryReadiness,
  deliveryMessageId,
  movedTo,
  threadAbout,
  threadState,
} from "./threadReport.ts";
import * as ThreadRecaps from "./ThreadRecaps.ts";

const RECONNECT_DELAY = Duration.seconds(10);
const SWEEP_INTERVAL = Duration.minutes(1);
const DEPARTING_RETRY = Duration.seconds(5);
/**
 * Counted in sweeps, not on the clock: a laptop that slept past a deadline first gets the time to
 * reconnect and hear the answer that waits for it.
 */
const OVERDUE_SWEEPS = 5;
/** Enough to see past the queued and withdrawn work around a thread's last turn. */
const REPORT_RUN_LIMIT = 50;
const REPORT_TEXT_MAX_CHARS = 20_000;
/** A thread that joins a workstream long after its last turn is not worth a model call. */
const RECAP_MAX_AGE_MS = Duration.toMillis(Duration.days(7));
const RECAP_RETRY_DELAY_MS = Duration.toMillis(Duration.minutes(5));
const RECAP_MAX_ATTEMPTS = 3;

export class DockyardUnreachableError extends Schema.TaggedError<DockyardUnreachableError>()(
  "DockyardUnreachableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Dockyard 7 could not be reached. Try again in a minute.";
  }
}

interface DockyardConnection {
  readonly send: (frame: MachineFrame) => Effect.Effect<void>;
  /** Ends when the connection does. */
  readonly frames: Stream.Stream<CloudFrame>;
}

/** Dockyard 7 as one linked machine reaches it. */
export interface DockyardCloud {
  readonly call: (call: CloudCall) => Effect.Effect<CloudCallResult, DockyardUnreachableError>;
  readonly connect: Effect.Effect<DockyardConnection, DockyardUnreachableError, Scope.Scope>;
}

/**
 * This machine's side of the thread connection to Dockyard 7: brings its messages to threads,
 * reports what the threads it follows are doing, and keeps threads waiting for what it will bring.
 */
export class DockyardThreads extends Context.Service<
  DockyardThreads,
  {
    /** Stays connected until interrupted. */
    readonly serve: (cloud: DockyardCloud) => Effect.Effect<never>;
    /** Asks something of Dockyard 7 for a thread, and holds the thread if the answer comes later. */
    readonly call: (
      threadId: ThreadId,
      call: CloudCall,
    ) => Effect.Effect<Exclude<CloudCallResult, { type: "refused" }>, OrchestratorMcpFailure>;
    /** Reconciles one thread's cloud-synced workstream holds from a cloud-confirmed snapshot. */
    readonly syncThreadHolds: (
      threadId: ThreadId,
      holds: ReadonlyArray<ThreadHold>,
      seq: number,
    ) => Effect.Effect<void>;
  }
>()("t3/cloud/DockyardThreads") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const describe = (error: unknown) =>
  userFacingDispatchErrorMessage(error) ??
  (error instanceof Error ? error.message : "D7 hit an unknown error.");

const accepted = (sequence: number): DeliveryOutcome => ({ type: "accepted", sequence });
const refused = (reason: string): DeliveryOutcome => ({ type: "refused", reason });

type Launches = Pick<
  ThreadLaunchService.ThreadLaunchService["Service"],
  "launch" | "childWorktreeRepositories" | "checkWorktreeBase"
>;
export interface CoordinatorLaunchEnv {
  readonly projectStore?: ProjectStore.ProjectStoreV2["Service"] | undefined;
  readonly serverSettings?: ServerSettings.ServerSettingsService["Service"] | undefined;
  readonly providerRegistry?: ProviderRegistry.ProviderRegistry["Service"] | undefined;
  readonly managedFolders?: ManagedProjectFolders.ManagedProjectFolders["Service"] | undefined;
  readonly pullRequestSync?: PullRequestSyncReactor.PullRequestSyncReactor["Service"] | undefined;
}

function formatCoordinatorIdentity(frame: StartCoordinator) {
  return {
    name: formatWorkstreamCoordinatorName(frame.title),
    description: formatWorkstreamCoordinatorDescription(
      frame.workstreamId,
      frame.title,
      frame.goal,
    ),
    avatarSeed: frame.avatarSeed,
  };
}

function filterLocallyWatchedPrNotice(
  text: string,
  watchedUrls: ReadonlySet<string>,
): { readonly text: string; readonly remainingCount: number; readonly hasFailure: boolean } | null {
  if (watchedUrls.size === 0) return null;
  const lines = text.split("\n");
  let sawBullet = false;
  let removedAny = false;
  const keptLines: string[] = [];
  let remainingCount = 0;
  let hasFailure = false;
  for (const line of lines) {
    const bulletMatch = /^- \[?(https?:\/\/[^\s\],)]+)\]?\s*(.*)$/i.exec(line);
    if (!bulletMatch) {
      keptLines.push(line);
      continue;
    }
    sawBullet = true;
    const url = bulletMatch[1]!.toLowerCase();
    if (watchedUrls.has(url)) {
      removedAny = true;
      continue;
    }
    remainingCount += 1;
    if (/\bfailing\b|\bchanges-requested\b|\bclosed\b/i.test(line)) {
      hasFailure = true;
    }
    keptLines.push(line);
  }
  if (!sawBullet || !removedAny) return null;
  return { text: keptLines.join("\n"), remainingCount, hasFailure };
}

export const make = Effect.fn("DockyardThreads.make")(function* (
  launches: Launches | null,
  coordinatorEnv?: CoordinatorLaunchEnv | null,
) {
  const engine = yield* Orchestrator.OrchestratorV2;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const recaps = yield* ThreadRecaps.ThreadRecaps;
  const random = yield* SecureRandom.SecureRandom;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const nextUuid = () => random.uuidV4().pipe(Effect.orDie);
  let cloud: DockyardCloud | null = null;

  /**
   * One exchange with Dockyard 7 at a time per thread. Otherwise an answer could overtake the
   * reply that opens the hold it ends, and the thread would wait for good.
   */
  const exchanges = yield* KeyedLock.make<ThreadId>();
  const holdEventsLock = yield* KeyedLock.make<ThreadId>();
  const HOLD_SYNC_RELEASE_PREFIX = "server:hold-sync-release:";
  const knownHolds = new Map<ThreadId, ReadonlySet<string>>();
  /** Exact EventIds emitted by server-driven silent hold releases so observeHoldEvent skips echoing them. */
  const suppressedWatchEventIds = new Set<string>();
  /** Local workstream cancellations waiting for a v4 cloud sync-holds confirming removal. */
  const pendingReleases = new Map<ThreadId, Set<string>>();
  /** Generation-unique workstream holds cancelled locally so queued wakes for them are refused. */
  const cancelledHoldIds = new Map<ThreadId, Set<string>>();
  /** Threads targeted by sync-holds or syncThreadHolds so empty snapshots queue cleanup behind them. */
  const syncedWorkstreamThreads = new Set<ThreadId>();
  /** Latest authoritative desired workstream holds per thread, used to retry transient dispatch errors. */
  const lastDesiredWorkstreamHolds = new Map<ThreadId, ReadonlyArray<ThreadHold>>();
  /** Threads whose last workstream hold reconciliation hit a transient error (e.g. departing move). */
  const retryReconcileThreads = new Set<ThreadId>();
  /** Highest HTTP snapshot seq applied per thread, so delayed responses cannot undo newer snapshots. */
  const perThreadHintSeq = new Map<ThreadId, number>();
  let appliedSyncSeq: number | null = null;
  let activeSend: DockyardConnection["send"] | null = null;
  let activeSupportsSyncHolds = false;

  const holdKey = (threadId: ThreadId, holdId: string) => `${threadId}:${holdId}`;
  const isWorkstreamHoldId = (holdId: string) => holdId.startsWith(WORKSTREAM_WATCH_PREFIX);

  const isDefinitiveHoldRefusal = (error: unknown): boolean => {
    if (
      typeof error !== "object" ||
      error === null ||
      !("_tag" in error) ||
      error._tag !== "OrchestratorDispatchError" ||
      !("cause" in error)
    ) {
      return false;
    }
    const cause = String(error.cause);
    return (
      cause.endsWith(" was stopped.") ||
      cause.includes("cannot wait for an answer") ||
      cause.endsWith(" is deleted.")
    );
  };

  const liveHoldIds = (threadId: ThreadId) =>
    projections
      .findThread(threadId)
      .pipe(
        Effect.map(
          (thread): ReadonlySet<string> =>
            new Set(
              thread === null || thread.deletedAt !== null
                ? []
                : (thread.holds ?? []).map(({ id }) => id),
            ),
        ),
      );

  const rememberCancelledWorkstreamHold = (threadId: ThreadId, holdId: string) => {
    let pending = pendingReleases.get(threadId);
    if (pending === undefined) {
      pending = new Set();
      pendingReleases.set(threadId, pending);
    }
    pending.add(holdId);
    let cancelled = cancelledHoldIds.get(threadId);
    if (cancelled === undefined) {
      cancelled = new Set();
      cancelledHoldIds.set(threadId, cancelled);
    }
    cancelled.add(holdId);
  };

  const recordCancelledWorkstreamHold = (threadId: ThreadId, holdId: string) => {
    rememberCancelledWorkstreamHold(threadId, holdId);
    const send = activeSend;
    return send === null || !activeSupportsSyncHolds
      ? Effect.void
      : send({ type: "released", threadId, holdIds: [holdId] });
  };

  /**
   * Observes hold transitions inline from ordered domain event payloads so a fast open + Stop
   * can never disappear before reporting, and suppresses echo strictly by exact release EventId.
   */
  const observeHoldEvent = Effect.fn("DockyardThreads.observeHoldEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    let nextIds: ReadonlySet<string>;
    switch (event.type) {
      case "thread.watch-updated":
      case "thread.archived":
      case "thread.settled":
        nextIds = new Set(
          event.payload.deletedAt !== null ? [] : (event.payload.holds ?? []).map(({ id }) => id),
        );
        break;
      case "thread.deleted":
        nextIds = new Set();
        break;
      default:
        return;
    }
    const threadId = event.threadId;
    yield* holdEventsLock.withLock(
      threadId,
      Effect.gen(function* () {
        const previous = knownHolds.get(threadId);
        if (nextIds.size === 0) knownHolds.delete(threadId);
        else knownHolds.set(threadId, nextIds);
        if (suppressedWatchEventIds.delete(event.id)) return;
        if (previous === undefined || previous.size === 0) return;
        const ended: Array<string> = [];
        for (const id of previous) {
          if (nextIds.has(id)) continue;
          if (isWorkstreamHoldId(id)) {
            rememberCancelledWorkstreamHold(threadId, id);
            if (activeSupportsSyncHolds) ended.push(id);
          } else {
            ended.push(id);
          }
        }
        if (ended.length === 0) return;
        const send = activeSend;
        if (send !== null) {
          yield* send({ type: "released", threadId, holdIds: ended });
        }
      }),
    );
  });

  // Seed knownHolds and observe hold events outside openSession so offline Stops are never missed.
  const initialHeld = yield* projections.getThreadsWithHolds().pipe(Effect.orElseSucceed(() => []));
  for (const { id, holds } of initialHeld) {
    knownHolds.set(id, new Set(holds.map((hold) => hold.id)));
  }
  yield* forkParked(
    Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
      observeHoldEvent(event).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reporting ended holds for Dockyard 7 failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
    ),
  );

  const release = (
    threadId: ThreadId,
    hold: Pick<ThreadHold, "id">,
    command: {
      readonly commandId: string;
      readonly message?: {
        readonly messageId: MessageId;
        readonly text: string;
        readonly notice?: Delivery["notice"];
        readonly sender?: Delivery["sender"];
      };
    },
  ) =>
    threads.dispatch({
      type: "thread.hold.release",
      commandId: CommandId.make(command.commandId),
      threadId,
      holdId: hold.id,
      ...(command.message === undefined
        ? {}
        : {
            message: {
              messageId: command.message.messageId,
              text: command.message.text,
              ...senderFields(command.message.sender),
              ...notificationFields(command.message.notice, command.message.text),
            },
          }),
    });

  const senderFields = (sender: Delivery["sender"]) =>
    sender === undefined
      ? {}
      : sender.environmentId === environmentId
        ? { senderThreadId: sender.threadId }
        : {
            linkedSender: {
              environmentId: sender.environmentId,
              threadId: sender.threadId,
              title: sender.title,
            },
          };

  const notificationFields = (notice: Delivery["notice"], fallbackText?: string) => {
    if (notice === undefined) return {};
    const detail =
      notice.detail?.trim() ||
      (fallbackText ? formatLegacyNotificationDetail(fallbackText) : null) ||
      undefined;
    return {
      notification: {
        source: { kind: "system" as const },
        ...notice,
        ...(detail && detail !== notice.summary ? { detail } : {}),
      },
    };
  };

  const releaseSilently = (threadId: ThreadId, hold: Pick<ThreadHold, "id">, commandId: string) =>
    holdEventsLock.withLock(
      threadId,
      Effect.gen(function* () {
        const result = yield* release(threadId, hold, { commandId });
        for (const stored of result.storedEvents) {
          if (stored.event.type === "thread.watch-updated") {
            suppressedWatchEventIds.add(stored.event.id);
          }
        }
      }),
    );

  const expire = Effect.fn("DockyardThreads.expire")(
    function* (threadId: ThreadId, hold: ThreadHold) {
      const silent = hold.expiredMessage === undefined;
      yield* exchanges.withLock(
        threadId,
        Effect.gen(function* () {
          const commandId = silent
            ? `server:hold-released:${hold.id}:${yield* nextUuid()}`
            : `server:hold-expired:${hold.id}`;
          if (silent) {
            yield* releaseSilently(threadId, hold, commandId);
            return;
          }
          yield* release(threadId, hold, {
            commandId,
            message: {
              messageId: MessageId.make(`message:hold-expired:${hold.id}`),
              text: hold.expiredMessage,
              notice: { outcome: "failed", summary: "No answer arrived in time" },
            },
          });
        }),
      );
    },
    (effect, threadId, hold) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("ending an overdue thread hold failed", {
            threadId,
            holdId: hold.id,
            cause,
          }),
        ),
      ),
  );

  const overdueSweeps = new Map<string, number>();
  const sweepHolds = Effect.fn("DockyardThreads.sweepHolds")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const overdue = (yield* projections.getThreadsWithHolds()).flatMap(({ id, holds }) =>
      holds
        .filter(({ expiresAt }) => expiresAt !== undefined && Date.parse(expiresAt) <= now)
        .map((hold) => ({ threadId: id, hold })),
    );
    const ids = new Set<string>(overdue.map(({ hold }) => hold.id));
    for (const id of overdueSweeps.keys()) {
      if (!ids.has(id)) overdueSweeps.delete(id);
    }
    for (const { threadId, hold } of overdue) {
      const sweeps = (overdueSweeps.get(hold.id) ?? 0) + 1;
      overdueSweeps.set(hold.id, sweeps);
      if (sweeps > OVERDUE_SWEEPS) yield* expire(threadId, hold);
    }
  });
  yield* forkParked(
    sweepHolds().pipe(
      Effect.catchCause((cause) => Effect.logWarning("sweeping thread holds failed", { cause })),
      Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
      Effect.asVoid,
    ),
  );

  const readState = Effect.fn("DockyardThreads.readState")(function* (threadId: ThreadId) {
    // Read first, so the state is never older than the sequence it is reported under.
    let sequence = yield* events.latestApplicationSequence;
    let thread = yield* projections.getThreadShell(threadId);
    let records =
      thread === null
        ? null
        : yield* projections.getThreadRecords(threadId, ["runs"], {
            latestRunLimit: REPORT_RUN_LIMIT,
          });
    const sameLifecycleRevision = (
      shell: OrchestrationV2ThreadShell | null,
      app: {
        readonly archivedAt: OrchestrationV2ThreadShell["archivedAt"];
        readonly deletedAt: OrchestrationV2ThreadShell["deletedAt"];
        readonly settledOverride: OrchestrationV2ThreadShell["settledOverride"];
        readonly settledAt: OrchestrationV2ThreadShell["settledAt"];
        readonly updatedAt: OrchestrationV2ThreadShell["updatedAt"];
      } | null,
    ) =>
      shell !== null &&
      app !== null &&
      Equal.equals(shell.archivedAt, app.archivedAt) &&
      Equal.equals(shell.deletedAt, app.deletedAt) &&
      shell.settledOverride === app.settledOverride &&
      Equal.equals(shell.settledAt, app.settledAt) &&
      Equal.equals(shell.updatedAt, app.updatedAt);

    if (thread !== null && records !== null && !sameLifecycleRevision(thread, records.thread)) {
      sequence = yield* events.latestApplicationSequence;
      thread = yield* projections.getThreadShell(threadId);
      records =
        thread === null
          ? null
          : yield* projections.getThreadRecords(threadId, ["runs"], {
              latestRunLimit: REPORT_RUN_LIMIT,
            });
    }
    const runs = records?.runs ?? [];
    const lifecycleActorThreadId =
      records !== null && sameLifecycleRevision(thread, records.thread)
        ? records.thread.lifecycleActorThreadId
        : undefined;
    const state = threadState(thread, runs);
    if (state.type !== "idle" || state.lastTurn === null) {
      return { sequence, state, thread, lifecycleActorThreadId };
    }
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
      recentMessageLimit: 1,
    });
    let stoppedByThreadId: ThreadId | undefined;
    if (state.lastTurn.outcome === "stopped") {
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [RunId.make(state.lastTurn.id)],
      });
      for (const item of turnItems) {
        if (item.type === "run_interrupt_request" && item.stoppedBy !== undefined) {
          stoppedByThreadId = item.stoppedBy.threadId;
        }
      }
    }
    const text = Array.from(messages.at(-1)?.text.trim() ?? "")
      .slice(0, REPORT_TEXT_MAX_CHARS)
      .join("");
    return {
      sequence,
      thread,
      lifecycleActorThreadId,
      state:
        text === "" && stoppedByThreadId === undefined
          ? state
          : {
              ...state,
              lastTurn: {
                ...state.lastTurn,
                ...(text === "" ? {} : { text }),
                ...(stoppedByThreadId === undefined ? {} : { stoppedByThreadId }),
              } satisfies object,
            },
    };
  });

  const alreadyReceived = Effect.fn("DockyardThreads.alreadyReceived")(function* (
    threadId: ThreadId,
    id: string,
  ) {
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageIds: [deliveryMessageId(id)],
    });
    return messages.length > 0;
  });

  const retireCoordinator = Effect.fn("DockyardThreads.retireCoordinator")(function* ({
    threadId,
    workstreamId,
    id,
    interrupt,
  }: RetireCoordinator) {
    const thread = yield* projections.findThread(threadId);
    // An existing agent can volunteer to coordinate without giving up its own identity.
    if (
      !thread ||
      thread.deletedAt !== null ||
      movedTo(thread) !== null ||
      thread.persistentIdentity?.avatarSeed !== workstreamCoordinatorAvatarSeed(workstreamId)
    )
      return accepted(yield* events.latestApplicationSequence);

    const { sequence } = yield* threads.dispatch({
      type: "thread.persistent-identity.set",
      commandId: CommandId.make(`server:${id}:clear`),
      threadId,
      persistentIdentity: null,
    });
    if (interrupt === true) {
      yield* threads
        .interruptThread({
          projectId: thread.projectId,
          commandId: CommandId.make(`server:${id}:interrupt`),
          threadId,
          reason: "Coordinator stopped",
        })
        .pipe(Effect.catch(() => Effect.void));
    }
    if (thread.archivedAt === null && thread.settledOverride !== "settled") {
      // When archiving, the coordinator may be closing its own workstream mid-turn.
      yield* threads.closeThread({
        action: "settle",
        commandId: CommandId.make(`server:${id}:settle`),
        threadId,
        byOwnAgent: true,
        ...(interrupt === true ? { allowInterrupted: true } : {}),
      });
    }
    return accepted(sequence);
  });

  const settleThread = Effect.fn("DockyardThreads.settleThread")(function* ({
    id,
    threadId,
    requestedAt,
  }: SettleThread) {
    const shell = yield* projections.getThreadShell(threadId);
    if (!shell || shell.deletedAt !== null || movedTo(shell) !== null) {
      return accepted(yield* events.latestApplicationSequence);
    }
    if (shell.archivedAt !== null || shell.settledOverride === "settled") {
      return accepted(yield* events.latestApplicationSequence);
    }
    // Never settle a thread that is actively running or had newer work after the close request.
    if (shell.activeRunId !== null) {
      return accepted(yield* events.latestApplicationSequence);
    }
    const requestedAtMs = requestedAt !== undefined ? Date.parse(requestedAt) : Number.NaN;
    if (Number.isFinite(requestedAtMs)) {
      const latestActivityMs = Math.max(
        shell.latestRunRequestedAt ? DateTime.toEpochMillis(shell.latestRunRequestedAt) : 0,
        shell.latestRunStartedAt ? DateTime.toEpochMillis(shell.latestRunStartedAt) : 0,
        shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : 0,
        shell.latestUserMessageAt ? DateTime.toEpochMillis(shell.latestUserMessageAt) : 0,
        shell.unsettledAt ? DateTime.toEpochMillis(shell.unsettledAt) : 0,
      );
      if (latestActivityMs > requestedAtMs) {
        return accepted(yield* events.latestApplicationSequence);
      }
    }
    yield* threads.closeThread({
      action: "settle",
      commandId: CommandId.make(`server:${id}:settle`),
      threadId,
      byOwnAgent: false,
    });
    return accepted(yield* events.latestApplicationSequence);
  });

  const startCoordinator = Effect.fn("DockyardThreads.startCoordinator")(function* (
    frame: StartCoordinator,
  ) {
    const existing = yield* projections.findThread(frame.threadId);
    if (existing !== null && existing.deletedAt === null) {
      return accepted(yield* events.latestApplicationSequence);
    }
    if (!launches) return refused("This machine cannot launch threads");

    // Workstream coordinators are not scoped to a repository checkout; they always start in scratch ("No project").
    const scratch = coordinatorEnv?.managedFolders
      ? yield* coordinatorEnv.managedFolders.ensureScratchProject.pipe(
          Effect.orElseSucceed(() => null),
        )
      : null;
    const projectId = scratch?.projectId ?? null;
    if (projectId === null) {
      return refused("No scratch folder available to start coordinator.");
    }

    const scratchProject = coordinatorEnv?.projectStore
      ? yield* coordinatorEnv.projectStore.get(projectId).pipe(
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
        )
      : null;

    const settings = coordinatorEnv?.serverSettings
      ? yield* coordinatorEnv.serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null))
      : null;
    const providers = coordinatorEnv?.providerRegistry
      ? yield* coordinatorEnv.providerRegistry.getProviders
      : [];

    const projectSettings = settings
      ? resolveProjectSettings(settings, projectId, scratchProject).settings
      : null;
    const isRunnableSelection = (selection: ModelSelection | null | undefined): boolean => {
      if (!selection) return false;
      if (providers.length === 0) return true;
      return providers.some(
        (provider) =>
          provider.instanceId === selection.instanceId &&
          isCoordinatorProviderUsable(provider) &&
          (!settings ||
            resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)),
      );
    };
    const workstreamSelection = isRunnableSelection(frame.modelSelection)
      ? (frame.modelSelection ?? null)
      : null;
    const configuredSelection = settings
      ? (replaceHiddenModel({ settings, providers }, projectId, workstreamSelection) ??
        replaceHiddenModel(
          { settings, providers },
          projectId,
          isRunnableSelection(settings.workstreamCoordinatorModelSelection)
            ? settings.workstreamCoordinatorModelSelection
            : null,
        ) ??
        replaceHiddenModel(
          { settings, providers },
          projectId,
          projectSettings?.defaultModelSelection ?? settings.defaultModelSelection,
        ))
      : workstreamSelection;
    const fallbackProvider =
      providers.find(
        (provider) =>
          isCoordinatorProviderUsable(provider) &&
          (!settings ||
            resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)) &&
          provider.models.length > 0,
      ) ??
      providers.find(
        (provider) =>
          provider.status !== "disabled" &&
          (!settings ||
            resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)) &&
          provider.models.length > 0,
      );
    const modelSelection =
      configuredSelection ??
      (fallbackProvider && fallbackProvider.models[0]
        ? {
            instanceId: fallbackProvider.instanceId,
            model: fallbackProvider.models[0].slug,
          }
        : {
            instanceId: ProviderInstanceId.make("codex"),
            model: DEFAULT_MODEL,
          });
    const runtimeMode =
      projectSettings?.defaultRuntimeMode ?? settings?.defaultRuntimeMode ?? "full-access";
    const identity = formatCoordinatorIdentity(frame);
    const commandId = CommandId.make(`server:dockyard-start-coordinator:${frame.id}`);

    const launched = yield* launches.launch({
      commandId,
      threadId: frame.threadId,
      title: identity.name,
      titleRenamed: true,
      projectId,
      modelSelection,
      runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: deliveryMessageId(frame.id),
        text: frame.prompt,
        attachments: [],
      },
      createdBy: "system",
      creationSource: "server",
    });

    yield* threads
      .dispatch({
        type: "thread.persistent-identity.set",
        commandId: CommandId.make(`server:${frame.id}:identify`),
        threadId: frame.threadId,
        persistentIdentity: {
          name: TrimmedNonEmptyString.make(identity.name),
          description: TrimmedNonEmptyString.make(identity.description),
          avatarSeed: TrimmedNonEmptyString.make(identity.avatarSeed),
        },
      })
      .pipe(Effect.catch(() => Effect.void));

    return accepted(launched.sequence ?? (yield* events.latestApplicationSequence));
  });

  const accept = Effect.fn("DockyardThreads.accept")(function* (delivery: Delivery) {
    const { threadId, releases, sender, notice, author } = delivery;
    let thread = yield* projections.findThread(threadId);
    // A move that fails leaves the thread here, and one that succeeds says where to follow it.
    while (thread?.handoff?.state === "departing") {
      yield* Effect.sleep(DEPARTING_RETRY);
      thread = yield* projections.findThread(threadId);
    }
    if (thread === null || thread.deletedAt !== null) return refused("it was deleted.");
    const home = movedTo(thread);
    if (home !== null) return { type: "moved", to: home } satisfies DeliveryOutcome;
    const commandId = `server:dockyard-delivery:${delivery.id}`;
    const messageId = deliveryMessageId(delivery.id);
    if (releases !== undefined) {
      const { sequence } = yield* release(
        threadId,
        { id: releases },
        { commandId, message: { messageId, text: delivery.text, notice, sender } },
      );
      return accepted(sequence);
    }
    if (
      (delivery.id.startsWith(WORKSTREAM_WATCH_PREFIX) ||
        delivery.id.startsWith(WORKSTREAM_PR_PREFIX)) &&
      hasEndedThreadWaits(thread)
    )
      return refused("it is no longer waiting.");
    if (delivery.holdId !== undefined) {
      if (
        cancelledHoldIds.get(threadId)?.has(delivery.holdId) ||
        pendingReleases.get(threadId)?.has(delivery.holdId)
      ) {
        return refused("it is no longer waiting.");
      }
      if (!(thread.holds ?? []).some(({ id }) => id === delivery.holdId)) {
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
          runStatuses: [],
          includeLatestExecutedRun: true,
        });
        const latestRun = runs.at(-1) ?? null;
        if (
          latestRun !== null &&
          (yield* projections.hasRunInterruptRequest(threadId, latestRun.id))
        ) {
          return refused("it is no longer waiting.");
        }
      }
    }
    let deliveryText = delivery.text;
    let deliveryNotice = notice;
    if (delivery.id.startsWith(WORKSTREAM_PR_PREFIX)) {
      const watchedUrls = new Set(
        visibleThreadPullRequests(threadPullRequestsOf(thread))
          .filter((link) => link.watch !== undefined)
          .map((link) => link.url.toLowerCase()),
      );
      const filtered = filterLocallyWatchedPrNotice(deliveryText, watchedUrls);
      if (filtered !== null) {
        if (filtered.remainingCount === 0) {
          return accepted(yield* events.latestApplicationSequence);
        }
        deliveryText = filtered.text;
        if (deliveryNotice) {
          const filteredDetail = formatLegacyNotificationDetail(deliveryText);
          deliveryNotice = {
            ...deliveryNotice,
            outcome: filtered.hasFailure ? "failed" : "updated",
            ...(filteredDetail ? { detail: filteredDetail } : {}),
          };
        }
      }
    }
    if (thread.archivedAt !== null) return refused("it was archived.");
    if (yield* alreadyReceived(threadId, delivery.id)) {
      return accepted(yield* events.latestApplicationSequence);
    }
    yield* assertSendableThread(thread, undefined);
    if (sender?.limits !== undefined) yield* assertTargetWithinLimits(sender.limits, thread);
    if (delivery.policy) {
      const shell = yield* projections.getThreadShell(threadId);
      const now = yield* Clock.currentTimeMillis;
      if (!delivery.dispatchUntil || delivery.dispatchUntil <= now) return "defer" as const;
      if (!shell) return refused("Thread unavailable");
      const ready = deliveryReadiness(shell, delivery.policy, now);
      if (ready === "defer") return "defer" as const;
      if (ready === "skip") return refused("Notification no longer applies");
      if (delivery.policy.event === "launch") {
        if (!launches) return refused("This machine cannot launch threads");
        const repositories = yield* launches.childWorktreeRepositories({
          projectId: thread.projectId,
          parentWorktreePath: thread.worktreePath,
        });
        const workspaceStrategy = {
          type: "worktree" as const,
          baseRef: delivery.policy.base,
          startFromOrigin: true,
          repositories,
        };
        yield* launches.checkWorktreeBase({
          projectId: thread.projectId,
          workspaceStrategy,
          commandId: CommandId.make(commandId),
        });
        if (delivery.dispatchUntil <= (yield* Clock.currentTimeMillis)) return "defer" as const;
        const result = yield* launches.launch({
          commandId: CommandId.make(commandId),
          threadId: launchThreadId(delivery.id),
          title: delivery.policy.title,
          titleRenamed: true,
          projectId: thread.projectId,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          ...(thread.toolOverrides ? { toolOverrides: thread.toolOverrides } : {}),
          workspaceStrategy,
          initialMessage: { messageId, text: delivery.text, attachments: [] },
          createdBy: "agent",
          creationSource: "server",
        });
        return accepted(result.sequence ?? (yield* events.latestApplicationSequence));
      }
    }
    if (author !== undefined) {
      const { sequence } = yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(commandId),
        messageId,
        threadId,
        text: deliveryText,
        ...senderFields(sender),
        ...notificationFields(deliveryNotice, deliveryText),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        context: { version: 1, author, records: [] },
        createdBy: "user",
        creationSource: "web",
      });
      return accepted(sequence);
    }
    if (deliveryNotice !== undefined && delivery.mode === "queue") {
      const { sequence } = yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(commandId),
        messageId,
        threadId,
        text: deliveryText,
        ...senderFields(sender),
        ...notificationFields(deliveryNotice, deliveryText),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      return accepted(sequence);
    }
    const { projectId } = thread;
    const send = (mode: Delivery["mode"]) =>
      threads.sendToThread({
        projectId,
        commandId: CommandId.make(`${commandId}:${mode}`),
        threadId,
        messageId,
        text: deliveryText,
        ...senderFields(sender),
        ...notificationFields(deliveryNotice, deliveryText),
        attachments: [],
        mode,
        createdBy: "agent",
        creationSource: deliveryNotice !== undefined ? "server" : "mcp",
      });
    // A turn waiting on its user takes no steer; the message then follows that turn.
    const { dispatch } = yield* send(delivery.mode).pipe(
      Effect.catchTags({ OrchestratorSteerBlockedByQuestionError: () => send("queue") }),
    );
    return accepted(dispatch.sequence);
  });

  const reconcileThreadHolds = Effect.fn("DockyardThreads.reconcileThreadHolds")(function* (
    threadId: ThreadId,
    desired: ReadonlyArray<ThreadHold>,
  ) {
    if (desired.length === 0) lastDesiredWorkstreamHolds.delete(threadId);
    else lastDesiredWorkstreamHolds.set(threadId, [...desired]);
    const thread = yield* projections.findThread(threadId);
    // A missing local thread may still be starting (e.g. coordinator auto-start); never cancel its watches.
    if (thread === null) return;
    if (thread.handoff?.state === "departing") {
      retryReconcileThreads.add(threadId);
      return;
    }
    if (thread.deletedAt !== null || hasEndedThreadWaits(thread)) {
      retryReconcileThreads.delete(threadId);
      for (const hold of desired) {
        yield* recordCancelledWorkstreamHold(threadId, hold.id);
      }
      return;
    }
    const localWs = (thread.holds ?? []).filter((hold) => isWorkstreamHoldId(hold.id));
    const activeDesired = desired.filter(
      (hold) =>
        !pendingReleases.get(threadId)?.has(hold.id) &&
        !cancelledHoldIds.get(threadId)?.has(hold.id),
    );
    const desiredIds = new Set(activeDesired.map((hold) => hold.id));
    let hadTransientError = false;
    // Remove obsolete workstream holds before opening replacements so swaps at the hold limit succeed.
    for (const local of localWs) {
      if (desiredIds.has(local.id)) continue;
      const released = yield* releaseSilently(
        threadId,
        local,
        `${HOLD_SYNC_RELEASE_PREFIX}${local.id}:${yield* nextUuid()}`,
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!released) hadTransientError = true;
    }
    for (const hold of activeDesired) {
      const existing = localWs.find((candidate) => candidate.id === hold.id);
      if (existing !== undefined && threadHoldsEqual(existing, hold)) {
        continue;
      }
      const outcome = yield* threads
        .dispatch({
          type: "thread.hold.open",
          commandId: CommandId.make(`server:hold-sync-open:${hold.id}:${yield* nextUuid()}`),
          threadId,
          hold,
        })
        .pipe(
          Effect.as("ok" as const),
          Effect.catch((error) =>
            Effect.succeed(
              isDefinitiveHoldRefusal(error) ? ("refused" as const) : ("retry" as const),
            ),
          ),
        );
      if (outcome === "refused") {
        yield* recordCancelledWorkstreamHold(threadId, hold.id);
      } else if (outcome === "retry") {
        hadTransientError = true;
      }
    }
    if (hadTransientError) retryReconcileThreads.add(threadId);
    else retryReconcileThreads.delete(threadId);
  });

  /** What Dockyard 7 has asked for over one connection. It says all of it again on the next one. */
  const openSession = Effect.fn("DockyardThreads.openSession")(function* (
    target: DockyardCloud,
    send: DockyardConnection["send"],
  ) {
    const reports = yield* KeyedLock.makeRunner<ThreadId>();
    const deliveries = yield* KeyedLock.makeRunner<ThreadId>();
    const recapWriters = yield* KeyedLock.makeRunner<ThreadId>();
    const lastReports = new Map<
      ThreadId,
      {
        readonly state: ThreadState;
        readonly about: ThreadAbout | undefined;
        readonly lifecycleActorThreadId: ThreadId | undefined;
      }
    >();
    /** The latest recap of each thread to describe. */
    const described = new Map<ThreadId, ThreadRecap | null>();
    const recappedTurns = new Map<
      ThreadId,
      {
        readonly turnId: FinishedTurn["id"];
        readonly attempts: number;
        readonly retryAt: number | null;
      }
    >();
    let followed: ReadonlySet<ThreadId> = new Set();
    activeSend = send;
    activeSupportsSyncHolds = false;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (activeSend === send) {
          activeSend = null;
          activeSupportsSyncHolds = false;
        }
      }),
    );

    const inBackground = <E>(threadId: ThreadId, what: string, effect: Effect.Effect<void, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`${what} for Dockyard 7 failed`, { threadId, cause }),
        ),
      );

    const aboutThread = (
      thread: OrchestrationV2ThreadShell,
      state: ThreadState,
    ): ThreadAbout | undefined => {
      const known = described.get(thread.id);
      if (known === undefined || thread.deletedAt !== null) return undefined;
      // Drop stale blockers and next steps once a newer turn finishes idle, until its recap lands.
      let recapForReport = known;
      if (
        known !== null &&
        state.type === "idle" &&
        state.backgroundWork !== true &&
        state.lastTurn !== null &&
        state.lastTurn.outcome !== "removed" &&
        known.turnId !== state.lastTurn.id &&
        (known.next !== null || known.blocked !== null || known.needsUser !== null)
      ) {
        recapForReport = { ...known, next: null, blocked: null, needsUser: null };
        described.set(thread.id, recapForReport);
      }
      return {
        ...threadAbout(thread),
        ...(recapForReport === null ? {} : { recap: recapForReport }),
      };
    };

    /** Writes the recap of a thread after a turn finishes, once per turn, and reports it when done. */
    const recap = Effect.fn("DockyardThreads.recap")(function* (
      thread: OrchestrationV2ThreadShell,
      state: ThreadState,
    ) {
      if (state.type !== "idle" || state.lastTurn === null) return;
      const turn = state.lastTurn;
      if (turn.outcome === "removed") return;
      if (described.get(thread.id)?.turnId === turn.id) return;
      const now = yield* Clock.currentTimeMillis;
      if (now - Date.parse(turn.endedAt) > RECAP_MAX_AGE_MS) return;
      const tracked = recappedTurns.get(thread.id);
      if (tracked?.turnId === turn.id) {
        if (tracked.retryAt === null || now < tracked.retryAt) return;
      }
      const attempts = tracked?.turnId === turn.id ? tracked.attempts + 1 : 1;
      recappedTurns.set(thread.id, { turnId: turn.id, attempts, retryAt: null });
      yield* recapWriters.run(
        thread.id,
        Effect.gen(function* () {
          const written = yield* recaps.write({
            thread,
            turn,
            previous: described.get(thread.id) ?? null,
          });
          if (!described.has(thread.id)) return;
          if (written === null) {
            if (attempts < RECAP_MAX_ATTEMPTS && recappedTurns.get(thread.id)?.turnId === turn.id) {
              const failedAt = yield* Clock.currentTimeMillis;
              recappedTurns.set(thread.id, {
                turnId: turn.id,
                attempts,
                retryAt: failedAt + RECAP_RETRY_DELAY_MS,
              });
            }
            return;
          }
          described.set(thread.id, written);
          yield* report(thread.id);
        }),
      );
    });

    const report = (threadId: ThreadId): Effect.Effect<void> =>
      reports.run(
        threadId,
        inBackground(
          threadId,
          "reporting on a thread",
          Effect.gen(function* () {
            if (!followed.has(threadId)) return;
            const { sequence, state, thread, lifecycleActorThreadId } = yield* readState(threadId);
            const about = thread === null ? undefined : aboutThread(thread, state);
            const current = { state, about, lifecycleActorThreadId };
            if (!Equal.equals(lastReports.get(threadId), current)) {
              lastReports.set(threadId, current);
              yield* send({
                type: "report",
                threadId,
                sequence,
                state,
                ...(about === undefined ? {} : { about }),
                ...(lifecycleActorThreadId === undefined ? {} : { lifecycleActorThreadId }),
              });
            }
            if (thread !== null && about !== undefined) yield* recap(thread, state);
          }),
        ),
      );

    const reconcileSyncHolds = Effect.fn("DockyardThreads.reconcileSyncHolds")(function* (
      entries: ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly holds: ReadonlyArray<ThreadHold>;
      }>,
      frameSeq: number | undefined,
    ) {
      const desiredByThread = new Map<ThreadId, Array<ThreadHold>>();
      for (const { threadId, holds } of entries) {
        const wsHolds = holds.filter((hold) => isWorkstreamHoldId(hold.id));
        if (wsHolds.length > 0) {
          desiredByThread.set(threadId, [...wsHolds]);
          syncedWorkstreamThreads.add(threadId);
        }
      }
      const localThreads = yield* projections.getThreadsWithHolds();
      const affected = new Set<ThreadId>([...desiredByThread.keys(), ...syncedWorkstreamThreads]);
      for (const { id, holds } of localThreads) {
        if (holds.some((hold) => isWorkstreamHoldId(hold.id))) affected.add(id);
      }
      for (const threadId of affected) {
        const desired = desiredByThread.get(threadId) ?? [];
        yield* deliveries.run(
          threadId,
          inBackground(
            threadId,
            "syncing workstream holds",
            exchanges.withLock(
              threadId,
              Effect.gen(function* () {
                if (
                  frameSeq !== undefined &&
                  appliedSyncSeq !== null &&
                  frameSeq < appliedSyncSeq
                ) {
                  return;
                }
                const hintSeq = perThreadHintSeq.get(threadId);
                if (frameSeq !== undefined && hintSeq !== undefined) {
                  if (frameSeq < hintSeq) return;
                  perThreadHintSeq.delete(threadId);
                }
                yield* reconcileThreadHolds(threadId, desired);
              }),
            ),
          ),
        );
      }
    });

    yield* Effect.forkScoped(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
        Effect.gen(function* () {
          if (
            event.type === "turn-item.updated" &&
            !turnItemUpdateCanEndBackgroundWork(event.payload)
          ) {
            return;
          }
          if (followed.has(event.threadId)) yield* report(event.threadId);
        }),
      ),
    );
    // Catches what no thread event tells, such as retries after transient recap or hold-sync failures.
    yield* Effect.forkScoped(
      Effect.suspend(() =>
        Effect.gen(function* () {
          yield* Effect.forEach(followed, report, { discard: true });
          if (retryReconcileThreads.size === 0) return;
          for (const threadId of retryReconcileThreads) {
            yield* deliveries.run(
              threadId,
              inBackground(
                threadId,
                "retrying workstream hold sync",
                exchanges.withLock(
                  threadId,
                  reconcileThreadHolds(threadId, lastDesiredWorkstreamHolds.get(threadId) ?? []),
                ),
              ),
            );
          }
        }),
      ).pipe(Effect.delay(SWEEP_INTERVAL), Effect.forever),
    );

    const follow = Effect.fn("DockyardThreads.follow")(function* (
      threadIds: ReadonlyArray<ThreadId>,
      describe: ReadonlyArray<DescribedThread> = [],
    ) {
      followed = new Set(threadIds);
      if (
        cloud === target &&
        coordinatorEnv?.pullRequestSync?.setExternalWatchedThreads !== undefined
      ) {
        yield* coordinatorEnv.pullRequestSync.setExternalWatchedThreads(followed);
      }
      for (const threadId of lastReports.keys()) {
        if (!followed.has(threadId)) lastReports.delete(threadId);
      }
      for (const threadId of recappedTurns.keys()) {
        if (!followed.has(threadId)) recappedTurns.delete(threadId);
      }
      const known = new Map(described);
      described.clear();
      for (const { threadId, recap: stored } of describe) {
        // A recap written here may still be on its way to the cloud.
        described.set(threadId, known.get(threadId) ?? stored);
      }
      yield* Effect.forEach(followed, report, { discard: true });
    });

    const receive = Effect.fn("DockyardThreads.receive")(function* (frame: CloudFrame) {
      switch (frame.type) {
        case "welcome": {
          lastReports.clear();
          yield* follow(frame.follow, frame.describe);
          const supportsSyncHolds = frame.syncHolds !== undefined;
          activeSupportsSyncHolds = supportsSyncHolds;
          if (supportsSyncHolds) {
            appliedSyncSeq = frame.syncHoldsSeq ?? appliedSyncSeq;
            if (frame.syncHoldsSeq !== undefined) {
              for (const [threadId, hintSeq] of perThreadHintSeq) {
                if (hintSeq <= frame.syncHoldsSeq) perThreadHintSeq.delete(threadId);
              }
            }
            // Send all pending releases to a v4 cloud before it refreshes from OrgDO, without
            // discarding them on welcome (welcome is served from cache before reconnect refresh).
            for (const [threadId, pending] of pendingReleases) {
              if (pending.size > 0) {
                yield* send({ type: "released", threadId, holdIds: [...pending] });
              }
            }
          }
          // Against a v3 cloud (syncHolds omitted), clear local workstream holds so they never
          // strand while preserving pendingReleases for the next v4 connection.
          yield* reconcileSyncHolds(frame.syncHolds ?? [], frame.syncHoldsSeq);
          const expected = new Map<ThreadId, Set<string>>();
          for (const { threadId, holdIds } of frame.holds) {
            const nonWs = holdIds.filter((id) => !isWorkstreamHoldId(id));
            if (nonWs.length > 0) expected.set(threadId, new Set(nonWs));
          }
          for (const { id, holds } of yield* projections.getThreadsWithHolds()) {
            for (const hold of holds) {
              if (isWorkstreamHoldId(hold.id)) continue;
              if (expected.get(id)?.has(hold.id) || hold.openedAt >= frame.now) continue;
              yield* deliveries.run(id, expire(id, hold));
            }
          }
          for (const [threadId, holdIds] of expected) {
            yield* deliveries.run(
              threadId,
              inBackground(
                threadId,
                "comparing the holds of a thread",
                exchanges.withLock(
                  threadId,
                  Effect.gen(function* () {
                    const live = yield* liveHoldIds(threadId);
                    const unknown = [...holdIds].filter((id) => !live.has(id));
                    if (unknown.length > 0) {
                      yield* send({ type: "released", threadId, holdIds: unknown });
                    }
                  }),
                ),
              ),
            );
          }
          return;
        }
        case "sync-holds": {
          activeSupportsSyncHolds = true;
          if (frame.seq !== undefined && appliedSyncSeq !== null && frame.seq < appliedSyncSeq) {
            return;
          }
          if (frame.seq !== undefined) appliedSyncSeq = frame.seq;
          const present = new Set<string>();
          for (const { threadId, holds } of frame.holds) {
            for (const hold of holds) present.add(holdKey(threadId, hold.id));
          }
          for (const [threadId, pending] of pendingReleases) {
            const stillPresent: Array<string> = [];
            for (const holdId of pending) {
              if (present.has(holdKey(threadId, holdId))) stillPresent.push(holdId);
              else pending.delete(holdId);
            }
            if (pending.size === 0) pendingReleases.delete(threadId);
            if (stillPresent.length > 0) {
              yield* send({ type: "released", threadId, holdIds: stillPresent });
            }
          }
          yield* reconcileSyncHolds(frame.holds, frame.seq);
          return;
        }
        case "follow":
          yield* follow(frame.threadIds, frame.describe);
          return;
        case "offer": {
          const { threadId, deliveryId, event } = frame;
          yield* deliveries.run(
            threadId,
            inBackground(
              threadId,
              "checking delivery availability",
              Effect.gen(function* () {
                const target = event === "launch" ? launchThreadId(deliveryId) : threadId;
                const shell = yield* projections.getThreadShell(threadId);
                if (
                  (target === threadId ? shell : yield* projections.findThread(target)) &&
                  (yield* alreadyReceived(target, deliveryId))
                ) {
                  yield* send({
                    type: "delivered",
                    deliveryId,
                    outcome: accepted(yield* events.latestApplicationSequence),
                  });
                  return;
                }
                const ready = !shell || !deferNotice(shell, event);
                yield* send({ type: "availability", deliveryId, ready });
              }).pipe(Effect.catch(() => send({ type: "availability", deliveryId, ready: false }))),
            ),
          );
          return;
        }
        case "retire-coordinator":
        case "start-coordinator":
        case "settle-thread":
        case "deliver": {
          const delivery = frame.type === "deliver" ? frame.delivery : frame;
          const { threadId } = delivery;
          yield* deliveries.run(
            threadId,
            inBackground(
              threadId,
              "delivering a message",
              Effect.gen(function* () {
                const outcome = yield* exchanges
                  .withLock(
                    threadId,
                    "type" in delivery
                      ? delivery.type === "start-coordinator"
                        ? startCoordinator(delivery)
                        : delivery.type === "settle-thread"
                          ? settleThread(delivery)
                          : retireCoordinator(delivery)
                      : accept(delivery),
                  )
                  .pipe(
                    Effect.catch((error) =>
                      Effect.succeed(refused(`it could not be reached: ${describe(error)}`)),
                    ),
                  );
                if (outcome === "defer") {
                  yield* send({ type: "availability", deliveryId: delivery.id, ready: false });
                  return;
                }
                yield* send({ type: "delivered", deliveryId: delivery.id, outcome });
                // Dockyard 7 trusts only reports from after the delivery, so repeat an equal one.
                lastReports.delete(threadId);
                yield* report(threadId);
              }),
            ),
          );
          return;
        }
      }
    });
    return { receive };
  });

  const connectOnce = (target: DockyardCloud) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { send, frames } = yield* target.connect;
        const { receive } = yield* openSession(target, send);
        yield* send({ type: "hello", protocol: DOCKYARD_PROTOCOL_VERSION });
        yield* Stream.runForEach(frames, receive);
      }),
    ).pipe(
      Effect.catchTags({ DockyardUnreachableError: () => Effect.void }),
      Effect.catchCause((cause) =>
        Effect.logWarning("the thread connection to Dockyard 7 failed", { cause }),
      ),
    );

  const serve: DockyardThreads["Service"]["serve"] = Effect.fn("DockyardThreads.serve")((target) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        cloud = target;
      }),
      () => connectOnce(target).pipe(Effect.andThen(Effect.sleep(RECONNECT_DELAY)), Effect.forever),
      () =>
        Effect.gen(function* () {
          if (cloud !== target) return;
          cloud = null;
          if (coordinatorEnv?.pullRequestSync?.setExternalWatchedThreads !== undefined) {
            yield* coordinatorEnv.pullRequestSync.setExternalWatchedThreads(new Set());
          }
        }),
    ),
  );

  const call: DockyardThreads["Service"]["call"] = Effect.fn("DockyardThreads.call")(
    function* (threadId, request) {
      const target = cloud;
      if (target === null) {
        return yield* failure(
          "capability_denied",
          "This needs Dockyard 7, and this machine is not linked to it. The user can link it in Settings under Connections.",
        );
      }
      const ask = (body: CloudCall) =>
        target
          .call(body)
          .pipe(Effect.mapError(({ message }) => failure("orchestration_error", message)));
      return yield* exchanges.withLock(
        threadId,
        Effect.gen(function* () {
          const result = yield* ask(request);
          switch (result.type) {
            case "refused":
              return yield* failure("invalid_request", result.message);
            case "asked": {
              const { hold } = result;
              yield* threads
                .dispatch({
                  type: "thread.hold.open",
                  commandId: CommandId.make(`server:hold-open:${hold.id}`),
                  threadId,
                  hold,
                })
                .pipe(
                  Effect.catch((error) =>
                    ask({
                      type: "answer",
                      threadId,
                      questionId: hold.id,
                      answer: "The asking thread cannot wait.",
                      dismissed: true,
                    }).pipe(
                      Effect.ignore,
                      Effect.andThen(Effect.fail(failure("invalid_request", describe(error)))),
                    ),
                  ),
                );
              return result;
            }
            case "answered":
              if (result.outcome === "withdrawn" && request.type === "answer") {
                yield* release(
                  threadId,
                  { id: request.questionId },
                  { commandId: `server:hold-withdrawn:${request.questionId}` },
                ).pipe(Effect.mapError((error) => failure("orchestration_error", describe(error))));
              }
              return result;
          }
        }),
      );
    },
  );

  const syncThreadHolds: DockyardThreads["Service"]["syncThreadHolds"] = Effect.fn(
    "DockyardThreads.syncThreadHolds",
  )(
    function* (threadId, holds, seq) {
      syncedWorkstreamThreads.add(threadId);
      yield* exchanges.withLock(
        threadId,
        Effect.gen(function* () {
          const floor = Math.max(appliedSyncSeq ?? -1, perThreadHintSeq.get(threadId) ?? -1);
          if (seq <= floor) return;
          perThreadHintSeq.set(threadId, seq);
          yield* reconcileThreadHolds(
            threadId,
            holds.filter((hold) => isWorkstreamHoldId(hold.id)),
          );
        }),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("syncing workstream holds from HTTP response failed", {
            threadId,
            cause,
          }),
        ),
      ),
  );

  return DockyardThreads.of({ serve, call, syncThreadHolds });
});

export const layer = Layer.effect(
  DockyardThreads,
  Effect.gen(function* () {
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const projectStore = Option.getOrUndefined(
      yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
    );
    const serverSettings = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    );
    const providerRegistry = Option.getOrUndefined(
      yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
    );
    const managedFolders = Option.getOrUndefined(
      yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders),
    );
    const pullRequestSync = Option.getOrUndefined(
      yield* Effect.serviceOption(PullRequestSyncReactor.PullRequestSyncReactor),
    );
    return yield* make(launches, {
      projectStore,
      serverSettings,
      providerRegistry,
      managedFolders,
      pullRequestSync,
    });
  }),
);
