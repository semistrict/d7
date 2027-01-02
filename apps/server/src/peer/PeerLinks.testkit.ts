import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  RelayAccessTokenType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayWebClientId,
} from "@t3tools/contracts/relay";
import { type CloudPeerAccess, DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as DockyardLink from "../cloud/DockyardLink.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { effectiveCloudPeerAccess } from "./cloudPeerAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

class PeerTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.mcpOAuth) {}

export const descriptorOf = (
  environmentId: string,
  label: string,
  capabilities: Partial<ExecutionEnvironmentDescriptor["capabilities"]> = {},
): ExecutionEnvironmentDescriptor => ({
  environmentId: EnvironmentId.make(environmentId),
  label,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
    ...capabilities,
  },
});

const layerEnvironmentAuth = (prefix: string) =>
  EnvironmentAuth.layer.pipe(
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(Sqlite.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

/**
 * The target environment, served locally with real `EnvironmentAuth` (`/oauth/token` DPoP),
 * `/mcp`, descriptor, and optional routes (such as `LinkThreadHttp` or upload routes).
 */
export const servePeer = <E, R, E2 = never, R2 = never>(
  initial: ExecutionEnvironmentDescriptor,
  tools: Layer.Layer<never, E, R>,
  routes: Layer.Layer<never, E2, R2> = Layer.empty,
) =>
  Effect.gen(function* () {
    const descriptor = yield* Ref.make(initial);
    const bearers = yield* Ref.make<ReadonlyArray<string>>([]);
    const probes = yield* Ref.make(0);
    const asleep = yield* Ref.make(false);
    const online = yield* Ref.make(true);
    const unlinked = yield* Ref.make(false);
    const unanswered = yield* Queue.unbounded<void>();
    const wake = yield* Deferred.make<void>();
    const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Ref.get(descriptor).pipe(Effect.map((current) => current.environmentId)),
      getDescriptor: Ref.get(descriptor),
    });
    const authContext = yield* Layer.build(layerEnvironmentAuth("t3-peer-link-peer-"));
    const layerRecordRequests = HttpRouter.middleware(
      (httpEffect) =>
        Effect.gen(function* () {
          if (yield* Ref.get(unlinked)) {
            return HttpServerResponse.empty({ status: 404 });
          }
          if (!(yield* Ref.get(online))) {
            return HttpServerResponse.empty({ status: 503 });
          }
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.url.startsWith("/.well-known/t3/environment")) {
            yield* Ref.update(probes, (count) => count + 1);
            if (yield* Ref.get(asleep)) {
              yield* Queue.offer(unanswered, undefined);
              yield* Deferred.await(wake);
              return yield* Effect.die("the peer was closed while asleep");
            }
          }
          const authorization = request.headers.authorization;
          if (
            authorization !== undefined &&
            !request.url.startsWith("/.well-known/") &&
            !request.url.startsWith("/oauth/token")
          ) {
            yield* Ref.update(bearers, (seen) => [...seen, authorization]);
          }
          return yield* httpEffect;
        }),
      { global: true },
    );
    const layerRoutes = Layer.mergeAll(
      HttpApiBuilder.layer(PeerTestApi).pipe(
        Layer.provide(AuthHttp.layer),
        Layer.provide(
          McpOAuthHttp.layerWithLinkState(() => Effect.succeed({ linked: false })).pipe(
            Layer.provide(McpOAuth.layer),
          ),
        ),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      McpHttpServer.layerMcpTransport(tools).pipe(
        Layer.provide(McpSessionRegistryTestkit.layer),
        Layer.provide(McpOAuth.layerMcpClientAuthenticator),
      ),
      routes,
    ).pipe(
      Layer.provide(layerRecordRequests),
      Layer.provide(layerEnvironment),
      Layer.provide(Layer.succeedContext(authContext)),
    );
    yield* HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provide(Layer.succeedContext(authContext)),
      Layer.fresh,
      Layer.build,
    );
    yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
    const address = (yield* HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    const url = `http://127.0.0.1:${address.port}`;
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const settings = Context.get(authContext, ServerSettings.ServerSettingsService);
    const effectiveAccess = settings.getSettings.pipe(
      Effect.map((current) =>
        effectiveCloudPeerAccess(current.cloudPeerAccess, settings.managedPolicy),
      ),
      Effect.orElseSucceed(() =>
        effectiveCloudPeerAccess(DEFAULT_CLOUD_PEER_ACCESS, settings.managedPolicy),
      ),
    );
    return {
      url,
      auth,
      settings,
      effectiveAccess,
      descriptor,
      bearers,
      probes,
      asleep,
      online,
      unlinked,
      unanswered,
      setAccess: (access: CloudPeerAccess) =>
        settings.updateSettings({ cloudPeerAccess: access }).pipe(Effect.asVoid),
    };
  });

export type ServedPeer = Effect.Success<ReturnType<typeof servePeer>>;

/** In-process test hub mimicking D7 Cloud's T3 Connect relay endpoints and saved threads. */
export class TestCloudPeerHub extends Context.Service<
  TestCloudPeerHub,
  {
    readonly origin: string;
    readonly register: (peer: ServedPeer, access?: CloudPeerAccess) => Effect.Effect<void>;
    readonly unregister: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly saveThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      snapshot: unknown,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks.testkit/TestCloudPeerHub") {}

const TEST_D7_KEY = "test-d7-machine-key-0123456789abcdef0123456";
const TEST_ACCOUNT_ID = "gh:test-owner";

const makeTestCloudPeerHub = (selfDescriptor: ExecutionEnvironmentDescriptor) =>
  Effect.gen(function* () {
    const registered = yield* Ref.make<ReadonlyMap<EnvironmentId, ServedPeer>>(new Map());
    const savedThreads = yield* Ref.make<ReadonlyMap<string, unknown>>(new Map());
    const relayTokens = yield* Ref.make<ReadonlySet<string>>(new Set());
    const dpopTokens = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
    const usedJtis = yield* Ref.make<ReadonlySet<string>>(new Set());
    const originRef = yield* Ref.make("");

    const verifyDpop = Effect.fnUntraced(function* (
      request: HttpServerRequest.HttpServerRequest,
      fullUrl: string,
      expected?: { readonly thumbprint: string; readonly accessToken: string },
    ) {
      const now = yield* DateTime.now;
      const result = verifyDpopProof({
        proof: request.headers.dpop,
        method: request.method,
        url: fullUrl,
        nowEpochSeconds: Math.floor(DateTime.toEpochMillis(now) / 1_000),
        ...(expected === undefined
          ? {}
          : {
              expectedThumbprint: expected.thumbprint,
              expectedAccessToken: expected.accessToken,
            }),
      });
      if (!result.ok) return null;
      const key = `${result.thumbprint}:${result.jti}`;
      const seen = yield* Ref.get(usedJtis);
      if (seen.has(key)) return null;
      yield* Ref.update(usedJtis, (current) => new Set(current).add(key));
      return result;
    });

    const tokenSeq = yield* Ref.make(0);
    const nextToken = (prefix: string) =>
      Ref.updateAndGet(tokenSeq, (n) => n + 1).pipe(Effect.map((n) => `${prefix}-${n}`));

    const hubHandler = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const hubOrigin = yield* Ref.get(originRef);
      const parsed = new URL(request.url, hubOrigin);
      const fullUrl = `${hubOrigin}${parsed.pathname}${parsed.search}`;

      const isMachineAuthorized =
        request.headers.authorization === `D7-Machine ${TEST_D7_KEY}` &&
        request.headers["x-d7-environment-id"] === selfDescriptor.environmentId;

      if (parsed.pathname === "/api/dockyard/desktop-relay-session" && request.method === "POST") {
        if (!isMachineAuthorized) return HttpServerResponse.empty({ status: 403 });
        const token = yield* nextToken("relay-session");
        yield* Ref.update(relayTokens, (current) => new Set(current).add(token));
        return HttpServerResponse.jsonUnsafe({
          relayUrl: hubOrigin,
          accountId: TEST_ACCOUNT_ID,
          token,
        });
      }

      if (parsed.pathname === "/v1/environments" && request.method === "GET") {
        const bearer = request.headers.authorization?.replace(/^Bearer /i, "") ?? "";
        if (!(yield* Ref.get(relayTokens)).has(bearer)) {
          return HttpServerResponse.empty({ status: 403 });
        }
        const peersMap = yield* Ref.get(registered);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const environments = yield* Effect.forEach([...peersMap.values()], (peer) =>
          Effect.gen(function* () {
            const desc = yield* Ref.get(peer.descriptor);
            const isOnline = yield* Ref.get(peer.online);
            const peerAccess = yield* peer.effectiveAccess;
            const wsUrl = peer.url.replace(/^http:/, "ws:");
            return {
              id: desc.environmentId,
              environmentId: desc.environmentId,
              label: desc.label,
              online: isOnline,
              peerAccess,
              linkedAt: "2026-10-01T12:00:00.000Z",
              lastSeenAt: isOnline ? nowIso : null,
              endpoint: {
                httpBaseUrl: peer.url,
                wsBaseUrl: wsUrl,
                providerKind: "t3_relay",
              },
            };
          }),
        );
        return HttpServerResponse.jsonUnsafe({ environments });
      }

      if (parsed.pathname === "/v1/client/dpop-token" && request.method === "POST") {
        const bodyText = yield* request.text;
        const form = new URLSearchParams(bodyText);
        const subjectToken = form.get("subject_token") ?? "";
        if (!(yield* Ref.get(relayTokens)).has(subjectToken)) {
          return HttpServerResponse.empty({ status: 403 });
        }
        const scope = form.get("scope") ?? "";
        if (
          form.get("client_id") !== RelayWebClientId ||
          form.get("resource") !== hubOrigin ||
          !scope
            .split(" ")
            .every((s) => s === RelayEnvironmentConnectScope || s === RelayEnvironmentStatusScope)
        ) {
          return HttpServerResponse.empty({ status: 403 });
        }
        const proof = yield* verifyDpop(request, fullUrl);
        if (proof === null) return HttpServerResponse.empty({ status: 403 });
        const accessToken = yield* nextToken("relay-dpop");
        yield* Ref.update(dpopTokens, (current) =>
          new Map(current).set(accessToken, proof.thumbprint),
        );
        return HttpServerResponse.jsonUnsafe({
          access_token: accessToken,
          token_type: "DPoP",
          issued_token_type: RelayAccessTokenType,
          expires_in: 120,
          scope,
        });
      }

      const connectMatch = /^\/v1\/environments\/([^/]+)\/connect$/.exec(parsed.pathname);
      if (connectMatch && request.method === "POST") {
        const header = request.headers.authorization ?? "";
        if (!header.startsWith("DPoP ")) return HttpServerResponse.empty({ status: 403 });
        const token = header.slice("DPoP ".length);
        const expectedThumbprint = (yield* Ref.get(dpopTokens)).get(token);
        if (expectedThumbprint === undefined) return HttpServerResponse.empty({ status: 403 });
        const proof = yield* verifyDpop(request, fullUrl, {
          thumbprint: expectedThumbprint,
          accessToken: token,
        });
        if (proof === null) return HttpServerResponse.empty({ status: 403 });

        const targetEnvId = decodeURIComponent(connectMatch[1]!);
        const peersMap = yield* Ref.get(registered);
        const target = peersMap.get(EnvironmentId.make(targetEnvId));
        if (!target) {
          return HttpServerResponse.empty({ status: 404 });
        }
        if (!(yield* Ref.get(target.online))) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "RelayEnvironmentEndpointUnavailableError",
              code: "environment_endpoint_unavailable",
              reason: "endpoint_request_failed",
              endpointFailure: "tunnel_down",
            },
            { status: 502 },
          );
        }
        const issued = yield* target.auth
          .issueConnectCredential({
            proofKeyThumbprint: proof.thumbprint,
            requireApproval: false,
          })
          .pipe(Effect.orDie);
        return HttpServerResponse.jsonUnsafe({
          environmentId: targetEnvId,
          endpoint: {
            httpBaseUrl: target.url,
            wsBaseUrl: target.url.replace(/^http:/, "ws:"),
            providerKind: "t3_relay",
          },
          credential: issued.credential,
          expiresAt: DateTime.formatIso(issued.expiresAt),
        });
      }

      const saved = /^\/api\/dockyard\/threads\/([^/]+)\/fork-source$/.exec(parsed.pathname);
      if (saved) {
        if (!isMachineAuthorized) return HttpServerResponse.empty({ status: 403 });
        const key = `${parsed.searchParams.get("environmentId")}/${decodeURIComponent(saved[1]!)}`;
        // Dockyard 7 looks in the calling thread's organization, so a request must name it.
        const snapshot =
          request.headers["x-d7-thread-id"] === undefined
            ? undefined
            : (yield* Ref.get(savedThreads)).get(key);
        return snapshot === undefined
          ? HttpServerResponse.jsonUnsafe({ error: "Thread not found." }, { status: 404 })
          : HttpServerResponse.jsonUnsafe({ repository: null, snapshot });
      }

      return HttpServerResponse.empty({ status: 404 });
    });

    const route = HttpRouter.add("*", "/*", hubHandler);
    const serverContext = yield* HttpRouter.serve(route, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provideMerge(Layer.fresh(NodeHttpServer.layerTest)), Layer.build);
    const address = Context.get(serverContext, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
    const origin = `http://127.0.0.1:${address.port}`;
    yield* Ref.set(originRef, origin);
    return TestCloudPeerHub.of({
      origin,
      register: (peer, access) =>
        Effect.gen(function* () {
          if (access !== undefined) {
            yield* peer.setAccess(access).pipe(Effect.orDie);
          }
          yield* Ref.set(peer.unlinked, false);
          const desc = yield* Ref.get(peer.descriptor);
          yield* Ref.update(registered, (current) =>
            new Map(current).set(desc.environmentId, peer),
          );
        }),
      unregister: (environmentId) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(registered);
          const peer = current.get(environmentId);
          if (peer !== undefined) {
            yield* Ref.set(peer.unlinked, true);
          }
          yield* Ref.update(registered, (map) => {
            const next = new Map(map);
            next.delete(environmentId);
            return next;
          });
        }),
      saveThread: (environmentId, threadId, snapshot) =>
        Ref.update(savedThreads, (current) =>
          new Map(current).set(`${environmentId}/${threadId}`, snapshot),
        ),
    });
  });

const hubsByPeerLinks = new WeakMap<PeerLinks.PeerLinks["Service"], TestCloudPeerHub["Service"]>();

/**
 * The calling environment signed into an in-process D7 Cloud T3 Connect hub.
 */
export const layerLinkingEnvironment = <E = never>(
  descriptor: ExecutionEnvironmentDescriptor,
  secrets: typeof ServerSecretStore.layer = ServerSecretStore.layer,
  database: Layer.Layer<
    SqlClient.SqlClient,
    E | Layer.Error<typeof Sqlite.layerMemory>
  > = Sqlite.layerMemory,
  settings = ServerSettings.layerTest(),
  httpClient: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
) => {
  const hubLayer = Layer.effect(TestCloudPeerHub, makeTestCloudPeerHub(descriptor));
  const dockyardLinkLayer = Layer.unwrap(
    Effect.map(TestCloudPeerHub, (hub) =>
      DockyardLink.layerTest({
        origin: hub.origin,
        key: TEST_D7_KEY,
        environmentId: descriptor.environmentId,
      }),
    ),
  ).pipe(Layer.provideMerge(hubLayer));

  const peerLinksWithHub = PeerLinks.layer.pipe(
    Layer.tap((ctx) =>
      Effect.map(TestCloudPeerHub, (hub) => {
        hubsByPeerLinks.set(Context.get(ctx, PeerLinks.PeerLinks), hub);
      }),
    ),
  );

  return PeerMcpClient.layer.pipe(
    Layer.provideMerge(peerLinksWithHub),
    Layer.provideMerge(dockyardLinkLayer),
    Layer.provideMerge(settings),
    Layer.provideMerge(database),
    Layer.provideMerge(secrets),
    Layer.provide(httpClient),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(descriptor.environmentId),
        getDescriptor: Effect.succeed(descriptor),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-here-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
};

/** Registers `peer` on the same D7 Cloud account hub with the given inbound access ceiling. */
export const linkTo = (
  links: PeerLinks.PeerLinks["Service"],
  peer: ServedPeer,
  access: AuthMcpClientAccess = "auto",
) =>
  Effect.suspend(() => {
    const hub = hubsByPeerLinks.get(links);
    if (!hub) {
      return Effect.die("linkTo requires a PeerLinks built with layerLinkingEnvironment");
    }
    return hub.register(peer, access);
  });

/** Removes `environmentId` from the same D7 Cloud account hub (simulates signing out of D7 Cloud). */
export const unlinkFrom = (links: PeerLinks.PeerLinks["Service"], environmentId: EnvironmentId) =>
  Effect.suspend(() => {
    const hub = hubsByPeerLinks.get(links);
    if (!hub) {
      return Effect.die("unlinkFrom requires a PeerLinks built with layerLinkingEnvironment");
    }
    return hub.unregister(environmentId);
  });

/** Gives the D7 Cloud hub a saved copy of a thread, as its machine uploads it. */
export const saveThread = (
  links: PeerLinks.PeerLinks["Service"],
  environmentId: EnvironmentId,
  threadId: ThreadId,
  snapshot: unknown,
) =>
  Effect.suspend(() => {
    const hub = hubsByPeerLinks.get(links);
    if (!hub) {
      return Effect.die("saveThread requires a PeerLinks built with layerLinkingEnvironment");
    }
    return hub.saveThread(environmentId, threadId, snapshot);
  });
