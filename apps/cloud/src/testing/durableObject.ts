import * as NodeSqlite from "node:sqlite";
import { expect } from "vite-plus/test";

/** The server's end of a hibernatable socket: what it sent, and how it was closed. */
export interface FakeSocket {
  readyState: number;
  readonly sent: Array<string>;
  closed: { readonly code: number; readonly reason: string } | null;
  attachment: unknown;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export function createFakeSocket(): FakeSocket {
  const socket: FakeSocket = {
    readyState: 1,
    sent: [],
    closed: null,
    attachment: null,
    send(data) {
      socket.sent.push(typeof data === "string" ? data : new TextDecoder().decode(data));
    },
    close(code = 1000, reason = "") {
      socket.closed = { code, reason };
      socket.readyState = 3;
    },
    serializeAttachment(value) {
      socket.attachment = value;
    },
    deserializeAttachment() {
      return socket.attachment;
    },
  };
  return socket;
}

/** Durable Object storage on real SQLite. The alarm only fires when a test runs it. */
export function createDurableObjectState(): DurableObjectState & {
  readonly alarmAt: () => number | null;
  /** Ends when all work passed to `waitUntil` has, with the work that it passed on. */
  readonly background: () => Promise<unknown>;
  readonly addSocket: (socket: FakeSocket, tags: ReadonlyArray<string>) => void;
  readonly removeSocket: (socket: FakeSocket) => void;
} {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  let inTransaction = false;
  let alarmAt: number | null = null;
  const sockets = new Map<FakeSocket, ReadonlyArray<string>>();
  const background: Array<Promise<unknown>> = [];
  const state = {
    alarmAt: () => alarmAt,
    background: async () => {
      for (let awaited = 0; awaited < background.length;) {
        awaited = background.length;
        await Promise.all(background);
      }
    },
    addSocket: (socket: FakeSocket, tags: ReadonlyArray<string>) => sockets.set(socket, tags),
    removeSocket: (socket: FakeSocket) => sockets.delete(socket),
    acceptWebSocket(socket: FakeSocket, tags: ReadonlyArray<string> = []) {
      sockets.set(socket, tags);
    },
    getWebSockets: (tag?: string) =>
      [...sockets].filter(([, tags]) => !tag || tags.includes(tag)).map(([socket]) => socket),
    getTags: (socket: FakeSocket) => sockets.get(socket) ?? [],
    setWebSocketAutoResponse() {},
    waitUntil(promise: Promise<unknown>) {
      background.push(promise);
    },
    storage: {
      sql: {
        exec(query: string, ...bindings: Array<string | number | null>) {
          const statement = db.prepare(query);
          const rows = statement.columns().length > 0 ? statement.all(...bindings) : [];
          if (statement.columns().length === 0) statement.run(...bindings);
          return {
            toArray: () => rows,
            one: () => rows[0],
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          };
        },
      },
      async transaction<A>(run: () => Promise<A>): Promise<A> {
        db.exec("BEGIN");
        try {
          const result = await run();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      transactionSync<A>(run: () => A): A {
        if (inTransaction) return run();
        inTransaction = true;
        db.exec("BEGIN");
        try {
          const result = run();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        } finally {
          inTransaction = false;
        }
      },
      setAlarm: async (at: number) => {
        alarmAt = at;
      },
      deleteAlarm: async () => {
        alarmAt = null;
      },
    },
  };
  return state as unknown as ReturnType<typeof createDurableObjectState>;
}

/** Runs a socket upgrade, which Node's own `Response` cannot express, and returns its server end. */
export async function upgradeSocket(run: () => Promise<Response>): Promise<FakeSocket> {
  const server = createFakeSocket();
  const globals = globalThis as Record<string, unknown>;
  const before = {
    WebSocketPair: globals.WebSocketPair,
    WebSocketRequestResponsePair: globals.WebSocketRequestResponsePair,
    Response: globals.Response,
  };
  globals.WebSocketPair = class {
    0 = createFakeSocket();
    1 = server;
  };
  globals.WebSocketRequestResponsePair = Object;
  globals.Response = class {
    readonly status: number;
    constructor(_body: unknown, init?: { status?: number }) {
      this.status = init?.status ?? 200;
    }
  };
  try {
    expect((await run()).status).toBe(101);
  } finally {
    Object.assign(globals, before);
  }
  return server;
}
