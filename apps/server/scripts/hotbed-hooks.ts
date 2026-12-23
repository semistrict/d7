#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Standalone stdio executable with no access to the T3 MCP endpoint or its tools.
import * as McpServer from "effect/ai/McpServer";
import * as Command from "effect/cli/Command";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../src/processRunner.ts";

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
const reply = (output: object, isError = false) =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text: JSON.stringify(output) }],
    isError,
  });

export const handleSessionHook = Effect.fn("HotbedHooks.handle")(
  function* (input: Readonly<Record<string, unknown>>) {
    const env = yield* HostProcess.Environment;
    const threadId = env.T3CODE_THREAD_ID;
    const event = env.T3CODE_HOOK_EVENT;
    if (!threadId || input.session_id !== threadId || !event || event !== input.hook_event_name)
      return reply({}, true);
    const cwd = input.cwd;
    if (typeof cwd !== "string") return reply({}, true);
    const runner = yield* ProcessRunner.ProcessRunner;
    const session = (args: string[]) =>
      runner
        .run({
          command: "hotbed",
          cwd,
          args: ["session", ...args],
          timeout: "4 seconds",
          maxOutputBytes: 48 * 1024,
        })
        .pipe(Effect.map((result) => (result.code === 0 ? result.stdout.trim() : undefined)));

    if (event === "SessionEnd") {
      const status = yield* session([
        "status",
        "--jq",
        "{id,active,agent,source,key,t3codeThreadId}",
      ]);
      if (status === undefined) return reply({}, true);
      // A missing thread binding can resolve to a shared worktree. End only an owned, pinned ID.
      const binding = decodeBinding(status);
      if (
        binding._tag === "Some" &&
        binding.value.key === threadId &&
        binding.value.t3codeThreadId === threadId
      ) {
        const ended = yield* session(["end", "--session", binding.value.id]);
        if (ended === undefined) return reply({}, true);
      }
      return reply({});
    }
    if ((event !== "SessionStart" && event !== "TurnStart") || typeof input.model !== "string")
      return reply({}, true);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let dir = path.resolve(cwd);
    while (!(yield* fs.exists(path.join(dir, ".git")))) {
      const parent = path.dirname(dir);
      if (parent === dir) return reply({});
      dir = parent;
    }
    const briefing = yield* session(["start", "--agent", owner, "--model", input.model]);
    if (!briefing) return reply({}, true);
    if (input.source === "continue") return reply({});
    return reply({
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: `Hotbed is already bound to this thread. Leave the session open between turns. A hook handles cleanup.\n\n${briefing}`,
      },
    });
  },
  Effect.orElseSucceed(() => reply({}, true)),
);

const tool = new McpSchema.Tool({
  name: "session_hook",
  inputSchema: {
    type: "object",
    properties: {
      session_id: { type: "string" },
      hook_event_name: { type: "string" },
      cwd: { type: "string" },
      source: { type: "string" },
      model: { type: "string" },
      reason: { type: "string" },
    },
    required: ["session_id", "hook_event_name", "cwd"],
  },
});
const command = Command.make("hotbed-hooks", {}, () =>
  McpServer.layerStdio({
    name: "hotbed-hooks",
    version: "1.0.0",
    protocols: [McpProtocol.v2025_11_25],
    registrations: McpServer.toolSource({
      list: Effect.map(HostProcess.Environment, (env) => (env.T3CODE_HOOK_EVENT ? [tool] : [])),
      owns: (name) => name === tool.name,
      call: (_, input) =>
        handleSessionHook(input).pipe(
          Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        ),
    }),
  }).pipe(Layer.launch),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
