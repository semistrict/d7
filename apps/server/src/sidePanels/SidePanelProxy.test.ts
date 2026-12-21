// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fake upstream plugin server is a plain node:http server reached over loopback
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, SidePanelPluginId, SidePanelPluginKey } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { describe, expect, it } from "@effect/vitest";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as SidePanelManager from "./SidePanelManager.ts";
import * as SidePanelProxy from "./SidePanelProxy.ts";

function makeProxyAuthLayer(activeSessions: ReadonlySet<string>) {
  const signerLayer = Layer.effect(
    AssetSigner.AssetSigner,
    PayloadSigner.fromSecret(new Uint8Array(32).fill(7)),
  ).pipe(Layer.provide(NodeCrypto.layerMac));
  const sessionsLayer = Layer.succeed(SessionStore.SessionStore, {
    verifyActive: (sessionId: AuthSessionId) =>
      activeSessions.has(sessionId)
        ? Effect.void
        : Effect.fail(new SessionStore.UnknownSessionTokenError({ sessionId })),
    awaitInvalidation: () => Effect.never,
  } as unknown as SessionStore.SessionStore["Service"]);
  return Layer.merge(
    sessionsLayer,
    SidePanelProxy.layerAuth.pipe(Layer.provide(Layer.merge(signerLayer, sessionsLayer))),
  );
}

describe("SidePanelProxy", () => {
  it.effect("mints signed proxy URLs and rejects tampered keys or revoked sessions", () =>
    Effect.gen(function* () {
      const auth = yield* SidePanelProxy.SidePanelProxyAuth;
      const pluginKey = SidePanelPluginKey.make("repo:proj-1:board");
      const sessionId = AuthSessionId.make("sess-active");

      const issued = yield* auth.createProxyUrl({ pluginKey, sessionId });
      expect(issued.url).toMatch(/^\/api\/side-panels\/t\/[^/]+\/repo%3Aproj-1%3Aboard\/$/);

      const token = issued.url.split("/")[4]!;
      const verified = yield* auth.verifyToken(token, pluginKey);
      expect(Option.isSome(verified)).toBe(true);
      if (Option.isSome(verified)) {
        expect(verified.value.pluginKey).toBe(pluginKey);
        expect(verified.value.sessionId).toBe(sessionId);
      }

      const wrongKey = yield* auth.verifyToken(token, SidePanelPluginKey.make("global:other"));
      expect(Option.isNone(wrongKey)).toBe(true);

      const revokedIssued = yield* auth.createProxyUrl({
        pluginKey,
        sessionId: AuthSessionId.make("sess-revoked"),
      });
      const revokedToken = revokedIssued.url.split("/")[4]!;
      const revokedCheck = yield* auth.verifyToken(revokedToken, pluginKey);
      expect(Option.isNone(revokedCheck)).toBe(true);
    }).pipe(Effect.provide(makeProxyAuthLayer(new Set(["sess-active"])))),
  );

  it.live(
    "proxies upstream HTML, rewrites root-relative assets, injects WebMCP bootstrap, and sets CORS",
    () =>
      Effect.gen(function* () {
        const upstream = yield* Effect.acquireRelease(
          Effect.callback<{ readonly server: NodeHttp.Server; readonly port: number }>((resume) => {
            const server = NodeHttp.createServer((req, res) => {
              if (req.url === "/api/ping") {
                res.writeHead(200, {
                  "content-type": "application/json",
                  "access-control-allow-origin": "http://127.0.0.1",
                });
                res.end(JSON.stringify({ ok: true }));
                return;
              }
              if (req.url === "/bounce-external") {
                res.writeHead(302, { location: "https://evil.example/phish" });
                res.end();
                return;
              }
              res.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "x-frame-options": "DENY",
              });
              res.end(
                '<!doctype html><html><head><script src="/app.js"></script></head><body>Hello panel</body></html>',
              );
            });
            server.listen(0, "127.0.0.1", () => {
              const addr = server.address();
              const port = typeof addr === "object" && addr !== null ? addr.port : 0;
              resume(Effect.succeed({ server, port }));
            });
          }),
          ({ server }) =>
            Effect.callback<void>((resume) => {
              server.close(() => resume(Effect.void));
            }),
        );

        const pluginKey = SidePanelPluginKey.make("global:board");
        const authAndSessions = makeProxyAuthLayer(new Set(["sess-active"]));
        const managerLayer = Layer.succeed(SidePanelManager.SidePanelManager, {
          resolveUpstream: (key: SidePanelPluginKey) =>
            Effect.succeed(
              key === pluginKey
                ? Option.some({
                    pluginKey,
                    pluginId: SidePanelPluginId.make("board"),
                    port: upstream.port,
                  })
                : Option.none(),
            ),
        } as unknown as SidePanelManager.SidePanelManager["Service"]);

        const envLayer = Layer.mergeAll(authAndSessions, managerLayer, FetchHttpClient.layer);
        const corsLayer = ServerHttp.layerBrowserApiCors.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "side-panel-cors-test-" })),
          Layer.provide(NodeServices.layer),
        );
        const { handler } = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              Layer.merge(SidePanelProxy.routeLayer, corsLayer).pipe(Layer.provideMerge(envLayer)),
            ),
          ),
          ({ dispose }) => Effect.promise(() => dispose()),
        );

        const issued = yield* SidePanelProxy.SidePanelProxyAuth.pipe(
          Effect.flatMap((auth) =>
            auth.createProxyUrl({ pluginKey, sessionId: AuthSessionId.make("sess-active") }),
          ),
          Effect.provide(authAndSessions),
        );

        const htmlResp = yield* Effect.promise(() =>
          handler(
            new Request(`https://remote.example${issued.url}`, {
              headers: { host: "remote.example" },
            }),
          ),
        );
        expect(htmlResp.status).toBe(200);
        expect(htmlResp.headers.get("access-control-allow-origin")).toBe("*");
        expect(htmlResp.headers.get("x-frame-options")).toBeNull();
        const csp = htmlResp.headers.get("content-security-policy") ?? "";
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain(`connect-src https://remote.example${issued.url}`);
        expect(csp).toContain(`wss://remote.example${issued.url}`);
        expect(csp).toContain("sandbox allow-scripts allow-forms");
        expect(htmlResp.headers.get("permissions-policy")).toContain("camera=()");
        const html = yield* Effect.promise(() => htmlResp.text());
        expect(html).toContain("data-t3-side-panel-bootstrap");
        expect(html).toContain(`src="${issued.url.slice(0, -1)}/app.js"`);
        expect(html).toContain("Hello panel");
        expect(html).toContain(
          `<script type="importmap">{"imports":{"/":"${issued.url}","${issued.url}":"${issued.url}"}}</script>`,
        );

        const apiResp = yield* Effect.promise(() =>
          handler(new Request(`https://remote.example${issued.url}api/ping`)),
        );
        expect(apiResp.status).toBe(200);
        expect(apiResp.headers.get("access-control-allow-origin")).toBe("*");
        expect(yield* Effect.promise(() => apiResp.json())).toEqual({ ok: true });

        const preflight = yield* Effect.promise(() =>
          handler(
            new Request(`https://remote.example${issued.url}api/ping`, {
              method: "OPTIONS",
              headers: {
                origin: "null",
                "access-control-request-method": "PUT",
                "access-control-request-headers": "x-panel-header",
              },
            }),
          ),
        );
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
        expect(preflight.headers.get("access-control-allow-methods")).toContain("PUT");
        expect(preflight.headers.get("access-control-allow-headers")).toBe("*");

        const bounceResp = yield* Effect.promise(() =>
          handler(new Request(`https://remote.example${issued.url}bounce-external`)),
        );
        expect(bounceResp.status).toBe(403);
        expect(bounceResp.headers.get("location")).toBeNull();
      }),
  );
});
