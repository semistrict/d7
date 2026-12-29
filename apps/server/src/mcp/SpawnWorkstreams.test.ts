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
  readonly createGate?: Effect.Effect<void>;
  readonly autoAssignCoordinator?: boolean;
}) => {
  const workstreams = new Map((options?.workstreams ?? []).map((entry) => [entry.id, entry]));
  const follows: Array<[string | undefined, string]> = [];
  const linkedCalls: Array<string> = [];
  const client = {
    isLinked: Effect.succeed(true),
    collectProvenance: () => Effect.succeed({ checkouts: [{ repoFullName: "acme/app" }] }),
    describeThread: (threadId: string) => Effect.succeed({ threadId, title: threadId }),
    listThreadWorkstreams: (threadId: string) =>
      Effect.sync(() =>
        [...workstreams.values()]
          .filter(({ threads }) => threads.includes(threadId))
          .map(({ id, title, status }) => ({ workstreamId: id, title, status })),
      ),
    getWorkstream: (id: string) => Effect.sync(() => ({ workstream: workstreams.get(id) })),
    createWorkstream: ({ title }: { readonly title: string }) =>
      (options?.createGate ?? Effect.void).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const caller = yield* CallingThread;
            const autoAssigned = options?.autoAssignCoordinator === true && caller !== undefined;
            const workstream = {
              id: `ws_new_${workstreams.size}`,
              title,
              status: "active",
              threads: autoAssigned ? [caller] : [],
              ...(autoAssigned ? { coordinator: { threadId: caller } } : {}),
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
  } as unknown as DockyardTaskClient.DockyardTaskClient["Service"];
  return {
    follows,
    linkedCalls,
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

it.effect(
  "skips redundant parent link when cloud already assigns the creator as coordinator",
  () => {
    const dockyard = fakeDockyard({ autoAssignCoordinator: true, refuses: PARENT });
    return Effect.gen(function* () {
      const result = yield* share({ child: child("a"), request: { title: "Checkout" } });
      expect(result.workstream).toMatchObject({ title: "Checkout", created: true });
      expect(dockyard.linkedCalls).toEqual(["thread-a"]);
      expect(dockyard.members()).toEqual([{ title: "Checkout", threads: [PARENT, "thread-a"] }]);
    }).pipe(Effect.provide(dockyard.layer));
  },
);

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
