// The terminal tools through their real access declarations and ThreadTerminals, over a recorded manager.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { TerminalEvent, TerminalSessionSnapshot } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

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

interface ToolResult {
  readonly code?: string;
  readonly output?: string;
  readonly waited?: string;
}

const withTools = <A, E>(
  caller: {
    readonly shell?: Partial<OrchestrationV2ThreadShell>;
    readonly runtimeModeCeiling?: RuntimeMode;
  },
  test: (context: {
    readonly call: (
      name: keyof typeof TerminalToolkit.tools,
      params: object,
    ) => Effect.Effect<ToolResult>;
    /** What reached the terminal manager. */
    readonly effects: ReadonlyArray<string>;
    readonly setShell: (shell: Partial<OrchestrationV2ThreadShell>) => void;
    readonly beforeInput: (run: () => void) => void;
  }) => Effect.Effect<A, E>,
  terminal: Partial<TerminalManager.TerminalManager["Service"]> = {},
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
    ...terminal,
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
          Effect.map((results) => results.at(-1)?.result as ToolResult),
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

interface TerminalStep {
  readonly atMs: number;
  readonly prints?: string;
  /** Whether a program runs in the shell from here on. */
  readonly running?: boolean;
}

const scriptedTerminal = (initial: string) => {
  const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  const chunks = [initial];
  let running = false;
  const take = (step: TerminalStep) =>
    Effect.gen(function* () {
      running = step.running ?? running;
      chunks.push(step.prints ?? "");
      const event = { threadId, terminalId, sequence: chunks.length };
      for (const listener of listeners) {
        yield* listener(
          step.prints === undefined
            ? { ...event, type: "activity", hasRunningSubprocess: running, label: "run" }
            : { ...event, type: "output", data: step.prints },
        );
      }
    });
  const manager = {
    read: ({ afterSequence }) =>
      Effect.sync(() => ({
        ...snapshot,
        sequence: chunks.length,
        history: chunks.slice(afterSequence ?? 0).join(""),
        ...(afterSequence === undefined ? {} : { incremental: true }),
      })),
    subscribe: (listener) =>
      Effect.sync(() => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      }),
    hasActiveSubprocess: () => Effect.sync(() => running),
    writeAuthorized: (_input, canWrite) => canWrite,
  } satisfies Partial<TerminalManager.TerminalManager["Service"]>;
  return { manager, take };
};

const PROMPT = "$ \x1b[?2004h";
const ACCEPTED = "\x1b[?2004l\r\n";
const forText = { waitFor: "text", waitText: "ready" };
const spinner = Array.from({ length: 450 }, (_, tick) => ({
  atMs: 100 + tick * 100,
  prints: "\r-",
}));

it.live.each([
  {
    name: "a command that exits silently",
    wait: forText,
    steps: [
      { atMs: 10, prints: `run${ACCEPTED}`, running: true },
      { atMs: 900, prints: PROMPT, running: false },
    ],
    waited: "idle",
  },
  {
    name: "the shell going on after a command, for an exit wait",
    wait: { waitFor: "exit" },
    steps: [{ atMs: 10, prints: `run${ACCEPTED}done\r\n${PROMPT}` }],
    waited: "idle",
  },
  {
    name: "text printed together with the next prompt",
    wait: forText,
    steps: [{ atMs: 10, prints: `run${ACCEPTED}ready\r\n${PROMPT}` }],
    waited: "matched",
  },
  {
    name: "a loaded shell that echoes a command long before it runs it",
    wait: forText,
    steps: [
      { atMs: 1_500, prints: "run" },
      { atMs: 6_000, prints: ACCEPTED, running: true },
      { atMs: 7_000, prints: `ready\r\n${PROMPT}`, running: false },
    ],
    waited: "matched",
  },
  {
    name: "a loaded shell with no line editor",
    initial: "$ ",
    wait: forText,
    steps: [
      { atMs: 1_500, prints: "run\r\n" },
      { atMs: 3_500, running: true },
      { atMs: 8_000, prints: "ready\r\n" },
    ],
    waited: "matched",
  },
  {
    name: "a prompt with no line editor",
    initial: "$ ",
    wait: forText,
    steps: [{ atMs: 10, prints: "run\r\n$ " }],
    waited: "idle",
  },
  {
    name: "a server that starts silently",
    wait: forText,
    steps: [
      { atMs: 10, prints: `run${ACCEPTED}`, running: true },
      { atMs: 9_000, prints: "ready\r\n" },
    ],
    waited: "matched",
  },
  {
    name: "a program that stopped printing, for an idle wait",
    wait: { waitFor: "idle" },
    steps: [{ atMs: 10, prints: `run${ACCEPTED}listening\r\n`, running: true }],
    waited: "quiet",
  },
  {
    name: "a silent program the caller gives longer",
    wait: { ...forText, quietMs: 20_000 },
    steps: [
      { atMs: 10, prints: `run${ACCEPTED}`, running: true },
      { atMs: 18_000, prints: "ready\r\n" },
    ],
    waited: "matched",
  },
  {
    name: "a program reading input, for an idle wait",
    wait: { waitFor: "idle" },
    steps: [{ atMs: 10, prints: `run${ACCEPTED}>>> \x1b[?2004h`, running: true }],
    waited: "idle",
  },
  {
    name: "a program reading input while it works, for a text wait",
    wait: forText,
    steps: [
      { atMs: 10, prints: `run${ACCEPTED}> \x1b[?2004h`, running: true },
      { atMs: 6_000, prints: "ready" },
    ],
    waited: "matched",
  },
  {
    name: "a spinner",
    wait: forText,
    steps: [{ atMs: 10, prints: ACCEPTED, running: true }, ...spinner],
    waited: "timed-out",
  },
])("a wait sees $name as $waited", ({ initial = PROMPT, wait, steps, waited }) => {
  const terminal = scriptedTerminal(initial);
  return withTools(
    {},
    ({ call }) =>
      Effect.gen(function* () {
        // The terminal emulator schedules on real timers, so a TestClock alone would not drive it.
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate"],
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const written = yield* Effect.forkScoped(
          call("terminal_write", { terminalId, text: "run", ...wait }),
        );
        let now = 0;
        for (const step of steps) {
          const elapsed = step.atMs - now;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(elapsed));
          now = step.atMs;
          yield* terminal.take(step);
        }
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(45_000));
        assert.strictEqual((yield* Fiber.join(written)).waited, waited);
      }).pipe(Effect.scoped),
    terminal.manager,
  );
});
