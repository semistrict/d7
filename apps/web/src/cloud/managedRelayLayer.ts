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
        readonly client: ManagedRelay.ManagedRelayClient["Service"];
      } | null = null;

      const resolveClient = Effect.suspend(() => {
        const activeUrl = getDynamicDockyardRelayUrl() ?? initialRelayUrl;
        if (cached !== null && cached.url === activeUrl) {
          return Effect.succeed(cached.client);
        }
        return ManagedRelay.make({
          relayUrl: activeUrl,
          clientId: RelayWebClientId,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ManagedRelay.ManagedRelayDpopSigner, signer),
          Effect.tap((client) =>
            Effect.sync(() => {
              cached = { url: activeUrl, client };
            }),
          ),
        );
      });

      return ManagedRelay.ManagedRelayClient.of({
        get relayUrl() {
          return getDynamicDockyardRelayUrl() ?? initialRelayUrl;
        },
        listEnvironments: (input) =>
          Effect.flatMap(resolveClient, (client) => client.listEnvironments(input)),
        listDevices: (input) => Effect.flatMap(resolveClient, (client) => client.listDevices(input)),
        createEnvironmentLinkChallenge: (input) =>
          Effect.flatMap(resolveClient, (client) => client.createEnvironmentLinkChallenge(input)),
        linkEnvironment: (input) =>
          Effect.flatMap(resolveClient, (client) => client.linkEnvironment(input)),
        unlinkEnvironment: (input) =>
          Effect.flatMap(resolveClient, (client) => client.unlinkEnvironment(input)),
        getT3ChatLink: (input) =>
          Effect.flatMap(resolveClient, (client) => client.getT3ChatLink(input)),
        listHostRequests: (input) =>
          Effect.flatMap(resolveClient, (client) => client.listHostRequests(input)),
        approveHostRequest: (input) =>
          Effect.flatMap(resolveClient, (client) => client.approveHostRequest(input)),
        rejectHostRequest: (input) =>
          Effect.flatMap(resolveClient, (client) => client.rejectHostRequest(input)),
        createT3ChatLinkRequest: (input) =>
          Effect.flatMap(resolveClient, (client) => client.createT3ChatLinkRequest(input)),
        unlinkT3Chat: (input) =>
          Effect.flatMap(resolveClient, (client) => client.unlinkT3Chat(input)),
        getEnvironmentStatus: (input) =>
          Effect.flatMap(resolveClient, (client) => client.getEnvironmentStatus(input)),
        connectEnvironment: (input) =>
          Effect.flatMap(resolveClient, (client) => client.connectEnvironment(input)),
        registerDevice: (input) =>
          Effect.flatMap(resolveClient, (client) => client.registerDevice(input)),
        unregisterDevice: (input) =>
          Effect.flatMap(resolveClient, (client) => client.unregisterDevice(input)),
        registerLiveActivity: (input) =>
          Effect.flatMap(resolveClient, (client) => client.registerLiveActivity(input)),
        getAgentActivitySnapshot: (input) =>
          Effect.flatMap(resolveClient, (client) => client.getAgentActivitySnapshot(input)),
        resetTokenCache: Effect.flatMap(resolveClient, (client) => client.resetTokenCache),
      });
    }),
  ).pipe(Layer.provideMerge(layerRelayDpopSigner));
