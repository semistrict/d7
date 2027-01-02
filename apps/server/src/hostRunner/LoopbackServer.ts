// oxlint-disable effecttsgo/node-builtin-import -- Host Runner exposes a local loopback HTTP RPC server for same-machine Electron shell calls.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { HostRpcMethod } from "@t3tools/contracts/hostRunner";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeRpcMethod = Schema.decodeUnknownOption(HostRpcMethod);

const MAX_BODY_BYTES = 16 * 1024 * 1024;

export type LoopbackRpcDispatcher = (method: HostRpcMethod, params: unknown) => Promise<unknown>;

function isLoopbackMethodAllowed(method: HostRpcMethod): boolean {
  return (
    method.startsWith("fs.") ||
    method.startsWith("git.") ||
    method.startsWith("pty.") ||
    method === "host.discoverProviders"
  );
}

function readRequestBody(req: NodeHttp.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Loopback RPC request body exceeded limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.byteLength !== bb.byteLength) return false;
  return NodeCrypto.timingSafeEqual(ba, bb);
}

/**
 * Direct `127.0.0.1:0` HTTP RPC server guarded by a random per-process bearer token.
 *
 * Allows a thin same-machine Electron shell to invoke low-latency `fs.*`, `git.*`, `pty.*`,
 * and `host.discoverProviders` RPCs without round-tripping through Cloudflare.
 */
export interface LoopbackServerOptions {
  readonly port?: number;
  readonly token?: string;
}

export class LoopbackServer {
  readonly #dispatch: LoopbackRpcDispatcher;
  readonly #port: number;
  readonly #token: string;
  #server: NodeHttp.Server | null = null;
  #url: string | null = null;

  constructor(dispatch: LoopbackRpcDispatcher, options?: LoopbackServerOptions) {
    this.#dispatch = dispatch;
    this.#port = options?.port ?? 0;
    this.#token = options?.token?.trim() || NodeCrypto.randomBytes(32).toString("base64url");
  }

  get url(): string | null {
    return this.#url;
  }

  credentials(): { readonly url: string; readonly token: string } | null {
    if (!this.#url) return null;
    return { url: this.#url, token: this.#token };
  }

  async start(): Promise<{ readonly url: string; readonly token: string }> {
    if (this.#url) {
      return { url: this.#url, token: this.#token };
    }
    const server = NodeHttp.createServer((req, res) => {
      void this.#handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#port, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("LoopbackServer failed to bind an ephemeral loopback port");
    }
    this.#server = server;
    this.#url = `http://127.0.0.1:${address.port}`;
    return { url: this.#url, token: this.#token };
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#url = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async #handleRequest(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse): Promise<void> {
    const sendJson = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
        "Cache-Control": "no-store",
      });
      res.end(payload);
    };

    try {
      const authHeader = req.headers.authorization ?? "";
      if (
        !authHeader.startsWith("Bearer ") ||
        !timingSafeEqual(authHeader.slice("Bearer ".length).trim(), this.#token)
      ) {
        sendJson(401, { ok: false, error: "Unauthorized" });
        return;
      }

      const url = new URL(req.url ?? "/", this.#url ?? "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(200, { ok: true });
        return;
      }
      if (req.method !== "POST" || url.pathname !== "/rpc") {
        sendJson(404, { ok: false, error: "Not Found" });
        return;
      }

      const raw = await readRequestBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        sendJson(400, { ok: false, error: "Invalid JSON body" });
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        sendJson(400, { ok: false, error: "Expected JSON object" });
        return;
      }

      const body = parsed as { readonly method?: unknown; readonly params?: unknown };
      const method = Option.getOrNull(decodeRpcMethod(body.method));
      if (!method) {
        sendJson(400, { ok: false, error: "Unsupported Host RPC method" });
        return;
      }
      if (!isLoopbackMethodAllowed(method)) {
        sendJson(403, {
          ok: false,
          error: `Method "${method}" is not permitted on the local loopback server`,
        });
        return;
      }

      try {
        const result = await this.#dispatch(method, body.params);
        sendJson(200, { ok: true, result });
      } catch (error) {
        sendJson(422, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } catch (error) {
      sendJson(500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
