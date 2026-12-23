import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { FLAMINGO_ORIGIN, flamingoOriginOf } from "@t3tools/shared/flamingoEmbed";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpClient from "effect/ai/McpClient";
import type * as McpClientError from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeDockyardApi } from "./dockyardApi.ts";

const TOKEN_TIMEOUT = Duration.seconds(20);
/** Some tools drive a browser or run code before they answer. */
const TOOL_TIMEOUT = Duration.minutes(2);
const TOKEN_RENEWAL_MARGIN = Duration.seconds(60);
const TOOLS_TTL = Duration.minutes(10);
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_CHARS = 4_000;
/** One per workspace an account uses here. */
const MAX_WORKSPACES = 32;

const Assertion = Schema.Struct({ assertion: Schema.String, organization: Schema.String });
const Token = Schema.Struct({ access_token: Schema.String, expires_in: Schema.Finite });
const decodeAssertion = Schema.decodeUnknownEffect(Assertion);

interface FlamingoSession {
  readonly token: string;
  readonly organization: string;
  readonly lifetime: Duration.Duration;
}

export type FlamingoTool = Pick<McpSchema.Tool, "name" | "inputSchema"> & {
  readonly description: string;
};

export class FlamingoClient extends Context.Service<
  FlamingoClient,
  {
    /** Flamingo's id for the workspace that null `organization` stands for now. */
    readonly organization: (
      organization: string | null,
    ) => Effect.Effect<string, OrchestratorMcpFailure>;
    readonly listTools: (
      organization: string | null,
    ) => Effect.Effect<ReadonlyArray<FlamingoTool>, OrchestratorMcpFailure>;
    readonly callTool: (
      organization: string | null,
      name: string,
      args: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<McpSchema.CallToolResult, OrchestratorMcpFailure>;
  }
>()("t3/cloud/FlamingoClient") {}

const unreachable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not reach Flamingo. Try again.",
  });

/** The text of a tool's result. */
export const flamingoText = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

/** `T3_FLAMINGO_ORIGIN` points development at a Flamingo on this machine. */
const resolveOrigin = (raw = process.env.T3_FLAMINGO_ORIGIN) =>
  (raw === undefined ? null : flamingoOriginOf(raw)) ?? FLAMINGO_ORIGIN;

/**
 * Flamingo's tools, used as the account this machine is linked to: Dockyard 7 vouches for the
 * account, and Flamingo gives a short-lived token in return.
 */
const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const dockyard = yield* makeDockyardApi;
  const origin = resolveOrigin();

  /** `key` is from `keyFor`. */
  const signIn = Effect.fn("FlamingoClient.signIn")(function* (key: string) {
    const organization = key.slice(key.indexOf(" ") + 1);
    const vouched = yield* dockyard
      .requestJson("POST", "/api/dockyard/flamingo/agent", {
        flamingo: origin,
        ...(organization === "" ? {} : { organization }),
      })
      .pipe(Effect.flatMap((body) => decodeAssertion(body).pipe(Effect.mapError(unreachable))));
    const token = yield* http
      .execute(
        HttpClientRequest.post(`${origin}/oauth/token`).pipe(
          HttpClientRequest.bodyUrlParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: vouched.assertion,
          }),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Token)),
        Effect.timeout(TOKEN_TIMEOUT),
        Effect.tapError((cause) => Effect.logWarning("Flamingo sign-in failed", { cause })),
        Effect.mapError(unreachable),
      );
    return {
      token: token.access_token,
      organization: vouched.organization,
      lifetime: Duration.subtract(Duration.seconds(token.expires_in), TOKEN_RENEWAL_MARGIN),
    } satisfies FlamingoSession;
  });

  const sessions = yield* Cache.makeWith(signIn, {
    capacity: MAX_WORKSPACES,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? exit.value.lifetime : Duration.zero),
  });

  const keyFor = Effect.fnUntraced(function* (organization: string | null) {
    const credentials = yield* dockyard.credentials;
    if (credentials === null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "This needs Dockyard 7. Ask the user to sign in to it in T3 Code.",
      });
    }
    // The machine's key changes with the account it is linked to.
    return `${credentials.key} ${organization ?? ""}`;
  });

  const exchange = Effect.fn("FlamingoClient.exchange")(function* <A>(
    key: string,
    use: (client: McpClient.McpClient) => Effect.Effect<A, McpClientError.McpClientError>,
  ) {
    const attempt = Effect.fnUntraced(function* () {
      const { token } = yield* Cache.get(sessions, key);
      return yield* McpClient.make({ name: "T3 Code", version: "1.0.0" }).pipe(
        Effect.provideServiceEffect(
          McpClient.Transport,
          McpClient.http({
            url: `${origin}/mcp`,
            protocol: McpProtocol.v2025_11_25,
            maxMessageBytes: MAX_MESSAGE_BYTES,
            // Flamingo shows it on what agents change. It would forget `clientInfo` between calls.
            headers: {
              authorization: `Bearer ${token}`,
              "x-flamingo-agent-name": "Dockyard 7 agent",
            },
          }),
        ),
        Effect.flatMap(use),
        Effect.scoped,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.HttpClient, http),
        // Calls carry the user's data and token; neither goes into traces.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(TOOL_TIMEOUT),
      );
    });
    return yield* attempt().pipe(
      // A token can end early, such as after a deployment or a changed role.
      Effect.catchIf(
        (error) =>
          error._tag === "McpClientError" &&
          error.reason._tag === "HttpError" &&
          error.reason.status === 401,
        () => Cache.invalidate(sessions, key).pipe(Effect.andThen(attempt())),
      ),
      Effect.catchTags({
        McpClientError: ({ reason }) =>
          Effect.logWarning("Flamingo request failed", { reason: reason._tag }).pipe(
            Effect.andThen(Effect.fail(unreachable())),
          ),
        TimeoutError: () => Effect.fail(unreachable()),
      }),
    );
  });

  const tools = yield* Cache.makeWith(
    (key: string) =>
      exchange(key, (client) => client.listTools()).pipe(
        Effect.map((listed) =>
          listed.map(({ name, description = "", inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        ),
      ),
    {
      capacity: MAX_WORKSPACES,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? TOOLS_TTL : Duration.zero),
    },
  );

  return FlamingoClient.of({
    organization: Effect.fn("FlamingoClient.organization")(function* (organization) {
      const session = yield* Cache.get(sessions, yield* keyFor(organization));
      // Later calls name the workspace, and must not sign in to it a second time.
      yield* Cache.set(sessions, yield* keyFor(session.organization), session);
      return session.organization;
    }),
    listTools: Effect.fn("FlamingoClient.listTools")(function* (organization) {
      return yield* Cache.get(tools, yield* keyFor(organization));
    }),
    callTool: Effect.fn("FlamingoClient.callTool")(function* (organization, name, args) {
      const result = yield* exchange(yield* keyFor(organization), (client) =>
        client.callTool({
          tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
          arguments: args,
        }),
      );
      if (result.isError !== true) return result;
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: flamingoText(result).slice(0, MAX_ERROR_CHARS) || "Flamingo refused this call.",
      });
    }),
  });
});

export const layer = Layer.effect(FlamingoClient, make);
