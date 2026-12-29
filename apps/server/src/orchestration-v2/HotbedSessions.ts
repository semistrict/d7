import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DockyardLink from "../cloud/DockyardLink.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProcessRunner from "../processRunner.ts";

const skill = "hotbed-session-start";
const owner = "t3-code";
const decodeBinding = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.NonEmptyString,
      active: Schema.Literal(true),
      agent: Schema.Literal(owner),
      source: Schema.Literal("thread"),
      key: Schema.String,
      t3codeThreadId: Schema.String,
    }),
  ),
);

export const make = Effect.fn("HotbedSessions.make")(function* (command: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const resolveController = yield* DockyardLink.makeLinkedHotbedControllerResolver;
  const session = Effect.fn("HotbedSessions.session")(function* (
    threadId: string,
    args: string[],
    cwd?: string,
  ) {
    const controller = yield* resolveController();
    const result = yield* runner.run({
      command,
      cwd,
      env: {
        T3CODE_THREAD_ID: threadId,
        ...(controller ? { HOTBED_CONTROLLER: controller } : {}),
      },
      args: ["session", ...args],
      timeout: "6 seconds",
      // Shared and private memory summaries alone can fill 48 KiB, before skills and reminders.
      maxOutputBytes: args[0] === "start" ? 96 * 1024 : 48 * 1024,
    });
    return result.code === 0 ? result.stdout.trim() : undefined;
  });

  // Checking a local binding avoids a controller round trip on every prompt. Refresh well
  // inside Hotbed's hour of idle time, even if the provider stays open.
  const recent = yield* Cache.make<string, string>({
    capacity: 256,
    timeToLive: "20 minutes",
    lookup: () => Effect.succeed(""),
  });
  const start = Effect.fn("HotbedSessions.start")(function* (
    threadId: string,
    cwd: string,
    model: string,
    continuing: boolean,
    options?: { readonly omitMemories?: boolean },
  ) {
    let dir = path.resolve(cwd);
    while (!(yield* fs.exists(path.join(dir, ".git")))) {
      const parent = path.dirname(dir);
      if (parent === dir) return "";
      dir = parent;
    }
    if (continuing && (yield* Cache.get(recent, threadId)) === model) {
      const key = yield* session(threadId, [
        "current",
        "--jq",
        'select(.source == "thread") | .key',
      ]);
      if (key === threadId) return "";
    }
    const omitMemories = continuing || options?.omitMemories === true;
    const briefing = yield* session(
      threadId,
      [
        "start",
        "--agent",
        owner,
        "--model",
        model,
        ...(continuing ? ["--omit-skills"] : []),
        ...(omitMemories ? ["--omit-memories"] : []),
      ],
      cwd,
    );
    if (!briefing) return undefined;
    yield* Cache.set(recent, threadId, model);
    return continuing
      ? ""
      : `Hotbed is already bound to this thread. Leave the session open between turns. A hook handles cleanup.\n\n${briefing}`;
  });

  const end = Effect.fn("HotbedSessions.end")(function* (threadId: string) {
    yield* Cache.invalidate(recent, threadId);
    // The checkout may already be gone. A worktree fallback must never authorize cleanup.
    const status = yield* session(threadId, [
      "status",
      "--jq",
      "{id,active,agent,source,key,t3codeThreadId}",
    ]);
    if (status === undefined) return false;
    const binding = decodeBinding(status);
    if (
      binding._tag === "Some" &&
      binding.value.key === threadId &&
      binding.value.t3codeThreadId === threadId
    ) {
      return (yield* session(threadId, ["end", "--session", binding.value.id])) !== undefined;
    }
    return true;
  });
  return { start, end };
});

export const automatic = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  if (env.HOTBED_SESSION || env.T3CODE_DISTRIBUTED_DELEGATE_URL || env.T3CODE_HOTBED === "0")
    return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const installed = path.join(home, ".agents", "skills", skill, "SKILL.md");
  if (
    env.T3CODE_HOTBED !== "1" &&
    !(yield* fs.exists(installed).pipe(Effect.orElseSucceed(() => false)))
  )
    return;
  const command = yield* resolveCommandPath("hotbed");
  if (!command || !path.isAbsolute(command)) return;
  return yield* make(command);
});

export function usesAdapter(settings: ServerSettings) {
  return Object.values(settings.hooks ?? {}).some((groups) =>
    groups.some((group) =>
      group.hooks.some((handler) => {
        if (handler.tool !== "session_hook") return false;
        const transport = settings.mcpServers[handler.server]?.transport;
        return (
          handler.server === "hotbed-hooks" ||
          (transport?.type === "stdio" &&
            transport.args.some((arg) => /(?:^|[/\\])hotbed-hooks\.ts$/.test(arg)))
        );
      }),
    ),
  );
}

export function enabled(settings: ServerSettings, thread: OrchestrationV2AppThread) {
  return (
    !usesAdapter(settings) &&
    !isSkillDisabled(
      resolveAgentTools(settings, thread.projectId, thread.toolOverrides).disabledSkills,
      skill,
    )
  );
}
