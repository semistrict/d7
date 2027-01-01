import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as DockyardLink from "../cloud/DockyardLink.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DockyardPeerAuth from "./DockyardPeerAuth.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  servePeer,
  TestCloudPeerHub,
} from "./PeerLinks.testkit.ts";

const here = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Build Box");
const mac = descriptorOf("environment-mac", "Mac Studio");

const serve = (descriptor: ReturnType<typeof descriptorOf>) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptor, Layer.empty).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("discovers same-account D7 Cloud peers automatically and resolves through D7 Cloud", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peerBox = yield* serve(box);
      const peerMac = yield* serve(mac);
      const hub = yield* TestCloudPeerHub;
      const links = yield* PeerLinks.PeerLinks;

      yield* hub.register(peerBox, "full-access");
      yield* hub.register(peerMac, "read-only");

      const listed = yield* links.list;
      expect(
        listed.map((l) => ({
          id: l.environmentId,
          label: l.label,
          status: l.status,
          access: l.access,
        })),
      ).toEqual([
        { id: box.environmentId, label: "Build Box", status: "reachable", access: "full-access" },
        { id: mac.environmentId, label: "Mac Studio", status: "reachable", access: "read-only" },
      ]);
      expect(listed[0]?.urls).toEqual([]);

      const resolved = yield* links.resolve(box.environmentId);
      expect(resolved.link.environmentId).toBe(box.environmentId);
      expect(resolved.link.label).toBe("Build Box");
      expect(resolved.url).toContain(`/_d7/peers/${box.environmentId}`);
      expect(resolved.headers.authorization).toMatch(/^D7-Machine /);
      expect(resolved.headers["x-d7-environment-id"]).toBe(here.environmentId);

      // Marking a peer offline surfaces unreachable status and rejects resolve.
      yield* Ref.set(peerMac.online, false);
      const afterOffline = yield* links.list;
      expect(afterOffline.find((l) => l.environmentId === mac.environmentId)?.status).toBe(
        "unreachable",
      );
      const offlineErr = yield* links.resolve(mac.environmentId).pipe(Effect.flip);
      expect(offlineErr.reason).toBe("unreachable");
    }).pipe(Effect.provide(layerLinkingEnvironment(here))),
  ),
);

it.effect("respects target cloudPeerAccess = off and managed policy ceilings", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peerBox = yield* serve(box);
      const hub = yield* TestCloudPeerHub;
      const links = yield* PeerLinks.PeerLinks;

      yield* hub.register(peerBox, "off");

      const listed = yield* links.list;
      expect(listed).toHaveLength(1);
      expect(listed[0]?.status).toBe("unreachable");
      expect(listed[0]?.lastError).toContain("turned off");

      // Names excludes peers that turned off inbound peer access.
      expect(yield* links.names).toEqual([]);

      const disabledErr = yield* links.resolve(box.environmentId).pipe(Effect.flip);
      expect(disabledErr.reason).toBe("disabled");

      // Re-enabling at auto immediately makes it reachable again.
      yield* peerBox.setAccess("auto");
      const reenabled = yield* links.list;
      expect(reenabled[0]?.status).toBe("reachable");
      expect(reenabled[0]?.access).toBe("auto");
      expect((yield* links.get(box.environmentId)).pipe(Option.map((l) => l.access))).toEqual(
        Option.some("auto"),
      );
    }).pipe(Effect.provide(layerLinkingEnvironment(here))),
  ),
);

it.effect("returns empty list and refuses resolve when not signed into D7 Cloud", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      expect(yield* links.list).toEqual([]);
      expect(yield* links.names).toEqual([]);
      const err = yield* links.resolve(EnvironmentId.make("environment-box")).pipe(Effect.flip);
      expect(err.reason).toBe("unknown_link");
      expect(err.message).toContain("Dockyard 7");

      const selfErr = yield* links.resolve(here.environmentId).pipe(Effect.flip);
      expect(selfErr.reason).toBe("self");
    }).pipe(
      Effect.provide(
        PeerLinks.layer.pipe(
          Layer.provide(DockyardLink.layerTest(null)),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(Sqlite.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(here.environmentId),
              getDescriptor: Effect.succeed(here),
            }),
          ),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-signed-out-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  ),
);

it.effect("effectiveCloudPeerAccess caps setting by managed policy ceiling and disabled flag", () =>
  Effect.sync(() => {
    expect(DockyardPeerAuth.effectiveCloudPeerAccess("full-access", undefined)).toBe("full-access");
    expect(
      DockyardPeerAuth.effectiveCloudPeerAccess("full-access", {
        managed: true,
        limits: { linkedEnvironments: false },
      } as never),
    ).toBe("off");
    expect(
      DockyardPeerAuth.effectiveCloudPeerAccess("full-access", {
        managed: true,
        limits: { maxRuntimeMode: "auto" },
      } as never),
    ).toBe("auto");
    expect(
      DockyardPeerAuth.effectiveCloudPeerAccess("read-only", {
        managed: true,
        limits: { maxRuntimeMode: "auto" },
      } as never),
    ).toBe("read-only");
  }),
);
