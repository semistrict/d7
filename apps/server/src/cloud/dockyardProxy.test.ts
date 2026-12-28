import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DockyardLink from "./DockyardLink.ts";
import { layerDockyardProxyRoutes } from "./dockyardProxy.ts";

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-dockyard-proxy-test-" });
const layerAuth = Layer.mergeAll(EnvironmentAuth.layer, SessionStore.layer).pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
/** Linked to a Dockyard 7 at an address nothing answers at. */
const layerLink = Layer.succeed(
  DockyardLink.DockyardLink,
  DockyardLink.DockyardLink.of({
    command: () => Effect.succeed({ status: "linked", origin: "http://127.0.0.1:1" }),
    credentials: Effect.succeed({
      origin: "http://127.0.0.1:1",
      key: "machine-key",
      environmentId: "environment",
    }),
    prepareBrowserLogin: Effect.succeed(null),
    completeBrowserLogin: () => Effect.succeed({ status: "linked", origin: "http://127.0.0.1:1" }),
  }),
);
const layerServer = HttpRouter.serve(layerDockyardProxyRoutes, {
  disableListenLog: true,
  disableLogger: true,
}).pipe(
  Layer.provideMerge(layerAuth),
  Layer.provide(layerLink),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("has Dockyard 7 vouch for the machine's owner, never for a guest", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const post = Effect.fnUntraced(function* (path: string, subject: string) {
      const { token } = yield* sessions.issue({
        subject,
        scopes: [AuthOrchestrationOperateScope],
      });
      const response = yield* HttpClientRequest.post(`/api/dockyard/${path}`).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClient.execute,
      );
      return response.status;
    });
    const passedOn = 502;
    expect(yield* post("flamingo/panel", "desktop-bootstrap")).toBe(passedOn);
    expect(yield* post("flamingo/panel", "dockyard-login")).toBe(passedOn);
    expect(yield* post("desktop-relay-session", "desktop-bootstrap")).toBe(passedOn);
    expect(yield* post("desktop-relay-session", "dockyard-login")).toBe(passedOn);
    for (const guest of ["one-time-token", "cloud-connect", "cli-issued-session"]) {
      expect(yield* post("flamingo/panel", guest)).toBe(401);
      expect(yield* post("desktop-relay-session", guest)).toBe(401);
    }
    // Only the server itself asks on behalf of agents, or for the orb.
    expect(yield* post("flamingo/agent", "desktop-bootstrap")).toBe(403);
    expect(yield* post("orb/session", "desktop-bootstrap")).toBe(403);
    expect(yield* post("orb/summary", "desktop-bootstrap")).toBe(403);
  }).pipe(Effect.provide(layerServer)),
);
