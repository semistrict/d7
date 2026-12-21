import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  AuthSessionId,
  type IsoDateTime,
  SIDE_PANEL_PROXY_ROUTE_PREFIX,
  SidePanelError,
  SidePanelPluginKey,
} from "@t3tools/contracts";
import {
  buildSidePanelContentSecurityPolicy,
  injectSidePanelBootstrap,
  SIDE_PANEL_MAX_HTML_BYTES,
  SIDE_PANEL_PERMISSIONS_POLICY,
} from "@t3tools/shared/sidePanelWebMcp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import { requestUrl } from "../requestUrl.ts";
import * as SidePanelManager from "./SidePanelManager.ts";

const SIDE_PANEL_PROXY_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;

const SidePanelProxyClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("side-panel-proxy"),
  pluginKey: SidePanelPluginKey,
  sessionId: AuthSessionId,
  expiresAt: Schema.Number,
});
type SidePanelProxyClaims = typeof SidePanelProxyClaims.Type;

const decodeProxyClaims = Schema.decodeUnknownOption(Schema.fromJsonString(SidePanelProxyClaims));
const encodeProxyClaims = Schema.encodeSync(Schema.fromJsonString(SidePanelProxyClaims));

export class SidePanelProxyAuth extends Context.Service<
  SidePanelProxyAuth,
  {
    readonly createProxyUrl: (input: {
      readonly pluginKey: SidePanelPluginKey;
      readonly sessionId: AuthSessionId;
    }) => Effect.Effect<{ readonly url: string; readonly expiresAt: IsoDateTime }, SidePanelError>;
    readonly verifyToken: (
      token: string,
      expectedPluginKey: string,
    ) => Effect.Effect<Option.Option<SidePanelProxyClaims>>;
  }
>()("t3/sidePanels/SidePanelProxy/SidePanelProxyAuth") {}

const makeAuth = Effect.gen(function* () {
  const signer = yield* AssetSigner.AssetSigner;
  const sessions = yield* SessionStore.SessionStore;

  const createProxyUrl: SidePanelProxyAuth["Service"]["createProxyUrl"] = Effect.fn(
    "SidePanelProxyAuth.createProxyUrl",
  )(function* ({ pluginKey, sessionId }) {
    const now = yield* DateTime.now;
    const expiresAtDateTime = DateTime.add(now, { milliseconds: SIDE_PANEL_PROXY_TOKEN_TTL_MS });
    const expiresAtMs = DateTime.toEpochMillis(expiresAtDateTime);
    const payload = base64UrlEncode(
      encodeProxyClaims({
        version: 1,
        kind: "side-panel-proxy",
        pluginKey,
        sessionId,
        expiresAt: expiresAtMs,
      }),
    );
    const signature = yield* signer.sign(payload).pipe(
      Effect.mapError(
        (cause) =>
          new SidePanelError({
            reason: "execution-failed",
            message: "Could not sign side panel proxy URL.",
            pluginKey,
            cause,
          }),
      ),
    );
    const token = `${payload}.${signature}`;
    const encodedKey = encodeURIComponent(pluginKey);
    return {
      url: `${SIDE_PANEL_PROXY_ROUTE_PREFIX}/${token}/${encodedKey}/`,
      expiresAt: DateTime.formatIso(expiresAtDateTime),
    };
  });

  const verifyToken: SidePanelProxyAuth["Service"]["verifyToken"] = Effect.fn(
    "SidePanelProxyAuth.verifyToken",
  )(function* (token, expectedPluginKey) {
    const dot = token.indexOf(".");
    if (dot <= 0 || dot === token.length - 1 || token.indexOf(".", dot + 1) !== -1) {
      return Option.none();
    }
    const payload = token.slice(0, dot);
    const signature = token.slice(dot + 1);
    const valid = yield* signer.verify(payload, signature).pipe(Effect.orElseSucceed(() => false));
    if (!valid) return Option.none();
    const decodedJson = base64UrlDecodeUtf8(payload);
    if (decodedJson === undefined) return Option.none();
    const claimsOption = decodeProxyClaims(decodedJson);
    if (Option.isNone(claimsOption)) return Option.none();
    const claims = claimsOption.value;
    if (claims.pluginKey !== expectedPluginKey) return Option.none();
    const now = yield* Clock.currentTimeMillis;
    if (claims.expiresAt <= now) return Option.none();
    const active = yield* sessions.verifyActive(claims.sessionId).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    return active ? Option.some(claims) : Option.none();
  });

  return SidePanelProxyAuth.of({ createProxyUrl, verifyToken });
});

export const layerAuth = Layer.effect(SidePanelProxyAuth, makeAuth);

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "x-forwarded-proto",
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "transfer-encoding",
  "connection",
  "content-length",
  "set-cookie",
  "clear-site-data",
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
  "permissions-policy",
  "refresh",
]);

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const forwardHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  upstreamOrigin: string,
  proxyBasePath: string,
) => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (DROPPED_REQUEST_HEADERS.has(name) || value === undefined) continue;
    headers[name] = value;
  }
  headers["x-forwarded-prefix"] = proxyBasePath;
  if (request.headers.origin !== undefined) headers.origin = upstreamOrigin;
  return headers;
};

// CORS headers allow opaque-origin sandboxed iframes (both local and remote) to issue
// fetch/XHR/EventSource/module requests back to this authenticated token-scoped proxy path.
const SANDBOX_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
  "referrer-policy": "no-referrer",
};

const upstreamWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

const pumpFrames =
  /* Frame pumping runs continuously; a span per frame stream adds no diagnostic value. */
  Effect.fnUntraced(function* (source: Socket.Socket, sink: Socket.Writer) {
    const { pull } = yield* source.reader;
    while (true) {
      yield* sink.writeAll(yield* pull);
    }
  });

const proxyWebSocket = Effect.fn("SidePanelProxy.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
) {
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const client = yield* request.upgrade;
  const protocolHeader = request.headers["sec-websocket-protocol"];
  const protocols = protocolHeader
    ? protocolHeader
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  const upstream = yield* Socket.makeWebSocket(upstreamUrl, {
    openTimeout: "10 seconds",
    ...(protocols.length > 0 ? { protocols } : {}),
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const writeToClient = yield* client.writer;
      const writeToUpstream = yield* upstream.writer;
      return yield* Effect.raceFirst(
        pumpFrames(upstream, writeToClient),
        pumpFrames(client, writeToUpstream),
      );
    }),
  ).pipe(
    Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
    Effect.ignoreCause,
  );
  return HttpServerResponse.empty();
});

const rewriteRedirectLocation = (
  value: string,
  upstreamOrigin: string,
  proxyBasePath: string,
): string | null => {
  if (value.startsWith("/") && !value.startsWith("//")) {
    return value.startsWith(proxyBasePath) ? value : `${proxyBasePath}${value}`;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) {
    try {
      const target = new URL(value, upstreamOrigin);
      if (target.origin !== upstreamOrigin) return null;
      const pathWithQuery = `${target.pathname}${target.search}${target.hash}`;
      return pathWithQuery.startsWith(proxyBasePath)
        ? pathWithQuery
        : `${proxyBasePath}${pathWithQuery}`;
    } catch {
      return null;
    }
  }
  return value;
};

const parseProxyPath = (
  pathname: string,
): {
  readonly token: string;
  readonly encodedKey: string;
  readonly pluginKey: SidePanelPluginKey;
  readonly proxyBasePath: string;
  readonly upstreamPath: string;
  readonly missingTrailingSlash: boolean;
} | null => {
  const prefix = `${SIDE_PANEL_PROXY_ROUTE_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const firstSlash = rest.indexOf("/");
  if (firstSlash <= 0) return null;
  const token = rest.slice(0, firstSlash);
  const afterToken = rest.slice(firstSlash + 1);
  if (!afterToken) return null;
  const secondSlash = afterToken.indexOf("/");
  const encodedKey = secondSlash === -1 ? afterToken : afterToken.slice(0, secondSlash);
  if (!encodedKey) return null;
  let pluginKeyRaw: string;
  try {
    pluginKeyRaw = decodeURIComponent(encodedKey);
  } catch {
    return null;
  }
  const proxyBasePath = `${SIDE_PANEL_PROXY_ROUTE_PREFIX}/${token}/${encodedKey}`;
  const upstreamPath = secondSlash === -1 ? "/" : afterToken.slice(secondSlash) || "/";
  return {
    token,
    encodedKey,
    pluginKey: SidePanelPluginKey.make(pluginKeyRaw),
    proxyBasePath,
    upstreamPath,
    missingTrailingSlash: secondSlash === -1,
  };
};

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const parsed = parseProxyPath(url.value.pathname);
  if (parsed === null) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  if (
    request.method === "OPTIONS" &&
    request.headers["access-control-request-method"] !== undefined
  ) {
    return HttpServerResponse.empty({ status: 204, headers: SANDBOX_CORS_HEADERS });
  }

  const proxyAuth = yield* SidePanelProxyAuth;
  const claims = yield* proxyAuth.verifyToken(parsed.token, parsed.pluginKey);
  if (Option.isNone(claims)) {
    return HttpServerResponse.text("Unauthorized", { status: 401 });
  }

  if (parsed.missingTrailingSlash && request.method === "GET") {
    return HttpServerResponse.redirect(`${parsed.proxyBasePath}/${url.value.search}`, {
      status: 302,
      headers: { "referrer-policy": "no-referrer" },
    });
  }

  const manager = yield* SidePanelManager.SidePanelManager;
  const upstream = yield* manager.resolveUpstream(parsed.pluginKey);
  if (Option.isNone(upstream)) {
    return HttpServerResponse.text("Side panel is not running.", {
      status: 503,
      headers: SANDBOX_CORS_HEADERS,
    });
  }

  const upstreamOrigin = `http://127.0.0.1:${upstream.value.port}`;
  const upstreamUrl = `${upstreamOrigin}${parsed.upstreamPath}${url.value.search}`;

  if (isWebSocketUpgrade(request)) {
    const sessions = yield* SessionStore.SessionStore;
    const invalidated = sessions.awaitInvalidation(claims.value.sessionId).pipe(Effect.ignore);
    return yield* Effect.raceFirst(
      proxyWebSocket(request, upstreamUrl.replace(/^http/, "ws")),
      invalidated.pipe(Effect.as(HttpServerResponse.empty())),
    );
  }

  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", {
      status: 405,
      headers: SANDBOX_CORS_HEADERS,
    });
  }

  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders(forwardHeaders(request, upstreamOrigin, parsed.proxyBasePath)),
    method === "GET" || method === "HEAD"
      ? (self) => self
      : HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        }),
  );

  const response = yield* httpClient.execute(upstreamRequest).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.orElseSucceed(() => null),
  );
  if (response === null) {
    return HttpServerResponse.text("Side panel upstream request failed.", {
      status: 502,
      headers: SANDBOX_CORS_HEADERS,
    });
  }

  const cspHeader = buildSidePanelContentSecurityPolicy({
    origin: url.value.origin,
    proxyBasePath: parsed.proxyBasePath,
  });
  const headers: Record<string, string> = {
    ...SANDBOX_CORS_HEADERS,
    "content-security-policy": cspHeader,
    "permissions-policy": SIDE_PANEL_PERMISSIONS_POLICY,
  };
  for (const [name, value] of Object.entries(response.headers)) {
    if (DROPPED_RESPONSE_HEADERS.has(name.toLowerCase()) || value === undefined) continue;
    // The panel's server never sees the sandbox's opaque origin, so its own CORS answer is wrong.
    if (name.toLowerCase().startsWith("access-control-")) continue;
    if (name.toLowerCase() === "location") {
      const rewritten = rewriteRedirectLocation(value, upstreamOrigin, parsed.proxyBasePath);
      if (rewritten === null) {
        return HttpServerResponse.text("Side panel external redirect blocked.", {
          status: 403,
          headers: {
            ...SANDBOX_CORS_HEADERS,
            "content-security-policy": cspHeader,
            "permissions-policy": SIDE_PANEL_PERMISSIONS_POLICY,
          },
        });
      }
      headers[name] = rewritten;
      continue;
    }
    headers[name] = value;
  }

  const contentType = headers["content-type"] ?? headers["Content-Type"] ?? "";
  const isHtml = /^text\/html\b/i.test(contentType) && method !== "HEAD";
  if (isHtml) {
    const rawBytes = yield* response.arrayBuffer.pipe(
      Effect.map((buf) => new Uint8Array(buf)),
      Effect.orElseSucceed(() => new Uint8Array()),
    );
    if (rawBytes.byteLength <= SIDE_PANEL_MAX_HTML_BYTES) {
      const html = new TextDecoder().decode(rawBytes);
      const injected = injectSidePanelBootstrap(html, {
        proxyBasePath: parsed.proxyBasePath,
        pluginKey: parsed.pluginKey,
        pluginId: upstream.value.pluginId,
      });
      headers["cache-control"] = "no-store";
      return HttpServerResponse.text(injected, {
        status: response.status,
        contentType: "text/html; charset=utf-8",
        headers,
      });
    }
    return HttpServerResponse.uint8Array(rawBytes, {
      status: response.status,
      headers,
      contentType,
    });
  }

  return HttpServerResponse.stream(response.stream, {
    status: response.status,
    headers,
    ...(contentType ? { contentType } : {}),
  });
});

export const routeLayer = HttpRouter.add("*", `${SIDE_PANEL_PROXY_ROUTE_PREFIX}/*`, handler);
