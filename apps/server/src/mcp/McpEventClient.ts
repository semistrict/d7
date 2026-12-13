import {
  mcpServerVariableRecord,
  NonNegativeInt,
  OrchestratorMcpFailure,
  type McpEventWatch,
  type McpStdioTransport,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as ChildProcess from "effect/process/ChildProcess";
import { McpSchema, McpProtocol, McpClient } from "effect/ai";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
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
const limits = { protocol, maxMessageBytes: 1024 * 1024 };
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
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const client = yield* HttpClient.HttpClient;
  const projects = yield* ProjectStoreV2;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;
  // Keep the configured process warm across polls, including concurrent watches in the same checkout.
  const processes = yield* RcMap.make({
    idleTimeToLive: "1 minute",
    lookup: ({ transport, cwd }: { transport: McpStdioTransport; cwd: string }) =>
      McpClient.stdio({
        ...limits,
        command: ChildProcess.make(transport.command, transport.args, {
          cwd,
          env: {
            ...Struct.pick(env, [
              "HOME",
              "PATH",
              "USER",
              "LOGNAME",
              "SHELL",
              "LANG",
              "TMPDIR",
              "TEMP",
              "TMP",
              "APPDATA",
              "LOCALAPPDATA",
              "USERPROFILE",
              "SystemRoot",
              "SYSTEMROOT",
              "PATHEXT",
            ]),
            ...mcpServerVariableRecord(transport.env),
          },
          extendEnv: false,
          forceKillAfter: "1 second",
        }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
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
    const missing = environmentReferenceNames([configured]).filter((key) => env[key] === undefined);
    const shell: Partial<Record<string, string>> = !missing.length
      ? {}
      : yield* readLoginShellVariables(missing).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(failed),
        );
    const [server] = expandEnvironmentReferences(
      [configured],
      (key) => env[key] ?? shell[key],
    ).servers;
    if (!server) return yield* invalid("Check the MCP server’s environment variables.");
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
    if (!parseCredentialDestination(transport.url))
      return yield* invalid("Check the server address. Use HTTPS or local HTTP.");
    const token = yield* oauth.accessToken(server);
    if (
      token === undefined &&
      (transport.oauth !== undefined || (yield* oauth.holdsToken(server)))
    ) {
      return yield* invalid("Sign in to the MCP server first.");
    }
    const send = Effect.fn("McpEventClient.send")(
      function* (accessToken: string | undefined) {
        const connection = yield* McpClient.http({
          ...limits,
          url: transport.url,
          headers: {
            ...mcpServerVariableRecord(transport.headers),
            ...(accessToken === undefined ? {} : { authorization: "Bearer " + accessToken }),
            ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
          },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));
        return yield* exchange(connection).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.catchIf(
            (error) => error.reason._tag === "HttpError" && error.reason.status === 401,
            () => Effect.undefined,
          ),
        );
      },
      Effect.scoped,
      Effect.timeout("15 seconds"),
      Effect.mapError(failed),
    );
    let reply = yield* send(token);
    if (!reply && token) {
      const fresh = yield* oauth.accessToken(server, token);
      if (fresh && fresh !== token) reply = yield* send(fresh);
    }
    if (!reply) return yield* invalid("Sign in to the MCP server first.");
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
