import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  linkOriginIsFenced,
  sideChatContextThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpSpawnedWorkstream,
  OrchestratorMcpSpawnWorkstream,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { CallingThread } from "../cloud/dockyardApi.ts";
import * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";
import { linkThread, workstreamIn } from "../cloud/workstreamLinks.ts";
import { canShareGroup } from "../orchestration-v2/threadGroups.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

/** A launch reports its thread after this long; the workstream is still finished behind it. */
const LAUNCH_WAIT = Duration.seconds(10);
const TITLE_MAX_LENGTH = 200;
const REMEMBERED_WORKSTREAMS_MAX = 500;

const decodeWorkstreamStatus = Schema.decodeUnknownOption(
  Schema.Struct({
    workstream: Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      status: Schema.optional(Schema.String),
    }),
  }),
);

export type Spawned = OrchestratorMcpSpawnedWorkstream;

export type SpawnParent = Pick<
  OrchestrationV2ThreadShell,
  "id" | "title" | "lineage" | "delegatedFrom" | "workflowRun" | "linkOrigin"
>;

export interface SpawnInput {
  readonly scope: McpInvocationScope;
  readonly parent?: SpawnParent | undefined;
  readonly child:
    | { readonly threadId: ThreadId }
    /** In a linked environment, which only this launch can describe. */
    | {
        readonly threadId: ThreadId;
        readonly environmentId: EnvironmentId;
        readonly title: string;
      };
  readonly followLaunch?: boolean;
  readonly request: OrchestratorMcpSpawnWorkstream | undefined;
}

const isSideChatCaller = (parent: SpawnParent): boolean =>
  parent.lineage.sideChat === true &&
  parent.lineage.relationshipToParent !== "subagent" &&
  parent.lineage.workflowStep !== true &&
  parent.delegatedFrom == null &&
  parent.workflowRun == null;

export class SpawnWorkstreams extends Context.Service<
  SpawnWorkstreams,
  {
    /**
     * Puts a thread that `parent` just started in its workstream, making one for both when the
     * parent has none. Never fails: the thread is already running. Never call it for a retry.
     */
    readonly share: (input: SpawnInput) => Effect.Effect<Spawned>;
    /**
     * Remembers a workstream a caller created without joining it (such as a side chat) so
     * follow-up thread launches from that caller still join the same workstream by default.
     */
    readonly remember?: (threadId: ThreadId, workstreamId: string) => Effect.Effect<void>;
  }
>()("t3/mcp/SpawnWorkstreams") {}

const make = Effect.gen(function* () {
  const client = yield* DockyardTaskClient.DockyardTaskClient;
  const layerScope = yield* Effect.scope;
  // One launch at a time per parent, so launches that race share the workstream the first one makes.
  const parents = yield* KeyedLock.make<ThreadId>();
  const rememberedByParent = new Map<ThreadId, string>();

  const remember = (threadId: ThreadId, workstreamId: string) =>
    Effect.sync(() => {
      rememberedByParent.delete(threadId);
      if (rememberedByParent.size >= REMEMBERED_WORKSTREAMS_MAX) {
        const oldest = rememberedByParent.keys().next().value;
        if (oldest !== undefined) rememberedByParent.delete(oldest);
      }
      rememberedByParent.set(threadId, workstreamId);
    });

  const linkChild = (workstreamId: string, child: SpawnInput["child"], followLaunch?: boolean) =>
    "environmentId" in child
      ? client.linkWorkstreamThread(workstreamId, { ...child, followLaunch })
      : linkThread(client, { workstreamId, threadId: child.threadId, followLaunch });

  const activeWorkstreamFor = Effect.fn("SpawnWorkstreams.activeWorkstreamFor")(function* (
    threadId: ThreadId,
  ) {
    const joined = (yield* client.listThreadWorkstreams(threadId)).filter(
      ({ status }) => status !== "completed" && status !== "archived",
    );
    // The newest link says best what the thread works on now.
    return joined.findLast(({ status }) => status !== "paused") ?? joined.at(-1);
  });

  const resolveRemembered = Effect.fn("SpawnWorkstreams.resolveRemembered")(function* (
    parentId: ThreadId,
  ) {
    const rememberedId = rememberedByParent.get(parentId);
    if (rememberedId === undefined) return undefined;
    const reply = yield* client
      .getWorkstream(rememberedId)
      .pipe(Effect.orElseSucceed(() => undefined));
    const parsed =
      reply === undefined
        ? undefined
        : Option.getOrUndefined(decodeWorkstreamStatus(reply))?.workstream;
    if (parsed === undefined || parsed.status === "completed" || parsed.status === "archived") {
      rememberedByParent.delete(parentId);
      return undefined;
    }
    return parsed;
  });

  const createFor = Effect.fn("SpawnWorkstreams.createFor")(function* ({
    scope,
    parent,
    child,
    request,
    followLaunch,
  }: SpawnInput & { readonly parent: SpawnParent }) {
    const { checkouts } = yield* client.collectProvenance(scope);
    const repo = checkouts[0]?.repoFullName;
    const title = request?.title ?? parent.title.slice(0, TITLE_MAX_LENGTH);
    const goal = request?.goal?.trim();
    const created = workstreamIn(
      yield* client.createWorkstream({
        title,
        ...(goal ? { goal } : {}),
        ...(repo ? { projectRepos: [repo] } : {}),
      }),
    );
    if (created === undefined) return undefined;
    const parentCanJoin = canShareGroup(parent);
    // A workstream made only for these launches is worth nothing without the launched thread(s).
    const linkThreads = parentCanJoin
      ? linkThread(client, { workstreamId: created.id, threadId: parent.id }).pipe(
          Effect.andThen(linkChild(created.id, child, followLaunch)),
        )
      : linkChild(created.id, child, followLaunch);
    yield* linkThreads.pipe(
      Effect.tapError(() => client.deleteWorkstream(created.id).pipe(Effect.ignore)),
    );
    if (!parentCanJoin) {
      yield* remember(parent.id, created.id);
    }
    return { id: created.id, title: created.title, created: true };
  });

  const joinExplicit = Effect.fn("SpawnWorkstreams.joinExplicit")(function* (
    input: SpawnInput,
    workstreamId: string,
  ) {
    const { parent, child } = input;
    const workstream = workstreamIn(yield* client.getWorkstream(workstreamId));
    if (workstream === undefined) return undefined;
    if (parent !== undefined && canShareGroup(parent)) {
      const joined = (yield* client.listThreadWorkstreams(parent.id, {
        workstreamId: workstream.id,
      })).filter(({ status }) => status !== "completed" && status !== "archived");
      if (joined.length === 0) {
        yield* linkThread(client, { workstreamId: workstream.id, threadId: parent.id });
      }
    }
    yield* linkChild(workstream.id, child, parent !== undefined ? input.followLaunch : false);
    return { id: workstream.id, title: workstream.title, created: false };
  });

  const join = Effect.fn("SpawnWorkstreams.join")(function* (
    input: SpawnInput & { readonly parent: SpawnParent },
  ) {
    const { parent, child, request } = input;
    if (request?.workstreamId !== undefined) {
      return yield* joinExplicit(input, request.workstreamId);
    }
    const current = yield* activeWorkstreamFor(parent.id);
    if (current !== undefined) {
      yield* linkChild(current.workstreamId, child, input.followLaunch);
      return { id: current.workstreamId, title: current.title, created: false };
    }
    if (!canShareGroup(parent)) {
      const remembered = yield* resolveRemembered(parent.id);
      if (remembered !== undefined) {
        yield* linkChild(remembered.id, child, input.followLaunch);
        return { id: remembered.id, title: remembered.title, created: false };
      }
    }
    if (isSideChatCaller(parent) && request?.title === undefined) {
      const contextThreadId = sideChatContextThreadId(parent.lineage);
      if (contextThreadId !== null) {
        const contextWorkstream = yield* activeWorkstreamFor(contextThreadId);
        if (contextWorkstream !== undefined) {
          yield* linkChild(contextWorkstream.workstreamId, child, input.followLaunch);
          return {
            id: contextWorkstream.workstreamId,
            title: contextWorkstream.title,
            created: false,
          };
        }
      }
    }
    return yield* createFor(input);
  });

  const share = Effect.fn("SpawnWorkstreams.share")(function* (input: SpawnInput) {
    const { parent, child, request } = input;
    if (request?.related === false) return {};
    // Fenced work may not act as this machine's owner.
    if (parent?.linkOrigin !== undefined && linkOriginIsFenced(parent.linkOrigin)) return {};
    if (parent === undefined && input.scope.client?.linked === true) return {};

    const explicitWorkstreamId = request?.workstreamId;
    if (parent === undefined) {
      if (explicitWorkstreamId === undefined) return {};
    } else if (
      !canShareGroup(parent) &&
      !isSideChatCaller(parent) &&
      explicitWorkstreamId === undefined
    ) {
      // A subagent, delegated task, or workflow step without an explicit workstreamId is part of
      // another thread or run rather than a workstream thread of its own.
      return {};
    }

    if (!(yield* client.isLinked)) {
      return explicitWorkstreamId === undefined
        ? {}
        : { workstreamError: "This machine is not linked to D7." };
    }

    const runJoin =
      parent === undefined
        ? joinExplicit(input, explicitWorkstreamId!)
        : parents.withLock(parent.id, join({ ...input, parent }));

    const taskId = request?.taskId?.trim();
    const runJoinAndClaim = Effect.gen(function* () {
      const workstream = yield* runJoin;
      if (workstream === undefined) {
        return { workstreamError: "D7 returned a workstream this version cannot read." } as Spawned;
      }
      if (!taskId) {
        return { workstream } as Spawned;
      }
      const linkedEnvironmentId =
        "environmentId" in child
          ? child.environmentId
          : ((yield* client.describeThread(child.threadId))?.environmentId ?? null);
      const claimOutcome = yield* client
        .runTaskAction(workstream.id, taskId, "claim", {
          linkedThreadId: child.threadId,
          linkedEnvironmentId,
        })
        .pipe(Effect.result);
      if (Result.isFailure(claimOutcome)) {
        const { message } = claimOutcome.failure;
        yield* Effect.logWarning("Could not claim workstream task for launched thread", {
          workstreamId: workstream.id,
          taskId,
          threadId: child.threadId,
          message,
        });
        return {
          workstream,
          workstreamError: `Thread joined the workstream, but could not claim task ${taskId}: ${message}`,
        } as Spawned;
      }
      return { workstream } as Spawned;
    });

    const sharing = yield* runJoinAndClaim.pipe(
      Effect.provideService(CallingThread, parent?.id),
      Effect.result,
      Effect.forkIn(layerScope, { startImmediately: true }),
    );
    const outcome = yield* Fiber.join(sharing).pipe(Effect.timeoutOption(LAUNCH_WAIT));
    if (Option.isNone(outcome)) {
      return {
        workstreamError: taskId
          ? "D7 is slow to answer. The thread joins its workstream and claims its task later."
          : "D7 is slow to answer. The thread joins its workstream later.",
      };
    }
    if (Result.isFailure(outcome.value)) {
      const { message } = outcome.value.failure;
      yield* Effect.logWarning("Could not share a workstream with a new thread", {
        parentThreadId: parent?.id,
        threadId: child.threadId,
        message,
      });
      return { workstreamError: message };
    }
    return outcome.value.success;
  });

  return SpawnWorkstreams.of({ share, remember });
});

export const layer = Layer.effect(SpawnWorkstreams, make);

/** Does nothing on a server without Dockyard 7. */
export const shareWorkstream = Effect.fnUntraced(function* (input: SpawnInput) {
  const service = yield* Effect.serviceOption(SpawnWorkstreams);
  return Option.isNone(service) ? {} : yield* service.value.share(input);
});

/** Remembers a created workstream for a caller thread when Dockyard 7 is present. */
export const rememberWorkstream = Effect.fnUntraced(function* (
  threadId: ThreadId,
  workstreamId: string,
) {
  const service = yield* Effect.serviceOption(SpawnWorkstreams);
  if (Option.isSome(service) && service.value.remember !== undefined) {
    yield* service.value.remember(threadId, workstreamId);
  }
});
