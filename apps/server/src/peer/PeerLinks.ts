import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import {
  RelayAccessTokenType,
  RelayDpopAccessTokenResponse,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectResponse,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  RelayManagedEndpoint,
  RelayWebClientId,
} from "@t3tools/contracts/relay";
import { CloudPeerAccess, DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import { createDpopProof, type DpopProofKey } from "@t3tools/shared/dpopCommon";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as DockyardLink from "../cloud/DockyardLink.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { LINK_CLIENT_NAME_PREFIX } from "./cloudPeerAccess.ts";

export { LINK_CLIENT_NAME_PREFIX };

const DESKTOP_RELAY_SESSION_PATH = "/api/dockyard/desktop-relay-session";
const RELAY_ENVIRONMENTS_PATH = "/v1/environments";
const RELAY_DPOP_TOKEN_PATH = "/v1/client/dpop-token";
const PEER_DPOP_KEY_SECRET = "d7-peer-dpop-key";

const decodeDescriptor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);
const PeerDpopPrivateJwk = Schema.Struct({
  ...DpopPublicJwk.fields,
  d: Schema.String.check(Schema.isNonEmpty()),
  ext: Schema.optionalKey(Schema.Boolean),
  key_ops: Schema.optionalKey(Schema.Array(Schema.String)),
});
type PeerDpopPrivateJwk = typeof PeerDpopPrivateJwk.Type;
const PeerDpopPrivateJwkJson = Schema.fromJsonString(PeerDpopPrivateJwk);
const decodePeerDpopPrivateJwk = Schema.decodeUnknownEffect(PeerDpopPrivateJwk);
const decodePeerDpopPrivateJwkJson = Schema.decodeUnknownEffect(PeerDpopPrivateJwkJson);
const encodePeerDpopPrivateJwkJson = Schema.encodeEffect(PeerDpopPrivateJwkJson);

const DesktopRelaySessionPayload = Schema.Struct({
  relayUrl: Schema.String,
  accountId: Schema.String,
  token: Schema.String,
});
const decodeDesktopRelaySession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopRelaySessionPayload),
);

const RelayEnvironmentEntry = Schema.Struct({
  id: Schema.optional(Schema.String),
  environmentId: EnvironmentId,
  label: Schema.String,
  online: Schema.optional(Schema.Boolean),
  peerAccess: Schema.optional(CloudPeerAccess),
  linkedAt: Schema.String,
  lastSeenAt: Schema.optional(Schema.NullOr(Schema.String)),
  endpoint: RelayManagedEndpoint,
});
type RelayEnvironmentEntry = typeof RelayEnvironmentEntry.Type;

const RelayEnvironmentsPayload = Schema.Struct({
  environments: Schema.Array(RelayEnvironmentEntry),
});
const decodeRelayEnvironments = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayEnvironmentsPayload),
);
const decodeRelayDpopToken = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayDpopAccessTokenResponse),
);
const decodeRelayConnect = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayEnvironmentConnectResponse),
);
const decodeTargetAccessToken = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AuthAccessTokenResult),
);

/** Far-future sentinel for D7 Cloud links, which do not expire on a timer. */
const CLOUD_LINK_EXPIRES_AT = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");

const PEER_DISCOVERY_TIMEOUT = Duration.seconds(10);
const PEER_PROBE_TIMEOUT = Duration.seconds(10);
const PEER_LIST_CACHE_TTL_MS = 5_000;
const RELAY_SESSION_CACHE_MS = 60_000;
const RELAY_DPOP_TOKEN_SKEW_MS = 30_000;
const TARGET_TOKEN_SKEW_MS = 60_000;

/** How long a peer handshake or probe may take through D7 Cloud. */
export const probeTimeout = (_origin?: string) => PEER_PROBE_TIMEOUT;

/** A usable D7 Cloud peer link: the T3 Connect endpoint URL, DPoP request authorizer, and capabilities. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The target environment's T3 Connect HTTP base URL (`https://m-<id>.<baseDomain>`). */
  readonly url: string;
  /** Produces fresh per-request T3 Connect authorization headers (`Authorization: DPoP ...`, `DPoP: ...`). */
  readonly authorize: (
    method: string,
    url: string,
  ) => Effect.Effect<Readonly<Record<string, string>>, PeerLinkError>;
  /** Clears cached target session tokens so the next `resolve` re-connects through D7 Cloud. */
  readonly invalidateAuth?: () => Effect.Effect<void>;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

/**
 * Other environments signed into the same Dockyard 7 account. Discovery, credential minting,
 * and transport all run through D7 Cloud using the T3 Connect relay and DPoP protocol
 * (`/v1/environments`, `/v1/client/dpop-token`, `/v1/environments/:id/connect`, `/oauth/token`).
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
    /** Resolves a peer through D7 Cloud T3 Connect and verifies its capabilities before calling. */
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

const stripTrailingSlash = (url: string) => url.replace(/\/+$/u, "");

const machineHeaders = (
  creds: DockyardLink.DockyardMachineCredentials,
): Record<string, string> => ({
  authorization: `D7-Machine ${creds.key}`,
  "x-d7-environment-id": creds.environmentId,
});

interface PeerDpopKey extends DpopProofKey<PeerLinkError> {
  readonly thumbprint: string;
}

const dpopProofCryptoLayer = Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto);

const importPeerDpopKey = Effect.fn("PeerLinks.importPeerDpopKey")(function* (
  rawJwk: PeerDpopPrivateJwk,
): Effect.fn.Return<PeerDpopKey, PeerLinkError> {
  const publicJwk: DpopPublicJwk = {
    kty: rawJwk.kty,
    crv: rawJwk.crv,
    x: rawJwk.x,
    y: rawJwk.y,
  };
  const privateKey = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey(
        "jwk",
        {
          kty: rawJwk.kty,
          crv: rawJwk.crv,
          x: rawJwk.x,
          y: rawJwk.y,
          d: rawJwk.d,
          ...(rawJwk.ext === undefined ? {} : { ext: rawJwk.ext }),
          ...(rawJwk.key_ops === undefined ? {} : { key_ops: [...rawJwk.key_ops] }),
        },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      ),
    catch: (cause) =>
      new PeerLinkError({
        reason: "storage",
        message: "Could not import the Dockyard 7 peer DPoP key.",
        cause,
      }),
  });
  return {
    publicJwk,
    thumbprint: computeDpopJwkThumbprint(publicJwk),
    sign: (signingInput) =>
      Effect.tryPromise({
        try: async () =>
          new Uint8Array(
            await crypto.subtle.sign(
              { name: "ECDSA", hash: "SHA-256" },
              privateKey,
              signingInput as Parameters<typeof crypto.subtle.sign>[2],
            ),
          ),
        catch: (cause) =>
          new PeerLinkError({
            reason: "storage",
            message: "Could not sign a Dockyard 7 DPoP proof.",
            cause,
          }),
      }),
  };
});

const generatePeerDpopKey = Effect.fn("PeerLinks.generatePeerDpopKey")(function* () {
  const pair = yield* Effect.tryPromise({
    try: async () =>
      (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ])) as { readonly privateKey: Parameters<typeof crypto.subtle.exportKey>[1] },
    catch: (cause) =>
      new PeerLinkError({
        reason: "storage",
        message: "Could not generate a Dockyard 7 peer DPoP key.",
        cause,
      }),
  });
  const exportedRaw = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", pair.privateKey),
    catch: (cause) =>
      new PeerLinkError({
        reason: "storage",
        message: "Could not export the Dockyard 7 peer DPoP key.",
        cause,
      }),
  });
  const exported = yield* decodePeerDpopPrivateJwk(exportedRaw).pipe(
    Effect.mapError(
      (cause) =>
        new PeerLinkError({
          reason: "storage",
          message: "Could not decode the generated Dockyard 7 peer DPoP key.",
          cause,
        }),
    ),
  );
  const serializedText = yield* encodePeerDpopPrivateJwkJson(exported).pipe(
    Effect.mapError(
      (cause) =>
        new PeerLinkError({
          reason: "storage",
          message: "Could not encode the generated Dockyard 7 peer DPoP key.",
          cause,
        }),
    ),
  );
  const key = yield* importPeerDpopKey(exported);
  return { key, serialized: new TextEncoder().encode(serializedText) };
});

const signDpopProof = Effect.fn("PeerLinks.signDpopProof")(function* (input: {
  readonly key: PeerDpopKey;
  readonly method: string;
  readonly url: string;
  readonly accessToken?: string;
}) {
  return yield* createDpopProof(input).pipe(
    Effect.provide(dpopProofCryptoLayer),
    Effect.catchTags({
      DpopInvalidUrlError: () =>
        Effect.fail(
          new PeerLinkError({
            reason: "unreachable",
            message: "Invalid Dockyard 7 target URL.",
          }),
        ),
    }),
  );
});

interface CachedRelaySession {
  readonly credsKey: string;
  readonly relayUrl: string;
  readonly accountId: string;
  readonly token: string;
  readonly expiresAtMs: number;
}

interface CachedRelayDpopToken {
  readonly relayKey: string;
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

interface CachedTargetSession {
  readonly endpointBaseUrl: string;
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

interface DiscoveredPeer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly online: boolean;
  readonly access: CloudPeerAccess;
  readonly linkedAt: string;
  readonly lastSeenAt: string | null;
  readonly endpointBaseUrl: string;
}

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secretStore = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const resolveCredentials = yield* DockyardLink.makeCredentialsResolver;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  const dpopKeyLock = yield* Semaphore.make(1);
  const relayAuthLock = yield* Semaphore.make(1);
  const targetAuthLock = yield* Semaphore.make(1);

  const cachedDpopKey = yield* Ref.make<PeerDpopKey | null>(null);
  const cachedRelaySession = yield* Ref.make<CachedRelaySession | null>(null);
  const cachedRelayDpopToken = yield* Ref.make<CachedRelayDpopToken | null>(null);
  const cachedTargetSessions = yield* Ref.make<ReadonlyMap<EnvironmentId, CachedTargetSession>>(
    new Map(),
  );
  const lastErrors = yield* Ref.make<ReadonlyMap<EnvironmentId, string>>(new Map());
  const cachedPeers = yield* Ref.make<{
    readonly fetchedAt: number;
    readonly peers: ReadonlyArray<DiscoveredPeer>;
  } | null>(null);

  const getCredentials = resolveCredentials().pipe(Effect.orElseSucceed(() => null));

  const getDpopKey = dpopKeyLock.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* Ref.get(cachedDpopKey);
      if (existing !== null) return existing;
      if (Option.isSome(secretStore)) {
        const stored = yield* secretStore.value.get(PEER_DPOP_KEY_SECRET).pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "storage",
                message: "Could not read the Dockyard 7 peer DPoP key.",
                cause,
              }),
          ),
        );
        if (Option.isSome(stored)) {
          const parsed = yield* decodePeerDpopPrivateJwkJson(
            new TextDecoder().decode(stored.value),
          ).pipe(
            Effect.mapError(
              (cause) =>
                new PeerLinkError({
                  reason: "storage",
                  message: "Could not decode the stored Dockyard 7 peer DPoP key.",
                  cause,
                }),
            ),
          );
          const imported = yield* importPeerDpopKey(parsed);
          yield* Ref.set(cachedDpopKey, imported);
          return imported;
        }
      }
      const generated = yield* generatePeerDpopKey();
      if (Option.isSome(secretStore)) {
        yield* secretStore.value.set(PEER_DPOP_KEY_SECRET, generated.serialized).pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "storage",
                message: "Could not persist the Dockyard 7 peer DPoP key.",
                cause,
              }),
          ),
        );
      }
      yield* Ref.set(cachedDpopKey, generated.key);
      return generated.key;
    }),
  );

  const clearRelayAuth = Effect.all([
    Ref.set(cachedRelaySession, null),
    Ref.set(cachedRelayDpopToken, null),
  ]).pipe(Effect.asVoid);

  const dropTargetSession = (environmentId: EnvironmentId) =>
    Ref.update(cachedTargetSessions, (current) => {
      if (!current.has(environmentId)) return current;
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });

  const credsCacheKey = (creds: DockyardLink.DockyardMachineCredentials) =>
    `${creds.origin}\n${creds.key}\n${creds.environmentId}`;

  const getRelaySession = Effect.fn("PeerLinks.getRelaySession")(function* (
    creds: DockyardLink.DockyardMachineCredentials,
    options?: { readonly forceRefresh?: boolean },
  ) {
    return yield* relayAuthLock.withPermits(1)(
      Effect.gen(function* () {
        const key = credsCacheKey(creds);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (!options?.forceRefresh) {
          const cached = yield* Ref.get(cachedRelaySession);
          if (cached !== null && cached.credsKey === key && cached.expiresAtMs > nowMs) {
            return cached;
          }
        }
        const response = yield* httpClient
          .execute(
            HttpClientRequest.post(`${creds.origin}${DESKTOP_RELAY_SESSION_PATH}`).pipe(
              HttpClientRequest.setHeaders({
                ...machineHeaders(creds),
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
                    ? "Could not reach Dockyard 7 to authorize peer access."
                    : `Could not reach Dockyard 7 to authorize peer access (${code}).`,
                cause,
              });
            }),
          );
        if (response.status === 401 || response.status === 403) {
          yield* clearRelayAuth;
          return yield* new PeerLinkError({
            reason: "unknown_link",
            message: "This machine's Dockyard 7 sign-in is no longer accepted. Sign in again.",
          });
        }
        if (response.status !== 200) {
          return yield* new PeerLinkError({
            reason: "unreachable",
            message: `Dockyard 7 could not start a relay session (HTTP ${response.status}).`,
          });
        }
        const text = yield* response.text.pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unreachable",
                message: "Could not read the Dockyard 7 relay session response.",
                cause,
              }),
          ),
        );
        const decoded = yield* decodeDesktopRelaySession(text).pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "incompatible",
                message: "Dockyard 7 returned an unexpected relay session format.",
                cause,
              }),
          ),
        );
        const session: CachedRelaySession = {
          credsKey: key,
          relayUrl: stripTrailingSlash(decoded.relayUrl),
          accountId: decoded.accountId,
          token: decoded.token,
          expiresAtMs: nowMs + RELAY_SESSION_CACHE_MS,
        };
        yield* Ref.set(cachedRelaySession, session);
        return session;
      }),
    );
  });

  const getRelayDpopToken = Effect.fn("PeerLinks.getRelayDpopToken")(function* (
    creds: DockyardLink.DockyardMachineCredentials,
    dpopKey: PeerDpopKey,
    options?: { readonly forceRefresh?: boolean },
  ) {
    const session = yield* getRelaySession(creds, options);
    return yield* relayAuthLock.withPermits(1)(
      Effect.gen(function* () {
        const relayKey = `${session.relayUrl}\n${session.accountId}`;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (!options?.forceRefresh) {
          const cached = yield* Ref.get(cachedRelayDpopToken);
          if (
            cached !== null &&
            cached.relayKey === relayKey &&
            cached.expiresAtMs - nowMs > RELAY_DPOP_TOKEN_SKEW_MS
          ) {
            return { relayUrl: session.relayUrl, accessToken: cached.accessToken };
          }
        }
        const tokenUrl = `${session.relayUrl}${RELAY_DPOP_TOKEN_PATH}`;
        const proof = yield* signDpopProof({ key: dpopKey, method: "POST", url: tokenUrl });
        const response = yield* httpClient
          .execute(
            HttpClientRequest.post(tokenUrl).pipe(
              HttpClientRequest.setHeaders({
                dpop: proof,
                accept: "application/json",
              }),
              HttpClientRequest.setBody(
                HttpBody.urlParams({
                  grant_type: RelayDpopTokenExchangeGrantType,
                  subject_token: session.token,
                  subject_token_type: RelayJwtSubjectTokenType,
                  requested_token_type: RelayAccessTokenType,
                  client_id: RelayWebClientId,
                  resource: session.relayUrl,
                  scope: `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope}`,
                }),
              ),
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
                    ? "Could not reach Dockyard 7 to exchange a relay token."
                    : `Could not reach Dockyard 7 to exchange a relay token (${code}).`,
                cause,
              });
            }),
          );
        if (response.status === 401 || response.status === 403) {
          yield* clearRelayAuth;
          return yield* new PeerLinkError({
            reason: "unknown_link",
            message: "This machine's Dockyard 7 sign-in is no longer accepted. Sign in again.",
          });
        }
        if (response.status !== 200) {
          return yield* new PeerLinkError({
            reason: "unreachable",
            message: `Dockyard 7 could not exchange a relay token (HTTP ${response.status}).`,
          });
        }
        const text = yield* response.text.pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unreachable",
                message: "Could not read the Dockyard 7 relay token response.",
                cause,
              }),
          ),
        );
        const decoded = yield* decodeRelayDpopToken(text).pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "incompatible",
                message: "Dockyard 7 returned an unexpected relay token format.",
                cause,
              }),
          ),
        );
        const entry: CachedRelayDpopToken = {
          relayKey,
          accessToken: decoded.access_token,
          expiresAtMs: nowMs + decoded.expires_in * 1_000,
        };
        yield* Ref.set(cachedRelayDpopToken, entry);
        return { relayUrl: session.relayUrl, accessToken: entry.accessToken };
      }),
    );
  });

  const fetchPeersFromCloud = Effect.fn("PeerLinks.fetchPeersFromCloud")(function* (
    creds: DockyardLink.DockyardMachineCredentials,
  ) {
    const self = yield* environment.getDescriptor;
    const executeList = (session: CachedRelaySession) =>
      httpClient
        .execute(
          HttpClientRequest.get(`${session.relayUrl}${RELAY_ENVIRONMENTS_PATH}`).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${session.token}`,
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
    let session = yield* getRelaySession(creds);
    let response = yield* executeList(session);
    if (response.status === 401 || response.status === 403) {
      session = yield* getRelaySession(creds, { forceRefresh: true });
      response = yield* executeList(session);
    }
    if (response.status === 401 || response.status === 403) {
      yield* clearRelayAuth;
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
    const decoded = yield* decodeRelayEnvironments(text).pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "incompatible",
            message: "Dockyard 7 returned an unexpected environment list format.",
            cause,
          }),
      ),
    );
    const peers: Array<DiscoveredPeer> = decoded.environments
      .filter(
        (entry) =>
          entry.environmentId !== self.environmentId && entry.id?.startsWith("cloud-") !== true,
      )
      .map((entry) => ({
        environmentId: entry.environmentId,
        label: entry.label,
        online: entry.online ?? true,
        access: entry.peerAccess ?? DEFAULT_CLOUD_PEER_ACCESS,
        linkedAt: entry.linkedAt,
        lastSeenAt: entry.lastSeenAt ?? null,
        endpointBaseUrl: stripTrailingSlash(entry.endpoint.httpBaseUrl),
      }))
      .toSorted(
        (left, right) =>
          left.label.localeCompare(right.label) ||
          left.environmentId.localeCompare(right.environmentId),
      );
    const now = yield* DateTime.now;
    yield* Ref.set(cachedPeers, {
      fetchedAt: DateTime.toEpochMillis(now),
      peers,
    });
    return peers;
  });

  const readPeers = Effect.fn("PeerLinks.readPeers")(function* (options?: {
    readonly allowCache?: boolean;
  }) {
    const creds = yield* getCredentials;
    if (creds === null) {
      yield* Ref.set(cachedPeers, null);
      return [] as ReadonlyArray<DiscoveredPeer>;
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
    peer: DiscoveredPeer,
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

  const toLink = (peer: DiscoveredPeer, errors: ReadonlyMap<EnvironmentId, string>): PeerLink => {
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
    label: string,
  ) {
    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(`${baseUrl}/.well-known/t3/environment`).pipe(
          HttpClientRequest.setHeaders({ accept: "application/json" }),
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
            return LinkedPeerSilent.at({ label, urls: [baseUrl] });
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
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return yield* LinkedPeerSilent.at({ label, urls: [baseUrl] });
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

  const ensureTargetSession = Effect.fn("PeerLinks.ensureTargetSession")(function* (input: {
    readonly creds: DockyardLink.DockyardMachineCredentials;
    readonly dpopKey: PeerDpopKey;
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly expectedEndpointBaseUrl?: string;
    readonly selfLabel: string;
  }) {
    return yield* targetAuthLock.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const existing = (yield* Ref.get(cachedTargetSessions)).get(input.environmentId);
        if (
          existing !== undefined &&
          existing.expiresAtMs - nowMs > TARGET_TOKEN_SKEW_MS &&
          (input.expectedEndpointBaseUrl === undefined ||
            existing.endpointBaseUrl === input.expectedEndpointBaseUrl)
        ) {
          return existing;
        }

        const executeConnect = Effect.fn("PeerLinks.executeConnect")(function* (relay: {
          readonly relayUrl: string;
          readonly accessToken: string;
        }) {
          const connectUrl = `${relay.relayUrl}${RELAY_ENVIRONMENTS_PATH}/${encodeURIComponent(input.environmentId)}/connect`;
          const proof = yield* signDpopProof({
            key: input.dpopKey,
            method: "POST",
            url: connectUrl,
            accessToken: relay.accessToken,
          });
          return yield* httpClient
            .execute(
              HttpClientRequest.post(connectUrl).pipe(
                HttpClientRequest.setHeaders({
                  authorization: `DPoP ${relay.accessToken}`,
                  dpop: proof,
                  accept: "application/json",
                }),
                HttpClientRequest.bodyJsonUnsafe({
                  clientProofKeyThumbprint: input.dpopKey.thumbprint,
                }),
              ),
            )
            .pipe(
              Effect.timeout(PEER_PROBE_TIMEOUT),
              Effect.mapError(() =>
                LinkedPeerSilent.at({
                  label: input.label,
                  ...(input.expectedEndpointBaseUrl === undefined
                    ? {}
                    : { urls: [input.expectedEndpointBaseUrl] }),
                }),
              ),
            );
        });

        let relay = yield* getRelayDpopToken(input.creds, input.dpopKey);
        let connectResponse = yield* executeConnect(relay);
        if (connectResponse.status === 401 || connectResponse.status === 403) {
          relay = yield* getRelayDpopToken(input.creds, input.dpopKey, { forceRefresh: true });
          connectResponse = yield* executeConnect(relay);
        }
        if (connectResponse.status === 401 || connectResponse.status === 403) {
          yield* clearRelayAuth;
          return yield* new PeerLinkError({
            reason: "unknown_link",
            message: "This machine's Dockyard 7 sign-in is no longer accepted. Sign in again.",
          });
        }
        if (connectResponse.status === 404) {
          yield* Ref.set(cachedPeers, null);
          return yield* new PeerLinkError({
            reason: "unknown_link",
            message: `${input.label} is not signed into your Dockyard 7 account. Sign both machines into the same Dockyard 7 account.`,
          });
        }
        if (
          connectResponse.status === 502 ||
          connectResponse.status === 503 ||
          connectResponse.status === 504
        ) {
          return yield* LinkedPeerSilent.at({
            label: input.label,
            ...(input.expectedEndpointBaseUrl === undefined
              ? {}
              : { urls: [input.expectedEndpointBaseUrl] }),
          });
        }
        if (connectResponse.status !== 200) {
          return yield* new PeerLinkError({
            reason: "unreachable",
            message: `Dockyard 7 could not connect to ${input.label} (HTTP ${connectResponse.status}).`,
          });
        }
        const connectText = yield* connectResponse.text.pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unreachable",
                message: `Could not read the Dockyard 7 connect response for ${input.label}.`,
                cause,
              }),
          ),
        );
        const connected = yield* decodeRelayConnect(connectText).pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "incompatible",
                message: "Dockyard 7 returned an unexpected connect response format.",
                cause,
              }),
          ),
        );
        const endpointBaseUrl = stripTrailingSlash(connected.endpoint.httpBaseUrl);
        const oauthTokenUrl = `${endpointBaseUrl}/oauth/token`;
        const tokenProof = yield* signDpopProof({
          key: input.dpopKey,
          method: "POST",
          url: oauthTokenUrl,
        });
        const tokenResponse = yield* httpClient
          .execute(
            HttpClientRequest.post(oauthTokenUrl).pipe(
              HttpClientRequest.setHeaders({
                dpop: tokenProof,
                accept: "application/json",
              }),
              HttpClientRequest.setBody(
                HttpBody.urlParams({
                  grant_type: AuthTokenExchangeGrantType,
                  subject_token: connected.credential,
                  subject_token_type: AuthEnvironmentBootstrapTokenType,
                  requested_token_type: AuthAccessTokenType,
                  client_label: `${LINK_CLIENT_NAME_PREFIX}${input.selfLabel}`.slice(0, 100),
                  client_device_type: "bot",
                }),
              ),
            ),
          )
          .pipe(
            Effect.timeout(PEER_PROBE_TIMEOUT),
            Effect.mapError(() =>
              LinkedPeerSilent.at({ label: input.label, urls: [endpointBaseUrl] }),
            ),
          );
        if (
          tokenResponse.status === 502 ||
          tokenResponse.status === 503 ||
          tokenResponse.status === 504
        ) {
          return yield* LinkedPeerSilent.at({ label: input.label, urls: [endpointBaseUrl] });
        }
        if (tokenResponse.status !== 200) {
          return yield* new PeerLinkError({
            reason: "unreachable",
            message: `${input.label} did not accept the Dockyard 7 connect credential (HTTP ${tokenResponse.status}).`,
          });
        }
        const tokenText = yield* tokenResponse.text.pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unreachable",
                message: `Could not read the access token response from ${input.label}.`,
                cause,
              }),
          ),
        );
        const issued = yield* decodeTargetAccessToken(tokenText).pipe(
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "not_a_t3_environment",
                message: `${input.label} answered in a shape this version does not understand. Update both environments.`,
                cause,
              }),
          ),
        );
        const afterNowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const session: CachedTargetSession = {
          endpointBaseUrl,
          accessToken: issued.access_token,
          expiresAtMs: afterNowMs + issued.expires_in * 1_000,
        };
        yield* Ref.update(cachedTargetSessions, (current) =>
          new Map(current).set(input.environmentId, session),
        );
        return session;
      }),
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
      let usedCache = true;
      let peersResult: ReadonlyArray<DiscoveredPeer> | null = yield* readPeers({
        allowCache: true,
      }).pipe(Effect.orElseSucceed(() => null));
      let listed = peersResult?.find((peer) => peer.environmentId === environmentId);
      if (listed === undefined) {
        usedCache = false;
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
        return yield* LinkedPeerSilent.at({ label, urls: [listed.endpointBaseUrl] });
      }
      const dpopKey = yield* getDpopKey;
      let endpointBaseUrl: string;
      let targetSession: CachedTargetSession;
      if (listed !== undefined) {
        endpointBaseUrl = listed.endpointBaseUrl;
        const descriptor = yield* probeDescriptor(endpointBaseUrl, label).pipe(
          Effect.catchIf(isLinkedPeerSilent, (silent) =>
            Effect.gen(function* () {
              if (!usedCache) return yield* silent;
              const fresh = yield* readPeers({ allowCache: false }).pipe(
                Effect.orElseSucceed(() => null),
              );
              const updated = fresh?.find((peer) => peer.environmentId === environmentId);
              if (updated === undefined && fresh !== null) {
                return yield* new PeerLinkError({
                  reason: "unknown_link",
                  message: `No environment "${environmentId}" is signed into your Dockyard 7 account. Sign it into the same Dockyard 7 account and try again.`,
                });
              }
              if (updated?.access === "off") {
                return yield* new PeerLinkError({
                  reason: "disabled",
                  message: peerDisabledMessage(updated.label),
                });
              }
              return yield* silent;
            }),
          ),
        );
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
        targetSession = yield* ensureTargetSession({
          creds,
          dpopKey,
          environmentId,
          label: descriptor.label,
          expectedEndpointBaseUrl: endpointBaseUrl,
          selfLabel: self.label,
        });
        const now = yield* DateTime.now;
        const link: PeerLink = {
          ...toLink(listed, errors),
          label: descriptor.label,
          lastReachedAt: now,
        };
        const { accessToken } = targetSession;
        return {
          link,
          url: targetSession.endpointBaseUrl,
          authorize: (method, url) =>
            signDpopProof({ key: dpopKey, method, url, accessToken }).pipe(
              Effect.map((dpop) => ({
                authorization: `DPoP ${accessToken}`,
                dpop,
              })),
            ),
          invalidateAuth: () => dropTargetSession(environmentId),
          capabilities: descriptor.capabilities,
        };
      }

      // Fallback when environment listing transiently failed: connect directly via T3 Connect relay.
      targetSession = yield* ensureTargetSession({
        creds,
        dpopKey,
        environmentId,
        label,
        selfLabel: self.label,
      });
      endpointBaseUrl = targetSession.endpointBaseUrl;
      const descriptor = yield* probeDescriptor(endpointBaseUrl, label);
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
      const { accessToken } = targetSession;
      return {
        link: {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          urls: [],
          access: "full-access",
          linkedAt: now,
          expiresAt: CLOUD_LINK_EXPIRES_AT,
          lastReachedAt: now,
          lastError: null,
        },
        url: endpointBaseUrl,
        authorize: (method, url) =>
          signDpopProof({ key: dpopKey, method, url, accessToken }).pipe(
            Effect.map((dpop) => ({
              authorization: `DPoP ${accessToken}`,
              dpop,
            })),
          ),
        invalidateAuth: () => dropTargetSession(environmentId),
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
