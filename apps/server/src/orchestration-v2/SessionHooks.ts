import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isMiniOrbThreadId } from "@t3tools/contracts/realtimeVoice";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeMcpConnections } from "../mcp/McpConnections.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as HotbedSessions from "./HotbedSessions.ts";
import { ProjectStoreV2 } from "./ProjectStore.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";

type Hooks = NonNullable<ServerSettings["hooks"]>;
type Handler = NonNullable<Hooks["SessionStart"]>[number]["hooks"][number];
type EventName = keyof Hooks;
type Fields = Readonly<Record<string, string>>;
export interface Turn {
  readonly thread: OrchestrationV2AppThread;
  readonly cwd: string;
  readonly model: string;
  readonly source: "startup" | "resume" | "continue";
}

class HookError extends Schema.TaggedError<HookError>()("HookError", { message: Schema.String }) {}
const hookFailure = (event: EventName, handler: Handler) =>
  new HookError({ message: `The ${event} hook ${handler.server}/${handler.tool} failed.` });
const timeoutMs = (handler: Handler) => (handler.timeout ?? 10) * 1000;
const Output = Schema.Struct({
  continue: Schema.optionalKey(Schema.Boolean),
  stopReason: Schema.optionalKey(Schema.String),
  hookSpecificOutput: Schema.optionalKey(
    Schema.Struct({
      hookEventName: Schema.String,
      additionalContext: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeText = Schema.decodeUnknownOption(Schema.fromJsonString(Output));
const decodeObject = Schema.decodeUnknownOption(Output);

function interpolate(value: Schema.Json, fields: Fields): Schema.Json {
  if (typeof value === "string") {
    return value.replace(/\$\{([^}]+)\}/g, (_, key: string) =>
      Object.hasOwn(fields, key) ? fields[key]! : "",
    );
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, fields));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, interpolate(item, fields)]),
  );
}

function matches(matcher: string | undefined, value: string) {
  if (!matcher || matcher === "*") return true;
  try {
    return new RegExp(matcher).test(value);
  } catch {
    return false;
  }
}

interface Outcome {
  readonly context: string;
  readonly blocked?: HookError;
}
const empty: Outcome = { context: "" };

export class SessionHooks extends Context.Reference<{
  readonly prepare: (turn: Turn) => Effect.Effect<string | undefined>;
  readonly start: (turn: Turn) => Effect.Effect<Outcome>;
  readonly end: (
    threadId: ThreadId,
    reason: "settled" | "archived" | "deleted" | "other",
  ) => Effect.Effect<void>;
}>("t3/orchestration-v2/SessionHooks", {
  defaultValue: () => ({
    prepare: () => Effect.undefined,
    start: () => Effect.succeed(empty),
    end: () => Effect.void,
  }),
}) {}

export const layer = Layer.effect(
  SessionHooks,
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const projects = yield* ProjectStoreV2;
    const threads = yield* ProjectionStoreV2;
    const serverSecrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const hostEnv = yield* HostProcess.Environment;
    const hotbed = yield* HotbedSessions.automatic;
    const connections = yield* makeMcpConnections(McpProtocol.v2025_11_25);

    const call = Effect.fn("SessionHooks.call")(function* (
      config: ServerSettings,
      thread: OrchestrationV2AppThread,
      handler: Handler,
      event: EventName,
      cwd: string,
      fields: Fields,
    ) {
      const failure = hookFailure(event, handler);
      const configured = resolveAgentTools(
        config,
        thread.projectId,
        thread.toolOverrides,
      ).servers.find((s) => s.name === handler.server);
      if (!configured) return yield* failure;
      const server = yield* connections.expand(configured);
      const input = { hook_event_name: event, session_id: thread.id, cwd, ...fields };
      const args =
        handler.input === undefined
          ? input
          : Object.fromEntries(
              Object.entries(handler.input).map(([k, v]) => [k, interpolate(v, input)]),
            );
      const exchange = Effect.fn("SessionHooks.exchange")(function* (
        connection: McpClient.Transport,
      ) {
        const client = yield* McpClient.make({ name: "T3 Code", version: "1.0.0" }).pipe(
          Effect.provideService(McpClient.Transport, connection),
        );
        return yield* client.callTool({
          tool: new McpSchema.Tool({ name: handler.tool, inputSchema: { type: "object" } }),
          arguments: args,
        });
      });
      const result =
        server.transport.type === "stdio"
          ? yield* connections
              .stdio(server.transport, cwd, {
                T3CODE_THREAD_ID: thread.id,
                T3CODE_HOOK_EVENT: event,
              })
              .pipe(Effect.flatMap(exchange), Effect.scoped)
          : yield* connections.http(
              server,
              managedCapabilityDenial(settings.managedPolicy, "mcpGateway") === undefined,
              {},
              exchange,
              timeoutMs(handler),
            );
      if (result.isError) return yield* failure;
      const item = result.content[0];
      const decoded =
        result.structuredContent !== undefined
          ? decodeObject(result.structuredContent)
          : result.content.length === 1 && item?.type === "text"
            ? decodeText(item.text)
            : Option.none();
      if (Option.isNone(decoded)) return yield* failure;
      const output = decoded.value;
      if (output.hookSpecificOutput && output.hookSpecificOutput.hookEventName !== event)
        return yield* failure;
      return output;
    });

    const run = Effect.fn("SessionHooks.run")(function* (
      config: ServerSettings,
      thread: OrchestrationV2AppThread,
      cwd: string,
      event: EventName,
      fields: Fields,
    ): Effect.fn.Return<Outcome> {
      const groups = config.hooks?.[event] ?? [];
      const context: string[] = [];
      for (const group of groups) {
        if (!matches(group.matcher, fields.source ?? fields.reason ?? "")) continue;
        for (const handler of group.hooks) {
          const result = yield* call(config, thread, handler, event, cwd, fields).pipe(
            Effect.timeout(timeoutMs(handler)),
            Effect.result,
          );
          if (result._tag === "Failure") {
            yield* Effect.logWarning("MCP hook failed", {
              threadId: thread.id,
              event,
              server: handler.server,
              tool: handler.tool,
              reason: result.failure._tag,
            });
            if (handler.onFailure === "block" && event !== "SessionEnd") {
              return {
                context: "",
                blocked: hookFailure(event, handler),
              };
            }
            continue;
          }
          if (event === "SessionEnd") continue;
          if (result.success.continue === false) {
            return {
              context: "",
              blocked: new HookError({
                message: result.success.stopReason || `Stopped by ${event} hook.`,
              }),
            };
          }
          const text = result.success.hookSpecificOutput?.additionalContext;
          if (text) context.push(text);
        }
      }
      return { context: context.join("\n\n") };
    });

    return SessionHooks.of({
      prepare: Effect.fn("SessionHooks.prepare")(function* ({ thread, cwd, source, model }) {
        if (!hotbed || isMiniOrbThreadId(thread.id)) return undefined;
        const config = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
        if (!config || !HotbedSessions.enabled(config, thread)) return undefined;
        // Native Dockyard 7 Cloud memories replace Hotbed memories whenever this machine is linked to D7.
        const linkedToDockyard =
          Option.isSome(serverSecrets) &&
          Option.isSome(
            yield* serverSecrets.value
              .get("d7-machine")
              .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
          );
        const omitMemories = linkedToDockyard && hostEnv.T3CODE_HOTBED_MEMORIES !== "1";
        const context = yield* hotbed
          .start(thread.id, cwd, model, source === "continue", { omitMemories })
          .pipe(Effect.orElseSucceed(() => undefined));
        if (context !== undefined) return context;
        yield* Effect.logWarning("Could not start Hotbed session", { threadId: thread.id });
        return "";
      }),
      start: Effect.fn("SessionHooks.start")(function* ({ thread, cwd, source, model }) {
        if (isMiniOrbThreadId(thread.id)) return empty;
        const config = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
        if (!config?.hooks) return empty;
        const start =
          source === "continue"
            ? empty
            : yield* run(config, thread, cwd, "SessionStart", { source, model });
        if (start.blocked) return start;
        const turn = yield* run(config, thread, cwd, "TurnStart", { source, model });
        return turn.blocked
          ? turn
          : { context: [start.context, turn.context].filter(Boolean).join("\n\n") };
      }),
      end: Effect.fn("SessionHooks.end")(
        function* (threadId, reason) {
          if (isMiniOrbThreadId(threadId)) return;
          const config = yield* settings.getSettings;
          if (hotbed && !HotbedSessions.usesAdapter(config)) {
            const ended = yield* hotbed.end(threadId).pipe(Effect.orElseSucceed(() => false));
            if (!ended) yield* Effect.logWarning("Could not close Hotbed session", { threadId });
          }
          if (!config.hooks?.SessionEnd?.length) return;
          const thread = yield* threads.getThread(threadId);
          const cwd =
            thread.worktreePath ??
            Option.getOrUndefined(yield* projects.get(thread.projectId, { includeDeleted: true }))
              ?.workspaceRoot;
          if (cwd) yield* run(config, thread, cwd, "SessionEnd", { reason });
        },
        Effect.catch(() =>
          Effect.logWarning("Could not load MCP session cleanup settings or workspace"),
        ),
      ),
    });
  }),
);
