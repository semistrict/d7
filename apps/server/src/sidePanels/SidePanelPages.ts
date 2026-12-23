import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { SIDE_PANEL_PAGE_ROUTE_PREFIX, type SidePanelPage } from "@t3tools/contracts/sidePanel";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as SessionStore from "../auth/SessionStore.ts";
import { forwardedHeaders, isWebSocketUpgrade, proxyWebSocket } from "../loopbackProxy.ts";
import { requestUrl } from "../requestUrl.ts";
import * as SidePanelProcesses from "./SidePanelProcesses.ts";
import { preparedSidePanelPage, sidePanelContentSecurityPolicy } from "./sidePanelPageScript.ts";

const MAX_HTML_BYTES = 8 * 1024 * 1024;

interface Grant {
  readonly run: SidePanelProcesses.SidePanelRun;
  /** Lets its holder look at the page, and change nothing through it. */
  readonly viewOnly: boolean;
  readonly isActive: Effect.Effect<boolean>;
  /** Completes when the grant ends before its run does. */
  readonly ended: Effect.Effect<void>;
}

/**
 * Addresses of running side panel pages. A sandboxed page has no origin and so no cookie: the
 * random token in its address is its whole credential, good for one run and one holder.
 */
export class SidePanelPages extends Context.Service<
  SidePanelPages,
  {
    /** Works until the run or the session ends. */
    readonly forSession: (
      run: SidePanelProcesses.SidePanelRun,
      sessionId: AuthSessionId,
      options: { readonly viewOnly: boolean },
    ) => Effect.Effect<SidePanelPage>;
    /** For someone who only looks. Works until the run ends or the scope closes. */
    readonly forViewer: (
      run: SidePanelProcesses.SidePanelRun,
    ) => Effect.Effect<SidePanelPage, never, Scope.Scope>;
    readonly find: (token: string) => Effect.Effect<Grant | null>;
  }
>()("t3/sidePanels/SidePanelPages") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const sessions = yield* SessionStore.SessionStore;
  const processes = yield* SidePanelProcesses.SidePanelProcesses;
  const grants = new Map<string, Grant>();
  const sessionTokens = new Map<string, string>();

  const issue = Effect.fnUntraced(function* (grant: Grant) {
    const token = Buffer.from(yield* random.randomBytes(32)).toString("base64url");
    for (const [old, { run }] of grants) if (!processes.isCurrent(run)) grants.delete(old);
    for (const [holder, old] of sessionTokens) if (!grants.has(old)) sessionTokens.delete(holder);
    grants.set(token, grant);
    return token;
  });
  const pageOf = (run: SidePanelProcesses.SidePanelRun, token: string): SidePanelPage => ({
    runId: run.runId,
    path: `${SIDE_PANEL_PAGE_ROUTE_PREFIX}/${token}/`,
  });

  return SidePanelPages.of({
    forSession: Effect.fn("SidePanelPages.forSession")(function* (run, sessionId, { viewOnly }) {
      const holder = `${sessionId} ${run.runId} ${viewOnly}`;
      const known = sessionTokens.get(holder);
      if (known !== undefined) return pageOf(run, known);
      const token = yield* issue({
        run,
        viewOnly,
        isActive: sessions.verifyActive(sessionId).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
        ended: sessions.awaitInvalidation(sessionId).pipe(Effect.ignore),
      });
      sessionTokens.set(holder, token);
      return pageOf(run, token);
    }),
    forViewer: Effect.fn("SidePanelPages.forViewer")(function* (run) {
      const ended = yield* Deferred.make<void>();
      const token = yield* issue({
        run,
        viewOnly: true,
        isActive: Effect.succeed(true),
        ended: Deferred.await(ended),
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => grants.delete(token)).pipe(
          Effect.andThen(Deferred.succeed(ended, undefined)),
        ),
      );
      return pageOf(run, token);
    }),
    find: Effect.fnUntraced(function* (token) {
      const grant = grants.get(token);
      if (grant === undefined || !processes.isCurrent(grant.run)) return null;
      return (yield* grant.isActive) ? grant : null;
    }),
  });
});

export const layer = Layer.effect(SidePanelPages, make);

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
  "location",
]);

// The page's origin is opaque, so its requests for its own files are cross-origin.
const PAGE_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
  "referrer-policy": "no-referrer",
  "permissions-policy":
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), display-capture=()",
};

/** Where a redirect leads within the panel, or null for one that leaves it. */
const redirectWithin = (location: string, upstreamUrl: string, basePath: string) => {
  const target = URL.parse(location, upstreamUrl);
  if (target === null || target.origin !== new URL(upstreamUrl).origin) return null;
  const path = `${target.pathname}${target.search}${target.hash}`;
  return path.startsWith(`${basePath}/`) ? path : `${basePath}${path}`;
};

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refuse = (status: number, text: string) =>
    HttpServerResponse.text(text, { status, headers: PAGE_HEADERS });
  const url = requestUrl(request);
  const match = Option.isNone(url)
    ? null
    : /^\/([\w-]+)(\/.*)?$/.exec(url.value.pathname.slice(SIDE_PANEL_PAGE_ROUTE_PREFIX.length));
  if (Option.isNone(url) || match === null) return refuse(404, "Not Found");
  if (request.headers["access-control-request-method"] !== undefined) {
    return HttpServerResponse.empty({ status: 204, headers: PAGE_HEADERS });
  }

  const [, token, path] = match;
  const pages = yield* SidePanelPages;
  const grant = yield* pages.find(token!);
  if (grant === null) return refuse(404, "This side panel is not running.");
  const basePath = `${SIDE_PANEL_PAGE_ROUTE_PREFIX}/${token}`;
  if (path === undefined) {
    return HttpServerResponse.redirect(`${basePath}/${url.value.search}`, {
      headers: PAGE_HEADERS,
    });
  }

  const upstreamOrigin = `http://127.0.0.1:${grant.run.port}`;
  const upstreamUrl = `${upstreamOrigin}${path}${url.value.search}`;
  if (isWebSocketUpgrade(request)) {
    const protocols = request.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim());
    return yield* Effect.raceFirst(
      proxyWebSocket(request, upstreamUrl.replace(/^http/, "ws"), {
        protocols,
        listenOnly: grant.viewOnly,
      }),
      grant.ended.pipe(Effect.as(HttpServerResponse.empty())),
    );
  }

  const { method } = request;
  if (!HttpMethod.isHttpMethod(method)) return refuse(405, "Method Not Allowed");
  const reads = method === "GET" || method === "HEAD";
  if (grant.viewOnly && !reads) return refuse(403, "You can only view this side panel.");
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const response = yield* httpClient
    .execute(
      HttpClientRequest.make(method)(upstreamUrl).pipe(
        HttpClientRequest.setHeaders(forwardedHeaders(request, upstreamOrigin)),
        reads
          ? (self) => self
          : HttpClientRequest.bodyStream(request.stream, {
              contentType: request.headers["content-type"],
            }),
      ),
    )
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.orElseSucceed(() => null),
    );
  if (response === null) return refuse(502, "The side panel's server did not answer.");

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name)) continue;
    // Its server never sees the page's opaque origin, so its own CORS answer is wrong.
    if (!name.startsWith("access-control-")) headers[name] = value;
  }
  Object.assign(headers, PAGE_HEADERS, {
    "content-security-policy": sidePanelContentSecurityPolicy(url.value.origin, basePath),
  });
  if (response.headers.location !== undefined) {
    const location = redirectWithin(response.headers.location, upstreamUrl, basePath);
    if (location === null) return refuse(403, "A side panel cannot leave its own server.");
    headers.location = location;
  }

  const contentType = headers["content-type"];
  const isPage = contentType !== undefined && /^text\/html\b/i.test(contentType);
  if (isPage && method !== "HEAD") {
    const html = yield* response.text.pipe(Effect.orElseSucceed(() => null));
    if (html === null) return refuse(502, "The side panel's server did not answer.");
    if (html.length > MAX_HTML_BYTES) return refuse(502, "The side panel's page is too large.");
    return HttpServerResponse.text(
      preparedSidePanelPage(html, { basePath, viewOnly: grant.viewOnly }),
      {
        status: response.status,
        contentType: "text/html; charset=utf-8",
        headers: { ...headers, "cache-control": "no-store" },
      },
    );
  }
  return HttpServerResponse.stream(response.stream.pipe(Stream.interruptWhen(grant.ended)), {
    status: response.status,
    headers,
    ...(contentType === undefined ? {} : { contentType }),
  });
});

// The path carries the page's credential, so spans and logs must not.
export const routeLayer = HttpRouter.add("*", `${SIDE_PANEL_PAGE_ROUTE_PREFIX}/*`, handler, {
  redactedParams: ["*"],
});
