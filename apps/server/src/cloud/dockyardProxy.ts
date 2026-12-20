import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";
import { fetch as undiciFetch, WebSocket as UndiciWebSocket } from "undici";

import { authenticateMediaRequest, authenticateRawRouteWithScope } from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import { DockyardLink, type DockyardMachineCredentials } from "./DockyardLink.ts";

const NO_STORE_HEADERS = {
  "cache-control": "private, no-store",
} as const;

const BLOCKED_DOCKYARD_PROXY_PATHS: ReadonlySet<string> = new Set([
  "/api/dockyard/machines",
  "/api/dockyard/relay-session",
  "/api/dockyard/history",
  "/api/dockyard/preferences",
]);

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
  yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsedUrl = requestUrl(request);
  if (Option.isNone(parsedUrl)) {
    return jsonError("Bad Request.", 400);
  }

  const { pathname, search } = parsedUrl.value;
  if (BLOCKED_DOCKYARD_PROXY_PATHS.has(pathname)) {
    return jsonError("Forbidden.", 403);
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

  const upstreamUrl = `${creds.origin}${pathname}${search}`;
  const upstream = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await undiciFetch(upstreamUrl, {
        method,
        headers,
        ...(bodyBuffer && bodyBuffer.byteLength > 0 ? { body: Buffer.from(bodyBuffer) } : {}),
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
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
    const wsHandler = handleDockyardLiveWs(dockyardLink.credentials);
    const httpHandler = handleDockyardHttpProxy(dockyardLink.credentials);
    return Layer.mergeAll(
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
