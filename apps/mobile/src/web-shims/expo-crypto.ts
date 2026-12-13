export const CryptoDigestAlgorithm = {
  MD5: "MD5",
  SHA1: "SHA-1",
  SHA256: "SHA-256",
  SHA384: "SHA-384",
  SHA512: "SHA-512",
} as const;

export type CryptoDigestAlgorithm =
  (typeof CryptoDigestAlgorithm)[keyof typeof CryptoDigestAlgorithm];

export const CryptoEncoding = {
  HEX: "hex",
  BASE64: "base64",
} as const;

export function getRandomBytes(byteCount: number): Uint8Array {
  const bytes = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export async function getRandomBytesAsync(byteCount: number): Promise<Uint8Array> {
  return getRandomBytes(byteCount);
}

export function randomUUID(): string {
  const bytes = getRandomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function digest(
  algorithm: CryptoDigestAlgorithm,
  data: BufferSource,
): Promise<ArrayBuffer> {
  const algo = algorithm === "MD5" ? "SHA-256" : algorithm;
  return globalThis.crypto.subtle.digest(algo, data);
}

export async function digestStringAsync(
  algorithm: CryptoDigestAlgorithm,
  data: string,
  options?: { encoding?: string },
): Promise<string> {
  const encoded = new TextEncoder().encode(data);
  const hash = new Uint8Array(await digest(algorithm, encoded));
  if (options?.encoding === CryptoEncoding.BASE64) {
    let binary = "";
    for (const byte of hash) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}
