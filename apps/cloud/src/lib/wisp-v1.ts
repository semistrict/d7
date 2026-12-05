export const WISP_CONNECT = 0x01;
export const WISP_DATA = 0x02;
export const WISP_CONTINUE = 0x03;
export const WISP_CLOSE = 0x04;

export const WISP_SOCK_TCP = 0x01;
export const WISP_SOCK_UDP = 0x02;

export const WISP_CLOSE_NORMAL = 0x02;
export const WISP_CLOSE_NETWORK = 0x03;
export const WISP_CLOSE_INVALID = 0x41;
export const WISP_CLOSE_UNREACHABLE = 0x42;
export const WISP_CLOSE_TIMEOUT = 0x43;
export const WISP_CLOSE_REFUSED = 0x44;
export const WISP_CLOSE_TRANSFER_TIMEOUT = 0x47;
export const WISP_CLOSE_BLOCKED = 0x48;

export type WispPacket =
  | {
      readonly type: typeof WISP_CONNECT;
      readonly streamId: number;
      readonly sockType: number;
      readonly port: number;
      readonly hostname: string;
    }
  | {
      readonly type: typeof WISP_DATA;
      readonly streamId: number;
      readonly data: Uint8Array;
    }
  | {
      readonly type: typeof WISP_CONTINUE;
      readonly streamId: number;
      readonly bufferRemaining: number;
    }
  | {
      readonly type: typeof WISP_CLOSE;
      readonly streamId: number;
      readonly reason: number;
    };

export function decodeWispPacket(raw: Uint8Array): WispPacket | null {
  if (raw.byteLength < 5) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const type = view.getUint8(0);
  const streamId = view.getUint32(1, true);
  const payload = raw.subarray(5);

  if (type === WISP_CONNECT) {
    if (payload.byteLength < 4) return null;
    const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const sockType = pv.getUint8(0);
    const port = pv.getUint16(1, true);
    const hostname = new TextDecoder().decode(payload.subarray(3)).trim();
    return { type: WISP_CONNECT, streamId, sockType, port, hostname };
  }
  if (type === WISP_DATA) {
    return { type: WISP_DATA, streamId, data: payload };
  }
  if (type === WISP_CONTINUE) {
    if (payload.byteLength < 4) return null;
    const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return { type: WISP_CONTINUE, streamId, bufferRemaining: pv.getUint32(0, true) };
  }
  if (type === WISP_CLOSE) {
    const reason = payload.byteLength >= 1 ? payload[0]! : WISP_CLOSE_NORMAL;
    return { type: WISP_CLOSE, streamId, reason };
  }
  return null;
}

export function encodeWispContinue(streamId: number, bufferRemaining: number): Uint8Array {
  const out = new Uint8Array(9);
  const view = new DataView(out.buffer);
  view.setUint8(0, WISP_CONTINUE);
  view.setUint32(1, streamId, true);
  view.setUint32(5, bufferRemaining, true);
  return out;
}

export function encodeWispData(streamId: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, WISP_DATA);
  view.setUint32(1, streamId, true);
  out.set(data, 5);
  return out;
}

export function encodeWispClose(streamId: number, reason: number): Uint8Array {
  const out = new Uint8Array(6);
  const view = new DataView(out.buffer);
  view.setUint8(0, WISP_CLOSE);
  view.setUint32(1, streamId, true);
  view.setUint8(5, reason & 0xff);
  return out;
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Blocks loopback, private RFC1918/CGNAT, link-local/metadata, and internal hostnames
 * so an authenticated Wisp proxy cannot be used for SSRF into internal networks.
 */
export function isBlockedWispTarget(hostname: string, port: number): string | null {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return "invalid-port";
  }
  const clean = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!clean || clean.length > 255 || /\s/.test(clean)) {
    return "invalid-hostname";
  }
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean === "metadata.google.internal"
  ) {
    return "blocked-internal-host";
  }

  const ipv4 = parseIpv4(clean);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 0 || a === 10 || a === 127) return "blocked-private-ipv4";
    if (a === 100 && b >= 64 && b <= 127) return "blocked-cgnat-ipv4";
    if (a === 169 && b === 254) return "blocked-link-local-ipv4";
    if (a === 172 && b >= 16 && b <= 31) return "blocked-private-ipv4";
    if (a === 192 && b === 168) return "blocked-private-ipv4";
    if (a >= 224) return "blocked-multicast-ipv4";
    return null;
  }

  if (clean.includes(":")) {
    if (
      clean === "::" ||
      clean === "::1" ||
      clean.startsWith("fe80:") ||
      clean.startsWith("fc") ||
      clean.startsWith("fd") ||
      clean.startsWith("::ffff:")
    ) {
      return "blocked-private-ipv6";
    }
  }

  return null;
}
