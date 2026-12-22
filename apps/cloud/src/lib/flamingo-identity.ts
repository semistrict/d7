import { sha256Hex, toBase64Url } from "./crypto.ts";

/**
 * Dockyard 7 vouches for its users to Flamingo, so that a page beside a thread never asks them to
 * sign in. Flamingo trusts this issuer's keys and derives every user and organization id from the
 * issuer's address, so an assertion reaches only what Dockyard 7 users made there.
 */

export const FLAMINGO_JWKS_PATH = "/.well-known/jwks.json";
const ASSERTION_TTL_SECONDS = 5 * 60;
const KEY_PURPOSE = "dockyard7-flamingo-identity";
/** DER around a raw Ed25519 seed (RFC 8410): WebCrypto imports private keys only as PKCS #8. */
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/** What an assertion is for. Flamingo refuses one made for the other. */
export type FlamingoUse = "panel" | "agent";

const AUDIENCE_PATH: Record<FlamingoUse, string> = {
  panel: "/v1/embed",
  agent: "/oauth/token",
};

interface FlamingoPerson {
  readonly userId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
}

export interface FlamingoWorkspace {
  readonly orgId: string;
  readonly name: string;
  readonly role: "admin" | "member";
}

interface SigningKey {
  readonly privateKey: CryptoKey;
  readonly kid: string;
  readonly publicJwk: { readonly kty: string; readonly crv: string; readonly x: string };
}

const encoder = new TextEncoder();
const signingKeys = new Map<string, Promise<SigningKey>>();

/** Derived from the session secret, so there is no second secret to provision or rotate. */
async function deriveSigningKey(secret: string): Promise<SigningKey> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
    "deriveBits",
  ]);
  const seed = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: encoder.encode(KEY_PURPOSE),
    },
    material,
    256,
  );
  const pkcs8 = new Uint8Array([...ED25519_PKCS8_PREFIX, ...new Uint8Array(seed)]);
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", true, ["sign"]);
  const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
  const publicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x! };
  // RFC 7638: the required members in lexicographic order.
  const thumbprint = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x: publicJwk.x })),
  );
  return { privateKey, kid: toBase64Url(new Uint8Array(thumbprint)), publicJwk };
}

function signingKey(secret: string): Promise<SigningKey> {
  let key = signingKeys.get(secret);
  if (!key) {
    key = deriveSigningKey(secret);
    signingKeys.set(secret, key);
  }
  return key;
}

export async function flamingoJwks(secret: string) {
  const { kid, publicJwk } = await signingKey(secret);
  return { keys: [{ ...publicJwk, kid, alg: "EdDSA", use: "sig" }] };
}

/** The id Flamingo gives a workspace's organization. Flamingo computes it the same way. */
export async function flamingoOrganizationId(issuer: string, orgId: string): Promise<string> {
  return `tnt_${(await sha256Hex(`${issuer}|org|${orgId}`)).slice(0, 20)}`;
}

export async function signFlamingoAssertion(input: {
  readonly secret: string;
  readonly issuer: string;
  readonly flamingoOrigin: string;
  readonly use: FlamingoUse;
  readonly person: FlamingoPerson;
  readonly workspace: FlamingoWorkspace;
  readonly nowMs: number;
}): Promise<{ readonly assertion: string; readonly expiresAt: number }> {
  const { privateKey, kid } = await signingKey(input.secret);
  const issuedAt = Math.floor(input.nowMs / 1000);
  const expiresAt = issuedAt + ASSERTION_TTL_SECONDS;
  const encode = (value: unknown) => toBase64Url(encoder.encode(JSON.stringify(value)));
  const signed = `${encode({ alg: "EdDSA", kid, typ: "JWT" })}.${encode({
    iss: input.issuer,
    aud: `${input.flamingoOrigin}${AUDIENCE_PATH[input.use]}`,
    sub: input.person.userId,
    name: input.person.name,
    ...(input.person.avatarUrl ? { picture: input.person.avatarUrl } : {}),
    org: {
      id: input.workspace.orgId,
      name: input.workspace.name,
      role: input.workspace.role,
    },
    iat: issuedAt,
    nbf: issuedAt,
    exp: expiresAt,
    jti: crypto.randomUUID(),
  })}`;
  const signature = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(signed));
  return {
    assertion: `${signed}.${toBase64Url(new Uint8Array(signature))}`,
    expiresAt: expiresAt * 1000,
  };
}
