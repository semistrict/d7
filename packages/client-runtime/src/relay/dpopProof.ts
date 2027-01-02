// RFC 9449 DPoP proofs for relay requests. Platforms supply the key: web keeps a
// non-extractable WebCrypto key, mobile signs with the platform's P-256 through a native module.
import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import {
  createDpopProof,
  dpopJwkThumbprint,
  type DpopProofKey as SharedDpopProofKey,
} from "@t3tools/shared/dpopCommon";
import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import {
  ManagedRelayDpopKeyLoadError,
  ManagedRelayDpopProofCreationError,
  ManagedRelayDpopSigner,
} from "./managedRelay.ts";

export class DpopProofError extends Schema.TaggedError<DpopProofError>()("DpopProofError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A P-256 proof key. `sign` returns the raw `r‖s` ES256 signature over the JWS signing input. */
export type DpopProofKey = SharedDpopProofKey<DpopProofError>;

/** RFC 7638 thumbprint: SHA-256 over the required members in lexicographic order. */
export const thumbprint = dpopJwkThumbprint;

export const createProof = Effect.fn("DpopProof.createProof")(function* (input: {
  readonly method: string;
  readonly url: string;
  readonly accessToken?: string | undefined;
  readonly key: DpopProofKey;
}) {
  return yield* createDpopProof(input).pipe(
    Effect.catchTags({
      DpopInvalidUrlError: () =>
        Effect.fail(new DpopProofError(translatableMessage(msg("DPoP URL is invalid.")))),
    }),
  );
});

/** A relay DPoP signer that loads its key once and keeps it; a failed load is retried. */
export const layerSigner = <E, R>(options: {
  readonly keyStore: ManagedRelayDpopKeyLoadError["keyStore"];
  readonly loadOrCreateKey: Effect.Effect<DpopProofKey, E, R>;
}) =>
  Layer.effect(
    ManagedRelayDpopSigner,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const digest = yield* Digest.Digest;
      const context = yield* Effect.context<R>();
      const keyCache = yield* Cache.makeWith(
        () =>
          options.loadOrCreateKey.pipe(
            Effect.flatMap((key) =>
              thumbprint(key.publicJwk).pipe(Effect.map((value) => ({ key, thumbprint: value }))),
            ),
            Effect.provideService(Digest.Digest, digest),
            Effect.provideContext(context),
          ),
        {
          capacity: 1,
          timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
        },
      );
      const loadKey = Cache.get(keyCache, undefined);
      return ManagedRelayDpopSigner.of({
        thumbprint: loadKey.pipe(
          Effect.map((loaded) => loaded.thumbprint),
          Effect.mapError(
            (cause) => new ManagedRelayDpopKeyLoadError({ keyStore: options.keyStore, cause }),
          ),
          Effect.withSpan("managedRelayDpopSigner.loadThumbprint"),
        ),
        createProof: Effect.fn("managedRelayDpopSigner.createProof")(function* (input) {
          const creationError = (cause: unknown) =>
            new ManagedRelayDpopProofCreationError({ method: input.method, url: input.url, cause });
          const loaded = yield* loadKey.pipe(Effect.mapError(creationError));
          return yield* createProof({ ...input, key: loaded.key }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.provideService(Digest.Digest, digest),
            Effect.mapError(creationError),
          );
        }),
      });
    }),
  );
