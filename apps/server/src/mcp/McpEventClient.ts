import {
  NonNegativeInt,
  OrchestratorMcpFailure,
  type McpEventWatch,
  type McpStdioTransport,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import { McpSchema, McpProtocol, type McpClient } from "effect/ai";
import * as ServerSettings from "../serverSettings.ts";
import { makeMcpConnections } from "./McpConnections.ts";
import { gatewayServer } from "./mcpGatewayPolicy.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";

const Cursor = Schema.String.check(Schema.isMaxLength(4096));
const Catalog = Schema.Struct({
  events: Schema.Array(McpSchema.EventDescriptor),
  nextCursor: Schema.optional(Cursor),
});
const Page = Schema.Struct({
  events: Schema.Array(McpSchema.EventOccurrence).check(Schema.isMaxLength(20)),
  cursor: Schema.NullOr(Cursor),
  truncated: Schema.Boolean,
  hasMore: Schema.Boolean,
  nextPollMs: NonNegativeInt,
});
const decodePage = Schema.decodeUnknownEffect(Page);
const decodeCatalog = Schema.decodeUnknownEffect(Catalog);
const protocol = McpProtocol.v2026_07_28;
const meta = {
  "io.modelcontextprotocol/protocolVersion": protocol.protocolVersion,
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { "io.modelcontextprotocol/events": {} },
  },
  "io.modelcontextprotocol/clientInfo": { name: "T3 Code", version: "1.0.0" },
};
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const failed = () =>
  invalid("MCP Events request failed. Check the server, sign-in and event arguments.");

export class McpEventClient extends Context.Service<
  McpEventClient,
  {
    readonly discover: (
      thread: OrchestrationV2AppThread,
      server: string,
      cursor?: string,
    ) => Effect.Effect<typeof Catalog.Type, OrchestratorMcpFailure>;
    readonly poll: (
      thread: OrchestrationV2AppThread,
      watch: McpEventWatch,
    ) => Effect.Effect<typeof Page.Type, OrchestratorMcpFailure>;
  }
>()("t3/mcp/McpEventClient") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStoreV2;
  const connections = yield* makeMcpConnections(protocol);
  // Keep the configured process warm across polls, including concurrent watches in the same checkout.
  const processes = yield* RcMap.make({
    idleTimeToLive: "1 minute",
    lookup: ({ transport, cwd }: { transport: McpStdioTransport; cwd: string }) =>
      connections.stdio(transport, cwd),
  });
  let sequence = 0;
  const request = Effect.fn("McpEventClient.request")(function* (
    thread: OrchestrationV2AppThread,
    name: string,
    method: "events/list" | "events/poll",
    params: Record<string, unknown>,
  ) {
    const config = yield* settings.getSettings.pipe(Effect.mapError(failed));
    if (!config.mcpGatewayEnabled)
      return yield* invalid("Enable MCP gateway in Settings → Labs first.");
    const configured = gatewayServer(config, thread, name);
    if (!configured)
      return yield* invalid("Choose an enabled MCP server available to this thread.");
    const server = yield* connections.expand(configured);
    const message: McpSchema.JsonRpcRequest = {
      jsonrpc: "2.0",
      id: ++sequence,
      method,
      params: { ...params, _meta: meta },
    };
    const exchange = (connection: McpClient.Transport) => connection.request(message);
    const transport = server.transport;
    if (transport.type === "stdio") {
      const project =
        thread.worktreePath === null
          ? yield* projects.get(thread.projectId).pipe(Effect.mapError(failed))
          : Option.none();
      const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
      if (!cwd) return yield* invalid("The thread has no workspace for this MCP server.");
      const key = { transport, cwd };
      const reply = yield* RcMap.get(processes, key).pipe(
        Effect.flatMap(exchange),
        Effect.scoped,
        Effect.timeout("15 seconds"),
        Effect.onError(() => RcMap.invalidate(processes, key)),
        Effect.mapError(failed),
      );
      if ("error" in reply) return yield* failed();
      return reply.result;
    }
    const reply = yield* connections.http(
      server,
      true,
      typeof params.name === "string" ? { "mcp-name": params.name } : {},
      exchange,
    );
    if ("error" in reply) return yield* failed();
    return reply.result;
  });
  return McpEventClient.of({
    discover: Effect.fn("McpEventClient.discover")(function* (thread, server, cursor) {
      return yield* request(thread, server, "events/list", { cursor }).pipe(
        Effect.flatMap(decodeCatalog),
        Effect.mapError((e) => (e._tag === "OrchestratorMcpFailure" ? e : failed())),
      );
    }),
    poll: Effect.fn("McpEventClient.poll")(function* (thread, watch) {
      const { subscription, cursor } = watch;
      const start =
        cursor === undefined
          ? { maxAgeMs: Math.max(0, (yield* Clock.currentTimeMillis) - watch.since) }
          : { cursor };
      const result = yield* request(thread, subscription.server, "events/poll", {
        name: subscription.event,
        arguments: subscription.arguments,
        ...start,
        maxEvents: watch.once ? 1 : 20,
      });
      const page = yield* decodePage(result).pipe(Effect.mapError(failed));
      if (
        page.events.some(
          (e) => e.name !== subscription.event || !e.eventId || e.eventId.length > 256,
        ) ||
        (watch.once && page.events.length > 1)
      )
        return yield* failed();
      return page;
    }),
  });
});
export const layer = Layer.effect(McpEventClient, make);
