import {
  OrchestratorMcpFailure,
  selectsOnlyOwnCommands,
  type OrchestratorMcpSelectInput as SelectInput,
  type OrchestratorMcpWatchTarget as Interest,
} from "@t3tools/contracts/orchestratorMcp";
import { parseWorkstreamWatchHoldId } from "@t3tools/contracts/workstreams";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { CallingThread } from "../../../cloud/dockyardApi.ts";
import { DockyardTaskClient } from "../../../cloud/DockyardTaskClient.ts";
import { ThreadWatchService } from "../../../orchestration-v2/ThreadWatchService.ts";
import { PullRequestWatchService } from "../../../pullRequest/PullRequestWatchService.ts";
import { McpEventSubscriptions } from "../../McpEventSubscriptions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import {
  alreadyEndedWatchNext,
  CHECKS_ALREADY_PASSED_WATCH_NEXT,
  snoozedUnwatchNext,
} from "../pullRequests/tools.ts";

const UNMATCHED_WAIT_CODES = {
  finished: "task_not_found_finished",
  never_listed: "task_not_found_never_listed",
  foreground_subagent: "task_owned_by_foreground_subagent",
} as const;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const selectWatches = Effect.fn("ThreadSelect.update")(function* (params: SelectInput) {
  const { scope, threads } = yield* loadCaller();
  const threadId = params.watcherThreadId ?? scope.thread?.threadId;
  if (!threadId) return yield* invalid("Pass watcherThreadId from outside a thread.");
  const own = threadId === scope.thread?.threadId;
  const events = yield* McpEventSubscriptions;
  const changes = [...(params.remove ?? []), ...(params.add ?? [])];
  if (scope.thread?.subagent && !selectsOnlyOwnCommands(params))
    return yield* invalid("Subagents can only wait for their own background commands.");
  if (changes.some((entry) => entry.source === "pr"))
    yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
      ),
    );
  if (!changes.length || changes.some((entry) => entry.source !== "pr"))
    yield* McpInvocationContext.requireMcpCapability("orchestration").pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
      ),
    );
  if (
    changes.some((entry) => entry.source === "command") &&
    !scope.capabilities.has("background-wait")
  )
    return yield* invalid("This provider cannot wait on background commands.");
  if (
    !own &&
    (params.discover || changes.some((entry) => entry.source !== "thread" && entry.source !== "pr"))
  )
    return yield* invalid("Only PR and thread watches can target a different watcher.");
  if (params.discover) {
    if (changes.length)
      return yield* invalid("Discover events separately from adding or removing watches.");
    return yield* events.manage(threadId, { action: "discover", ...params.discover });
  }
  if (!changes.length) {
    const { thread, providerThreads } = yield* threads
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(Effect.mapError(() => unavailable()));
    if (thread.deletedAt !== null) return yield* unavailable();
    return {
      watching: [
        ...(scope.capabilities.has("pull-requests") ? (thread.pullRequests ?? []) : []).flatMap(
          (link) =>
            link.watch
              ? [{ source: "pr", url: link.url, until: link.watch.until ?? "checks" }]
              : [],
        ),
        ...(thread.threadWatches ?? []).map(({ target, stallAfterMinutes, background }) => ({
          source: "thread",
          ...(target.kind === "group"
            ? { groupId: target.groupId }
            : { threadId: target.threadId }),
          stallAfterMinutes,
          background,
        })),
        ...(thread.holds ?? []).flatMap((hold) => {
          const workstream = parseWorkstreamWatchHoldId(hold.id);
          return workstream
            ? [
                {
                  source: "workstream",
                  workstreamId: workstream.workstreamId,
                  summary: hold.summary,
                },
              ]
            : [];
        }),
        ...(own
          ? [
              ...(thread.mcpEventWatches ?? []).map(
                ({ id, subscription, once, background, owner, error }) => ({
                  ...("source" in subscription ? subscription : { source: "mcp", ...subscription }),
                  id,
                  once,
                  background,
                  owner,
                  error,
                }),
              ),
              ...providerThreads.flatMap((provider) =>
                provider.id === thread.activeProviderThreadId
                  ? (provider.pendingBackgroundTasks ?? [])
                      .filter(
                        (task) =>
                          task.awaited && (task.kind === "command" || task.kind === "monitor"),
                      )
                      .map((task) => ({
                        source: "command",
                        taskIds: [task.taskId],
                        needsUserAction: task.needsUserAction,
                      }))
                  : [],
              ),
            ]
          : []),
      ],
    };
  }
  const change = Effect.fn("ThreadSelect.change")(function* (
    input: Interest,
    adding: boolean,
  ): Effect.fn.Return<
    unknown,
    OrchestratorMcpFailure,
    ThreadWatchService | Effect.Services<typeof McpToolAccess.checkCloudThreadTool>
  > {
    switch (input.source) {
      case "command": {
        return yield* threads
          .awaitBackgroundTasks({
            threadId,
            taskIds: input.taskIds,
            awaited: adding,
            needsUserAction: adding && input.needsUserAction === true,
          })
          .pipe(
            Effect.mapError((cause) => {
              const failure = new OrchestratorMcpFailure({
                code:
                  cause.reason === "unmatched" && cause.unmatchedKind !== "foreground_subagent"
                    ? "task_not_found"
                    : cause.reason === "unmatched" ||
                        cause.reason === "unsupported" ||
                        cause.reason === "user_action_unsupported"
                      ? "invalid_request"
                      : "orchestration_error",
                message: cause.message,
              });
              // Analytics also learns why nothing matched.
              return cause.unmatchedKind === undefined
                ? failure
                : Object.defineProperty(failure, ToolFailures.FailureCode, {
                    value: UNMATCHED_WAIT_CODES[cause.unmatchedKind],
                  });
            }),
          );
      }
      case "thread": {
        const watcher = yield* ThreadWatchService;
        return adding
          ? yield* watcher.watch(scope, { ...input, watcherThreadId: threadId })
          : yield* watcher.unwatch(scope, { ...input, watcherThreadId: threadId });
      }
      case "pr": {
        const service = yield* Effect.serviceOption(PullRequestWatchService);
        if (Option.isNone(service)) return yield* unavailable();
        const result = yield* service.value
          .setWatching({ threadId, target: input, watching: adding, until: input.until })
          .pipe(Effect.mapError((error) => invalid(error.message)));
        return result.state !== undefined
          ? { ...result, next: alreadyEndedWatchNext(result.state) }
          : result.checksState === "passing"
            ? { ...result, next: CHECKS_ALREADY_PASSED_WATCH_NEXT }
            : result.snoozedUntil
              ? { ...result, next: snoozedUnwatchNext(result.snoozedUntil) }
              : result;
      }
      case "workstream": {
        yield* McpToolAccess.checkCloudThreadTool;
        const client = yield* Effect.serviceOption(DockyardTaskClient);
        if (Option.isNone(client) || !scope.dockyardLinked) return yield* unavailable();
        const { source: _, ...args } = input;
        return yield* client.value
          .callThreadTool(
            "d7_select",
            adding
              ? { ...args, action: "add" }
              : { workstreamId: input.workstreamId, action: "remove" },
          )
          .pipe(
            Effect.provideService(CallingThread, threadId),
            Effect.mapError((error) => invalid(error.message)),
          );
      }
      case "mcp": {
        if (!adding && !input.id) return yield* invalid("Remove an MCP subscription by id.");
        return yield* events.manage(threadId, {
          ...input,
          action: adding ? "subscribe" : "unsubscribe",
          background: input.background ?? false,
        });
      }
      case "hotbed":
      case "timer":
        return yield* events.native(threadId, input, adding);
    }
  });
  const apply = (entries: readonly Interest[], adding: boolean) =>
    Effect.forEach(entries, (item) =>
      change(item, adding).pipe(
        Effect.map((result) => ({ source: item.source, result })),
        Effect.catch((error) =>
          changes.length === 1
            ? Effect.fail(error)
            : Effect.succeed({ source: item.source, error: error.message }),
        ),
      ),
    );
  return {
    ...(params.remove?.length ? { removed: yield* apply(params.remove, false) } : {}),
    ...(params.add?.length ? { added: yield* apply(params.add, true) } : {}),
  };
});
