import { isMiniOrbThreadId, type ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

const owner = "t3-code";
const decodeBinding = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      active: Schema.Literal(true),
      agent: Schema.Literal(owner),
      source: Schema.Literal("thread"),
      key: Schema.String,
      t3codeThreadId: Schema.String,
    }),
  ),
);

interface Turn {
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly model: string;
}

const disabled = {
  start: () => Effect.succeed(""),
  end: () => Effect.void,
};

export class HotbedSessions extends Context.Reference<{
  readonly start: (turn: Turn) => Effect.Effect<string>;
  readonly end: (threadId: ThreadId) => Effect.Effect<void>;
}>("t3/orchestration-v2/HotbedSessions", { defaultValue: () => disabled }) {}

const make = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  if (env.T3CODE_DISTRIBUTED_DELEGATE_URL || env.HOTBED_SESSION || env.T3CODE_HOTBED === "0") {
    return disabled;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const skill = path.join(home, ".agents", "skills", "hotbed-session-start", "SKILL.md");
  if (
    env.T3CODE_HOTBED !== "1" &&
    !(yield* fs.exists(skill).pipe(Effect.orElseSucceed(() => false)))
  ) {
    return disabled;
  }
  const command = yield* resolveCommandPath("hotbed");
  if (!command || !path.isAbsolute(command)) return disabled;
  const runner = yield* ProcessRunner.ProcessRunner;
  const session = Effect.fn("HotbedSessions.session")(function* (
    threadId: ThreadId,
    operation: "start" | "status" | "end",
    args: readonly string[],
    cwd?: string,
  ) {
    const result = yield* runner
      .run({
        command,
        args: ["session", operation, ...args],
        cwd,
        env: { T3CODE_THREAD_ID: threadId },
        timeout: "4 seconds",
        maxOutputBytes: 48 * 1024,
      })
      .pipe(Effect.result);
    if (result._tag === "Failure" || result.success.code !== 0) {
      yield* Effect.logWarning("Hotbed session hook failed", {
        threadId,
        operation,
        reason: result._tag === "Failure" ? result.failure._tag : result.success.code,
      });
      return "";
    }
    return result.success.stdout.trim();
  });

  const start = Effect.fn("HotbedSessions.start")(function* ({ threadId, cwd, model }: Turn) {
    if (isMiniOrbThreadId(threadId)) return "";
    let dir = path.resolve(cwd);
    while (!(yield* fs.exists(path.join(dir, ".git")).pipe(Effect.orElseSucceed(() => false)))) {
      const parent = path.dirname(dir);
      if (parent === dir) return "";
      dir = parent;
    }
    // The CLI atomically binds this thread or reuses its live session, including a manual one.
    const briefing = yield* session(threadId, "start", ["--agent", owner, "--model", model], cwd);
    return briefing === ""
      ? ""
      : `<hotbed_session>
T3 has already run hotbed session start for this thread. Use the briefing below. T3 manages session cleanup when the thread settles, is archived or is deleted. Leave the session open between turns.
${briefing}
</hotbed_session>`;
  });

  const end = Effect.fn("HotbedSessions.end")(function* (threadId: ThreadId) {
    if (isMiniOrbThreadId(threadId)) return;
    // Without a thread binding the CLI can fall back to a shared worktree. Never end by default.
    const binding = decodeBinding(
      yield* session(threadId, "status", ["--jq", "{id,active,agent,source,key,t3codeThreadId}"]),
    );
    if (
      binding._tag === "Some" &&
      binding.value.key === threadId &&
      binding.value.t3codeThreadId === threadId
    ) {
      yield* session(threadId, "end", ["--session", binding.value.id]);
    }
  });
  return HotbedSessions.of({ start, end });
});

export const layer = Layer.effect(HotbedSessions, make);
