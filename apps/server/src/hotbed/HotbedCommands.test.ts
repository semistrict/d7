import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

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
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hotbed-test-" });
    const binPath = path.join(binDir, "hotbed");
    yield* fs.writeFileString(binPath, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(binPath, 0o755);
    const layer = HotbedCommands.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProcessRunner.ProcessRunner, ProcessRunner.ProcessRunner.of({ run })),
          Layer.succeed(HostProcess.Environment, { PATH: binDir }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          NodeServices.layer,
        ),
      ),
    );
    return yield* effect.pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
}

describe("HotbedCommands", () => {
  it.effect("decodes live commands and normalizes nullable fields", () => {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    return withHotbedCommands(
      (input) => {
        calls.push(input);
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
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args.slice(0, 4)).toEqual([
          "session",
          "status",
          "--t3code-thread-id",
          "thread-1",
        ]);
        expect(calls[0]?.env).toEqual({ HOTBED_SESSION: "" });
      }),
    );
  });

  it.effect("returns empty result when thread has no Hotbed session", () =>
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

  it.effect("coalesces concurrent getThreadCommands requests for the same thread", () =>
    Effect.gen(function* () {
      let runCount = 0;
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const [first, second] = yield* withHotbedCommands(
        () =>
          Effect.gen(function* () {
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

  it.effect("stops a command and surfaces JSON error messages on failure", () => {
    const seenArgs: string[][] = [];
    return withHotbedCommands(
      (input) => {
        seenArgs.push([...input.args]);
        if (input.args[1] === "ok-cmd") {
          return Effect.succeed(
            makeRunOutput({
              code: 0,
              stdout: JSON.stringify({ ok: true }),
            }),
          );
        }
        return Effect.succeed(
          makeRunOutput({
            code: 1,
            stdout: JSON.stringify({ ok: false, error: { message: "command already finished" } }),
          }),
        );
      },
      Effect.gen(function* () {
        const service = yield* HotbedCommands.HotbedCommands;
        yield* service.stopCommand({ commandId: "ok-cmd", sessionId: "noble-hornet" });
        const failed = yield* Effect.result(service.stopCommand({ commandId: "bad-cmd" }));
        expect(failed._tag).toBe("Failure");
        if (failed._tag === "Failure") {
          expect(failed.failure.message).toBe("command already finished");
        }
        expect(seenArgs).toEqual([
          ["stop", "ok-cmd", "-s", "noble-hornet", "--json"],
          ["stop", "bad-cmd", "--json"],
        ]);
      }),
    );
  });
});
