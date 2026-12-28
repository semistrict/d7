import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";
import { getDynamicDockyardRelayUrl } from "./publicConfig";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = (initialRelayUrl: string) =>
  Layer.effect(
    ManagedRelay.ManagedRelayClient,
    Effect.gen(function* () {
      const httpClient = yield* HttpClient.HttpClient;
      const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
      let cached: {
        readonly url: string;
        readonly relay: ManagedRelay.ManagedRelayClient["Service"];
      } | null = null;

      const resolveRelay = Effect.suspend(() => {
        const activeUrl = getDynamicDockyardRelayUrl() ?? initialRelayUrl;
        if (cached !== null && cached.url === activeUrl) {
          return Effect.succeed(cached.relay);
        }
        return ManagedRelay.make({
          relayUrl: activeUrl,
          clientId: RelayWebClientId,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ManagedRelay.ManagedRelayDpopSigner, signer),
          Effect.tap((relay) =>
            Effect.sync(() => {
              cached = { url: activeUrl, relay };
            }),
          ),
        );
      });

      return ManagedRelay.ManagedRelayClient.of({
        get relayUrl() {
          return getDynamicDockyardRelayUrl() ?? initialRelayUrl;
        },
        listEnvironments: Effect.fn("ManagedRelay.ManagedRelayClient.listEnvironments")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.listEnvironments(input);
          },
        ),
        listDevices: Effect.fn("ManagedRelay.ManagedRelayClient.listDevices")(function* (input) {
          const relay = yield* resolveRelay;
          return yield* relay.listDevices(input);
        }),
        createEnvironmentLinkChallenge: Effect.fn(
          "ManagedRelay.ManagedRelayClient.createEnvironmentLinkChallenge",
        )(function* (input) {
          const relay = yield* resolveRelay;
          return yield* relay.createEnvironmentLinkChallenge(input);
        }),
        linkEnvironment: Effect.fn("ManagedRelay.ManagedRelayClient.linkEnvironment")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.linkEnvironment(input);
          },
        ),
        unlinkEnvironment: Effect.fn("ManagedRelay.ManagedRelayClient.unlinkEnvironment")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.unlinkEnvironment(input);
          },
        ),
        getT3ChatLink: Effect.fn("ManagedRelay.ManagedRelayClient.getT3ChatLink")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.getT3ChatLink(input);
          },
        ),
        listHostRequests: Effect.fn("ManagedRelay.ManagedRelayClient.listHostRequests")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.listHostRequests(input);
          },
        ),
        approveHostRequest: Effect.fn("ManagedRelay.ManagedRelayClient.approveHostRequest")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.approveHostRequest(input);
          },
        ),
        rejectHostRequest: Effect.fn("ManagedRelay.ManagedRelayClient.rejectHostRequest")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.rejectHostRequest(input);
          },
        ),
        createT3ChatLinkRequest: Effect.fn(
          "ManagedRelay.ManagedRelayClient.createT3ChatLinkRequest",
        )(function* (input) {
          const relay = yield* resolveRelay;
          return yield* relay.createT3ChatLinkRequest(input);
        }),
        unlinkT3Chat: Effect.fn("ManagedRelay.ManagedRelayClient.unlinkT3Chat")(function* (input) {
          const relay = yield* resolveRelay;
          return yield* relay.unlinkT3Chat(input);
        }),
        getEnvironmentStatus: Effect.fn("ManagedRelay.ManagedRelayClient.getEnvironmentStatus")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.getEnvironmentStatus(input);
          },
        ),
        connectEnvironment: Effect.fn("ManagedRelay.ManagedRelayClient.connectEnvironment")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.connectEnvironment(input);
          },
        ),
        registerDevice: Effect.fn("ManagedRelay.ManagedRelayClient.registerDevice")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.registerDevice(input);
          },
        ),
        unregisterDevice: Effect.fn("ManagedRelay.ManagedRelayClient.unregisterDevice")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.unregisterDevice(input);
          },
        ),
        registerLiveActivity: Effect.fn("ManagedRelay.ManagedRelayClient.registerLiveActivity")(
          function* (input) {
            const relay = yield* resolveRelay;
            return yield* relay.registerLiveActivity(input);
          },
        ),
        getAgentActivitySnapshot: Effect.fn(
          "ManagedRelay.ManagedRelayClient.getAgentActivitySnapshot",
        )(function* (input) {
          const relay = yield* resolveRelay;
          return yield* relay.getAgentActivitySnapshot(input);
        }),
        resetTokenCache: Effect.flatMap(resolveRelay, (relay) => relay.resetTokenCache),
      });
    }),
  ).pipe(Layer.provideMerge(layerRelayDpopSigner));
