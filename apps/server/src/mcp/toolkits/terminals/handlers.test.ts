// The terminal tools through their real access declarations and ThreadTerminals, over a recorded manager.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { TerminalSessionSnapshot } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as TerminalLayoutBroker from "../../../terminal/TerminalLayoutBroker.ts";
import * as ThreadTerminals from "../../../terminal/ThreadTerminals.ts";
import { ThreadWorktreeRestore } from "../../../workspace/restoreMissingWorktree.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as TerminalHandlers from "./handlers.ts";
import { TerminalToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:terminals");
const terminalId = "term-1";

const snapshot: TerminalSessionSnapshot = {
  threadId,
  terminalId,
  cwd: "/project",
  worktreePath: null,
  status: "running",
  pid: 1,
  history: "$ ",
  exitCode: null,
  exitSignal: null,
  label: "Terminal 1",
  updatedAt: "2026-01-01T00:00:00.000Z",
  sequence: 1,
  sessionGeneration: "generation",
};

const withTools = <A, E>(
  caller: {
    readonly shell?: Partial<OrchestrationV2ThreadShell>;
    readonly runtimeModeCeiling?: RuntimeMode;
  },
  test: (context: {
    readonly call: (
      name: keyof typeof TerminalToolkit.tools,
      params: object,
    ) => Effect.Effect<{ readonly code?: string; readonly output?: string }>;
    /** What reached the terminal manager. */
    readonly effects: ReadonlyArray<string>;
    readonly setShell: (shell: Partial<OrchestrationV2ThreadShell>) => void;
    readonly beforeInput: (run: () => void) => void;
  }) => Effect.Effect<A, E>,
) => {
  let shell = { ...liveThreadShell(threadId), ...caller.shell };
  let beforeInput = () => {};
  const effects: string[] = [];
  const record = (name: string) => Effect.sync(() => void effects.push(name));
  const manager: Partial<TerminalManager.TerminalManager["Service"]> = {
    listMetadata: Effect.succeed([{ ...snapshot, hasRunningSubprocess: false }]),
    read: ({ afterSequence }) =>
      Effect.succeed(
        afterSequence === undefined ? snapshot : { ...snapshot, history: "", incremental: true },
      ),
    open: () => record("open").pipe(Effect.as(snapshot)),
    clear: () => record("clear"),
    close: () => record("close"),
    writeAuthorized: ({ data }, canWrite) =>
      Effect.sync(() => beforeInput()).pipe(
        Effect.andThen(canWrite),
        Effect.tap((allowed) => (allowed ? record(`write:${data}`) : Effect.void)),
      ),
  };
  const layerServices = Layer.mergeAll(
    Layer.succeed(
      TerminalManager.TerminalManager,
      manager as TerminalManager.TerminalManager["Service"],
    ),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: () => Effect.sync(() => shell),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    Layer.succeed(ProjectService.ProjectService, {
      getById: () => Effect.succeedSome({ workspaceRoot: "/project" }),
    } as unknown as ProjectService.ProjectService["Service"]),
    Layer.succeed(ThreadWorktreeRestore, {} as ThreadWorktreeRestore["Service"]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:terminals"),
      requestNamespace: "provider-session:terminals",
      thread: {
        threadId,
        providerSessionId: "provider-session:terminals",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
      runtimeModeCeiling: caller.runtimeModeCeiling,
    }),
    TerminalLayoutBroker.layer,
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)));

  return Effect.gen(function* () {
    const toolkit = yield* TerminalToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(TerminalHandlers.layer).pipe(
          Layer.provide(ThreadTerminals.layer),
        ),
      ),
    );
    const context = yield* Effect.context<
      McpInvocationContext.McpInvocationContext | ThreadManagementService.ThreadManagementService
    >();
    return yield* test({
      call: (name, params) =>
        toolkit.handle(name, params as never).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map(
            (results) =>
              results.at(-1)?.result as { readonly code?: string; readonly output?: string },
          ),
          Effect.orDie,
          Effect.provideContext(context),
        ),
      effects,
      setShell: (next) => {
        shell = { ...shell, ...next };
      },
      beforeInput: (run) => {
        beforeInput = run;
      },
    });
  }).pipe(Effect.provide(layerServices), Effect.scoped);
};

it.effect.each([
  { caller: "below Auto", shell: { runtimeMode: "auto-accept-edits" as const } },
  { caller: "planning", shell: { interactionMode: "plan" as const } },
  { caller: "above the administrator's limit", runtimeModeCeiling: "auto" as const },
  {
    caller: "started through a link below full access",
    shell: {
      linkOrigin: {
        sessionId: "mcp-session:linked",
        label: "Linked laptop",
        access: "auto-accept-edits" as const,
      },
    },
  },
])("a thread $caller reads its terminals but does not control them", (caller) =>
  withTools(caller, ({ call, effects }) =>
    Effect.gen(function* () {
      for (const [name, params] of [
        ["terminal_open", { command: "id" }],
        ["terminal_write", { terminalId, text: "id" }],
        ["terminal_clear", { terminalId }],
        ["terminal_close", { terminalId }],
      ] as const) {
        assert.strictEqual((yield* call(name, params)).code, "capability_denied", name);
      }
      assert.deepEqual(effects, []);
      assert.strictEqual((yield* call("terminal_read", { terminalId })).output, "$");
    }),
  ),
);

it.effect("types in Auto, and nothing once the thread drops below it before the input lands", () =>
  withTools({ shell: { runtimeMode: "auto" } }, ({ call, effects, setShell, beforeInput }) =>
    Effect.gen(function* () {
      yield* call("terminal_write", { terminalId, text: "echo one" });
      beforeInput(() => setShell({ runtimeMode: "approval-required" }));
      const refused = yield* call("terminal_write", { terminalId, text: "echo two" });

      assert.strictEqual(refused.code, "capability_denied");
      assert.deepEqual(effects, ["write:echo one\r"]);
    }),
  ),
);
