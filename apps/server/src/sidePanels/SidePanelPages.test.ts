// oxlint-disable-next-line effecttsgo/node-builtin-import -- the page's own server is a plain node:http server reached over loopback
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { SidePanelPage } from "@t3tools/contracts/sidePanel";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { assert, describe, it } from "@effect/vitest";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as SidePanelPages from "./SidePanelPages.ts";
import * as SidePanelProcesses from "./SidePanelProcesses.ts";

const sessionId = AuthSessionId.make("session-1");

const listen = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server>((resume) => {
    const server = NodeHttp.createServer((request, response) => {
      if (request.url === "/leave") {
        response.writeHead(302, { location: "https://elsewhere.example/" });
        return response.end();
      }
      if (request.url === "/app.js") {
        response.writeHead(200, { "content-type": "text/javascript", "set-cookie": "a=b" });
        return response.end(JSON.stringify({ method: request.method, ...request.headers }));
      }
      response.writeHead(200, { "content-type": "text/html", "x-frame-options": "DENY" });
      response.end('<!doctype html><html><head><script src="/app.js"></script></head></html>');
    });
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
  }),
  (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
);

const setup = Effect.gen(function* () {
  const address = (yield* listen).address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const run: SidePanelProcesses.SidePanelRun = { runId: "run-1", port };
  const active = { session: true, run: true };
  const services = Layer.mergeAll(
    FetchHttpClient.layer,
    SidePanelPages.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SidePanelProcesses.SidePanelProcesses, {
            isCurrent: () => active.run,
          } as unknown as SidePanelProcesses.SidePanelProcesses["Service"]),
          Layer.succeed(SessionStore.SessionStore, {
            verifyActive: () =>
              Effect.suspend(() =>
                active.session
                  ? Effect.void
                  : Effect.fail(new SessionStore.UnknownSessionTokenError({ sessionId })),
              ),
            awaitInvalidation: () => Effect.never,
          } as unknown as SessionStore.SessionStore["Service"]),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const context = yield* Layer.build(services);
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        Layer.merge(
          SidePanelPages.routeLayer,
          ServerHttp.layerBrowserApiCors.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "side-panel-pages-" })),
            Layer.provide(NodeServices.layer),
          ),
        ).pipe(Layer.provideMerge(Layer.succeedContext(context))),
      ),
    ),
    ({ dispose }) => Effect.promise(() => dispose()),
  );
  const get = (page: SidePanelPage, path = "", init: RequestInit = {}) =>
    Effect.promise(() =>
      handler(
        new Request(`https://remote.example${page.path}${path}`, {
          ...init,
          headers: { host: "remote.example", ...init.headers },
        }),
      ),
    );
  const pages = yield* SidePanelPages.SidePanelPages.pipe(Effect.provideContext(context));
  return { pages, run, active, get };
});

describe("SidePanelPages", () => {
  it.live("serves a page that has no origin, reaches only its own server and holds no login", () =>
    Effect.gen(function* () {
      const { pages, run, active, get } = yield* setup;
      const page = yield* pages.forSession(run, sessionId, { viewOnly: false });

      const document = yield* get(page);
      const policy = document.headers.get("content-security-policy") ?? "";
      assert.include(policy, "default-src 'none'");
      assert.include(policy, `script-src https://remote.example${page.path} `);
      assert.include(policy, "sandbox allow-scripts allow-forms");
      assert.isNull(document.headers.get("x-frame-options"));
      assert.include(yield* Effect.promise(() => document.text()), `src="${page.path}app.js"`);

      const script = yield* get(page, "app.js", {
        method: "PUT",
        body: "{}",
        headers: { cookie: "t3=secret", authorization: "DPoP secret", origin: "null" },
      });
      assert.equal(script.headers.get("access-control-allow-origin"), "*");
      assert.isNull(script.headers.get("set-cookie"));
      const received = yield* Effect.promise(() => script.text());
      assert.include(received, '"method":"PUT"');
      assert.notInclude(received, "secret");

      const leaving = yield* get(page, "leave");
      assert.equal(leaving.status, 403);
      assert.isNull(leaving.headers.get("location"));

      active.session = false;
      assert.equal((yield* get(page)).status, 404);
      active.session = true;
      active.run = false;
      assert.equal((yield* get(page)).status, 404);
    }).pipe(Effect.scoped),
  );

  it.live("lets a viewer look until they leave, and change nothing", () =>
    Effect.gen(function* () {
      const { pages, run, get } = yield* setup;
      const visit = yield* Scope.make();
      const page = yield* pages.forViewer(run).pipe(Scope.provide(visit));
      const document = yield* get(page);
      assert.include(yield* Effect.promise(() => document.text()), '"viewOnly":true');
      assert.equal((yield* get(page, "app.js")).status, 200);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        assert.equal((yield* get(page, "app.js", { method, body: "{}" })).status, 403);
      }
      yield* Scope.close(visit, Exit.void);
      assert.equal((yield* get(page)).status, 404);
    }).pipe(Effect.scoped),
  );
});
