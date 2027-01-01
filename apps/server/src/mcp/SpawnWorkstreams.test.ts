import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { CallingThread } from "../cloud/dockyardApi.ts";
import * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as SpawnWorkstreams from "./SpawnWorkstreams.ts";

const PARENT = ThreadId.make("thread-parent");
const child = (name: string) => ({ threadId: ThreadId.make(`thread-${name}`) });
const shell = {
  ...McpToolAccessTestkit.liveThreadShell(PARENT, {
    runtimeMode: "full-access",
    interactionMode: "default",
    activeRunId: null,
  }),
  title: "Rework checkout",
};
const scope = {} as McpInvocationContext.McpInvocationScope;

interface FakeWorkstream {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly threads: Array<string>;
}

/** Dockyard 7's workstreams in memory. */
const fakeDockyard = (options?: {
  readonly workstreams?: ReadonlyArray<FakeWorkstream>;
  readonly refuses?: string;
  readonly refusesClaimTaskId?: string;
  readonly createGate?: Effect.Effect<void>;
}) => {
  const workstreams = new Map((options?.workstreams ?? []).map((entry) => [entry.id, entry]));
  const follows: Array<[string | undefined, string]> = [];
  const linkedCalls: Array<string> = [];
  const createPayloads: Array<DockyardTaskClient.DockyardCreateWorkstreamPayload> = [];
  const taskActions: Array<{
    readonly workstreamId: string;
    readonly itemId: string;
    readonly action: DockyardTaskClient.WorkstreamTaskAction;
    readonly payload: Readonly<Record<string, unknown>>;
  }> = [];
  const client = {
    isLinked: Effect.succeed(true),
    collectProvenance: () => Effect.succeed({ checkouts: [{ repoFullName: "acme/app" }] }),
    describeThread: (threadId: string) =>
      Effect.succeed({ threadId, title: threadId, environmentId: EnvironmentId.make("env-local") }),
    listThreadWorkstreams: (threadId: string) =>
      Effect.sync(() =>
        [...workstreams.values()]
          .filter(({ threads }) => threads.includes(threadId))
          .map(({ id, title, status }) => ({ workstreamId: id, title, status })),
      ),
    getWorkstream: (id: string) => Effect.sync(() => ({ workstream: workstreams.get(id) })),
    createWorkstream: (payload: DockyardTaskClient.DockyardCreateWorkstreamPayload) =>
      (options?.createGate ?? Effect.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            createPayloads.push(payload);
            const workstream = {
              id: `ws_new_${workstreams.size}`,
              title: payload.title,
              status: "active",
              threads: [],
            };
            workstreams.set(workstream.id, workstream);
            return { workstream };
          }),
        ),
      ),
    deleteWorkstream: (id: string) => Effect.sync(() => workstreams.delete(id)),
    linkWorkstreamThread: (
      id: string,
      { threadId, followLaunch }: DockyardTaskClient.DockyardLinkWorkstreamThreadPayload,
    ) =>
      threadId === options?.refuses
        ? Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message: "No." }))
        : Effect.gen(function* () {
            linkedCalls.push(threadId);
            if (followLaunch) follows.push([yield* CallingThread, threadId]);
            workstreams.get(id)?.threads.push(threadId);
            return {};
          }),
    runTaskAction: (
      workstreamId: string,
      itemId: string,
      action: DockyardTaskClient.WorkstreamTaskAction,
      payload: Readonly<Record<string, unknown>>,
    ) =>
      itemId === options?.refusesClaimTaskId
        ? Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Task is already claimed by Alice.",
            }),
          )
        : Effect.sync(() => {
            taskActions.push({ workstreamId, itemId, action, payload });
            return {};
          }),
  } as unknown as DockyardTaskClient.DockyardTaskClient["Service"];
  return {
    follows,
    linkedCalls,
    createPayloads,
    taskActions,
    members: () => [...workstreams.values()].map(({ title, threads }) => ({ title, threads })),
    layer: SpawnWorkstreams.layer.pipe(
      Layer.provide(Layer.succeed(DockyardTaskClient.DockyardTaskClient, client)),
    ),
  };
};

const share = (input: Partial<SpawnWorkstreams.SpawnInput>) =>
  Effect.flatMap(SpawnWorkstreams.SpawnWorkstreams, (service) =>
    service.share({ scope, parent: shell, child: child("a"), request: undefined, ...input }),
  );

const existing = (id: string, status: string): FakeWorkstream => ({
  id,
  title: id,
  status,
  threads: [PARENT],
});

it.effect("launches that race from one thread share the one workstream the first makes", () => {
  const dockyard = fakeDockyard();
  return Effect.gen(function* () {
    const results = yield* Effect.all(
      [
        share({ child: child("a"), request: { title: "Checkout" }, followLaunch: true }),
        share({ child: child("b") }),
        share({
          followLaunch: true,
          child: { ...child("c"), environmentId: EnvironmentId.make("env-linked"), title: "C" },
        }),
      ],
      { concurrency: "unbounded" },
    );
    expect(dockyard.members()).toEqual([
      { title: "Checkout", threads: [PARENT, "thread-a", "thread-b", "thread-c"] },
    ]);
    expect(dockyard.follows).toEqual([
      [PARENT, "thread-a"],
      [PARENT, "thread-c"],
    ]);
    expect(results.map(({ workstream }) => workstream?.created)).toEqual([true, false, false]);
  }).pipe(Effect.provide(dockyard.layer));
});

it.effect("a new thread joins the workstream its parent is active in", () => {
  const dockyard = fakeDockyard({
    workstreams: [
      existing("earlier", "active"),
      existing("current", "active"),
      existing("paused", "paused"),
      existing("completed", "completed"),
    ],
  });
  return Effect.gen(function* () {
    expect(yield* share({})).toEqual({
      workstream: { id: "current", title: "current", created: false },
    });
  }).pipe(Effect.provide(dockyard.layer));
});

it.effect("separate, fenced and subagent work leaves workstreams alone", () => {
  const dockyard = fakeDockyard();
  return Effect.gen(function* () {
    expect(yield* share({ request: { related: false } })).toEqual({});
    expect(
      yield* share({
        parent: { ...shell, linkOrigin: { sessionId: "link", label: "Laptop" } as never },
      }),
    ).toEqual({});
    expect(
      yield* share({
        parent: {
          ...shell,
          lineage: { ...shell.lineage, relationshipToParent: "subagent" } as never,
        },
      }),
    ).toEqual({});
    expect(dockyard.members()).toEqual([]);
  }).pipe(Effect.provide(dockyard.layer));
});

it.effect("a workstream made for a thread that cannot join is removed again", () => {
  const dockyard = fakeDockyard({ refuses: "thread-a" });
  return Effect.gen(function* () {
    expect(yield* share({})).toEqual({ workstreamError: "No." });
    expect(dockyard.members()).toEqual([]);
  }).pipe(Effect.provide(dockyard.layer));
});

it.effect("a slow Dockyard 7 does not hold the launch, and the thread still joins", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const dockyard = fakeDockyard({ createGate: Deferred.await(gate) });
    yield* Effect.gen(function* () {
      const launch = yield* Effect.forkChild(share({ child: child("a") }), {
        startImmediately: true,
      });
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(launch)).workstream).toBeUndefined();
      yield* Deferred.succeed(gate, undefined);
      // The next launch waits its turn behind the unfinished one.
      expect((yield* share({ child: child("b") })).workstream?.created).toBe(false);
      expect(dockyard.members()).toEqual([
        { title: "Rework checkout", threads: [PARENT, "thread-a", "thread-b"] },
      ]);
    }).pipe(Effect.provide(dockyard.layer));
  }),
);

it.effect(
  "a side chat links launched threads into an explicit workstream without joining itself",
  () => {
    const mainThread = ThreadId.make("thread-main");
    const sideChat = {
      ...shell,
      id: ThreadId.make("thread-side"),
      lineage: {
        parentThreadId: mainThread,
        relationshipToParent: "fork" as const,
        rootThreadId: mainThread,
        sideChat: true,
      },
    };
    const dockyard = fakeDockyard({
      workstreams: [{ id: "ws_target", title: "Hotbed L1", status: "active", threads: [] }],
    });
    return Effect.gen(function* () {
      const result = yield* share({
        parent: sideChat,
        child: child("hotbed"),
        request: { workstreamId: "ws_target" },
        followLaunch: true,
      });
      expect(result).toEqual({
        workstream: { id: "ws_target", title: "Hotbed L1", created: false },
      });
      expect(dockyard.members()).toEqual([{ title: "Hotbed L1", threads: ["thread-hotbed"] }]);
      expect(dockyard.follows).toEqual([[sideChat.id, "thread-hotbed"]]);
    }).pipe(Effect.provide(dockyard.layer));
  },
);

it.effect(
  "a side chat shares one created workstream across parallel launches without joining itself",
  () => {
    const mainThread = ThreadId.make("thread-main");
    const sideChat = {
      ...shell,
      id: ThreadId.make("thread-side"),
      lineage: {
        parentThreadId: mainThread,
        relationshipToParent: "fork" as const,
        rootThreadId: mainThread,
        sideChat: true,
      },
    };
    const dockyard = fakeDockyard();
    return Effect.gen(function* () {
      const results = yield* Effect.all(
        [
          share({
            parent: sideChat,
            child: child("hotbed"),
            request: { title: "Hotbed L1", goal: "Run on L0" },
            followLaunch: true,
          }),
          share({
            parent: sideChat,
            child: child("falsim"),
            request: { title: "Hotbed L1", goal: "Run on L0" },
            followLaunch: true,
          }),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.map(({ workstream }) => workstream?.created)).toEqual([true, false]);
      expect(dockyard.createPayloads).toEqual([
        {
          title: "Hotbed L1",
          goal: "Run on L0",
          projectRepos: ["acme/app"],
        },
      ]);
      expect(dockyard.members()).toEqual([
        { title: "Hotbed L1", threads: ["thread-hotbed", "thread-falsim"] },
      ]);
    }).pipe(Effect.provide(dockyard.layer));
  },
);

it.effect(
  "a side chat joins a workstream it previously created or its context thread's workstream",
  () => {
    const mainThread = ThreadId.make("thread-main");
    const sideChat = {
      ...shell,
      id: ThreadId.make("thread-side"),
      lineage: {
        parentThreadId: mainThread,
        relationshipToParent: "fork" as const,
        rootThreadId: mainThread,
        sideChat: true,
      },
    };
    const dockyard = fakeDockyard({
      workstreams: [
        { id: "ws_context", title: "Context WS", status: "active", threads: [mainThread] },
        { id: "ws_created", title: "Created WS", status: "active", threads: [] },
      ],
    });
    return Effect.gen(function* () {
      // Without a remembered workstream or explicit title, inherits the context thread's workstream.
      expect(yield* share({ parent: sideChat, child: child("a") })).toEqual({
        workstream: { id: "ws_context", title: "Context WS", created: false },
      });
      // After d7_create_workstream remembers a workstream for this side chat, launches join it.
      yield* SpawnWorkstreams.rememberWorkstream(sideChat.id, "ws_created");
      expect(yield* share({ parent: sideChat, child: child("b") })).toEqual({
        workstream: { id: "ws_created", title: "Created WS", created: false },
      });
      expect(dockyard.members()).toEqual([
        { title: "Context WS", threads: [mainThread, "thread-a"] },
        { title: "Created WS", threads: ["thread-b"] },
      ]);
    }).pipe(Effect.provide(dockyard.layer));
  },
);

it.effect("explicit workstreamId links launched threads from subagents and outside callers", () => {
  const subagent = {
    ...shell,
    id: ThreadId.make("thread-sub"),
    lineage: { ...shell.lineage, relationshipToParent: "subagent" as const },
  };
  const dockyard = fakeDockyard({
    workstreams: [{ id: "ws_explicit", title: "Explicit", status: "active", threads: [] }],
  });
  return Effect.gen(function* () {
    expect(
      yield* share({
        parent: subagent,
        child: child("from-sub"),
        request: { workstreamId: "ws_explicit" },
        followLaunch: true,
      }),
    ).toEqual({
      workstream: { id: "ws_explicit", title: "Explicit", created: false },
    });
    expect(
      yield* share({
        parent: undefined,
        child: child("from-outside"),
        request: { workstreamId: "ws_explicit" },
        followLaunch: true,
      }),
    ).toEqual({
      workstream: { id: "ws_explicit", title: "Explicit", created: false },
    });
    // Linked outside callers remain fenced from touching this machine's D7 workstreams.
    expect(
      yield* share({
        scope: { client: { linked: true } } as McpInvocationContext.McpInvocationScope,
        parent: undefined,
        child: child("from-fenced"),
        request: { workstreamId: "ws_explicit" },
      }),
    ).toEqual({});
    expect(dockyard.members()).toEqual([
      { title: "Explicit", threads: ["thread-from-sub", "thread-from-outside"] },
    ]);
    expect(dockyard.follows).toEqual([[subagent.id, "thread-from-sub"]]);
  }).pipe(Effect.provide(dockyard.layer));
});

it.effect("workstream.taskId claims the task for the newly launched thread", () => {
  const dockyard = fakeDockyard({
    workstreams: [{ id: "ws_tasks", title: "Tasks WS", status: "active", threads: [PARENT] }],
  });
  return Effect.gen(function* () {
    expect(
      yield* share({
        parent: shell,
        child: {
          threadId: ThreadId.make("thread-worker"),
          environmentId: EnvironmentId.make("env-worker"),
          title: "Worker",
        },
        request: { taskId: "wsi_123" },
      }),
    ).toEqual({
      workstream: { id: "ws_tasks", title: "Tasks WS", created: false },
    });
    expect(dockyard.taskActions).toEqual([
      {
        workstreamId: "ws_tasks",
        itemId: "wsi_123",
        action: "claim",
        payload: {
          linkedThreadId: "thread-worker",
          linkedEnvironmentId: "env-worker",
        },
      },
    ]);
  }).pipe(Effect.provide(dockyard.layer));
});

it.effect("workstream.taskId reports a rejected claim alongside the joined workstream", () => {
  const dockyard = fakeDockyard({
    workstreams: [{ id: "ws_tasks", title: "Tasks WS", status: "active", threads: [PARENT] }],
    refusesClaimTaskId: "wsi_taken",
  });
  return Effect.gen(function* () {
    expect(
      yield* share({
        parent: shell,
        child: {
          threadId: ThreadId.make("thread-worker"),
          environmentId: EnvironmentId.make("env-worker"),
          title: "Worker",
        },
        request: { taskId: "wsi_taken" },
      }),
    ).toEqual({
      workstream: { id: "ws_tasks", title: "Tasks WS", created: false },
      workstreamError:
        "Thread joined the workstream, but could not claim task wsi_taken: Task is already claimed by Alice.",
    });
  }).pipe(Effect.provide(dockyard.layer));
});
