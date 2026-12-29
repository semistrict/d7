// CladeFS Crockford lowercase base32 encoding matching `crates/base32_id/src/lib.rs`.
const CROCKFORD_DIGITS = "0123456789abcdefghjkmnpqrstvwxyz";
const BASE32_WIDTH = 13;
const D7_CLOUD_TENANT_ID = 1n;
const CELL_ID_RE = /^([0-9a-hjkmnp-tv-z]{1,13})\/([0-9a-hjkmnp-tv-z]{1,13})$/;

export function encodeCrockfordBase32Padded(value: bigint): string {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`CladeFS u64 out of range: ${value.toString()}`);
  }
  const chars = new Array<string>(BASE32_WIDTH);
  let remaining = value;
  for (let i = BASE32_WIDTH - 1; i >= 0; i -= 1) {
    chars[i] = CROCKFORD_DIGITS[Number(remaining & 31n)]!;
    remaining >>= 5n;
  }
  return chars.join("");
}

function readBigUint64BE(bytes: Uint8Array, offset: number): bigint {
  let result = 0n;
  for (let i = 0; i < 8; i += 1) {
    result = (result << 8n) | BigInt(bytes[offset + i]!);
  }
  return result;
}

/**
 * Generates a fresh random CladeFS cell ID (`<tenant>/<cell>` in 13-char Crockford base32)
 * so every new machine enrollment or post-revoke re-enrollment gets a clean isolated cell.
 */
export function generateRandomCladefsCellId(): string {
  const randomBytes = new Uint8Array(8);
  crypto.getRandomValues(randomBytes);
  const rawCell = readBigUint64BE(randomBytes, 0);
  const cell = rawCell === 0n ? 1n : rawCell;
  return `${encodeCrockfordBase32Padded(D7_CLOUD_TENANT_ID)}/${encodeCrockfordBase32Padded(cell)}`;
}

/**
 * Returns the R2 object prefix for a CladeFS cell (`tenants/<padded>/cells/<padded>/`),
 * matching `CellId::prefix` in `crates/extent_frame/src/segment.rs`.
 */
export function cladefsCellPrefix(cellId: string): string {
  const match = CELL_ID_RE.exec(cellId.trim());
  if (!match?.[1] || !match[2]) {
    throw new Error(`Invalid CladeFS cell ID: ${cellId}`);
  }
  const tenant = match[1].padStart(BASE32_WIDTH, "0");
  const cell = match[2].padStart(BASE32_WIDTH, "0");
  return `tenants/${tenant}/cells/${cell}/`;
}

/**
 * Derives a deterministic decimal u64 CladeFS fencing holder ID from a Durable Object ID string.
 */
export async function deriveCladefsHolderId(doId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`d7-cloud-vm-holder:${doId}`)),
  );
  const rawHolder = readBigUint64BE(digest, 8);
  const holder = rawHolder === 0n ? 1n : rawHolder;
  return holder.toString(10);
}

/**
 * Encodes a Git branch/tag/commit ref for GitHub's `/tarball/{ref}` path without collapsing
 * hierarchical branch slashes (`release/1.2` stays `release/1.2`).
 */
export function encodeGitHubRefPath(ref: string): string {
  const trimmed = ref.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`Invalid Git ref: ${ref}`);
    }
  }
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}
