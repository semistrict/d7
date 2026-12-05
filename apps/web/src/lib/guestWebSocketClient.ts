export interface GuestSocketLike {
  readonly port: number;
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
  readonly closed: Promise<"closed" | "reset">;
}

export interface GuestWebSocketCallbacks {
  readonly onOpen?: () => void;
  readonly onMessage: (data: string | Uint8Array) => void;
  readonly onClose: (code: number, reason: string) => void;
  readonly onError?: (err: Error) => void;
}

export interface GuestWebSocketHandle {
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function randomWebSocketKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

/** Encodes a single RFC 6455 masked client-to-server WebSocket frame. */
function encodeMaskedClientFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const len = payload.byteLength;
  let headerLen = 2 + 4;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const out = new Uint8Array(headerLen + len);
  const view = new DataView(out.buffer);
  out[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    view.setUint16(2, len, false);
    offset = 4;
  } else {
    out[1] = 0x80 | 127;
    view.setBigUint64(2, BigInt(len), false);
    offset = 10;
  }

  const mask = new Uint8Array(4);
  crypto.getRandomValues(mask);
  out.set(mask, offset);
  offset += 4;

  for (let i = 0; i < len; i++) {
    out[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

function findHeaderEnd(buf: Uint8Array, len: number): number {
  for (let i = 0; i + 3 < len; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) {
      return i + 4;
    }
  }
  return -1;
}

function concatChunks(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Minimal RFC 6455 WebSocket client running over an `unkernel` loopback `GuestSocket`.
 * Used to tunnel `SandboxVmDO`'s `/ws` upstream straight to guest `127.0.0.1:3773/ws`.
 */
export function openGuestWebSocket(input: {
  readonly socket: GuestSocketLike;
  readonly host: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly callbacks: GuestWebSocketCallbacks;
}): GuestWebSocketHandle {
  const { socket, callbacks } = input;
  const writer = socket.writable.getWriter();
  let writeChain = Promise.resolve();
  let closed = false;
  let handshakeDone = false;
  let closeNotified = false;

  const notifyClose = (code: number, reason: string) => {
    if (closeNotified) return;
    closeNotified = true;
    closed = true;
    callbacks.onClose(code, reason);
  };

  const queueRawWrite = (bytes: Uint8Array) => {
    if (closed) return;
    writeChain = writeChain
      .then(() => writer.write(bytes))
      .catch((err) => {
        if (!closed) {
          callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
          notifyClose(1006, "Guest socket write failed");
        }
      });
  };

  // Send HTTP/1.1 WebSocket Upgrade handshake.
  const key = randomWebSocketKey();
  const reqPath = input.path.startsWith("/") ? input.path : `/${input.path}`;
  const headerLines: Array<string> = [
    `GET ${reqPath} HTTP/1.1`,
    `Host: ${input.host}`,
    `Upgrade: websocket`,
    `Connection: Upgrade`,
    `Sec-WebSocket-Key: ${key}`,
    `Sec-WebSocket-Version: 13`,
  ];
  const skip = new Set([
    "host",
    "upgrade",
    "connection",
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-extensions",
    "content-length",
  ]);
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (skip.has(k.toLowerCase())) continue;
    headerLines.push(`${k}: ${v}`);
  }
  headerLines.push("", "");
  queueRawWrite(textEncoder.encode(headerLines.join("\r\n")));

  // Background reader loop parsing HTTP 101 headers then RFC 6455 frames.
  void (async () => {
    const reader = socket.readable.getReader();
    let buf = new Uint8Array(16_384);
    let len = 0;
    let fragOpcode = 0;
    let fragChunks: Array<Uint8Array> = [];

    const append = (chunk: Uint8Array) => {
      if (len + chunk.byteLength > buf.byteLength) {
        const nextSize = Math.max(buf.byteLength * 2, len + chunk.byteLength);
        const grown = new Uint8Array(nextSize);
        grown.set(buf.subarray(0, len));
        buf = grown;
      }
      buf.set(chunk, len);
      len += chunk.byteLength;
    };

    const consume = (n: number) => {
      if (n >= len) {
        len = 0;
        return;
      }
      buf.copyWithin(0, n, len);
      len -= n;
    };

    try {
      for (;;) {
        if (closed) break;
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          append(value);
        }

        if (!handshakeDone) {
          const headerEnd = findHeaderEnd(buf, len);
          if (headerEnd < 0) {
            if (len > 32_768) {
              throw new Error("WebSocket handshake headers exceeded 32 KiB.");
            }
            continue;
          }
          const headerText = textDecoder.decode(buf.subarray(0, headerEnd));
          consume(headerEnd);
          const statusLine = headerText.split("\r\n", 1)[0] ?? "";
          if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
            throw new Error(`Guest WebSocket upgrade failed: ${statusLine || "empty response"}`);
          }
          handshakeDone = true;
          callbacks.onOpen?.();
        }

        for (;;) {
          if (!handshakeDone || len < 2) break;
          const b0 = buf[0]!;
          const b1 = buf[1]!;
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let hdrLen = 2;

          if (payloadLen === 126) {
            if (len < 4) break;
            payloadLen = (buf[2]! << 8) | buf[3]!;
            hdrLen = 4;
          } else if (payloadLen === 127) {
            if (len < 10) break;
            const view = new DataView(buf.buffer, buf.byteOffset, len);
            const bigLen = view.getBigUint64(2, false);
            if (bigLen > 64n * 1024n * 1024n) {
              throw new Error("Guest WebSocket frame exceeded 64 MiB limit.");
            }
            payloadLen = Number(bigLen);
            hdrLen = 10;
          }

          if (masked) hdrLen += 4;
          if (len < hdrLen + payloadLen) break;

          const payload = buf.slice(hdrLen, hdrLen + payloadLen);
          if (masked) {
            const maskStart = hdrLen - 4;
            for (let i = 0; i < payloadLen; i++) {
              payload[i] = payload[i]! ^ buf[maskStart + (i & 3)]!;
            }
          }
          consume(hdrLen + payloadLen);

          if (opcode === 0x8) {
            let code = 1000;
            let reason = "";
            if (payload.byteLength >= 2) {
              code = (payload[0]! << 8) | payload[1]!;
              reason = textDecoder.decode(payload.subarray(2));
            }
            queueRawWrite(encodeMaskedClientFrame(0x8, payload.subarray(0, 2)));
            notifyClose(code, reason);
            void socket.close().catch(() => {});
            return;
          }
          if (opcode === 0x9) {
            // Ping -> reply with Pong carrying identical payload.
            queueRawWrite(encodeMaskedClientFrame(0xa, payload));
            continue;
          }
          if (opcode === 0xa) {
            continue;
          }

          if (opcode === 0x1 || opcode === 0x2) {
            if (fin) {
              callbacks.onMessage(opcode === 0x1 ? textDecoder.decode(payload) : payload);
            } else {
              fragOpcode = opcode;
              fragChunks = [payload];
            }
          } else if (opcode === 0x0 && fragOpcode !== 0) {
            fragChunks.push(payload);
            if (fin) {
              const full = concatChunks(fragChunks);
              const kind = fragOpcode;
              fragOpcode = 0;
              fragChunks = [];
              callbacks.onMessage(kind === 0x1 ? textDecoder.decode(full) : full);
            }
          }
        }
      }
      notifyClose(1006, "Guest socket closed");
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      callbacks.onError?.(error);
      notifyClose(1006, error.message);
    } finally {
      reader.releaseLock();
      void socket.close().catch(() => {});
    }
  })();

  return {
    sendText(text: string) {
      if (closed) return;
      queueRawWrite(encodeMaskedClientFrame(0x1, textEncoder.encode(text)));
    },
    sendBinary(bytes: Uint8Array) {
      if (closed) return;
      queueRawWrite(encodeMaskedClientFrame(0x2, bytes));
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      const reasonBytes = textEncoder.encode(reason).subarray(0, 120);
      const payload = new Uint8Array(2 + reasonBytes.byteLength);
      payload[0] = (code >> 8) & 0xff;
      payload[1] = code & 0xff;
      payload.set(reasonBytes, 2);
      queueRawWrite(encodeMaskedClientFrame(0x8, payload));
      closed = true;
      void writeChain.finally(() => socket.close().catch(() => {}));
    },
  };
}
