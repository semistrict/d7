import {
  type McpStdioTransport,
  type ResolvedMcpServer,
  mcpServerVariableRecord,
} from "@t3tools/contracts/agentTools";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Struct from "effect/Struct";
import * as ChildProcess from "effect/process/ChildProcess";
import * as McpClient from "effect/ai/McpClient";
import type * as McpClientError from "effect/ai/McpClientError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const failed = () => invalid("MCP request failed. Check the server and sign-in.");

export const makeMcpConnections = Effect.fn("McpConnections.make")(function* (
  protocol: McpClient.Transport["protocol"],
) {
  const limits = { protocol, maxMessageBytes: 1024 * 1024 };
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const client = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;

  const expand = Effect.fn("McpConnections.expand")(function* (configured: ResolvedMcpServer) {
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
    return server;
  });
  const stdio = (
    transport: McpStdioTransport,
    cwd: string,
    extraEnv?: Readonly<Record<string, string>>,
  ) =>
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
          ...extraEnv,
        },
        extendEnv: false,
        forceKillAfter: "1 second",
      }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  const http = Effect.fn("McpConnections.http")(function* <A extends object>(
    server: ResolvedMcpServer,
    useGateway: boolean,
    headers: Readonly<Record<string, string>>,
    exchange: (
      connection: McpClient.Transport,
    ) => Effect.Effect<A, McpClientError.McpClientError, Scope.Scope>,
    timeoutMs = 15_000,
  ) {
    const transport = server.transport;
    if (transport.type !== "http") return yield* invalid("Expected HTTP transport.");
    if (!parseCredentialDestination(transport.url))
      return yield* invalid("Check the server address. Use HTTPS or local HTTP.");
    const token = useGateway ? yield* oauth.accessToken(server) : undefined;
    if (
      token === undefined &&
      (transport.oauth !== undefined || (useGateway && (yield* oauth.holdsToken(server))))
    ) {
      return yield* invalid("Sign in to the MCP server first.");
    }
    const send = Effect.fn("McpConnections.send")(
      function* (accessToken: string | undefined) {
        const connection = yield* McpClient.http({
          ...limits,
          url: transport.url,
          headers: {
            ...mcpServerVariableRecord(transport.headers),
            ...(accessToken === undefined ? {} : { authorization: "Bearer " + accessToken }),
            ...headers,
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
      Effect.timeout(timeoutMs),
      Effect.mapError(failed),
    );
    let reply = yield* send(token);
    if (!reply && token) {
      const fresh = yield* oauth.accessToken(server, token);
      if (fresh && fresh !== token) reply = yield* send(fresh);
    }
    if (!reply) return yield* invalid("Sign in to the MCP server first.");
    return reply;
  });
  return { expand, stdio, http };
});
