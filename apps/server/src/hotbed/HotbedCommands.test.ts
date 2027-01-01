import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as DockyardLink from "../cloud/DockyardLink.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as HotbedCommands from "./HotbedCommands.ts";

function makeRunOutput(
  overrides: Omit<Partial<ProcessRunner.ProcessRunOutput>, "code"> & { readonly code: number },
): ProcessRunner.ProcessRunOutput {
  const { code, ...rest } = overrides;
  return {
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
    timedOut: false,
    ...rest,
    code: ChildProcessSpawner.ExitCode(code),
  };
}

function withHotbedCommands<A, E, R>(
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  effect: Effect.Effect<A, E, HotbedCommands.HotbedCommands | R>,
  options?: {
    readonly dockyardOrigin?: string | null;
    readonly dockyardSecret?: Uint8Array | null;
  },
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hotbed-test-" });
    const binPath = path.join(binDir, "hotbed");
    yield* fs.writeFileString(binPath, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(binPath, 0o755);
    const dockyardState = options?.dockyardOrigin
      ? ({ status: "linked", origin: options.dockyardOrigin } as const)
      : ({ status: "idle" } as const);
    const dockyardLayer =
      options && "dockyardOrigin" in options
        ? Layer.succeed(
            DockyardLink.DockyardLink,
            DockyardLink.DockyardLink.of({
              command: () => Effect.succeed(dockyardState),
              credentials: Effect.succeed(
                options.dockyardOrigin
                  ? {
                      origin: options.dockyardOrigin,
                      key: "secret",
                      environmentId: "env-1",
                    }
                  : null,
              ),
              prepareBrowserLogin: Effect.succeed(null),
              completeBrowserLogin: () => Effect.succeed(dockyardState),
            }),
          )
        : Layer.empty;
    const secretEntries = new Map<string, Uint8Array>(
      options?.dockyardSecret ? [["d7-machine", options.dockyardSecret]] : [],
    );
    const secretStoreLayer =
      options && "dockyardSecret" in options
        ? Layer.succeed(
            ServerSecretStore.ServerSecretStore,
            ServerSecretStore.ServerSecretStore.of({
              get: (name) => Effect.sync(() => Option.fromUndefinedOr(secretEntries.get(name))),
              set: (name, value) =>
                Effect.sync(() => {
                  secretEntries.set(name, value);
                }),
              create: (name, value) =>
                Effect.sync(() => {
                  if (!secretEntries.has(name)) secretEntries.set(name, value);
                }),
              getOrCreateRandom: (name, bytes) =>
                Effect.sync(() => {
                  const existing = secretEntries.get(name);
                  if (existing) return existing;
                  const created = new Uint8Array(bytes);
                  secretEntries.set(name, created);
                  return created;
                }),
              remove: (name) =>
                Effect.sync(() => {
                  secretEntries.delete(name);
                }),
            }),
          )
        : Layer.empty;
    const layer = HotbedCommands.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProcessRunner.ProcessRunner, ProcessRunner.ProcessRunner.of({ run })),
          Layer.succeed(HostProcess.Environment, { PATH: binDir }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          dockyardLayer,
          secretStoreLayer,
          NodeServices.layer,
        ),
      ),
    );
    return yield* effect.pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
}

describe("HotbedCommands", () => {
  it.effect("finds a watched command outside the recent history using the thread session", () =>
    withHotbedCommands(
      ({ args }) => {
        if (args?.[0] === "output") {
          expect(args.slice(1, 4)).toEqual(["build-1", "--session", "test-session"]);
          return Effect.succeed(
            makeRunOutput({ code: 0, stdout: '{"id":"build-1","state":"failed","exitCode":9}' }),
          );
        }
        return Effect.succeed(
          makeRunOutput({ code: 0, stdout: '{"id":"test-session","commands":[]}' }),
        );
      },
      Effect.gen(function* () {
        const service = yield* HotbedCommands.HotbedCommands;
        expect(
          yield* service.getThreadCommand(ThreadId.make("test-thread"), "build-1"),
        ).toMatchObject({ state: "failed", exitCode: 9 });
      }),
    ),
  );
  it.effect("decodes live and ended commands, merging ps history and normalizing fields", () => {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    return withHotbedCommands(
      (input) => {
        calls.push(input);
        if (input.args[0] === "ps") {
          return Effect.succeed(
            makeRunOutput({
              code: 0,
              stdout: JSON.stringify({
                commands: [
                  {
                    id: "older-ok-1",
                    workspaceId: "4sgsnkbz",
                    node: "ubu2",
                    description: "Unit tests",
                    argv: "pnpm test",
                    kind: "test",
                    state: "succeeded",
                    exitCode: 0,
                    queuedAt: "1700000000000",
                    startedAt: "1700000000500",
                    endedAt: "1700000010500",
                    cockpitUrl: "https://hotbed.semistrict.com/commands/older-ok-1",
                  },
                  {
                    id: "just-failed-1",
                    workspaceId: "4sgsnkbz",
                    node: null,
                    description: "Lint pass",
                    argv: "pnpm lint",
                    kind: "test",
                    state: "failed",
                    exitCode: 1,
                    queuedAt: 1700000020000,
                    startedAt: 1700000020500,
                    endedAt: 1700000025500,
                    cockpitUrl: "https://hotbed.semistrict.com/commands/just-failed-1",
                  },
                ],
              }),
            }),
          );
        }
        return Effect.succeed(
          makeRunOutput({
            code: 0,
            stdout: JSON.stringify({
              id: "noble-hornet",
              cockpitUrl: "https://hotbed.semistrict.com/sessions/noble-hornet",
              commands: [
                {
                  id: "intel-2h-full-ir6b",
                  workspaceId: "4sgsnkbz",
                  node: "aws-us-east-2-4269",
                  description: "Intel 2h full-host soak",
                  argv: "scripts/full-host-soak.sh",
                  kind: "test",
                  state: "running",
                  url: null,
                  reason: "",
                  progress: { status: "Soak running", percent: 45, done: null, total: null },
                  queuedAt: 1700000000000,
                  startedAt: 1700000001000,
                  cockpitUrl: "https://hotbed.semistrict.com/commands/intel-2h-full-ir6b",
                },
                {
                  id: "just-failed-1",
                  workspaceId: "4sgsnkbz",
                  node: "ubu1",
                  description: "Lint pass",
                  argv: "pnpm lint",
                  kind: "test",
                  state: "failed",
                  exitCode: 1,
                  queuedAt: 1700000020000,
                  startedAt: 1700000020500,
                  endedAt: 1700000025500,
                  cockpitUrl: "https://hotbed.semistrict.com/commands/just-failed-1",
                },
              ],
            }),
          }),
        );
      },
      Effect.gen(function* () {
        const service = yield* HotbedCommands.HotbedCommands;
        const result = yield* service.getThreadCommands({ threadId: ThreadId.make("thread-1") });
        expect(result).toEqual({
          sessionId: "noble-hornet",
          cockpitUrl: "https://hotbed.semistrict.com/sessions/noble-hornet",
          commands: [
            {
              id: "intel-2h-full-ir6b",
              workspaceId: "4sgsnkbz",
              node: "aws-us-east-2-4269",
              description: "Intel 2h full-host soak",
              argv: "scripts/full-host-soak.sh",
              kind: "test",
              state: "running",
              progress: { status: "Soak running", percent: 45 },
              queuedAt: 1700000000000,
              startedAt: 1700000001000,
              cockpitUrl: "https://hotbed.semistrict.com/commands/intel-2h-full-ir6b",
            },
          ],
          completedCommands: [
            {
              id: "just-failed-1",
              workspaceId: "4sgsnkbz",
              node: "ubu1",
              description: "Lint pass",
              argv: "pnpm lint",
              kind: "test",
              state: "failed",
              exitCode: 1,
              queuedAt: 1700000020000,
              startedAt: 1700000020500,
              endedAt: 1700000025500,
              cockpitUrl: "https://hotbed.semistrict.com/commands/just-failed-1",
            },
            {
              id: "older-ok-1",
              workspaceId: "4sgsnkbz",
              node: "ubu2",
              description: "Unit tests",
              argv: "pnpm test",
              kind: "test",
              state: "succeeded",
              exitCode: 0,
              queuedAt: 1700000000000,
              startedAt: 1700000000500,
              endedAt: 1700000010500,
              cockpitUrl: "https://hotbed.semistrict.com/commands/older-ok-1",
            },
          ],
        });
        expect(calls).toHaveLength(2);
        expect(calls[0]?.args.slice(0, 4)).toEqual([
          "session",
          "status",
          "--t3code-thread-id",
          "thread-1",
        ]);
        expect(calls[1]?.args.slice(0, 6)).toEqual(["ps", "-s", "noble-hornet", "-e", "-n", "30"]);
        expect(calls[0]?.env).toEqual({ HOTBED_SESSION: "" });
      }),
    );
  });

  it.effect("falls back to session status commands when hotbed ps history fails", () =>
    withHotbedCommands(
      (input) => {
        if (input.args[0] === "ps") {
          return Effect.succeed(makeRunOutput({ code: 1, stderr: "ps unavailable" }));
        }
        return Effect.succeed(
          makeRunOutput({
            code: 0,
            stdout: JSON.stringify({
              id: "noble-hornet",
              cockpitUrl: null,
              commands: [
                {
                  id: "just-done-1",
                  state: "succeeded",
                  exitCode: 0,
                  startedAt: 1700000000000,
                  endedAt: 1700000005000,
                },
              ],
            }),
          }),
        );
      },
      Effect.gen(function* () {
        const service = yield* HotbedCommands.HotbedCommands;
        const result = yield* service.getThreadCommands({
          threadId: ThreadId.make("thread-ps-err"),
        });
        expect(result.commands).toEqual([]);
        expect(result.completedCommands).toEqual([
          {
            id: "just-done-1",
            state: "succeeded",
            exitCode: 0,
            startedAt: 1700000000000,
            endedAt: 1700000005000,
          },
        ]);
      }),
    ),
  );

  it.effect("returns empty result only when thread has no Hotbed session (NOT_FOUND)", () =>
    withHotbedCommands(
      () =>
        Effect.succeed(
          makeRunOutput({
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              error: { code: "NOT_FOUND", message: "no session" },
            }),
          }),
        ),
      Effect.gen(function* () {
        const service = yield* HotbedCommands.HotbedCommands;
        const result = yield* service.getThreadCommands({ threadId: ThreadId.make("thread-none") });
        expect(result).toEqual({ sessionId: null, cockpitUrl: null, commands: [] });
      }),
    ),
  );

  it.effect(
    "fails getThreadCommands with structured HotbedCommandError on transient CLI failure",
    () =>
      withHotbedCommands(
        () =>
          Effect.succeed(
            makeRunOutput({
              code: 1,
              stderr: "raw stack trace that must not leak to clients",
            }),
          ),
        Effect.gen(function* () {
          const service = yield* HotbedCommands.HotbedCommands;
          const failed = yield* Effect.result(
            service.getThreadCommands({ threadId: ThreadId.make("thread-err") }),
          );
          expect(failed._tag).toBe("Failure");
          if (failed._tag === "Failure") {
            expect(failed.failure.reason).toBe("failed");
            expect(failed.failure.message).toBe("Hotbed could not complete the request.");
          }
        }),
      ),
  );

  it.effect("coalesces concurrent getThreadCommands requests for the same thread", () =>
    Effect.gen(function* () {
      let runCount = 0;
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const [first, second] = yield* withHotbedCommands(
        (input) =>
          Effect.gen(function* () {
            if (input.args[0] === "ps") {
              return makeRunOutput({ code: 0, stdout: JSON.stringify({ commands: [] }) });
            }
            runCount += 1;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
            return makeRunOutput({
              code: 0,
              stdout: JSON.stringify({ id: "brisk-carp", cockpitUrl: null, commands: [] }),
            });
          }),
        Effect.gen(function* () {
          const service = yield* HotbedCommands.HotbedCommands;
          const threadId = ThreadId.make("thread-coalesce");
          const f1 = yield* Effect.forkChild(service.getThreadCommands({ threadId }));
          yield* Deferred.await(started);
          const f2 = yield* Effect.forkChild(service.getThreadCommands({ threadId }));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          return [yield* Fiber.join(f1), yield* Fiber.join(f2)] as const;
        }),
      );
      expect(runCount).toBe(1);
      expect(first.sessionId).toBe("brisk-carp");
      expect(second.sessionId).toBe("brisk-carp");
    }),
  );

  it.effect(
    "stops a command with bounded --jq projection and maps structured errors safely",
    () => {
      const seenInputs: ProcessRunner.ProcessRunInput[] = [];
      return withHotbedCommands(
        (input) => {
          seenInputs.push(input);
          if (input.args[1] === "ok-cmd") {
            return Effect.succeed(
              makeRunOutput({
                code: 0,
                stdout: '"ok-cmd"\n',
              }),
            );
          }
          if (input.args[1] === "missing-cmd") {
            return Effect.succeed(
              makeRunOutput({
                code: 1,
                stdout: JSON.stringify({
                  ok: false,
                  error: { code: "NOT_FOUND", message: "no command missing-cmd" },
                }),
              }),
            );
          }
          if (input.args[1] === "raw-stderr-cmd") {
            return Effect.succeed(
              makeRunOutput({
                code: 1,
                stderr: "unstructured diagnostic output that should not be forwarded",
              }),
            );
          }
          if (input.args[1] === "unauth-cmd") {
            return Effect.succeed(
              makeRunOutput({
                code: 1,
                stdout: JSON.stringify({
                  ok: false,
                  error: {
                    code: "UNAUTHENTICATED",
                    message: "token expired for internal endpoint",
                  },
                }),
              }),
            );
          }
          return Effect.succeed(
            makeRunOutput({
              code: 1,
              stdout: JSON.stringify({
                ok: false,
                error: {
                  code: "CONTROLLER_UNREACHABLE",
                  message:
                    "Post https://internal.controller:443: dial tcp 10.0.0.1:443: i/o timeout",
                },
              }),
            }),
          );
        },
        Effect.gen(function* () {
          const service = yield* HotbedCommands.HotbedCommands;
          yield* service.stopCommand({ commandId: "ok-cmd", sessionId: "noble-hornet" });

          const missing = yield* Effect.result(service.stopCommand({ commandId: "missing-cmd" }));
          expect(missing._tag).toBe("Failure");
          if (missing._tag === "Failure") {
            expect(missing.failure.reason).toBe("not-found");
          }

          const raw = yield* Effect.result(service.stopCommand({ commandId: "raw-stderr-cmd" }));
          expect(raw._tag).toBe("Failure");
          if (raw._tag === "Failure") {
            expect(raw.failure.reason).toBe("failed");
            expect(raw.failure.message).toBe("Hotbed could not complete the request.");
          }

          const unauth = yield* Effect.result(service.stopCommand({ commandId: "unauth-cmd" }));
          expect(unauth._tag).toBe("Failure");
          if (unauth._tag === "Failure") {
            expect(unauth.failure.reason).toBe("unauthorized");
            expect(unauth.failure.message).toBe("Hotbed is not signed in on this environment.");
          }

          const unreachable = yield* Effect.result(service.stopCommand({ commandId: "bad-cmd" }));
          expect(unreachable._tag).toBe("Failure");
          if (unreachable._tag === "Failure") {
            expect(unreachable.failure.reason).toBe("failed");
            expect(unreachable.failure.message).toBe("Hotbed could not complete the request.");
          }

          expect(seenInputs.map((i) => ({ args: [...i.args], outputMode: i.outputMode }))).toEqual([
            {
              args: ["stop", "ok-cmd", "-s", "noble-hornet", "--jq", ".id"],
              outputMode: "truncate",
            },
            { args: ["stop", "missing-cmd", "--jq", ".id"], outputMode: "truncate" },
            { args: ["stop", "raw-stderr-cmd", "--jq", ".id"], outputMode: "truncate" },
            { args: ["stop", "unauth-cmd", "--jq", ".id"], outputMode: "truncate" },
            { args: ["stop", "bad-cmd", "--jq", ".id"], outputMode: "truncate" },
          ]);
        }),
      );
    },
  );

  it.effect(
    "derives HOTBED_CONTROLLER as hotbed.<name> from the logged-in d7.<name> Dockyard origin",
    () => {
      expect(DockyardLink.hotbedControllerForDockyardOrigin("https://d7.semistrict.com")).toBe(
        "https://hotbed.semistrict.com",
      );
      expect(
        DockyardLink.hotbedControllerForDockyardOrigin("https://acme.d7.example.org:8443"),
      ).toBe("https://hotbed.example.org:8443");
      expect(
        DockyardLink.hotbedControllerForDockyardOrigin("http://localhost:8787"),
      ).toBeUndefined();
      expect(
        DockyardLink.hotbedControllerForDockyardOrigin("https://notd7.example.org"),
      ).toBeUndefined();

      const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
      const recordSessionOrStopEnv = (input: ProcessRunner.ProcessRunInput) => {
        if (input.args[0] !== "ps") {
          seenEnvs.push(input.env);
        }
      };
      return Effect.gen(function* () {
        yield* withHotbedCommands(
          (input) => {
            recordSessionOrStopEnv(input);
            return Effect.succeed(
              makeRunOutput({
                code: 0,
                stdout:
                  input.args[0] === "stop"
                    ? '"cmd-1"\n'
                    : input.args[0] === "ps"
                      ? JSON.stringify({ commands: [] })
                      : JSON.stringify({ id: "calm-owl", cockpitUrl: null, commands: [] }),
              }),
            );
          },
          Effect.gen(function* () {
            const service = yield* HotbedCommands.HotbedCommands;
            yield* service.getThreadCommands({ threadId: ThreadId.make("thread-d7") });
            yield* service.stopCommand({ commandId: "cmd-1", sessionId: "calm-owl" });
          }),
          { dockyardOrigin: "https://d7.example.org" },
        );

        yield* withHotbedCommands(
          (input) => {
            recordSessionOrStopEnv(input);
            return Effect.succeed(
              makeRunOutput({
                code: 0,
                stdout:
                  input.args[0] === "ps"
                    ? JSON.stringify({ commands: [] })
                    : JSON.stringify({ id: "calm-owl", cockpitUrl: null, commands: [] }),
              }),
            );
          },
          Effect.gen(function* () {
            const service = yield* HotbedCommands.HotbedCommands;
            yield* service.getThreadCommands({ threadId: ThreadId.make("thread-signed-out") });
          }),
          { dockyardOrigin: null },
        );

        yield* withHotbedCommands(
          (input) => {
            recordSessionOrStopEnv(input);
            return Effect.succeed(
              makeRunOutput({
                code: 0,
                stdout:
                  input.args[0] === "ps"
                    ? JSON.stringify({ commands: [] })
                    : JSON.stringify({ id: "calm-owl", cockpitUrl: null, commands: [] }),
              }),
            );
          },
          Effect.gen(function* () {
            const service = yield* HotbedCommands.HotbedCommands;
            yield* service.getThreadCommands({ threadId: ThreadId.make("thread-secret-linked") });
          }),
          { dockyardSecret: new Uint8Array(32).fill(1) },
        );

        yield* withHotbedCommands(
          (input) => {
            recordSessionOrStopEnv(input);
            return Effect.succeed(
              makeRunOutput({
                code: 0,
                stdout:
                  input.args[0] === "ps"
                    ? JSON.stringify({ commands: [] })
                    : JSON.stringify({ id: "calm-owl", cockpitUrl: null, commands: [] }),
              }),
            );
          },
          Effect.gen(function* () {
            const service = yield* HotbedCommands.HotbedCommands;
            yield* service.getThreadCommands({ threadId: ThreadId.make("thread-secret-paused") });
          }),
          { dockyardSecret: new Uint8Array(33) },
        );

        const expectedDefaultHotbed = DockyardLink.hotbedControllerForDockyardOrigin(
          DockyardLink.origin,
        );
        expect(seenEnvs).toEqual([
          { HOTBED_SESSION: "", HOTBED_CONTROLLER: "https://hotbed.example.org" },
          { HOTBED_SESSION: "", HOTBED_CONTROLLER: "https://hotbed.example.org" },
          { HOTBED_SESSION: "" },
          {
            HOTBED_SESSION: "",
            ...(expectedDefaultHotbed ? { HOTBED_CONTROLLER: expectedDefaultHotbed } : {}),
          },
          { HOTBED_SESSION: "" },
        ]);
      });
    },
  );

  it.effect("reads and caches Hotbed controller auth from hotbed token", () => {
    let calls = 0;
    return withHotbedCommands(
      (input) => {
        calls += 1;
        expect(input.args).toEqual(["token", "--jq", "{controller,token}"]);
        return Effect.succeed(
          makeRunOutput({
            code: 0,
            stdout: JSON.stringify({
              controller: "https://hotbed.example.org/",
              token: "hbo_secret_token",
            }),
          }),
        );
      },
      Effect.gen(function* () {
        const service = yield* HotbedCommands.HotbedCommands;
        const first = yield* service.getControllerAuth;
        const second = yield* service.getControllerAuth;
        expect(first).toEqual({
          origin: "https://hotbed.example.org",
          token: "hbo_secret_token",
        });
        expect(second).toEqual(first);
        expect(calls).toBe(1);
      }),
      { dockyardOrigin: "https://d7.example.org" },
    );
  });
});
