import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../src/processRunner.ts";
import { handleSessionHook } from "./hotbed-hooks.ts";

it.effect(
  "ends only the managed thread binding, even if the CLI resolves a worktree fallback",
  () =>
    Effect.gen(function* () {
      const thread = "thread-a";
      const owned = {
        id: "calm-cat",
        active: true,
        agent: "t3-code",
        source: "thread",
        key: thread,
        t3codeThreadId: thread,
      };
      const ended: string[][] = [];
      for (const change of [
        { source: "worktree" },
        { agent: "manual" },
        { key: "thread-b" },
        { t3codeThreadId: "thread-b" },
        { active: false },
        {},
      ]) {
        const runner = ProcessRunner.ProcessRunner.of({
          run: ({ args }) =>
            Effect.sync(() => {
              if (args[1] === "end") ended.push([...args]);
              return {
                stdout: JSON.stringify({ ...owned, ...change }),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });
        yield* handleSessionHook({
          session_id: thread,
          hook_event_name: "SessionEnd",
          cwd: "/checkout",
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(HostProcess.Environment, {
            T3CODE_THREAD_ID: thread,
            T3CODE_HOOK_EVENT: "SessionEnd",
          }),
        );
      }
      assert.deepEqual(ended, [["session", "end", "--session", owned.id]]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
