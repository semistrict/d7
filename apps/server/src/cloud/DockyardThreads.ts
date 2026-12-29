import {
  CommandId,
  MessageId,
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
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { ThreadHold } from "@t3tools/contracts/threadHold";
import { workstreamCoordinatorAvatarSeed } from "@t3tools/contracts/workstreams";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { formatLegacyNotificationDetail } from "@t3tools/shared/orchestrationV2NotificationDetail";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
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

const COORDINATOR_NAME_MAX_CHARS = 80;
const COORDINATOR_DESCRIPTION_MAX_CHARS = 500;

function formatCoordinatorIdentity(frame: StartCoordinator) {
  const cleanTitle = frame.title.trim() || "Workstream";
  const suffix = " Coordinator";
  const maxTitleChars = Math.max(1, COORDINATOR_NAME_MAX_CHARS - suffix.length);
  const name =
    cleanTitle.length > maxTitleChars
      ? `${cleanTitle.slice(0, maxTitleChars - 1).trimEnd()}…${suffix}`
      : `${cleanTitle}${suffix}`;
  const description =
    `Coordinates workstream "${cleanTitle}" (${frame.workstreamId}): keeps tasks, checks, notes, and linked thread states accurate and drives work forward.`.slice(
      0,
      COORDINATOR_DESCRIPTION_MAX_CHARS,
    );
  return { name, description, avatarSeed: frame.avatarSeed };
}

function normalizeRepoSlug(repoSlug: string): string {
  return repoSlug
    .trim()
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "");
}

function projectMatchesFullRepoSlug(
  project: { readonly title: string; readonly workspaceRoot: string },
  repoSlug: string,
): boolean {
  const clean = normalizeRepoSlug(repoSlug);
  if (!clean) return false;
  const normalizedRoot = project.workspaceRoot
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
  return normalizedRoot.endsWith(`/${clean}`) || project.title.trim().toLowerCase() === clean;
}

function projectMatchesRepoLeaf(
  project: { readonly title: string; readonly workspaceRoot: string },
  repoSlug: string,
): boolean {
  const clean = normalizeRepoSlug(repoSlug);
  if (!clean) return false;
  const repoLeaf = clean.split("/").at(-1) ?? clean;
  const normalizedRoot = project.workspaceRoot
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
  const rootLeaf = normalizedRoot.split("/").at(-1) ?? "";
  return rootLeaf === repoLeaf || project.title.trim().toLowerCase() === repoLeaf;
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
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  let cloud: DockyardCloud | null = null;

  /**
   * One exchange with Dockyard 7 at a time per thread. Otherwise an answer could overtake the
   * reply that opens the hold it ends, and the thread would wait for good.
   */
  const exchanges = yield* KeyedLock.make<ThreadId>();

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

  const expire = Effect.fn("DockyardThreads.expire")(
    function* (threadId: ThreadId, hold: ThreadHold) {
      yield* exchanges.withLock(
        threadId,
        release(threadId, hold, {
          commandId: `server:hold-expired:${hold.id}`,
          message: {
            messageId: MessageId.make(`message:hold-expired:${hold.id}`),
            text: hold.expiredMessage,
            notice: { outcome: "failed", summary: "No answer arrived in time" },
          },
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
        .filter(({ expiresAt }) => Date.parse(expiresAt) <= now)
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
    const sequence = yield* events.latestApplicationSequence;
    const thread = yield* projections.getThreadShell(threadId);
    const { runs } =
      thread === null
        ? { runs: [] }
        : yield* projections.getThreadRecords(threadId, ["runs"], {
            latestRunLimit: REPORT_RUN_LIMIT,
          });
    const state = threadState(thread, runs);
    if (state.type !== "idle" || state.lastTurn === null) return { sequence, state, thread };
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
      recentMessageLimit: 1,
    });
    const text = Array.from(messages.at(-1)?.text.trim() ?? "")
      .slice(0, REPORT_TEXT_MAX_CHARS)
      .join("");
    return {
      sequence,
      thread,
      state:
        text === "" ? state : { ...state, lastTurn: { ...state.lastTurn, text } satisfies object },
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
    if (thread.archivedAt === null && thread.settledOverride !== "settled") {
      // The coordinator may be archiving its own workstream mid-turn.
      yield* threads.closeThread({
        action: "settle",
        commandId: CommandId.make(`server:${id}:settle`),
        threadId,
        byOwnAgent: true,
      });
    }
    return accepted(sequence);
  });

  const startCoordinator = Effect.fn("DockyardThreads.startCoordinator")(function* (
    frame: StartCoordinator,
  ) {
    const existing = yield* projections.findThread(frame.threadId);
    if (existing !== null && existing.deletedAt === null) {
      return accepted(yield* events.latestApplicationSequence);
    }
    if (!launches) return refused("This machine cannot launch threads");

    const projectStore = coordinatorEnv?.projectStore;
    const allProjects = projectStore
      ? yield* projectStore.list({ includeDeleted: false }).pipe(Effect.orElseSucceed(() => []))
      : [];
    const activeProjects = allProjects.filter((project) => project.archivedAt === null);

    let chosenProject = activeProjects.find((project) =>
      frame.projectRepos.some((repo) => projectMatchesFullRepoSlug(project, repo)),
    );
    if (!chosenProject && frame.projectRepos.length > 0) {
      const leafMatches = activeProjects.filter((project) =>
        frame.projectRepos.some((repo) => projectMatchesRepoLeaf(project, repo)),
      );
      if (leafMatches.length === 1) {
        chosenProject = leafMatches[0];
      }
    }
    // Never start a repo-scoped workstream coordinator inside an unrelated repository checkout.
    let projectId = chosenProject?.projectId ?? null;
    if (projectId === null && coordinatorEnv?.managedFolders) {
      const scratch = yield* coordinatorEnv.managedFolders.ensureScratchProject.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (scratch) projectId = scratch.projectId;
    }
    if (projectId === null && frame.projectRepos.length === 0) {
      chosenProject = activeProjects[0];
      projectId = chosenProject?.projectId ?? null;
    }
    if (projectId === null) {
      return refused("No matching project or scratch folder available to start coordinator.");
    }

    const settings = coordinatorEnv?.serverSettings
      ? yield* coordinatorEnv.serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null))
      : null;
    const providers = coordinatorEnv?.providerRegistry
      ? yield* coordinatorEnv.providerRegistry.getProviders
      : [];

    const projectSettings =
      settings && chosenProject
        ? resolveProjectSettings(settings, chosenProject.projectId, chosenProject).settings
        : null;
    const configuredSelection =
      settings && projectSettings
        ? replaceHiddenModel(
            { settings, providers },
            projectId,
            projectSettings.defaultModelSelection,
          )
        : null;
    const fallbackProvider = providers.find(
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
      { readonly state: ThreadState; readonly about: ThreadAbout | undefined }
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
    const knownHolds = new Map<ThreadId, ReadonlySet<string>>();
    let followed: ReadonlySet<ThreadId> = new Set();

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
            const { sequence, state, thread } = yield* readState(threadId);
            const about = thread === null ? undefined : aboutThread(thread, state);
            const current = { state, about };
            if (!Equal.equals(lastReports.get(threadId), current)) {
              lastReports.set(threadId, current);
              yield* send({
                type: "report",
                threadId,
                sequence,
                state,
                ...(about === undefined ? {} : { about }),
              });
            }
            if (thread !== null && about !== undefined) yield* recap(thread, state);
          }),
        ),
      );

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

    /** Tells Dockyard 7 of holds that ended here, most often because the user stopped the thread. */
    const reviewHolds = (threadId: ThreadId) =>
      reports.run(
        threadId,
        inBackground(
          threadId,
          "reviewing the holds of a thread",
          Effect.gen(function* () {
            const holdIds = yield* liveHoldIds(threadId);
            const ended = [...(knownHolds.get(threadId) ?? [])].filter((id) => !holdIds.has(id));
            if (holdIds.size === 0) knownHolds.delete(threadId);
            else knownHolds.set(threadId, holdIds);
            if (ended.length > 0) yield* send({ type: "released", threadId, holdIds: ended });
          }),
        ),
      );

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
          if (event.type === "thread.watch-updated" || knownHolds.has(event.threadId)) {
            yield* reviewHolds(event.threadId);
          }
        }),
      ),
    );
    // Catches what no thread event tells, such as retries after transient recap failures.
    yield* Effect.forkScoped(
      Effect.suspend(() => Effect.forEach(followed, report, { discard: true })).pipe(
        Effect.delay(SWEEP_INTERVAL),
        Effect.forever,
      ),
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
          const expected = new Map(
            frame.holds.map(({ threadId, holdIds }) => [threadId, new Set(holdIds)]),
          );
          for (const { id, holds } of yield* projections.getThreadsWithHolds()) {
            knownHolds.set(id, new Set(holds.map((hold) => hold.id)));
            for (const hold of holds) {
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

  return DockyardThreads.of({ serve, call });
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
