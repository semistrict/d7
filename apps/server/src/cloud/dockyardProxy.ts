import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthAdministrativeClientScopes,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { DOCKYARD_VOICE_TRANSCRIBE_PATH } from "@t3tools/shared/dockyardVoice";
import { ORB_SESSION_PATH, ORB_SUMMARY_PATH } from "@t3tools/shared/orbOpenAi";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cookies from "effect/http/Cookies";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { authenticateMediaRequest, authenticateRawRouteWithScope } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { deriveAuthClientMetadata } from "../auth/utils.ts";
import { loadUndici } from "../outboundHttp.ts";
import { requestUrl } from "../requestUrl.ts";
import { DockyardLink, type DockyardMachineCredentials } from "./DockyardLink.ts";

const { fetch: undiciFetch, WebSocket: UndiciWebSocket } = loadUndici();

const LOCAL_LOGIN_NONCE_COOKIE = "d7_local_login_nonce";
const LOCAL_LOGIN_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_LOCAL_LOGINS = 32;

const encodeBrowserAuthRequest = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ callbackUrl: Schema.String, nonce: Schema.String })),
);
const encodeBrowserVerifyRequest = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ receipt: Schema.String, nonce: Schema.String })),
);

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function redirectToPairWithError(message: string, clearNonceCookie: boolean) {
  const location = `/pair?d7Error=${encodeURIComponent(message)}`;
  const response = HttpServerResponse.empty({
    status: 302,
    headers: { location, ...NO_STORE_HEADERS },
  });
  if (!clearNonceCookie) return Effect.succeed(response);
  return Effect.fromResult(
    Cookies.expireCookie(Cookies.empty, LOCAL_LOGIN_NONCE_COOKIE, {
      httpOnly: true,
      sameSite: "lax",
      path: "/api/dockyard/browser-login/callback",
    }),
  ).pipe(
    Effect.map((cookies) => HttpServerResponse.mergeCookies(response, cookies)),
    Effect.orElseSucceed(() => response),
  );
}

const NO_STORE_HEADERS = {
  "cache-control": "private, no-store",
} as const;

const BLOCKED_DOCKYARD_PROXY_PATHS: ReadonlySet<string> = new Set([
  "/api/dockyard/machines",
  "/api/dockyard/relay-session",
  "/api/dockyard/history",
  "/api/dockyard/preferences",
  "/api/dockyard/flamingo/agent",
  ORB_SESSION_PATH,
  ORB_SUMMARY_PATH,
]);

/** The answer says who the machine's owner is to Flamingo, so a guest must not get it. */
const FLAMINGO_PANEL_PATH = "/api/dockyard/flamingo/panel";
/** Mints a short-lived Dockyard relay token for the desktop owner to discover/connect their cloud environment. */
const DESKTOP_RELAY_SESSION_PATH = "/api/dockyard/desktop-relay-session";

class DockyardUpstreamProxyError extends Schema.TaggedError<DockyardUpstreamProxyError>()(
  "DockyardUpstreamProxyError",
  { cause: Schema.Defect() },
) {}

const jsonError = (error: string, status: number) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE_HEADERS });

const toAuthHttpResponse = {
  EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
  EnvironmentInternalError: HttpServerRespondable.toResponse,
  EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
} as const;

const handleDockyardLiveWs = Effect.fn("DockyardProxy.liveWs")(function* (
  readCredentials: Effect.Effect<DockyardMachineCredentials | null>,
) {
  yield* authenticateMediaRequest(AuthOrchestrationOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return jsonError("Expected WebSocket upgrade.", 426);
  }

  const parsedUrl = requestUrl(request);
  if (Option.isNone(parsedUrl)) {
    return jsonError("Bad Request.", 400);
  }

  const creds = yield* readCredentials;
  if (!creds) {
    return jsonError("Machine is not linked to Dockyard 7.", 401);
  }

  const forwardParams = new URLSearchParams(parsedUrl.value.search);
  forwardParams.delete("wsTicket");
  forwardParams.delete("dpop");
  const forwardSearch = forwardParams.toString();
  const wsUrl = new URL(
    `${parsedUrl.value.pathname}${forwardSearch ? `?${forwardSearch}` : ""}`,
    creds.origin,
  );
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const client = yield* request.upgrade;

  yield* Effect.scoped(
    Effect.gen(function* () {
      const clientReader = yield* client.reader;
      const clientWriter = yield* client.writer;
      const toClient = yield* Queue.unbounded<string | null>();
      const pendingToUpstream: string[] = [];
      let upstreamEnded = false;
      let upstreamCloseCode = 1000;
      let upstreamCloseReason = "";

      const endUpstream = (event?: { readonly code?: number; readonly reason?: string }) => {
        if (upstreamEnded) return;
        upstreamEnded = true;
        if (
          typeof event?.code === "number" &&
          (event.code === 1000 || (event.code >= 3000 && event.code <= 4999))
        ) {
          upstreamCloseCode = event.code;
        }
        if (typeof event?.reason === "string") {
          upstreamCloseReason = event.reason;
        }
        Queue.offerUnsafe(toClient, null);
      };

      const upstream = new UndiciWebSocket(wsUrl, {
        headers: {
          Authorization: `D7-Machine ${creds.key}`,
          "X-D7-Environment-Id": creds.environmentId,
          Origin: creds.origin,
        },
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            if (upstream.readyState === 0 || upstream.readyState === 1) {
              upstream.close();
            }
          } catch {
            // Ignore errors closing an already-terminated upstream socket.
          }
        }),
      );

      upstream.onopen = () => {
        while (pendingToUpstream.length > 0 && upstream.readyState === 1) {
          const next = pendingToUpstream.shift();
          if (next !== undefined) upstream.send(next);
        }
      };

      upstream.onmessage = (event) => {
        const text =
          typeof event.data === "string"
            ? event.data
            : Buffer.from(event.data as ArrayBuffer).toString("utf8");
        Queue.offerUnsafe(toClient, text);
      };

      upstream.onclose = (event) => endUpstream(event);
      upstream.onerror = () => endUpstream();

      const pumpUpstreamToClient = Effect.gen(function* () {
        while (true) {
          const message = yield* Queue.take(toClient);
          if (message === null) {
            yield* clientWriter
              .write(new Socket.CloseEvent(upstreamCloseCode, upstreamCloseReason || undefined))
              .pipe(Effect.ignore);
            return;
          }
          yield* clientWriter.write(message);
        }
      });

      const pumpClientToUpstream = Effect.gen(function* () {
        while (true) {
          const frames = yield* clientReader.pull;
          for (const frame of frames) {
            const text = typeof frame === "string" ? frame : Buffer.from(frame).toString("utf8");
            if (upstream.readyState === 0) {
              if (pendingToUpstream.length < 256) pendingToUpstream.push(text);
            } else if (upstream.readyState === 1) {
              upstream.send(text);
            }
          }
        }
      });

      yield* Effect.raceFirst(pumpUpstreamToClient, pumpClientToUpstream);
    }),
  ).pipe(
    Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
    Effect.ignoreCause,
  );

  return HttpServerResponse.empty();
}, Effect.catchTags(toAuthHttpResponse));

const handleDockyardHttpProxy = Effect.fn("DockyardProxy.http")(function* (
  readCredentials: Effect.Effect<DockyardMachineCredentials | null>,
) {
  const session = yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsedUrl = requestUrl(request);
  if (Option.isNone(parsedUrl)) {
    return jsonError("Bad Request.", 400);
  }

  const { pathname, search } = parsedUrl.value;
  if (BLOCKED_DOCKYARD_PROXY_PATHS.has(pathname)) {
    return jsonError("Forbidden.", 403);
  }
  if (
    (pathname === FLAMINGO_PANEL_PATH || pathname === DESKTOP_RELAY_SESSION_PATH) &&
    !EnvironmentAuth.isMachineOwnerSubject(session.subject)
  ) {
    return jsonError("Sign in to Dockyard 7.", 401);
  }

  const creds = yield* readCredentials;
  if (!creds) {
    return jsonError("Machine is not linked to Dockyard 7.", 401);
  }

  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const bodyBuffer = hasBody
    ? yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)))
    : null;

  const headers: Record<string, string> = {
    Authorization: `D7-Machine ${creds.key}`,
    "X-D7-Environment-Id": creds.environmentId,
    Origin: creds.origin,
  };
  const contentType = request.headers["content-type"];
  if (contentType) headers["Content-Type"] = contentType;
  const accept = request.headers.accept;
  if (accept) headers.Accept = accept;

  const upstreamTimeoutMs = pathname === DOCKYARD_VOICE_TRANSCRIBE_PATH ? 120_000 : 30_000;
  const upstreamUrl = `${creds.origin}${pathname}${search}`;
  const upstream = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await undiciFetch(upstreamUrl, {
        method,
        headers,
        ...(bodyBuffer && bodyBuffer.byteLength > 0 ? { body: Buffer.from(bodyBuffer) } : {}),
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(upstreamTimeoutMs)]),
      });
      const responseBytes = new Uint8Array(await response.arrayBuffer());
      const responseContentType = response.headers.get("content-type");
      return {
        status: response.status,
        body: responseBytes,
        contentType: responseContentType,
      };
    },
    catch: (cause) => new DockyardUpstreamProxyError({ cause }),
  }).pipe(Effect.result);

  if (upstream._tag === "Failure") {
    return jsonError("Failed to reach Dockyard 7.", 502);
  }

  const { status, body, contentType: responseContentType } = upstream.success;
  if (status === 204 || status === 304) {
    return HttpServerResponse.empty({ status, headers: NO_STORE_HEADERS });
  }
  return HttpServerResponse.uint8Array(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      ...(responseContentType ? { "content-type": responseContentType } : {}),
    },
  });
}, Effect.catchTags(toAuthHttpResponse));

export const layerDockyardProxyRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const dockyardLink = yield* DockyardLink;
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const random = yield* SecureRandom.SecureRandom;
    const pendingLogins = new Map<
      string,
      {
        readonly origin: string;
        readonly key: string;
        readonly environmentId: string;
        readonly expiresAt: number;
      }
    >();

    const prunePendingLogins = (now: number) => {
      for (const [key, entry] of pendingLogins) {
        if (entry.expiresAt <= now) pendingLogins.delete(key);
      }
      while (pendingLogins.size >= MAX_PENDING_LOCAL_LOGINS) {
        const oldest = pendingLogins.keys().next().value;
        if (oldest === undefined) break;
        pendingLogins.delete(oldest);
      }
    };

    const browserLoginHandler = Effect.fn("DockyardProxy.browserLogin")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const parsedUrl = requestUrl(request);
      if (Option.isNone(parsedUrl) || !isLoopbackHostname(parsedUrl.value.hostname)) {
        return jsonError("Dockyard 7 browser login is only available on localhost.", 403);
      }
      const loginCtx = yield* dockyardLink.prepareBrowserLogin.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!loginCtx) {
        return yield* redirectToPairWithError(
          "Dockyard 7 sign-in is disabled on this machine.",
          false,
        );
      }

      const nonce = Buffer.from(yield* random.randomBytes(24)).toString("base64url");
      const now = yield* Clock.currentTimeMillis;
      prunePendingLogins(now);
      pendingLogins.set(nonce, {
        origin: loginCtx.origin,
        key: loginCtx.key,
        environmentId: loginCtx.environmentId,
        expiresAt: now + LOCAL_LOGIN_TTL_MS,
      });

      const localOrigin = `http://${parsedUrl.value.hostname === "::1" ? "127.0.0.1" : parsedUrl.value.hostname}${parsedUrl.value.port ? `:${parsedUrl.value.port}` : ""}`;
      const callbackUrl = `${localOrigin}/api/dockyard/browser-login/callback`;
      const authUrl = `${loginCtx.origin}/_d7/browser-auth?id=${encodeURIComponent(loginCtx.environmentId)}&label=${encodeURIComponent(loginCtx.label)}`;
      const authBody = yield* encodeBrowserAuthRequest({ callbackUrl, nonce }).pipe(
        Effect.orElseSucceed(() => ""),
      );

      const upstream = yield* Effect.tryPromise({
        try: async () => {
          const response = await undiciFetch(authUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${loginCtx.key}`,
              "Content-Type": "application/json",
            },
            body: authBody,
            redirect: "manual",
          });
          if (!response.ok) return null;
          const payload = (await response.json()) as { readonly authorizeUrl?: unknown };
          return typeof payload.authorizeUrl === "string" ? payload.authorizeUrl : null;
        },
        catch: (cause) => new DockyardUpstreamProxyError({ cause }),
      }).pipe(Effect.orElseSucceed(() => null));

      if (!upstream) {
        pendingLogins.delete(nonce);
        return yield* redirectToPairWithError(
          "Could not reach Dockyard 7 to start sign-in. Try again.",
          false,
        );
      }

      const response = HttpServerResponse.empty({
        status: 302,
        headers: { location: upstream, ...NO_STORE_HEADERS },
      });
      const nonceCookie = yield* Effect.fromResult(
        Cookies.set(Cookies.empty, LOCAL_LOGIN_NONCE_COOKIE, nonce, {
          httpOnly: true,
          sameSite: "lax",
          path: "/api/dockyard/browser-login/callback",
          maxAge: Duration.minutes(5),
        }),
      ).pipe(Effect.orElseSucceed(() => Cookies.empty));
      return HttpServerResponse.mergeCookies(response, nonceCookie);
    });

    const browserLoginCallbackHandler = Effect.fn("DockyardProxy.browserLoginCallback")(
      function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const parsedUrl = requestUrl(request);
        if (Option.isNone(parsedUrl) || !isLoopbackHostname(parsedUrl.value.hostname)) {
          return jsonError("Dockyard 7 browser login is only available on localhost.", 403);
        }

        const receipt = parsedUrl.value.searchParams.get("receipt")?.trim() ?? "";
        const nonce = parsedUrl.value.searchParams.get("nonce")?.trim() ?? "";
        const cookieNonce = readCookieValue(request.headers.cookie, LOCAL_LOGIN_NONCE_COOKIE);
        const pending = nonce ? pendingLogins.get(nonce) : undefined;
        if (nonce) pendingLogins.delete(nonce);

        const now = yield* Clock.currentTimeMillis;
        if (
          !receipt ||
          !nonce ||
          !cookieNonce ||
          cookieNonce !== nonce ||
          !pending ||
          pending.expiresAt <= now
        ) {
          return yield* redirectToPairWithError(
            "Sign-in expired or did not match this browser. Try again.",
            true,
          );
        }

        const verifyUrl = `${pending.origin}/_d7/browser-auth/verify?id=${encodeURIComponent(pending.environmentId)}`;
        const verifyBody = yield* encodeBrowserVerifyRequest({ receipt, nonce }).pipe(
          Effect.orElseSucceed(() => ""),
        );
        const verified = yield* Effect.tryPromise({
          try: async () => {
            const response = await undiciFetch(verifyUrl, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${pending.key}`,
                "Content-Type": "application/json",
              },
              body: verifyBody,
              redirect: "manual",
            });
            if (!response.ok) return null;
            const payload = (await response.json()) as {
              readonly ok?: unknown;
              readonly account?: unknown;
            };
            return payload.ok === true ? payload : null;
          },
          catch: (cause) => new DockyardUpstreamProxyError({ cause }),
        }).pipe(Effect.orElseSucceed(() => null));

        if (!verified) {
          return yield* redirectToPairWithError(
            "Could not verify Dockyard 7 sign-in. Try again.",
            true,
          );
        }

        yield* dockyardLink
          .completeBrowserLogin({
            key: pending.key,
            account: verified.account,
          })
          .pipe(Effect.ignore);

        const pairing = yield* environmentAuth
          .createPairingLink({
            purpose: "startup",
            subject: EnvironmentAuth.DOCKYARD_LOGIN_SUBJECT,
            label: "Dockyard 7",
            // Without relay:configure this browser could sign out but never see the sign-in gate again.
            scopes: AuthAdministrativeClientScopes,
            ttl: Duration.minutes(1),
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (!pairing) {
          return yield* redirectToPairWithError(
            "Could not start local browser session. Try again.",
            true,
          );
        }

        const previousCredential = EnvironmentAuth.selectRequestCredential(
          request,
          sessions.cookieName,
          sessions.legacyCookieName,
        );
        const sessionResult = yield* environmentAuth
          .createBrowserSession(
            pairing.credential,
            deriveAuthClientMetadata({ request }),
            previousCredential &&
              EnvironmentAuth.isBrowserCookieCredential(previousCredential.source)
              ? previousCredential.token
              : undefined,
          )
          .pipe(Effect.orElseSucceed(() => null));
        if (!sessionResult) {
          return yield* redirectToPairWithError(
            "Could not start local browser session. Try again.",
            true,
          );
        }

        const cookieName = sessionResult.cookieName ?? sessions.cookieName;
        const secure = parsedUrl.value.protocol === "https:";
        const sessionCookie = yield* Effect.fromResult(
          Cookies.set(Cookies.empty, cookieName, sessionResult.sessionToken, {
            httpOnly: true,
            path: "/",
            sameSite: "lax",
            secure,
            expires: DateTime.toDate(sessionResult.response.expiresAt),
          }),
        ).pipe(Effect.orElseSucceed(() => Cookies.empty));
        const allCookies = yield* Effect.fromResult(
          Cookies.expireCookie(sessionCookie, LOCAL_LOGIN_NONCE_COOKIE, {
            httpOnly: true,
            sameSite: "lax",
            path: "/api/dockyard/browser-login/callback",
          }),
        ).pipe(Effect.orElseSucceed(() => sessionCookie));

        const redirectResponse = HttpServerResponse.empty({
          status: 302,
          headers: { location: "/", ...NO_STORE_HEADERS },
        });
        return HttpServerResponse.mergeCookies(redirectResponse, allCookies);
      },
    );

    const wsHandler = handleDockyardLiveWs(dockyardLink.credentials);
    const httpHandler = handleDockyardHttpProxy(dockyardLink.credentials);
    return Layer.mergeAll(
      HttpRouter.add("GET", "/api/dockyard/browser-login", browserLoginHandler),
      HttpRouter.add("GET", "/api/dockyard/browser-login/callback", browserLoginCallbackHandler),
      HttpRouter.add("GET", "/api/dockyard/live/ws", wsHandler),
      HttpRouter.add("GET", "/api/dockyard/threads/:threadId/live/ws", wsHandler),
      HttpRouter.add("GET", "/api/dockyard/*", httpHandler),
      HttpRouter.add("POST", "/api/dockyard/*", httpHandler),
      HttpRouter.add("PUT", "/api/dockyard/*", httpHandler),
      HttpRouter.add("PATCH", "/api/dockyard/*", httpHandler),
      HttpRouter.add("DELETE", "/api/dockyard/*", httpHandler),
    );
  }),
);
