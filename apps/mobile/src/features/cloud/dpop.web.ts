import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { DpopPublicJwk } from "@t3tools/shared/dpopCommon";

export class CloudDpopError extends Schema.TaggedError<CloudDpopError>()("CloudDpopError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const DPOP_STORAGE_KEY = "t3mobile:dpop-jwk";

const digest = (algorithm: Digest.Algorithm, data: Uint8Array) =>
  Effect.promise(async () => {
    const input = new Uint8Array(data.length);
    input.set(data);
    const algo = algorithm.name === "MD5" ? "SHA-256" : algorithm.name;
    return new Uint8Array(await globalThis.crypto.subtle.digest(algo, input));
  });

export const layer = Layer.mergeAll(
  Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((byteCount) => {
      const bytes = new Uint8Array(byteCount);
      globalThis.crypto.getRandomValues(bytes);
      return bytes;
    }),
  ),
  Layer.succeed(
    Digest.Digest,
    Digest.Digest.of({
      digest,
      digestHex: Effect.fn("Digest.Digest.digestHex")((algorithm, data) =>
        Effect.map(digest(algorithm, data), Hex.encode),
      ),
    }),
  ),
);

export interface DpopProofKeyPair {
  readonly privateJwk: DpopPublicJwk & { readonly d: string };
  readonly publicJwk: DpopPublicJwk;
}

interface WebCryptoDpopKey {
  readonly privateKey: CryptoKey;
  readonly publicJwk: DpopPublicJwk;
}

let cachedCryptoKey: WebCryptoDpopKey | null = null;

async function ensureWebDpopKey(): Promise<WebCryptoDpopKey> {
  if (cachedCryptoKey) return cachedCryptoKey;

  try {
    const stored = globalThis.localStorage?.getItem(DPOP_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as JsonWebKey;
      if (parsed.kty === "EC" && parsed.crv === "P-256" && parsed.x && parsed.y && parsed.d) {
        const privateKey = await globalThis.crypto.subtle.importKey(
          "jwk",
          parsed,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"],
        );
        const publicJwk: DpopPublicJwk = {
          kty: "EC",
          crv: "P-256",
          x: parsed.x,
          y: parsed.y,
        };
        const loaded: WebCryptoDpopKey = { privateKey, publicJwk };
        cachedCryptoKey = loaded;
        return loaded;
      }
    }
  } catch {
    // Regenerate below
  }

  const pair = await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const exported = await globalThis.crypto.subtle.exportKey("jwk", pair.privateKey);
  try {
    globalThis.localStorage?.setItem(DPOP_STORAGE_KEY, JSON.stringify(exported));
  } catch {
    // Ignore storage errors
  }
  const publicJwk: DpopPublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: exported.x!,
    y: exported.y!,
  };
  const created: WebCryptoDpopKey = { privateKey: pair.privateKey, publicJwk };
  cachedCryptoKey = created;
  return created;
}

export function prewarmDpopProofKeyPair(): void {
  if (typeof globalThis.crypto?.subtle !== "undefined") {
    void ensureWebDpopKey().catch(() => undefined);
  }
}

export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  const { privateKey, publicJwk } = yield* Effect.tryPromise({
    try: ensureWebDpopKey,
    catch: (cause) =>
      new CloudDpopError({
        message: "Could not load or create the web DPoP proof key.",
        cause,
      }),
  });
  return {
    publicJwk,
    sign: (signingInput) =>
      Effect.tryPromise({
        try: async () => {
          const input = new Uint8Array(signingInput.length);
          input.set(signingInput);
          const sig = await globalThis.crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            privateKey,
            input,
          );
          return new Uint8Array(sig);
        },
        catch: (cause) =>
          new DpopProof.DpopProofError({
            message: "Could not sign DPoP proof.",
            cause,
          }),
      }),
  } satisfies DpopProof.DpopProofKey;
});
