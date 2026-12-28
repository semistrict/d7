import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
  Wakeups,
  mapRemoteEnvironmentError,
} from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { EnvironmentRpcRequestObserver, layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import Constants from "expo-constants";
import { msg } from "gt-react-native";

import { authClientMetadata } from "../lib/authClientMetadata";
import * as Runtime from "../lib/runtime";
import * as MobileStorage from "../persistence/mobile-storage";
import { appAtomRegistry } from "../state/atom-registry";
import { trackBlockingRpcRequest } from "../state/blocking-operations";
import * as EnvironmentOwnedDataCleanup from "./environment-owned-data-cleanup";
import * as ConnectionStorage from "./storage";

function currentNetworkStatus(): "unknown" | "offline" | "online" {
  if (typeof navigator === "undefined") return "unknown";
  return navigator.onLine ? "online" : "offline";
}

const layerConnectivity = Connectivity.layer({
  status: Effect.sync(currentNetworkStatus),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const online = () => Queue.offerUnsafe(queue, "online");
        const offline = () => Queue.offerUnsafe(queue, "offline");
        window.addEventListener("online", online);
        window.addEventListener("offline", offline);
        return { online, offline };
      }),
      ({ online, offline }) =>
        Effect.sync(() => {
          window.removeEventListener("online", online);
          window.removeEventListener("offline", offline);
        }),
    ).pipe(Effect.asVoid),
  ),
});

const WEB_LONG_HIDDEN_AFTER_MS = 10_000;

const layerWakeups = Wakeups.layer({
  changes: Stream.mergeAll(
    [
      Stream.callback<"application-active-probe" | "application-active-long">((queue) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            let hiddenAtMs: number | null = document.visibilityState === "hidden" ? nowMs : null;
            const onVisibilityChange = () => {
              if (document.visibilityState === "hidden") {
                if (hiddenAtMs === null) hiddenAtMs = Date.now();
                return;
              }
              if (document.visibilityState === "visible") {
                const longHidden =
                  hiddenAtMs !== null && Date.now() - hiddenAtMs >= WEB_LONG_HIDDEN_AFTER_MS;
                hiddenAtMs = null;
                Queue.offerUnsafe(
                  queue,
                  longHidden ? "application-active-long" : "application-active-probe",
                );
              }
            };
            const onPageHide = () => {
              if (hiddenAtMs === null) hiddenAtMs = Date.now();
            };
            const onPageShow = (event: PageTransitionEvent) => {
              if (event.persisted && document.visibilityState === "visible") {
                hiddenAtMs = null;
                Queue.offerUnsafe(queue, "application-active-long");
              }
            };
            document.addEventListener("visibilitychange", onVisibilityChange);
            window.addEventListener("pagehide", onPageHide);
            window.addEventListener("pageshow", onPageShow);
            return () => {
              document.removeEventListener("visibilitychange", onVisibilityChange);
              window.removeEventListener("pagehide", onPageHide);
              window.removeEventListener("pageshow", onPageShow);
            };
          }),
          (unsubscribe) => Effect.sync(() => unsubscribe()),
        ).pipe(Effect.asVoid),
      ),
      managedRelayAccountChanges(appAtomRegistry).pipe(
        Stream.map(() => "credentials-changed" as const),
      ),
    ],
    { concurrency: "unbounded" },
  ),
});

const layerCapabilities = Layer.effectContext(
  Effect.gen(function* () {
    const storage = yield* MobileStorage.MobileStorage;
    return Context.make(
      ClientCapabilities.CloudSession,
      ClientCapabilities.CloudSession.of({
        identity: Effect.sync(() =>
          Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
        ),
        clerkToken: Effect.gen(function* () {
          const session = appAtomRegistry.get(managedRelaySessionAtom);
          if (session === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              ...translatableDetail(
                msg`Sign in to ${{ product: "Dockyard 7" }} to connect this environment.`,
              ),
            });
          }
          const token = yield* session.readClerkToken().pipe(
            Effect.mapError(
              (error) =>
                new ConnectionTransientError({
                  reason: "network",
                  detail: error.message,
                }),
            ),
          );
          if (token === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              ...translatableDetail(msg`The ${{ product: "Dockyard 7" }} session is unavailable.`),
            });
          }
          return token;
        }),
      }),
    ).pipe(
      Context.add(
        ClientCapabilities.PrimaryEnvironmentAuth,
        ClientCapabilities.PrimaryEnvironmentAuth.of({
          bearerToken: Effect.succeedNone,
        }),
      ),
      Context.add(ClientCapabilities.AnalyticsDevice, {
        id: storage.loadOrCreateAnalyticsDeviceId.pipe(Effect.option),
      }),
      Context.add(
        ClientCapabilities.RelayDeviceIdentity,
        ClientCapabilities.RelayDeviceIdentity.of({
          deviceId: storage.loadOrCreateAgentAwarenessDeviceId.pipe(
            Effect.mapError(
              (cause) =>
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  ...translatableDetail(
                    msg`Could not load the mobile device identity: ${{ cause: String(cause) }}`,
                  ),
                }),
            ),
            Effect.asSome,
          ),
        }),
      ),
      Context.add(
        ClientCapabilities.ClientPresentation,
        ClientCapabilities.ClientPresentation.of({
          metadata: authClientMetadata(Constants.expoConfig?.version),
        }),
      ),
      Context.add(
        ClientCapabilities.SshEnvironmentGateway,
        ClientCapabilities.SshEnvironmentGateway.of({
          provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                ...translatableDetail(
                  msg`${{ feature: "SSH" }} environments are only available in the desktop app.`,
                ),
              }),
            ),
          ),
          prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                ...translatableDetail(
                  msg`${{ feature: "SSH" }} environments are only available in the desktop app.`,
                ),
              }),
            ),
          ),
          disconnect: Effect.fn("ClientCapabilities.SshEnvironmentGateway.disconnect")(
            () => Effect.void,
          ),
        }),
      ),
    );
  }),
);

function resolveSameOriginPrimaryUrls(): {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
} | null {
  if (typeof window === "undefined") return null;
  if (!window.location.origin.startsWith("http")) return null;
  const httpUrl = new URL(window.location.origin);
  const wsUrl = new URL(window.location.origin);
  wsUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return {
    httpBaseUrl: httpUrl.toString(),
    wsBaseUrl: wsUrl.toString(),
  };
}

const sameOriginHttpLayer = Layer.merge(
  layerRemoteHttpClient(globalThis.fetch),
  Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" }),
);

const loadSameOriginPrimaryRegistration = Effect.fn(
  "mobileWeb.connectionPlatform.loadSameOriginPrimaryRegistration",
)(function* () {
  const urls = resolveSameOriginPrimaryUrls();
  if (!urls) return [];
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: urls.httpBaseUrl,
  }).pipe(Effect.provide(sameOriginHttpLayer), Effect.mapError(mapRemoteEnvironmentError));
  return [
    new PrimaryConnectionRegistration({
      target: new PrimaryConnectionTarget({
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        httpBaseUrl: urls.httpBaseUrl,
        wsBaseUrl: urls.wsBaseUrl,
      }),
    }),
  ];
});

const layerPlatformConnectionSource = Layer.succeed(
  PlatformConnectionSource.PlatformConnectionSource,
  PlatformConnectionSource.PlatformConnectionSource.of({
    registrations: Stream.fromEffect(
      loadSameOriginPrimaryRegistration().pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "[mobile-web] same-origin primary environment discovery failed",
            error,
          ).pipe(Effect.as([] as ReadonlyArray<PrimaryConnectionRegistration>)),
        ),
      ),
    ),
  }),
);

let nextObservedRpcRequestId = 0;

const layerRpcRequestObserver = Layer.succeed(
  EnvironmentRpcRequestObserver,
  EnvironmentRpcRequestObserver.of({
    observe: Effect.fnUntraced(function* (observation) {
      return yield* Effect.sync(() => {
        nextObservedRpcRequestId += 1;
        const requestId = `${observation.environmentId}:${nextObservedRpcRequestId}`;
        const finishBlocking = trackBlockingRpcRequest(requestId, observation);
        return Effect.sync(() => {
          finishBlocking();
        });
      });
    }),
  }),
);

const layerProvidedConnectionStorage = ConnectionStorage.layer.pipe(Layer.provide(Runtime.layer));
const layerProvidedCapabilities = layerCapabilities.pipe(Layer.provide(Runtime.layer));

type ConnectionPlatformLayerSource =
  | typeof layerProvidedConnectionStorage
  | typeof Runtime.layer
  | typeof layerConnectivity
  | typeof layerWakeups
  | typeof layerProvidedCapabilities
  | typeof layerPlatformConnectionSource
  | typeof EnvironmentOwnedDataCleanup.layer
  | typeof layerRpcRequestObserver;

export const layer: Layer.Layer<
  Layer.Success<ConnectionPlatformLayerSource>,
  Layer.Error<ConnectionPlatformLayerSource>,
  Layer.Services<ConnectionPlatformLayerSource>
> = Layer.mergeAll(
  layerProvidedConnectionStorage,
  Runtime.layer,
  layerConnectivity,
  layerWakeups,
  layerProvidedCapabilities,
  layerPlatformConnectionSource,
  EnvironmentOwnedDataCleanup.layer,
  layerRpcRequestObserver,
);
