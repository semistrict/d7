import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  McpEventDefinitions,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2ThreadForkSourcePoint,
  PERSISTENT_THREAD_AVATAR_SEED_MAX_LENGTH,
  PERSISTENT_THREAD_DESCRIPTION_MAX_LENGTH,
  PERSISTENT_THREAD_NAME_MAX_LENGTH,
  PersistentThreadIdentity,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  OrchestratorMcpThreadAnswerInput,
  OrchestratorMcpThreadAnswerResult,
  OrchestratorMcpThreadAskInput,
  OrchestratorMcpThreadAskResult,
  OrchestratorMcpThreadUnwatchInput,
  OrchestratorMcpThreadUnwatchResult,
  OrchestratorMcpThreadWatchInput,
  OrchestratorMcpThreadWatchResult,
  clampedPositiveInt,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
} from "@t3tools/contracts/threadSearch";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadQuestions from "../../../cloud/ThreadQuestions.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ThreadWatchService from "../../../orchestration-v2/ThreadWatchService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpEventSubscriptions from "../../McpEventSubscriptions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, or mark a thread unread. Omit `threadId` for this thread, `snoozedUntil` to never wake. This thread settles or archives at turn end; a failed turn or queued message cancels it.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals([
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "archive",
      "unarchive",
      "mark_unread",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
  }),
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
    Schema.Struct({ archivesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
// Its own tool, so a machine with Labs → Thread groups off advertises nothing about groups.
const ThreadGroupTool = Tool.make("t3_thread_group", {
  ...commandTool,
  description:
    'Put a thread in a group, or take it out. Omit `threadId` for this thread. `group` needs `group` {id, name, icon?}: threads that share an id form one group across projects and machines. Reuse a group by passing its id, name and icon exactly as `t3_thread_list` shows them, or use a new UUID and a short topic name. For a new group, set `icon` {kind: "lucide", name, color}: the Lucide name that best fits the work (any name on lucide.dev, such as credit-card, flask-conical or rocket) and a color other groups do not use. Changing a group\'s name or icon updates one thread: apply it to every member. To organize loose threads, list with `allProjects` and group only threads that have no group. A thread in another group needs `ungroup` first.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["group", "ungroup"]),
    group: Schema.optional(ThreadGroup),
  }),
})
  .annotate(Tool.Title, "Group a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileThreadGroupsOff);

const queueEntry = Schema.Struct({
  queuedRunId: Schema.optional(RunId),
  messageId: Schema.optional(MessageId),
  delivery: Schema.optional(Schema.Literals(["queue", "on_next_turn"])),
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Manage a thread's queued turns (`queuedRunId`) and dormant `on_next_turn` messages (`messageId`). Omit `threadId` for this thread. list: delivery order, paged by `cursor` and `limit`. read: up to 16,000 chars of one. edit: replace its `text`; attachments stay on queued turns. cancel. reorder: before `beforeRunId` (or `beforeMessageId` for `on_next_turn`), or to the end with null. promote_to_steer: send a queued turn now as steering to active `targetRunId`. Writes fail once no longer queued/pending.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    messageId: Schema.optional(MessageId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true }),
    beforeMessageId: Schema.optional(Schema.NullOr(MessageId)).annotateKey({ advertiseNull: true }),
    targetRunId: Schema.optional(RunId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    Schema.Struct({ items: Schema.Array(queueEntry), nextCursor: Schema.NullOr(NonNegativeInt) }),
    queueEntry,
    OrchestrationV2DispatchCommandResult,
  ]),
}).annotate(Tool.Destructive, true);

const question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  minSelections: Schema.optional(PositiveInt),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
const PendingRequestTool = Tool.make("t3_pending_request", {
  ...commandTool,
  description:
    "Pending user questions in a thread. Omit `threadId` for this thread. list: their ids; approvals are not listed. read: one by `requestId`. respond: answer one with `answers`; this cannot approve a permission request.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  success: Schema.Union([
    Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) }),
    Schema.Struct({ requestId: RuntimeRequestId, questions: Schema.Array(question) }),
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read a thread's provider, model, and modes, or set its provider, model, and options with `modelSelection`. Omit `threadId` for this thread. Permission modes stay. Values from `orchestrator_capabilities`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "Move context between threads. Omit `threadId` for this thread. fork: copy it from `sourcePoint` (default latest stable run) into a new thread with the same setup; no turn runs yet. merge_back: merge it from `sourcePoint` into a related `targetThreadId` in the same project. status: its context transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Search active non-subagent threads by title, branch, PR, project, then messages. `projectId`: one project, else yours, else all outside a thread. Not exhaustive.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.optional(Schema.String),
        source: Schema.Literals(["title", "user", "assistant"]),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      }),
    ),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description:
    "Run one scheduled task now. Needs a full-access or default caller. Returns its thread, or null if not started. Success means started, not finished.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunQueued: ScheduledTask.fields.lastRunQueued,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SubmitOutputTool = Tool.make("t3_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data, when the message asked for one. `json`: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const McpEventsTool = Tool.make("t3_mcp_events", {
  description:
    "Manage this thread's MCP event subscriptions. discover by server, then subscribe with server, event and optional arguments. End your turn to be woken on delivery. once stops after one event. replayMs includes recent history. list shows subscriptions and errors. unsubscribe by id.",
  parameters: McpEventSubscriptions.Input,
  success: McpEventSubscriptions.Output,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    McpEventSubscriptions.McpEventSubscriptions,
  ],
})
  .annotate(Tool.Title, "Manage MCP event subscriptions")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadIdentityTool = Tool.make("t3_thread_identity", {
  description:
    "Give a thread a persistent agent identity with a name and description (injected into all other threads across every project like skills so agents can route work to it with `t3_thread_send`), update it, or remove it with `clear: true`. ONLY invoke this when the user explicitly asks to make, update, or remove a persistent agent. Omit `threadId` for this thread. Optional `avatarSeed` customizes its profile picture. `eventSubscriptions` replaces the role’s recurring MCP events ([] clears). `assumeFromThreadId` moves the identity and subscriptions to an unassigned thread in this environment.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    name: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(PERSISTENT_THREAD_NAME_MAX_LENGTH)),
    ),
    description: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(PERSISTENT_THREAD_DESCRIPTION_MAX_LENGTH)),
    ),
    avatarSeed: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(PERSISTENT_THREAD_AVATAR_SEED_MAX_LENGTH)),
    ),
    eventSubscriptions: Schema.optional(McpEventDefinitions),
    assumeFromThreadId: Schema.optional(ThreadId),
    clear: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    sequence: NonNegativeInt,
    threadId: ThreadId,
    persistentIdentity: Schema.NullOr(PersistentThreadIdentity),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Set persistent agent identity")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const ThreadWatchTool = Tool.make("t3_thread_watch", {
  description:
    "Watch and monitor one or more other T3 threads (or a thread group) reactively across turns. T3 wakes this thread on run failures/errors/interrupts, completions, pending user questions/approvals, newly linked PRs, and optional stall timeouts (`stallAfterMinutes`). Prefer this over polling with `schedule_task` or `t3_thread_wait` loops. After calling this, end your turn; watches stay on until unwatched.",
  parameters: OrchestratorMcpThreadWatchInput,
  success: OrchestratorMcpThreadWatchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadWatchService.ThreadWatchService,
  ],
})
  .annotate(Tool.Title, "Watch T3 threads")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const ThreadUnwatchTool = Tool.make("t3_thread_unwatch", {
  description:
    "Stop watching one or more T3 threads, a group, or all watched threads (`all: true`). Call before handing work back to the user.",
  parameters: OrchestratorMcpThreadUnwatchInput,
  success: OrchestratorMcpThreadUnwatchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadWatchService.ThreadWatchService,
  ],
})
  .annotate(Tool.Title, "Stop watching T3 threads")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const questionTool = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadQuestions.ThreadQuestions,
  ],
};

const ThreadAskTool = Tool.make("t3_thread_ask", {
  ...questionTool,
  description:
    "Ask another T3 thread's agent a question, on this or another machine of the same Dockyard 7 account, and wait for its answer. End your turn after asking: T3 wakes this thread with the answer. T3 reminds the other agent after every turn until it answers or dismisses, and tells you if it no longer can, so do not poll or resend. Use `t3_thread_send` when you need no answer.",
  parameters: OrchestratorMcpThreadAskInput,
  success: OrchestratorMcpThreadAskResult,
})
  .annotate(Tool.Title, "Ask a T3 thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagentsAndOutsideClients);

const ThreadAnswerTool = Tool.make("t3_thread_answer", {
  ...questionTool,
  description:
    "Answer a question another T3 thread asked this one, by the question ID in its message. That thread is blocked until you do. Pass `dismissed: true` with the reason in `answer` when you cannot or should not answer. On a question this thread asked, `dismissed: true` stops waiting for it.",
  parameters: OrchestratorMcpThreadAnswerInput,
  success: OrchestratorMcpThreadAnswerResult,
})
  .annotate(Tool.Title, "Answer a T3 thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  ThreadIdentityTool,
  McpEventsTool,
  ThreadGroupTool,
  ThreadWatchTool,
  ThreadUnwatchTool,
  ThreadAskTool,
  ThreadAnswerTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);
