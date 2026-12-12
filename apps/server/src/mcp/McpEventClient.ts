import {
  mcpServerVariableRecord,
  NonNegativeInt,
  OrchestratorMcpFailure,
  type McpEventWatch,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { responsePayloads } from "@t3tools/shared/mcpResponsePayloads";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import { gatewayCandidate } from "./mcpGatewayPolicy.ts";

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
const ResponseEnvelope = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Literal(1),
  result: Schema.optional(Schema.Unknown),
});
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
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const request = Effect.fn("McpEventClient.request")(function* (
    thread: OrchestrationV2AppThread,
    name: string,
    method: "events/list" | "events/poll",
    params: Record<string, unknown>,
  ) {
    const config = yield* settings.getSettings.pipe(Effect.mapError(failed));
    if (!config.mcpGatewayEnabled)
      return yield* invalid("Enable MCP gateway in Settings → Labs first.");
    const configured = gatewayCandidate(config, thread, name);
    if (!configured)
      return yield* invalid("Choose an enabled HTTP MCP server available to this thread.");
    const env = yield* HostProcess.Environment;
    const missing = environmentReferenceNames([configured]).filter((key) => env[key] === undefined);
    const shell: Partial<Record<string, string>> =
      !missing.length || Option.isNone(spawner)
        ? {}
        : yield* readLoginShellVariables(missing).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            Effect.mapError(failed),
          );
    const [server] = expandEnvironmentReferences(
      [configured],
      (key) => env[key] ?? shell[key],
    ).servers;
    if (server?.transport.type !== "http" || !parseCredentialDestination(server.transport.url))
      return yield* invalid(
        "Check the server address and its environment variables. Use HTTPS or local HTTP.",
      );
    const transport = server.transport;
    const token = yield* oauth.accessToken(server);
    if (
      token === undefined &&
      (transport.oauth !== undefined || (yield* oauth.holdsToken(server)))
    ) {
      return yield* invalid("Sign in to the MCP server first.");
    }
    const send = Effect.fn("McpEventClient.send")(
      function* (accessToken: string | undefined) {
        const version = "2026-07-28";
        const outgoing = HttpClientRequest.post(transport.url).pipe(
          HttpClientRequest.setHeaders(mcpServerVariableRecord(transport.headers)),
          HttpClientRequest.setHeaders({
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": version,
            "mcp-method": method,
            ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
          }),
          HttpClientRequest.bodyJsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": version,
                "io.modelcontextprotocol/clientCapabilities": {
                  extensions: { "io.modelcontextprotocol/events": {} },
                },
                "io.modelcontextprotocol/clientInfo": { name: "T3 Code", version: "1.0.0" },
              },
            },
          }),
        );
        const response = yield* HttpClient.withScope(client)
          .execute(
            accessToken === undefined
              ? outgoing
              : HttpClientRequest.bearerToken(outgoing, accessToken),
          )
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.mapError(failed),
          );
        if (response.status === 401) return undefined;
        if (response.status !== 200) return yield* failed();
        let bytes = 0;
        const body = yield* Stream.toReadableStreamEffect(
          response.stream.pipe(
            Stream.mapEffect((chunk) => {
              bytes += chunk.byteLength;
              return bytes > 1024 * 1024 ? Effect.fail(failed()) : Effect.succeed(chunk);
            }),
          ),
        );
        const payload = yield* responsePayloads(
          new Response(body, {
            headers: { "content-type": response.headers["content-type"] ?? "" },
          }),
          failed,
        ).pipe(Stream.filter(Schema.is(ResponseEnvelope)), Stream.runHead);
        if (Option.isNone(payload) || payload.value.result === undefined) return yield* failed();
        return payload.value;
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
