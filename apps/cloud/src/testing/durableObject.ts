import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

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
export function createDurableObjectState(
  db = new NodeSqlite.DatabaseSync(":memory:"),
): DurableObjectState & {
  readonly alarmAt: () => number | null;
  /** Ends when all work passed to `waitUntil` has, with the work that it passed on. */
  readonly background: () => Promise<unknown>;
  /** Ends when what the constructor blocks on has. */
  readonly ready: () => Promise<void>;
  readonly addSocket: (socket: FakeSocket, tags: ReadonlyArray<string>) => void;
  readonly removeSocket: (socket: FakeSocket) => void;
} {
  let depth = 0;
  /** As in workerd, a transaction inside another is a savepoint, and covers the alarm. */
  const begin = () => {
    const savepoint = `nested_${depth}`;
    const alarmBefore = alarmAt;
    db.exec(depth === 0 ? "BEGIN" : `SAVEPOINT ${savepoint}`);
    depth += 1;
    return (outcome: "COMMIT" | "ROLLBACK") => {
      depth -= 1;
      if (outcome === "ROLLBACK") alarmAt = alarmBefore;
      if (depth === 0) db.exec(outcome);
      else {
        if (outcome === "ROLLBACK") db.exec(`ROLLBACK TO ${savepoint}`);
        db.exec(`RELEASE ${savepoint}`);
      }
    };
  };
  let alarmAt: number | null = null;
  const sockets = new Map<FakeSocket, ReadonlyArray<string>>();
  const background: Array<Promise<unknown>> = [];
  let ready: Promise<void> = Promise.resolve();
  const state = {
    alarmAt: () => alarmAt,
    background: async () => {
      for (let awaited = 0; awaited < background.length;) {
        awaited = background.length;
        await Promise.all(background);
      }
    },
    ready: () => ready,
    blockConcurrencyWhile(run: () => Promise<void> | void) {
      ready = Promise.resolve(run());
      return ready;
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
        const end = begin();
        try {
          const result = await run();
          end("COMMIT");
          return result;
        } catch (error) {
          end("ROLLBACK");
          throw error;
        }
      },
      transactionSync<A>(run: () => A): A {
        const end = begin();
        try {
          const result = run();
          end("COMMIT");
          return result;
        } catch (error) {
          end("ROLLBACK");
          throw error;
        }
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number | Date) => {
        alarmAt = Number(at);
      },
      deleteAlarm: async () => {
        alarmAt = null;
      },
    },
  };
  return state as unknown as ReturnType<typeof createDurableObjectState>;
}

const moduleUrl = (source: string, name: string) =>
  `data:text/javascript,${encodeURIComponent(`${source}\n//# sourceURL=${name}`)}`;

/**
 * Makes one call of a dynamic worker's entrypoint, where "callback" stands for the function among
 * the arguments. Node reports rejections on `process`, Workers as events.
 */
const WORKER_THREAD = `
const { parentPort, workerData } = require("node:worker_threads");
const events = new EventTarget();
globalThis.addEventListener = events.addEventListener.bind(events);
const report = (type, promise, reason) =>
  events.dispatchEvent(Object.assign(new Event(type), { promise, reason }));
process.on("unhandledRejection", (reason, promise) => report("unhandledrejection", promise, reason));
process.on("rejectionHandled", (promise) => report("rejectionhandled", promise));
const calls = [];
const callback = (...args) => new Promise((resolve, reject) => {
  parentPort.postMessage({ call: calls.push({ resolve, reject }) - 1, args });
});
parentPort.on("message", ({ call, value, error }) => {
  if (error) calls[call].reject(error);
  else calls[call].resolve(value);
});
const args = workerData.args.map((arg) => arg === "callback" ? callback : arg);
import(workerData.module)
  .then(({ default: Entrypoint }) => new Entrypoint()[workerData.method](...args))
  .then((value) => parentPort.postMessage({ value }))
  .catch((error) => parentPort.postMessage({ error }));`;

type WorkerMessage =
  | { readonly call: number; readonly args: ReadonlyArray<unknown> }
  | { readonly call?: undefined; readonly value?: unknown; readonly error?: Error };

/** Runs each call of a dynamic worker in a thread, so without the limits of a real one. */
export function createWorkerLoader(): WorkerLoader {
  const run = async (
    getCode: () => WorkerLoaderWorkerCode | Promise<WorkerLoaderWorkerCode>,
    method: string,
    args: ReadonlyArray<unknown>,
  ) => {
    const { mainModule, modules } = await getCode();
    let main = modules[mainModule] as string;
    for (const [name, source] of Object.entries(modules)) {
      main = main.replace(`"./${name}"`, () => JSON.stringify(moduleUrl(source as string, name)));
    }
    main = main.replace(
      '"cloudflare:workers"',
      JSON.stringify(moduleUrl("export class WorkerEntrypoint {}", "workers.js")),
    );
    const isCallback = (arg: unknown) => typeof arg === "function";
    const callback = args.find(isCallback) as (...args: ReadonlyArray<unknown>) => Promise<unknown>;
    const thread = new NodeWorkerThreads.Worker(WORKER_THREAD, {
      eval: true,
      workerData: {
        module: moduleUrl(main, mainModule),
        method,
        args: args.map((arg) => (isCallback(arg) ? "callback" : arg)),
      },
    });
    try {
      return await new Promise((resolve, reject) => {
        thread.once("error", reject);
        thread.on("message", async (message: WorkerMessage) => {
          if (message.call === undefined) {
            if (message.error) reject(message.error);
            else resolve(message.value);
            return;
          }
          const reply = await callback(...message.args).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          thread.postMessage({ call: message.call, ...reply });
        });
      });
    } finally {
      await thread.terminate();
    }
  };
  const get = (_name: string | null, getCode: Parameters<WorkerLoader["get"]>[1]) => ({
    getEntrypoint: () =>
      new Proxy(
        {},
        {
          get:
            (_, method: string) =>
            (...args: ReadonlyArray<unknown>) =>
              run(getCode, method, args),
        },
      ),
  });
  return {
    get,
    load: (code: WorkerLoaderWorkerCode) => get(null, () => code),
  } as unknown as WorkerLoader;
}

// Without the test runner's `expect`, so evals can use this file too.
function upgraded({ status }: { readonly status: number }) {
  if (status !== 101) throw new Error(`Expected a socket upgrade, got ${status}.`);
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
    upgraded(await run());
  } finally {
    Object.assign(globals, before);
  }
  return server;
}

/** Opens a person's live connection to the organization and returns what the server sends on it. */
export async function openOrgLiveSocket(
  org: { readonly fetch: (request: Request) => Promise<Response> },
  user: { readonly userId: string; readonly login: string; readonly displayName: string },
) {
  const server = Object.assign(createFakeSocket(), {
    accept() {},
    addEventListener() {},
  });
  const globals = globalThis as Record<string, unknown>;
  const before = {
    WebSocketPair: globals.WebSocketPair,
    Response: globals.Response,
  };
  globals.WebSocketPair = class {
    0 = createFakeSocket();
    1 = server;
  };
  globals.Response = class {
    readonly status: number;
    constructor(_body: unknown, init?: { status?: number }) {
      this.status = init?.status ?? 200;
    }
  };
  try {
    const res = await org.fetch(
      new Request("https://org.internal/live/ws", {
        headers: {
          Upgrade: "websocket",
          "X-D7-User-Id": user.userId,
          "X-D7-Session-Id": `sess_${user.userId}`,
          "X-D7-Display-Name": user.displayName,
          "X-D7-Can-Write": "1",
          "X-D7-User-Login": user.login,
        },
      }),
    );
    upgraded(res);
  } finally {
    Object.assign(globals, before);
  }
  return server;
}
