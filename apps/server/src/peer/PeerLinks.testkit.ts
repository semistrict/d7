import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { DOCKYARD_PEERS_PATH } from "@t3tools/contracts/dockyardProtocol";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { CloudPeerAccess } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpMethod from "effect/http/HttpMethod";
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
import * as DockyardPeerAuth from "./DockyardPeerAuth.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

class PeerTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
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
  Layer.mergeAll(EnvironmentAuth.layer, DockyardPeerAuth.layer).pipe(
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
 * The target environment, served locally with real `DockyardPeerAuth`, `/mcp`, descriptor,
 * and optional routes (such as `LinkThreadHttp` or upload routes).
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
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.url.startsWith("/.well-known/t3/environment")) {
            yield* Ref.update(probes, (count) => count + 1);
            if (yield* Ref.get(asleep)) {
              yield* Queue.offer(unanswered, undefined);
              yield* Deferred.await(wake);
              return yield* Effect.die("the peer was closed while asleep");
            }
          }
          const secret = request.headers[DockyardPeerAuth.DOCKYARD_PEER_SECRET_HEADER];
          if (secret !== undefined && !request.url.startsWith("/.well-known/")) {
            yield* Ref.update(bearers, (seen) => [...seen, secret]);
          }
          return yield* httpEffect;
        }),
      { global: true },
    );
    const layerRoutes = Layer.mergeAll(
      HttpApiBuilder.layer(PeerTestApi).pipe(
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
    const peerAuth = Context.get(authContext, DockyardPeerAuth.DockyardPeerAuth);
    const settings = Context.get(authContext, ServerSettings.ServerSettingsService);
    return {
      url,
      auth,
      peerAuth,
      settings,
      descriptor,
      bearers,
      probes,
      asleep,
      online,
      unanswered,
      setAccess: (access: CloudPeerAccess) =>
        settings.updateSettings({ cloudPeerAccess: access }).pipe(Effect.asVoid),
    };
  });

export type ServedPeer = Effect.Success<ReturnType<typeof servePeer>>;

/** In-process test hub mimicking D7 Cloud's peer discovery and proxy, and its saved threads. */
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

const makeTestCloudPeerHub = (selfDescriptor: ExecutionEnvironmentDescriptor) =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const registered = yield* Ref.make<ReadonlyMap<EnvironmentId, ServedPeer>>(new Map());
    const savedThreads = yield* Ref.make<ReadonlyMap<string, unknown>>(new Map());
    const proxyHandler = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = request.headers.authorization;
      const callerEnvId = request.headers["x-d7-environment-id"];
      if (auth !== `D7-Machine ${TEST_D7_KEY}` || callerEnvId !== selfDescriptor.environmentId) {
        return HttpServerResponse.empty({ status: 403 });
      }
      const parsed = new URL(request.url, "http://127.0.0.1");
      if (parsed.pathname === DOCKYARD_PEERS_PATH && request.method === "GET") {
        const peersMap = yield* Ref.get(registered);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const peers = yield* Effect.forEach([...peersMap.values()], (peer) =>
          Effect.gen(function* () {
            const desc = yield* Ref.get(peer.descriptor);
            const isOnline = yield* Ref.get(peer.online);
            const access = yield* peer.peerAuth.effectiveAccess;
            return {
              environmentId: desc.environmentId,
              label: desc.label,
              online: isOnline,
              access,
              linkedAt: "2026-10-01T12:00:00.000Z",
              lastSeenAt: isOnline ? nowIso : null,
            };
          }),
        );
        return HttpServerResponse.jsonUnsafe({ peers });
      }
      const saved = /^\/api\/dockyard\/threads\/([^/]+)\/fork-source$/.exec(parsed.pathname);
      if (saved) {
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
      const match = /^\/_d7\/peers\/([^/]+)(\/.*)$/.exec(parsed.pathname);
      if (!match) return HttpServerResponse.empty({ status: 404 });
      const targetEnvId = decodeURIComponent(match[1]!);
      const subpath = match[2]!;
      const peersMap = yield* Ref.get(registered);
      const target = peersMap.get(EnvironmentId.make(targetEnvId));
      if (!target) {
        return HttpServerResponse.jsonUnsafe({ error: "peer_not_found" }, { status: 404 });
      }
      if (!(yield* Ref.get(target.online))) {
        return HttpServerResponse.jsonUnsafe({ error: "peer_offline" }, { status: 503 });
      }
      const forwardHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.headers)) {
        const lower = k.toLowerCase();
        if (
          typeof v === "string" &&
          lower !== "host" &&
          lower !== "authorization" &&
          lower !== "x-d7-environment-id" &&
          lower !== "content-length"
        ) {
          forwardHeaders[lower] = v;
        }
      }
      forwardHeaders[DockyardPeerAuth.DOCKYARD_PEER_SECRET_HEADER] = target.peerAuth.secret;
      forwardHeaders[DockyardPeerAuth.DOCKYARD_PEER_ENV_ID_HEADER] = selfDescriptor.environmentId;
      forwardHeaders[DockyardPeerAuth.DOCKYARD_PEER_LABEL_HEADER] = encodeURIComponent(
        selfDescriptor.label,
      );
      const targetUrl = `${target.url}${subpath}${parsed.search}`;
      const bodyBytes =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : yield* request.arrayBuffer;
      const upstreamReq = HttpClientRequest.make(request.method as HttpMethod.HttpMethod)(
        targetUrl,
      ).pipe(HttpClientRequest.setHeaders(forwardHeaders), (req) =>
        bodyBytes !== undefined
          ? HttpClientRequest.setBody(
              req,
              HttpBody.uint8Array(new Uint8Array(bodyBytes), forwardHeaders["content-type"]),
            )
          : req,
      );
      const upstream = yield* httpClient
        .execute(upstreamReq)
        .pipe(Effect.orElseSucceed(() => null));
      if (upstream === null) {
        return HttpServerResponse.jsonUnsafe({ error: "peer_offline" }, { status: 503 });
      }
      const responseHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(upstream.headers)) {
        const lower = key.toLowerCase();
        if (
          typeof value === "string" &&
          lower !== "transfer-encoding" &&
          lower !== "content-length"
        ) {
          responseHeaders[key] = value;
        }
      }
      if (upstream.headers["content-type"]?.includes("text/event-stream")) {
        return HttpServerResponse.stream(upstream.stream, {
          status: upstream.status,
          headers: responseHeaders,
        });
      }
      const data = yield* upstream.arrayBuffer.pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)));
      return HttpServerResponse.uint8Array(new Uint8Array(data), {
        status: upstream.status,
        headers: responseHeaders,
      });
    });

    const route = HttpRouter.add("*", "/*", proxyHandler);
    const serverContext = yield* HttpRouter.serve(route, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provideMerge(Layer.fresh(NodeHttpServer.layerTest)), Layer.build);
    const address = Context.get(serverContext, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
    const origin = `http://127.0.0.1:${address.port}`;
    return TestCloudPeerHub.of({
      origin,
      register: (peer, access) =>
        Effect.gen(function* () {
          if (access !== undefined) {
            yield* peer.setAccess(access).pipe(Effect.orDie);
          }
          const desc = yield* Ref.get(peer.descriptor);
          yield* Ref.update(registered, (current) =>
            new Map(current).set(desc.environmentId, peer),
          );
        }),
      unregister: (environmentId) =>
        Ref.update(registered, (current) => {
          const next = new Map(current);
          next.delete(environmentId);
          return next;
        }),
      saveThread: (environmentId, threadId, snapshot) =>
        Ref.update(savedThreads, (current) =>
          new Map(current).set(`${environmentId}/${threadId}`, snapshot),
        ),
    });
  });

const hubsByPeerLinks = new WeakMap<PeerLinks.PeerLinks["Service"], TestCloudPeerHub["Service"]>();

/**
 * The calling environment signed into an in-process D7 Cloud peer hub.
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
  const hubLayer = Layer.effect(TestCloudPeerHub, makeTestCloudPeerHub(descriptor)).pipe(
    Layer.provide(NodeHttpClient.layerUndici),
  );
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
