import { connect } from "cloudflare:sockets";
import { emitLog } from "./observability.ts";
import {
  WISP_CLOSE,
  WISP_CLOSE_BLOCKED,
  WISP_CLOSE_INVALID,
  WISP_CLOSE_NETWORK,
  WISP_CLOSE_NORMAL,
  WISP_CLOSE_REFUSED,
  WISP_CONNECT,
  WISP_DATA,
  WISP_SOCK_TCP,
  decodeWispPacket,
  encodeWispClose,
  encodeWispContinue,
  encodeWispData,
  isBlockedWispTarget,
} from "./wisp-v1.ts";

const WISP_INITIAL_BUFFER = 128;
const WISP_MAX_STREAMS = 64;
const WISP_CHUNK_SIZE = 16_384;

interface WispStreamState {
  readonly streamId: number;
  readonly socket: Socket;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  closed: boolean;
  pendingCredit: number;
  writeChain: Promise<void>;
}

/**
 * Handles a Wisp v1 WebSocket-to-TCP tunnel inside a Durable Object using `cloudflare:sockets`.
 * Running inside a DO keeps the WebSocket and outbound TCP streams alive reliably across frames.
 */
export function handleWispWebSocketUpgrade(meta: {
  readonly orgId: string;
  readonly userId: string;
  readonly threadId?: string;
}): Response {
  const pair = new WebSocketPair();
  const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];
  serverSocket.accept();
  // Newer workerd compatibility dates follow the WHATWG default `binaryType = "blob"`.
  serverSocket.binaryType = "arraybuffer";

  const streams = new Map<number, WispStreamState>();

  const sendBinary = (payload: Uint8Array) => {
    try {
      serverSocket.send(payload);
    } catch {
      // socket closed
    }
  };

  const closeStream = (streamId: number, reason: number, notifyClient: boolean) => {
    const st = streams.get(streamId);
    if (st && !st.closed) {
      st.closed = true;
      streams.delete(streamId);
      void st.writer.close().catch(() => {});
      void st.socket.close().catch(() => {});
    }
    if (notifyClient) {
      sendBinary(encodeWispClose(streamId, reason));
    }
  };

  const closeAll = () => {
    for (const st of streams.values()) {
      closeStream(st.streamId, WISP_CLOSE_NORMAL, false);
    }
  };

  // Wisp v1 server greeting: stream 0 CONTINUE with initial per-stream packet buffer size.
  sendBinary(encodeWispContinue(0, WISP_INITIAL_BUFFER));

  const handlePacketBytes = (raw: Uint8Array) => {
    const pkt = decodeWispPacket(raw);
    if (!pkt) return;

    if (pkt.type === WISP_CONNECT) {
      if (pkt.streamId === 0 || streams.has(pkt.streamId)) {
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_INVALID));
        return;
      }
      if (streams.size >= WISP_MAX_STREAMS) {
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_REFUSED));
        return;
      }
      if (pkt.sockType !== WISP_SOCK_TCP) {
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_REFUSED));
        return;
      }
      const blockedReason = isBlockedWispTarget(pkt.hostname, pkt.port);
      if (blockedReason) {
        emitLog("warn", "dockyard.unkernel.wisp_blocked", {
          orgId: meta.orgId,
          userId: meta.userId,
          ...(meta.threadId ? { threadId: meta.threadId } : {}),
          hostname: pkt.hostname,
          port: pkt.port,
          reason: blockedReason,
        });
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_BLOCKED));
        return;
      }

      let socket: Socket;
      try {
        socket = connect({ hostname: pkt.hostname, port: pkt.port });
      } catch (err) {
        emitLog("warn", "dockyard.unkernel.wisp_connect_error", {
          orgId: meta.orgId,
          userId: meta.userId,
          hostname: pkt.hostname,
          port: pkt.port,
          error: err instanceof Error ? err.message : String(err),
        });
        sendBinary(encodeWispClose(pkt.streamId, WISP_CLOSE_NETWORK));
        return;
      }

      void socket.closed.catch(() => {});

      const writer = socket.writable.getWriter();
      const st: WispStreamState = {
        streamId: pkt.streamId,
        socket,
        writer,
        closed: false,
        pendingCredit: WISP_INITIAL_BUFFER,
        writeChain: Promise.resolve(),
      };
      streams.set(pkt.streamId, st);

      void (async () => {
        const reader = socket.readable.getReader();
        try {
          while (!st.closed) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            for (let off = 0; off < value.byteLength; off += WISP_CHUNK_SIZE) {
              if (st.closed) break;
              const slice = value.subarray(off, Math.min(value.byteLength, off + WISP_CHUNK_SIZE));
              sendBinary(encodeWispData(pkt.streamId, slice));
            }
          }
          if (!st.closed) {
            closeStream(pkt.streamId, WISP_CLOSE_NORMAL, true);
          }
        } catch (err) {
          emitLog("warn", "dockyard.unkernel.wisp_stream_error", {
            orgId: meta.orgId,
            userId: meta.userId,
            hostname: pkt.hostname,
            port: pkt.port,
            error: err instanceof Error ? err.message : String(err),
          });
          if (!st.closed) {
            closeStream(pkt.streamId, WISP_CLOSE_NETWORK, true);
          }
        } finally {
          reader.releaseLock();
        }
      })();
      return;
    }

    if (pkt.type === WISP_DATA) {
      const st = streams.get(pkt.streamId);
      if (!st || st.closed) return;
      const chunk = pkt.data.slice();
      st.pendingCredit = Math.max(0, st.pendingCredit - 1);
      st.writeChain = st.writeChain
        .then(async () => {
          if (st.closed) return;
          await st.writer.write(chunk);
          if (st.closed) return;
          st.pendingCredit = Math.min(WISP_INITIAL_BUFFER, st.pendingCredit + 1);
          if (
            st.pendingCredit <= WISP_INITIAL_BUFFER / 2 ||
            st.pendingCredit === WISP_INITIAL_BUFFER
          ) {
            sendBinary(encodeWispContinue(pkt.streamId, st.pendingCredit));
          }
        })
        .catch(() => {
          closeStream(pkt.streamId, WISP_CLOSE_NETWORK, true);
        });
      return;
    }

    if (pkt.type === WISP_CLOSE) {
      closeStream(pkt.streamId, pkt.reason, false);
    }
  };

  serverSocket.addEventListener("message", (evt) => {
    const data = evt.data;
    if (data instanceof ArrayBuffer) {
      handlePacketBytes(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      handlePacketBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    } else if (typeof Blob !== "undefined" && data instanceof Blob) {
      void data.arrayBuffer().then((buf) => handlePacketBytes(new Uint8Array(buf)));
    }
  });

  serverSocket.addEventListener("close", closeAll);
  serverSocket.addEventListener("error", closeAll);

  return new Response(null, { status: 101, webSocket: clientSocket });
}
