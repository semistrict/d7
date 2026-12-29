// CladeFS Crockford lowercase base32 encoding matching `crates/base32_id/src/lib.rs`.
const CROCKFORD_DIGITS = "0123456789abcdefghjkmnpqrstvwxyz";
const BASE32_WIDTH = 13;
const D7_CLOUD_TENANT_ID = 1n;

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
 * Derives a deterministic, unique CladeFS cell ID (`<tenant>/<cell>` in 13-char Crockford base32)
 * from a Durable Object ID string so each cloud machine has an isolated encrypted cell in R2.
 */
export async function deriveCladefsCellId(doId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`d7-cloud-vm-cell:${doId}`)),
  );
  const rawCell = readBigUint64BE(digest, 0);
  const cell = rawCell === 0n ? 1n : rawCell;
  return `${encodeCrockfordBase32Padded(D7_CLOUD_TENANT_ID)}/${encodeCrockfordBase32Padded(cell)}`;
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
