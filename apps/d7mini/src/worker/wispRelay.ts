/** Server side of the Wisp v1 protocol: TCP streams multiplexed over one WebSocket. */
import { isAllowedTarget } from "./access.ts";

const PACKET = { connect: 0x01, data: 0x02, continue: 0x03, close: 0x04 } as const;
const STREAM_TYPE_TCP = 0x01;
const CLOSE_REASON = {
  finished: 0x02,
  networkError: 0x03,
  invalid: 0x41,
  unreachable: 0x42,
  connectionLost: 0x44,
  blocked: 0x48,
} as const;

const HEADER_BYTES = 5;
/** Packets a stream may send before it waits for the next CONTINUE. */
const STREAM_CREDIT = 128;
const CREDIT_REPLENISH_EVERY = 32;
const MAX_DATA_BYTES = 64 * 1024;

export interface TcpSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

interface RelayStream {
  readonly socket: TcpSocket;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  writesSinceCredit: number;
}

function packet(type: number, streamId: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + payload.byteLength);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, streamId, true);
  out.set(payload, HEADER_BYTES);
  return out;
}

export class WispRelay {
  readonly #streams = new Map<number, RelayStream>();
  readonly #send: (packet: Uint8Array) => void;
  readonly #connect: (address: { hostname: string; port: number }) => TcpSocket;

  constructor(options: {
    readonly send: (packet: Uint8Array) => void;
    readonly connect: (address: { hostname: string; port: number }) => TcpSocket;
  }) {
    this.#send = options.send;
    this.#connect = options.connect;
  }

  /** The handshake: credit on stream 0 tells the client how much each new stream may send. */
  start(): void {
    this.#sendCredit(0);
  }

  receive(data: Uint8Array): void {
    if (data.byteLength < HEADER_BYTES) return;
    const streamId = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
    const payload = data.subarray(HEADER_BYTES);
    if (data[0] === PACKET.connect) this.#open(streamId, payload);
    else if (data[0] === PACKET.data) this.#write(streamId, payload);
    else if (data[0] === PACKET.close) this.#drop(streamId);
  }

  closeAll(): void {
    for (const streamId of this.#streams.keys()) this.#drop(streamId);
  }

  #open(streamId: number, payload: Uint8Array): void {
    if (
      payload.byteLength < 4 ||
      payload[0] !== STREAM_TYPE_TCP ||
      streamId === 0 ||
      this.#streams.has(streamId)
    ) {
      this.#sendClose(streamId, CLOSE_REASON.invalid);
      return;
    }
    const port = new DataView(payload.buffer, payload.byteOffset).getUint16(1, true);
    const hostname = new TextDecoder().decode(payload.subarray(3));
    if (!isAllowedTarget(hostname, port)) {
      this.#sendClose(streamId, CLOSE_REASON.blocked);
      return;
    }
    let socket: TcpSocket;
    try {
      socket = this.#connect({ hostname, port });
    } catch {
      this.#sendClose(streamId, CLOSE_REASON.unreachable);
      return;
    }
    const stream: RelayStream = {
      socket,
      writer: socket.writable.getWriter(),
      writesSinceCredit: 0,
    };
    this.#streams.set(streamId, stream);
    void this.#pump(streamId, stream);
  }

  async #pump(streamId: number, stream: RelayStream): Promise<void> {
    try {
      for await (const chunk of stream.socket.readable) {
        if (this.#streams.get(streamId) !== stream) return;
        for (let offset = 0; offset < chunk.byteLength; offset += MAX_DATA_BYTES) {
          this.#send(
            packet(PACKET.data, streamId, chunk.subarray(offset, offset + MAX_DATA_BYTES)),
          );
        }
      }
      this.#end(streamId, stream, CLOSE_REASON.finished);
    } catch {
      this.#end(streamId, stream, CLOSE_REASON.connectionLost);
    }
  }

  #write(streamId: number, payload: Uint8Array): void {
    const stream = this.#streams.get(streamId);
    if (!stream) return;
    stream.writer
      .write(payload)
      .then(() => {
        stream.writesSinceCredit += 1;
        if (stream.writesSinceCredit < CREDIT_REPLENISH_EVERY) return;
        stream.writesSinceCredit = 0;
        if (this.#streams.get(streamId) === stream) this.#sendCredit(streamId);
      })
      .catch(() => this.#end(streamId, stream, CLOSE_REASON.networkError));
  }

  #end(streamId: number, stream: RelayStream, reason: number): void {
    if (this.#streams.get(streamId) !== stream) return;
    this.#drop(streamId);
    this.#sendClose(streamId, reason);
  }

  #drop(streamId: number): void {
    const stream = this.#streams.get(streamId);
    if (!stream) return;
    this.#streams.delete(streamId);
    // What the client sent before closing still goes out.
    void stream.writer
      .close()
      .finally(() => stream.socket.close())
      .catch(() => {});
  }

  #sendCredit(streamId: number): void {
    const credit = new Uint8Array(4);
    new DataView(credit.buffer).setUint32(0, STREAM_CREDIT, true);
    this.#send(packet(PACKET.continue, streamId, credit));
  }

  #sendClose(streamId: number, reason: number): void {
    this.#send(packet(PACKET.close, streamId, Uint8Array.of(reason)));
  }
}
