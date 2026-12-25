import type { GuestConnect, GuestWebSocket as GuestConnection } from "unkernel/websocket";
import { websocketOver } from "unkernel/websocket";

type Payload = string | ArrayBufferLike | Blob | ArrayBufferView<ArrayBufferLike>;

/** Copies now, as the browser's own does: the caller may reuse its buffer right after `send`. */
function snapshot(data: Payload): string | Uint8Array | Promise<Uint8Array> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) return data.bytes();
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
    : new Uint8Array(data).slice();
}

/** The browser's WebSocket interface over a connection to a server inside Linux. */
export class GuestWebSocket extends EventTarget implements WebSocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly extensions = "";
  protocol = "";
  readyState: WebSocket["readyState"] = this.CONNECTING;
  /** Not tracked: nothing in the web client paces itself by it. */
  readonly bufferedAmount = 0;
  binaryType: BinaryType = "blob";
  onopen: WebSocket["onopen"] = null;
  onmessage: WebSocket["onmessage"] = null;
  onerror: WebSocket["onerror"] = null;
  onclose: WebSocket["onclose"] = null;

  readonly #handshake = new AbortController();
  #connection: GuestConnection | null = null;
  #sends: Promise<void> = Promise.resolve();

  constructor(options: {
    /** What the page asked for, for `url`. */
    readonly url: string;
    /** The same address as the server inside Linux knows it. */
    readonly guestUrl: URL;
    readonly protocols: string | string[] | undefined;
    readonly headers: HeadersInit;
    readonly connect: GuestConnect;
  }) {
    super();
    this.url = options.url;
    this.addEventListener("open", (event) => this.onopen?.(event));
    this.addEventListener("message", (event) => this.onmessage?.(event as MessageEvent));
    this.addEventListener("error", (event) => this.onerror?.(event));
    this.addEventListener("close", (event) => this.onclose?.(event as CloseEvent));
    void this.#run(options);
  }

  send(data: Payload): void {
    if (this.readyState === this.CONNECTING) {
      throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
    }
    const connection = this.#connection;
    if (this.readyState !== this.OPEN || connection === null) return;
    const payload = snapshot(data);
    this.#sends = this.#sends.then(async () => connection.send(await payload)).catch(() => {});
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
      throw new DOMException(
        `The close code must be 1000 or between 3000 and 4999, not ${code}.`,
        "InvalidAccessError",
      );
    }
    if (this.readyState >= this.CLOSING) return;
    this.readyState = this.CLOSING;
    const connection = this.#connection;
    if (connection === null) this.#handshake.abort();
    else void this.#sends.then(() => connection.close(code, reason));
  }

  async #run(options: ConstructorParameters<typeof GuestWebSocket>[0]): Promise<void> {
    let connection: GuestConnection;
    try {
      connection = await websocketOver(options.connect, options.guestUrl, {
        ...(options.protocols === undefined ? {} : { protocols: options.protocols }),
        headers: options.headers,
        signal: this.#handshake.signal,
      });
    } catch {
      this.readyState = this.CLOSED;
      this.dispatchEvent(new Event("error"));
      this.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "", wasClean: false }));
      return;
    }
    this.#connection = connection;
    this.protocol = connection.protocol;
    this.readyState = this.OPEN;
    this.dispatchEvent(new Event("open"));
    for await (const message of connection.messages) {
      this.dispatchEvent(new MessageEvent("message", { data: this.#received(message) }));
    }
    const closed = await connection.closed;
    this.readyState = this.CLOSED;
    if (!closed.wasClean) this.dispatchEvent(new Event("error"));
    this.dispatchEvent(new CloseEvent("close", closed));
  }

  #received(message: string | Uint8Array): string | ArrayBuffer | Blob {
    if (typeof message === "string") return message;
    const bytes = new Uint8Array(message);
    return this.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]);
  }
}
