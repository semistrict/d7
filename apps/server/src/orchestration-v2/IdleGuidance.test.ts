import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MINI_ORB_THREAD_ID } from "@t3tools/contracts/realtimeVoice";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { UserQuestionId, type UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ClientActivity from "../environment/ClientActivity.ts";
import * as UserQuestions from "../questions/UserQuestions.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildIdleGuidancePrompt,
  IDLE_GUIDANCE_CLAIMED_TASKS_SUMMARY,
  IDLE_GUIDANCE_PROMPT,
  IDLE_GUIDANCE_SUMMARY,
  idleGuidanceCandidate,
  idleGuidanceCommandId,
  idleGuidanceMessageId,
  type IdleGuidanceClaimedTask,
  type IdleGuidanceQuestion,
  type IdleGuidanceRecords,
  type IdleGuidanceShell,
} from "./IdleGuidance.ts";
import * as IdleGuidanceReactor from "./IdleGuidanceReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const NOW_MS = Date.parse("2026-12-29T03:40:00.000Z");
const MINUTE_MS = 60_000;
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);

const threadId = ThreadId.make("idle-guidance-thread");
const projectId = ProjectId.make("project-1");
const runId = RunId.make("run-1");
const userMessageId = MessageId.make("msg-user-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const providerSessionId = ProviderSessionId.make("provider-session-1");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function baseRecords(): {
  -readonly [Key in keyof IdleGuidanceRecords]: IdleGuidanceRecords[Key];
} {
  return {
    thread: {
      id: threadId,
      projectId,
      title: "Benchmark work",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/benchmark",
      worktreePath: "/tmp/worktree",
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-10 * MINUTE_MS),
      updatedAt: at(-1_000),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(-1_000),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId,
        rootNodeId: NodeId.make("root-node-1"),
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-2 * MINUTE_MS),
        startedAt: at(-2 * MINUTE_MS),
        completedAt: at(-1_000),
        checkpointId: CheckpointId.make("cp-1"),
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: userMessageId,
        threadId,
        runId,
        nodeId: NodeId.make("root-node-1"),
        role: "user",
        text: "Benchmark the ARM64 branch counter",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-2 * MINUTE_MS),
        updatedAt: at(-2 * MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: NodeId.make("root-node-1"),
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-10 * MINUTE_MS),
        updatedAt: at(-1_000),
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

function baseShell(overrides: Partial<IdleGuidanceShell> = {}): IdleGuidanceShell {
  return {
    activeRunId: null,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingRuntimeRequest: null,
    latestRunStopRequested: false,
    latestRunPermissionDenied: false,
    latestRunQuiet: false,
    latestRunBackgroundWake: false,
    ...overrides,
  };
}

describe("idleGuidanceCandidate", () => {
  it("selects an idle completed thread with no open PR, background work, or open questions", () => {
    const result = idleGuidanceCandidate({
      records: baseRecords(),
      shell: baseShell(),
      questions: [],
      nowMs: NOW_MS,
    });
    expect(result).toEqual({
      runId,
      providerThreadId,
      includeGeneralGuidance: true,
      claimedTasks: [],
    });
  });

  it("allows threads whose only linked pull requests are merged or closed", () => {
    const data = baseRecords();
    data.thread = {
      ...data.thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "semistrict/falsim",
          number: 29,
          url: "https://github.com/semistrict/falsim/pull/29",
          source: "created",
          linkedAt: "2026-12-29T01:00:00.000Z",
          stack: null,
          snapshot: {
            state: "merged",
            isDraft: false,
            title: "Earlier PR",
            headBranch: "old-branch",
            baseBranch: "main",
            mergedAt: "2026-12-29T02:00:00.000Z",
            closedAt: null,
            updatedAt: "2026-12-29T02:00:00.000Z",
            syncedAt: "2026-12-29T02:00:00.000Z",
          },
        },
      ],
    };
    expect(
      idleGuidanceCandidate({ records: data, shell: baseShell(), questions: [], nowMs: NOW_MS }),
    ).toEqual({
      runId,
      providerThreadId,
      includeGeneralGuidance: true,
      claimedTasks: [],
    });
  });

  it("skips when the thread has an open or unsynced pull request", () => {
    const openPr = baseRecords();
    openPr.thread = {
      ...openPr.thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "semistrict/falsim",
          number: 30,
          url: "https://github.com/semistrict/falsim/pull/30",
          source: "created",
          linkedAt: "2026-12-29T03:00:00.000Z",
          stack: null,
          snapshot: {
            state: "open",
            isDraft: false,
            title: "Open PR",
            headBranch: "t3/benchmark",
            baseBranch: "main",
            mergedAt: null,
            closedAt: null,
            updatedAt: "2026-12-29T03:39:00.000Z",
            syncedAt: "2026-12-29T03:39:00.000Z",
          },
        },
      ],
    };
    expect(
      idleGuidanceCandidate({ records: openPr, shell: baseShell(), questions: [], nowMs: NOW_MS }),
    ).toBeNull();

    const unsyncedPr = baseRecords();
    unsyncedPr.thread = {
      ...unsyncedPr.thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "semistrict/falsim",
          number: 31,
          url: "https://github.com/semistrict/falsim/pull/31",
          source: "created",
          linkedAt: "2026-12-29T03:39:00.000Z",
          stack: null,
          snapshot: null,
        },
      ],
    };
    expect(
      idleGuidanceCandidate({
        records: unsyncedPr,
        shell: baseShell(),
        questions: [],
        nowMs: NOW_MS,
      }),
    ).toBeNull();
  });

  it("skips once a guidance prompt was sent after the latest user message, then re-enables on a new user message", () => {
    const nudgedRunId = RunId.make("run-2");
    const nudgeMessageId = idleGuidanceMessageId(threadId, runId);
    const data = baseRecords();
    data.runs = [
      ...data.runs,
      {
        ...data.runs[0]!,
        id: nudgedRunId,
        ordinal: 2,
        userMessageId: nudgeMessageId,
        requestedAt: at(-500),
        startedAt: at(-400),
        completedAt: at(-100),
      },
    ];
    data.messages = [
      ...data.messages,
      {
        id: nudgeMessageId,
        threadId,
        runId: nudgedRunId,
        nodeId: NodeId.make("root-node-2"),
        role: "user",
        text: IDLE_GUIDANCE_PROMPT,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        createdAt: at(-500),
        updatedAt: at(-500),
      },
    ];
    expect(
      idleGuidanceCandidate({ records: data, shell: baseShell(), questions: [], nowMs: NOW_MS }),
    ).toBeNull();

    // Even if a later wake runs in the same cycle without a new user message, do not prompt twice.
    const wakeMessageId = MessageId.make("msg-wake-3");
    const wakeRunId = RunId.make("run-3");
    data.runs = [
      ...data.runs,
      {
        ...data.runs[0]!,
        id: wakeRunId,
        ordinal: 3,
        userMessageId: wakeMessageId,
        requestedAt: at(-80),
        startedAt: at(-70),
        completedAt: at(-20),
      },
    ];
    data.messages = [
      ...data.messages,
      {
        id: wakeMessageId,
        threadId,
        runId: wakeRunId,
        nodeId: NodeId.make("root-node-3"),
        role: "user",
        text: "Delegated task finished.",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        createdAt: at(-80),
        updatedAt: at(-80),
      },
    ];
    expect(
      idleGuidanceCandidate({ records: data, shell: baseShell(), questions: [], nowMs: NOW_MS }),
    ).toBeNull();

    // A new user message starts a fresh cycle.
    const nextUserMessageId = MessageId.make("msg-user-2");
    const nextRunId = RunId.make("run-4");
    data.runs = [
      ...data.runs,
      {
        ...data.runs[0]!,
        id: nextRunId,
        ordinal: 4,
        userMessageId: nextUserMessageId,
        requestedAt: at(-10),
        startedAt: at(-9),
        completedAt: at(-1),
      },
    ];
    data.messages = [
      ...data.messages,
      {
        id: nextUserMessageId,
        threadId,
        runId: nextRunId,
        nodeId: NodeId.make("root-node-4"),
        role: "user",
        text: "Now wire it into the guest kernel",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-10),
        updatedAt: at(-10),
      },
    ];
    expect(
      idleGuidanceCandidate({ records: data, shell: baseShell(), questions: [], nowMs: NOW_MS }),
    ).toEqual({
      runId: nextRunId,
      providerThreadId,
      includeGeneralGuidance: true,
      claimedTasks: [],
    });
  });

  it("skips when an open question exists or the user dismissed a question in the latest run", () => {
    const cases: ReadonlyArray<IdleGuidanceQuestion> = [
      { status: "pending", runId },
      { status: "unanswered", runId },
      { status: "awaiting_user", runId },
      { status: "dismissed", runId },
    ];
    for (const question of cases) {
      expect(
        idleGuidanceCandidate({
          records: baseRecords(),
          shell: baseShell(),
          questions: [question],
          nowMs: NOW_MS,
        }),
      ).toBeNull();
    }

    // Resolved questions or dismissals from earlier runs do not block.
    const earlierRunId = RunId.make("run-0");
    expect(
      idleGuidanceCandidate({
        records: baseRecords(),
        shell: baseShell(),
        questions: [
          { status: "answered", runId },
          { status: "assumed", runId },
          { status: "accepted", runId },
          { status: "dismissed", runId: earlierRunId },
        ],
        nowMs: NOW_MS,
      }),
    ).toEqual({
      runId,
      providerThreadId,
      includeGeneralGuidance: true,
      claimedTasks: [],
    });
  });

  it("includes claimed in-progress workstream tasks and prompts coordinator or PR threads once per task claim", () => {
    const claimedTask: IdleGuidanceClaimedTask = {
      workstreamId: "ws_hotbed",
      workstreamTitle: "Hotbed Fixer",
      itemId: "task_1",
      title: "Deprecate builtin hotbed-reviews skill",
      status: "in_progress",
      claimedAt: NOW_MS - 3 * MINUTE_MS,
    };

    const combined = idleGuidanceCandidate({
      records: baseRecords(),
      shell: baseShell(),
      questions: [],
      claimedTasks: [claimedTask],
      nowMs: NOW_MS,
    });
    expect(combined).toEqual({
      runId,
      providerThreadId,
      includeGeneralGuidance: true,
      claimedTasks: [claimedTask],
    });
    const combinedPrompt = buildIdleGuidancePrompt(combined!);
    expect(combinedPrompt).toContain("Deprecate builtin hotbed-reviews skill");
    expect(combinedPrompt).toContain("d7_task_action");
    expect(combinedPrompt).toContain("ask_user_question");

    // A coordinator thread with an in-progress claimed task gets a focused task reminder once.
    const coordinatorRecords = baseRecords();
    const coordThreadId = ThreadId.make("d7:coordinator:ws_hotbed:abc12345");
    coordinatorRecords.thread = {
      ...coordinatorRecords.thread,
      id: coordThreadId,
      persistentIdentity: {
        name: "Hotbed Fixer",
        description: "Fixes Hotbed issues",
        avatarSeed: "hotbed",
      },
    };
    coordinatorRecords.messages = [
      {
        ...coordinatorRecords.messages[0]!,
        threadId: coordThreadId,
        createdBy: "agent",
        creationSource: "server",
      },
    ];
    const coordResult = idleGuidanceCandidate({
      records: coordinatorRecords,
      shell: baseShell(),
      questions: [],
      claimedTasks: [
        claimedTask,
        { ...claimedTask, itemId: "task_review", status: "review" },
        { ...claimedTask, itemId: "task_done", status: "done" },
      ],
      nowMs: NOW_MS,
    });
    expect(coordResult).toEqual({
      runId,
      providerThreadId,
      includeGeneralGuidance: false,
      claimedTasks: [claimedTask],
    });
    const focusedPrompt = buildIdleGuidancePrompt(coordResult!);
    expect(focusedPrompt).toContain("Deprecate builtin hotbed-reviews skill");
    expect(focusedPrompt).toContain('action: "complete"');
    expect(focusedPrompt).toContain('action: "release"');
    expect(focusedPrompt).not.toContain("ask_user_question");

    // Once prompted after claimedAt, a later background wake does not prompt again for that task.
    const nudgeMessageId = idleGuidanceMessageId(coordThreadId, runId);
    const wakeMessageId = MessageId.make("msg-wake-2");
    const wakeRunId = RunId.make("run-wake-2");
    coordinatorRecords.runs = [
      ...coordinatorRecords.runs,
      {
        ...coordinatorRecords.runs[0]!,
        id: wakeRunId,
        ordinal: 2,
        userMessageId: wakeMessageId,
        completedAt: at(-500),
      },
    ];
    coordinatorRecords.messages = [
      ...coordinatorRecords.messages,
      {
        id: nudgeMessageId,
        threadId: coordThreadId,
        runId,
        nodeId: NodeId.make("root-node-2"),
        role: "user",
        text: focusedPrompt,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        createdAt: at(-2_000),
        updatedAt: at(-2_000),
      },
      {
        id: wakeMessageId,
        threadId: coordThreadId,
        runId: wakeRunId,
        nodeId: NodeId.make("root-node-3"),
        role: "user",
        text: "Workstream update",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        createdAt: at(-1_000),
        updatedAt: at(-1_000),
      },
    ];
    expect(
      idleGuidanceCandidate({
        records: coordinatorRecords,
        shell: baseShell(),
        questions: [],
        claimedTasks: [claimedTask],
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // Even if cloud claimedAt is 5 minutes ahead of the local clock, mentioning itemId suppresses repeats.
    expect(
      idleGuidanceCandidate({
        records: coordinatorRecords,
        shell: baseShell(),
        questions: [],
        claimedTasks: [{ ...claimedTask, claimedAt: NOW_MS + 5 * MINUTE_MS }],
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // Claiming a newer task after the prior guidance message is eligible once for the new task.
    const newerTask: IdleGuidanceClaimedTask = {
      ...claimedTask,
      itemId: "task_2",
      title: "Fix retry loop",
      claimedAt: NOW_MS - 1_500,
    };
    expect(
      idleGuidanceCandidate({
        records: coordinatorRecords,
        shell: baseShell(),
        questions: [],
        claimedTasks: [claimedTask, newerTask],
        nowMs: NOW_MS,
      }),
    ).toEqual({
      runId: wakeRunId,
      providerThreadId,
      includeGeneralGuidance: false,
      claimedTasks: [newerTask],
    });
  });

  it("skips special thread types, plan mode, background work, user-stopped, scheduled, compaction, and replay runs", () => {
    const checkNull = (
      mutate: (data: ReturnType<typeof baseRecords>) => IdleGuidanceShell | void,
    ) => {
      const data = baseRecords();
      const shell = mutate(data) ?? baseShell();
      expect(
        idleGuidanceCandidate({ records: data, shell, questions: [], nowMs: NOW_MS }),
      ).toBeNull();
    };

    checkNull((data) => {
      data.thread = {
        ...data.thread,
        lineage: {
          rootThreadId: ThreadId.make("parent"),
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
        },
      };
    });
    checkNull((data) => {
      data.thread = {
        ...data.thread,
        lineage: { ...data.thread.lineage, sideChat: true },
      };
    });
    checkNull((data) => {
      data.thread = { ...data.thread, id: MINI_ORB_THREAD_ID };
    });
    checkNull((data) => {
      data.thread = { ...data.thread, id: ThreadId.make("d7:coordinator:ws_1:abc12345") };
    });
    checkNull((data) => {
      data.thread = {
        ...data.thread,
        persistentIdentity: {
          name: "Minder",
          description: "Watches threads",
          avatarSeed: "minder",
        },
      };
    });
    checkNull((data) => {
      data.thread = { ...data.thread, interactionMode: "plan" };
    });
    checkNull(() => baseShell({ hasActionableProposedPlan: true }));
    checkNull(() => baseShell({ latestRunStopRequested: true }));
    checkNull(() => baseShell({ latestRunPermissionDenied: true }));
    checkNull(() => baseShell({ pendingGuestMessageCount: 1 }));
    checkNull((data) => {
      data.thread = { ...data.thread, archivedAt: at(-500) };
    });
    checkNull((data) => {
      data.thread = { ...data.thread, settledOverride: "settled" };
    });
    checkNull((data) => {
      data.thread = { ...data.thread, snoozedUntil: at(MINUTE_MS) };
    });
    checkNull((data) => {
      data.providerThreads = [
        { ...data.providerThreads[0]!, driver: ProviderDriverKind.make("replay") },
      ];
    });
    checkNull((data) => {
      data.messages = [{ ...data.messages[0]!, scheduledTaskId: ScheduledTaskId.make("task-1") }];
    });
    checkNull((data) => {
      data.messages = [{ ...data.messages[0]!, text: IDLE_COMPACTION_TEXT }];
    });
    checkNull((data) => {
      data.providerThreads = [
        {
          ...data.providerThreads[0]!,
          pendingBackgroundTasks: [
            {
              taskId: "subagent-1",
              kind: "subagent",
              description: "Background researcher",
            },
          ],
        },
      ];
    });
  });
});

describe("IdleGuidanceReactor", () => {
  function makeTestLayer(options: {
    readonly settings?: Partial<ServerSettingsValue>;
    readonly records?: IdleGuidanceRecords;
    readonly shell?: IdleGuidanceShell | null;
    readonly questions?: ReadonlyArray<UserQuestionRecord>;
    readonly onGetThreadRecords?: () => Effect.Effect<void>;
    readonly hasMcpSession?: boolean;
    readonly hasPendingWake?: boolean;
    readonly owesBackgroundWake?: boolean;
    readonly unsettledCheckpoint?: boolean;
    readonly delayMs?: number;
    readonly claimedTasks?: ReadonlyArray<IdleGuidanceClaimedTask>;
    readonly dispatched: Array<OrchestrationV2Command>;
    readonly eventsPubSub: PubSub.PubSub<OrchestrationV2DomainEvent>;
  }) {
    const records = options.records ?? baseRecords();
    const shell = options.shell === undefined ? baseShell() : options.shell;
    const settingsValue: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      ...options.settings,
    };

    const orchestratorLayer = Layer.succeed(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        streamReactorEvents: () => Stream.fromPubSub(options.eventsPubSub),
        hasUnsettledCheckpointCapture: () => Effect.succeed(options.unsettledCheckpoint ?? false),
        dispatch: (command: OrchestrationV2Command) =>
          Effect.sync(() => {
            options.dispatched.push(command);
            return { storedEvents: [], replayed: false };
          }),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
    );

    const projectionLayer = Layer.succeed(
      ProjectionStore.ProjectionStoreV2,
      ProjectionStore.ProjectionStoreV2.of({
        getThread: () => Effect.succeed(records.thread),
        getThreadRecords: () =>
          options.onGetThreadRecords === undefined
            ? Effect.succeed(records)
            : options.onGetThreadRecords().pipe(Effect.as(records)),
        getThreadShell: () => Effect.succeed(shell),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    );

    const settingsLayer = Layer.succeed(
      ServerSettings.ServerSettingsService,
      ServerSettings.ServerSettingsService.of({
        getSettings: Effect.succeed(settingsValue),
      } as unknown as ServerSettings.ServerSettingsService["Service"]),
    );

    const providerSessionsLayer = Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        get: () =>
          Effect.succeedSome({
            owesBackgroundWake: () => Effect.succeed(options.owesBackgroundWake ?? false),
          } as never),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
    );

    const mcpSessionsLayer = Layer.succeed(
      McpProviderSessions.McpProviderSessions,
      McpProviderSessions.McpProviderSessions.of({
        read: () =>
          Effect.succeed(
            options.hasMcpSession === false
              ? undefined
              : {
                  threadId,
                  providerInstanceId: instanceId,
                  providerSessionId: "mcp-session-1",
                  endpoint: "http://127.0.0.1:1234/mcp",
                  authorizationHeader: "Bearer token",
                  hasPendingWake: Effect.succeed(options.hasPendingWake ?? false),
                },
          ),
      } as unknown as McpProviderSessions.McpProviderSessions["Service"]),
    );

    const userQuestionsLayer = Layer.succeed(
      UserQuestions.UserQuestions,
      UserQuestions.UserQuestions.of({
        list: () => Effect.succeed({ questions: options.questions ?? [] }),
      } as unknown as UserQuestions.UserQuestions["Service"]),
    );

    const baseLayer = Layer.mergeAll(
      orchestratorLayer,
      projectionLayer,
      settingsLayer,
      providerSessionsLayer,
      mcpSessionsLayer,
      userQuestionsLayer,
      ...(options.delayMs === undefined
        ? []
        : [Layer.succeed(IdleGuidanceReactor.IdleGuidanceDelayMs, options.delayMs)]),
      ...(options.claimedTasks === undefined
        ? []
        : [
            Layer.succeed(IdleGuidanceReactor.IdleGuidanceClaimedTasksLoader, () =>
              Effect.succeed(options.claimedTasks ?? []),
            ),
          ]),
    );

    return IdleGuidanceReactor.layer.pipe(
      Layer.provide(baseLayer),
      Layer.provideMerge(ClientActivity.layer),
    );
  }

  it.effect(
    "prompts once after the default 2-minute inactivity delay when enabled and eligible",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const dispatched: Array<OrchestrationV2Command> = [];
        const eventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const data = baseRecords();

        yield* Effect.gen(function* () {
          const reactor = yield* IdleGuidanceReactor.IdleGuidanceReactor;
          yield* reactor.start();
          yield* Effect.yieldNow;

          yield* PubSub.publish(eventsPubSub, {
            id: EventId.make("evt-completed-1"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          });
          yield* TestClock.adjust("119 seconds");
          expect(dispatched).toHaveLength(0);

          yield* TestClock.adjust("1 second");
          expect(dispatched).toHaveLength(1);
          const cmd = dispatched[0]!;
          expect(cmd.type).toBe("message.dispatch");
          if (cmd.type === "message.dispatch") {
            expect(cmd.commandId).toBe(idleGuidanceCommandId(threadId, runId));
            expect(cmd.messageId).toBe(idleGuidanceMessageId(threadId, runId));
            expect(cmd.text).toBe(IDLE_GUIDANCE_PROMPT);
            expect(cmd.createdBy).toBe("agent");
            expect(cmd.creationSource).toBe("server");
            expect(cmd.dispatchMode).toEqual({ type: "start_immediately" });
            expect(cmd.notification).toEqual({
              source: { kind: "system" },
              outcome: "updated",
              summary: IDLE_GUIDANCE_SUMMARY,
              detail: IDLE_GUIDANCE_PROMPT,
            });
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(makeTestLayer({ dispatched, eventsPubSub, records: data })),
        );
      }),
  );

  it.effect(
    "resets the 2-minute timer on thread interaction, preserves pre-hide input, and ignores timestamp-less renewals or other threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const dispatched: Array<OrchestrationV2Command> = [];
        const eventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const data = baseRecords();

        yield* Effect.gen(function* () {
          const reactor = yield* IdleGuidanceReactor.IdleGuidanceReactor;
          const activity = yield* ClientActivity.ClientActivity;
          yield* reactor.start();
          yield* Effect.yieldNow;

          yield* PubSub.publish(eventsPubSub, {
            id: EventId.make("evt-completed-1"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          });

          // Fresh interaction on this thread at t=60s resets the deadline to t=180s.
          yield* TestClock.adjust("60 seconds");
          yield* activity.reportClientActivity("client-1", true, 0, {
            hasInteractionTimestamp: true,
            threadInteractions: [{ threadId, idleMs: 0 }],
          });

          // A hidden transition at t=150s that carries a fresh interaction timestamp must still
          // reset the deadline to t=270s.
          yield* TestClock.adjust("90 seconds");
          expect(dispatched).toHaveLength(0);
          yield* activity.reportClientActivity("client-1", false, 0, {
            hasInteractionTimestamp: true,
            threadInteractions: [{ threadId, idleMs: 0 }],
          });

          // A stale hidden heartbeat at t=225s reporting the t=150s interaction (idleMs=75s)
          // must NOT reset the deadline.
          yield* TestClock.adjust("75 seconds");
          yield* activity.reportClientActivity("client-1", false, 75_000, {
            hasInteractionTimestamp: true,
            threadInteractions: [{ threadId, idleMs: 75_000 }],
          });

          // A timestamp-less lease renewal (e.g. idle mobile heartbeat) must NOT reset it.
          yield* activity.reportClientActivity("mobile-1", true, 0);

          // Activity on a different thread must NOT reset this thread's timer.
          yield* activity.recordActivity("client-2", ThreadId.make("other-thread"));
          yield* activity.reportClientActivity("client-2", true, 0, {
            hasInteractionTimestamp: true,
            threadInteractions: [{ threadId: ThreadId.make("other-thread"), idleMs: 0 }],
          });

          // t=269s: still within 2 minutes of the t=150s interaction.
          yield* TestClock.adjust("44 seconds");
          expect(dispatched).toHaveLength(0);

          // t=270s: 2 full minutes after the last real interaction on this thread.
          yield* TestClock.adjust("1 second");
          expect(dispatched).toHaveLength(1);
        }).pipe(
          Effect.scoped,
          Effect.provide(makeTestLayer({ dispatched, eventsPubSub, records: data })),
        );
      }),
  );

  it.effect(
    "rechecks thread activity after async eligibility reads and defers dispatch if input arrived",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const dispatched: Array<OrchestrationV2Command> = [];
        const eventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const data = baseRecords();
        const firstReadStarted = yield* Deferred.make<void>();
        const releaseFirstRead = yield* Deferred.make<void>();
        let readCount = 0;

        yield* Effect.gen(function* () {
          const reactor = yield* IdleGuidanceReactor.IdleGuidanceReactor;
          const activity = yield* ClientActivity.ClientActivity;
          yield* reactor.start();
          yield* Effect.yieldNow;

          yield* PubSub.publish(eventsPubSub, {
            id: EventId.make("evt-completed-1"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          });

          // Reach initial 2m deadline; eligibility read pauses in flight.
          yield* TestClock.adjust("120 seconds");
          yield* Deferred.await(firstReadStarted);

          // User interacts on the thread while the async read is in flight.
          yield* activity.recordActivity("client-1", threadId);
          yield* Deferred.succeed(releaseFirstRead, undefined);
          yield* Effect.yieldNow;
          expect(dispatched).toHaveLength(0);

          // Another 119s later: still waiting out the reset 2-minute window.
          yield* TestClock.adjust("119 seconds");
          expect(dispatched).toHaveLength(0);

          // At t=240s: 2 full minutes after the in-flight interaction, now dispatches.
          yield* TestClock.adjust("1 second");
          expect(dispatched).toHaveLength(1);
          expect(readCount).toBe(2);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeTestLayer({
              dispatched,
              eventsPubSub,
              records: data,
              onGetThreadRecords: () => {
                readCount += 1;
                if (readCount === 1) {
                  return Deferred.succeed(firstReadStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirstRead)),
                  );
                }
                return Effect.void;
              },
            }),
          ),
        );
      }),
  );

  it.effect("cancels the pending prompt when a new run starts during the settle window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const dispatched: Array<OrchestrationV2Command> = [];
      const eventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const data = baseRecords();

      yield* Effect.gen(function* () {
        const reactor = yield* IdleGuidanceReactor.IdleGuidanceReactor;
        yield* reactor.start();
        yield* Effect.yieldNow;

        yield* PubSub.publish(eventsPubSub, {
          id: EventId.make("evt-completed-1"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: at(),
          payload: data.runs[0]!,
        });
        yield* TestClock.adjust("30 seconds");

        yield* PubSub.publish(eventsPubSub, {
          id: EventId.make("evt-new-run"),
          type: "run.created",
          threadId,
          runId: RunId.make("run-2"),
          occurredAt: at(30_000),
          payload: { ...data.runs[0]!, id: RunId.make("run-2"), ordinal: 2, status: "starting" },
        });
        yield* TestClock.adjust("3 minutes");
        expect(dispatched).toHaveLength(0);
      }).pipe(
        Effect.scoped,
        Effect.provide(makeTestLayer({ dispatched, eventsPubSub, records: data })),
      );
    }),
  );

  it.effect(
    "skips when setting is off, MCP is absent, a wake is pending, or an open question exists",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const scenarios = [
          { settings: { promptIdleAgentsForGuidance: false } },
          { hasMcpSession: false },
          { hasPendingWake: true },
          { owesBackgroundWake: true },
          {
            unsettledCheckpoint: true,
            records: {
              ...baseRecords(),
              runs: [{ ...baseRecords().runs[0]!, checkpointId: null }],
            },
          },
          {
            questions: [
              {
                id: UserQuestionId.make("uq:1"),
                threadId,
                projectId,
                threadTitle: "Benchmark work",
                runId,
                nodeId: NodeId.make("root-node-1"),
                requestId: null,
                status: "awaiting_user" as const,
                questions: [],
                waitingReason: "Waiting on confirmation",
                assumption: null,
                answer: null,
                acceptedAt: null,
                dismissedAt: null,
                createdAt: "2026-12-29T03:39:00.000Z",
                updatedAt: "2026-12-29T03:39:00.000Z",
              },
            ],
          },
        ];

        for (const scenario of scenarios) {
          const dispatched: Array<OrchestrationV2Command> = [];
          const eventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
          yield* Effect.gen(function* () {
            const reactor = yield* IdleGuidanceReactor.IdleGuidanceReactor;
            yield* reactor.evaluateCompletedRun(threadId, runId);
            expect(dispatched).toHaveLength(0);
          }).pipe(
            Effect.provide(makeTestLayer({ ...scenario, delayMs: 0, dispatched, eventsPubSub })),
          );
        }
      }),
  );

  it.effect(
    "prompts a coordinator thread once with claimed task guidance when it stops with an in-progress task",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const dispatched: Array<OrchestrationV2Command> = [];
        const eventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const data = baseRecords();
        data.thread = {
          ...data.thread,
          persistentIdentity: {
            name: "Hotbed Fixer",
            description: "Fixes Hotbed issues",
            avatarSeed: "hotbed",
          },
        };
        const claimedTask: IdleGuidanceClaimedTask = {
          workstreamId: "ws_hotbed",
          workstreamTitle: "Hotbed Fixer",
          itemId: "task_1",
          title: "Deprecate builtin hotbed-reviews skill",
          status: "in_progress",
          claimedAt: NOW_MS - 3 * MINUTE_MS,
        };

        yield* Effect.gen(function* () {
          const reactor = yield* IdleGuidanceReactor.IdleGuidanceReactor;
          yield* reactor.evaluateCompletedRun(threadId, runId);
          expect(dispatched).toHaveLength(1);
          const cmd = dispatched[0]!;
          expect(cmd.type).toBe("message.dispatch");
          if (cmd.type === "message.dispatch") {
            expect(cmd.text).toContain("Deprecate builtin hotbed-reviews skill");
            expect(cmd.text).toContain("d7_task_action");
            expect(cmd.notification?.summary).toBe(IDLE_GUIDANCE_CLAIMED_TASKS_SUMMARY);
          }
        }).pipe(
          Effect.provide(
            makeTestLayer({
              records: data,
              claimedTasks: [claimedTask],
              delayMs: 0,
              dispatched,
              eventsPubSub,
            }),
          ),
        );
      }),
  );
});
