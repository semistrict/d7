import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DOCKYARD_PEERS_PATH,
  DockyardPeersResponse,
  type DockyardPeerInfo,
} from "@t3tools/contracts/dockyardProtocol";
import {
  ExecutionEnvironmentDescriptor,
  type ExecutionEnvironmentCapabilities,
} from "@t3tools/contracts/environment";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  type PeerLink,
  type PeerLinkName,
  type PeerLinkSummary,
  PeerLinkError,
} from "@t3tools/contracts/peerLink";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as DockyardLink from "../cloud/DockyardLink.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { LINK_CLIENT_NAME_PREFIX } from "./DockyardPeerAuth.ts";

export { LINK_CLIENT_NAME_PREFIX };

const decodeDescriptor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);

/** Far-future sentinel for D7 Cloud links, which do not expire on a timer. */
const CLOUD_LINK_EXPIRES_AT = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");

const PEER_DISCOVERY_TIMEOUT = Duration.seconds(10);
const PEER_PROBE_TIMEOUT = Duration.seconds(10);
const PEER_LIST_CACHE_TTL_MS = 5_000;

const decodePeersResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DockyardPeersResponse),
);

/** How long a peer handshake or probe may take through D7 Cloud. */
export const probeTimeout = (_origin?: string) => PEER_PROBE_TIMEOUT;

/** A usable D7 Cloud peer link: the proxy URL, machine auth headers, and reported capabilities. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The D7 Cloud peer proxy base URL for this environment (`${origin}/_d7/peers/${envId}`). */
  readonly url: string;
  /** Machine authentication headers for D7 Cloud (`Authorization: D7-Machine ...`, `X-D7-Environment-Id`). */
  readonly headers: Readonly<Record<string, string>>;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

/**
 * Other environments signed into the same Dockyard 7 account. Discovery and transport run
 * through D7 Cloud (`/_d7/peers` and `/_d7/peers/:environmentId/*`), requiring no manual
 * pairing codes, Tailscale addresses, or direct peer-to-peer URLs.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Why links are off here, when a managed policy switches them off. */
    readonly disabled?: string | undefined;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The peers' names, for opening linked threads without probing every peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** A peer by environmentId, from D7 Cloud discovery. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Resolves a peer through D7 Cloud and verifies its capabilities before calling. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /** Records the outcome of a call in memory so listings reflect recent refusals. */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks") {}

/** What an offline or silent D7 Cloud peer reads as. */
export const didNotAnswer = (peer: { readonly label: string }) =>
  `${peer.label} is offline or did not answer through Dockyard 7.`;

/** No answer from a peer environment over D7 Cloud. */
export class LinkedPeerSilent extends PeerLinkError.extend<LinkedPeerSilent>("LinkedPeerSilent")({
  label: Schema.String,
  urls: Schema.Array(Schema.String),
}) {
  static at(peer: { readonly label: string; readonly urls?: ReadonlyArray<string> }) {
    return new LinkedPeerSilent({
      reason: "unreachable",
      message: didNotAnswer(peer),
      label: peer.label,
      urls: [...(peer.urls ?? [])],
    });
  }
}
export const isLinkedPeerSilent = Schema.is(LinkedPeerSilent);

const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

const peerDisabledMessage = (label: string) =>
  `${label} has access from other Dockyard 7 machines turned off (Settings → Environments).`;

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const peerHeaders = (creds: DockyardLink.DockyardMachineCredentials): Record<string, string> => ({
  authorization: `D7-Machine ${creds.key}`,
  "x-d7-environment-id": creds.environmentId,
});

const peerProxyBaseUrl = (
  creds: DockyardLink.DockyardMachineCredentials,
  environmentId: EnvironmentId,
) => `${creds.origin}${DOCKYARD_PEERS_PATH}/${encodeURIComponent(environmentId)}`;

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const resolveCredentials = yield* DockyardLink.makeCredentialsResolver;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  const lastErrors = yield* Ref.make<ReadonlyMap<EnvironmentId, string>>(new Map());
  const cachedPeers = yield* Ref.make<{
    readonly fetchedAt: number;
    readonly peers: ReadonlyArray<DockyardPeerInfo>;
  } | null>(null);

  const getCredentials = resolveCredentials().pipe(Effect.orElseSucceed(() => null));

  const fetchPeersFromCloud = Effect.fn("PeerLinks.fetchPeersFromCloud")(function* (
    creds: DockyardLink.DockyardMachineCredentials,
  ) {
    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(`${creds.origin}${DOCKYARD_PEERS_PATH}`).pipe(
          HttpClientRequest.setHeaders({
            ...peerHeaders(creds),
            accept: "application/json",
          }),
        ),
      )
      .pipe(
        Effect.timeout(PEER_DISCOVERY_TIMEOUT),
        Effect.mapError((cause) => {
          const code = Cause.isTimeoutError(cause)
            ? "timeout"
            : HttpClientError.isHttpClientError(cause) && cause.reason._tag === "TransportError"
              ? connectionCode(cause.reason.cause)
              : undefined;
          return new PeerLinkError({
            reason: "unreachable",
            message:
              code === undefined
                ? "Could not reach Dockyard 7 to list your environments."
                : `Could not reach Dockyard 7 to list your environments (${code}).`,
            cause,
          });
        }),
      );
    if (response.status === 401 || response.status === 403) {
      return yield* new PeerLinkError({
        reason: "unknown_link",
        message: "This machine's Dockyard 7 sign-in is no longer accepted. Sign in again.",
      });
    }
    if (response.status !== 200) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `Dockyard 7 could not list your environments (HTTP ${response.status}).`,
      });
    }
    const text = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "unreachable",
            message: "Could not read the Dockyard 7 environments response.",
            cause,
          }),
      ),
    );
    const decoded = yield* decodePeersResponse(text).pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "incompatible",
            message: "Dockyard 7 returned an unexpected peer list format.",
            cause,
          }),
      ),
    );
    const now = yield* DateTime.now;
    yield* Ref.set(cachedPeers, {
      fetchedAt: DateTime.toEpochMillis(now),
      peers: decoded.peers,
    });
    return decoded.peers;
  });

  const readPeers = Effect.fn("PeerLinks.readPeers")(function* (options?: {
    readonly allowCache?: boolean;
  }) {
    const creds = yield* getCredentials;
    if (creds === null) {
      yield* Ref.set(cachedPeers, null);
      return [] as ReadonlyArray<DockyardPeerInfo>;
    }
    if (options?.allowCache) {
      const cached = yield* Ref.get(cachedPeers);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (cached !== null && nowMs - cached.fetchedAt < PEER_LIST_CACHE_TTL_MS) {
        return cached.peers;
      }
    }
    return yield* fetchPeersFromCloud(creds);
  });

  const toSummary = (
    peer: DockyardPeerInfo,
    errors: ReadonlyMap<EnvironmentId, string>,
  ): PeerLinkSummary => {
    const peerOff = peer.access === "off";
    const recordedError = errors.get(peer.environmentId) ?? null;
    return {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: [],
      access: peerOff ? "read-only" : peer.access,
      linkedAt: DateTime.makeUnsafe(peer.linkedAt),
      expiresAt: CLOUD_LINK_EXPIRES_AT,
      lastReachedAt: peer.lastSeenAt === null ? null : DateTime.makeUnsafe(peer.lastSeenAt),
      lastError:
        disabled !== undefined
          ? disabled
          : peerOff
            ? peerDisabledMessage(peer.label)
            : recordedError,
      status: disabled !== undefined || peerOff || !peer.online ? "unreachable" : "reachable",
    };
  };

  const toLink = (peer: DockyardPeerInfo, errors: ReadonlyMap<EnvironmentId, string>): PeerLink => {
    const { status: _status, ...link } = toSummary(peer, errors);
    return link;
  };

  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const [peers, errors] = yield* Effect.all([readPeers(), Ref.get(lastErrors)]);
    return peers.map((peer) => toSummary(peer, errors));
  });

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    if (disabled !== undefined) return [];
    const peers = yield* readPeers({ allowCache: true }).pipe(Effect.orElseSucceed(() => []));
    return peers
      .filter((peer) => peer.access !== "off")
      .map((peer) => ({ environmentId: peer.environmentId, label: peer.label }));
  });

  const get: PeerLinks["Service"]["get"] = Effect.fn("PeerLinks.get")(function* (environmentId) {
    const [peers, errors] = yield* Effect.all([
      readPeers({ allowCache: true }),
      Ref.get(lastErrors),
    ]);
    const found = peers.find((peer) => peer.environmentId === environmentId);
    return found === undefined ? Option.none() : Option.some(toLink(found, errors));
  });

  const probeDescriptor = Effect.fn("PeerLinks.probeDescriptor")(function* (
    baseUrl: string,
    headers: Readonly<Record<string, string>>,
    label: string,
  ) {
    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(`${baseUrl}/.well-known/t3/environment`).pipe(
          HttpClientRequest.setHeaders({
            ...headers,
            accept: "application/json",
          }),
        ),
      )
      .pipe(
        Effect.retry({
          times: 1,
          schedule: Schedule.spaced(Duration.millis(500)),
          while: (error) =>
            HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError",
        }),
        Effect.timeout(PEER_PROBE_TIMEOUT),
        Effect.mapError((error) => {
          if (
            Cause.isTimeoutError(error) ||
            (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError")
          ) {
            return LinkedPeerSilent.at({ label });
          }
          return new PeerLinkError({
            reason: "not_a_t3_environment",
            message: `${label} answered in a shape this version does not understand. Update both environments.`,
            cause: error,
          });
        }),
      );
    if (response.status === 404) {
      yield* Ref.set(cachedPeers, null);
      return yield* new PeerLinkError({
        reason: "unknown_link",
        message: `${label} is not signed into your Dockyard 7 account. Sign both machines into the same Dockyard 7 account.`,
      });
    }
    if (response.status === 403) {
      yield* Ref.set(cachedPeers, null);
      return yield* new PeerLinkError({
        reason: "disabled",
        message: peerDisabledMessage(label),
      });
    }
    if (response.status === 503 || response.status === 504) {
      return yield* LinkedPeerSilent.at({ label });
    }
    if (response.status !== 200) {
      return yield* new PeerLinkError({
        reason: "not_a_t3_environment",
        message: `${label} answered HTTP ${response.status} while checking its capabilities.`,
      });
    }
    const text = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "not_a_t3_environment",
            message: `${label} answered in a shape this version does not understand. Update both environments.`,
            cause,
          }),
      ),
    );
    return yield* decodeDescriptor(text).pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "not_a_t3_environment",
            message: `${label} answered in a shape this version does not understand. Update both environments.`,
            cause,
          }),
      ),
    );
  });

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const self = yield* environment.getDescriptor;
      if (environmentId === self.environmentId) {
        return yield* new PeerLinkError({
          reason: "self",
          message: "That environment is this machine.",
        });
      }
      const creds = yield* getCredentials;
      if (creds === null) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message:
            "This machine is not signed into Dockyard 7. Sign both machines into the same Dockyard 7 account to connect them.",
        });
      }
      const errors = yield* Ref.get(lastErrors);
      let peersResult: ReadonlyArray<DockyardPeerInfo> | null = yield* readPeers({
        allowCache: true,
      }).pipe(Effect.orElseSucceed(() => null));
      let listed = peersResult?.find((peer) => peer.environmentId === environmentId);
      if (listed === undefined) {
        peersResult = yield* readPeers({ allowCache: false }).pipe(
          Effect.orElseSucceed(() => null),
        );
        listed = peersResult?.find((peer) => peer.environmentId === environmentId);
      }
      if (listed === undefined && peersResult !== null) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `No environment "${environmentId}" is signed into your Dockyard 7 account. Sign it into the same Dockyard 7 account and try again.`,
        });
      }
      const label = listed?.label ?? environmentId;
      if (listed?.access === "off") {
        return yield* new PeerLinkError({
          reason: "disabled",
          message: peerDisabledMessage(label),
        });
      }
      if (listed !== undefined && !listed.online) {
        return yield* LinkedPeerSilent.at({ label });
      }
      const baseUrl = peerProxyBaseUrl(creds, environmentId);
      const headers = peerHeaders(creds);
      const descriptor = yield* probeDescriptor(baseUrl, headers, label);
      if (descriptor.environmentId !== environmentId) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `Dockyard 7 routed ${label} to a different environment (${descriptor.label}).`,
        });
      }
      if (!linkLimitsHold(descriptor)) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${descriptor.label} runs an older D7 version that cannot keep a linked agent's limits. Update it and try again.`,
        });
      }
      const now = yield* DateTime.now;
      const link: PeerLink =
        listed !== undefined
          ? { ...toLink(listed, errors), label: descriptor.label, lastReachedAt: now }
          : {
              environmentId: descriptor.environmentId,
              label: descriptor.label,
              urls: [],
              access: "full-access",
              linkedAt: now,
              expiresAt: CLOUD_LINK_EXPIRES_AT,
              lastReachedAt: now,
              lastError: null,
            };
      return {
        link,
        url: baseUrl,
        headers,
        capabilities: descriptor.capabilities,
      };
    },
  );

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (environmentId, outcome) =>
    Ref.update(lastErrors, (current) => {
      const next = new Map(current);
      if (outcome.error === null) next.delete(environmentId);
      else next.set(environmentId, outcome.error);
      return next;
    });

  return PeerLinks.of({
    disabled,
    list,
    names,
    get,
    resolve,
    recordOutcome,
  });
});

export const layer = Layer.effect(PeerLinks, make);
