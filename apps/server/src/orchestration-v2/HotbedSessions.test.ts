import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as HotbedSessions from "./HotbedSessions.ts";

it.live(
  "binds a worktree turn and only ends the exact managed thread session, even after restart",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(dir, "checkout");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(cwd, ".git"), "gitdir: elsewhere");
      const cli = path.join(dir, "hotbed");
      yield* fs.writeFileString(
        cli,
        `#!/bin/sh
set -eu
root="$(dirname "$0")"
case "$2" in
  start)
    test -f .git
    echo "$T3CODE_THREAD_ID $4 $6"
    ;;
  status) cat "$root/binding" ;;
  end) echo "$T3CODE_THREAD_ID $3 $4" >> "$root/ended" ;;
esac
`,
      );
      yield* fs.chmod(cli, 0o755);
      const layer = HotbedSessions.layer.pipe(
        Layer.provide(ProcessRunner.layer),
        Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: dir, T3CODE_HOTBED: "1" })),
      );
      const threadId = ThreadId.make("thread-a");
      const start = Effect.gen(function* () {
        const hooks = yield* HotbedSessions.HotbedSessions;
        return yield* hooks.start({ threadId, cwd, model: "test-model" });
      });
      assert.include(yield* start.pipe(Effect.provide(layer)), "thread-a t3-code test-model");
      const binding = {
        id: "calm-cat",
        active: true,
        agent: "t3-code",
        source: "thread",
        key: threadId,
        t3codeThreadId: threadId,
      };
      const ended = path.join(dir, "ended");
      const close = Effect.gen(function* () {
        const hooks = yield* HotbedSessions.HotbedSessions;
        yield* hooks.end(threadId);
      });
      for (const change of [
        { source: "worktree" },
        { agent: "manual" },
        { t3codeThreadId: "thread-b" },
        { active: false },
        {},
      ]) {
        yield* fs.writeFileString(
          path.join(dir, "binding"),
          JSON.stringify({ ...binding, ...change }),
        );
        yield* close.pipe(Effect.provide(layer));
      }
      assert.equal(yield* fs.readFileString(ended), "thread-a --session calm-cat\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
