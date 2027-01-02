// oxlint-disable effecttsgo/node-builtin-import -- Host Runner exposes a local loopback HTTP MCP bridge for spawned harnesses.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HarnessId } from "@t3tools/contracts/hostRunner";

export interface RegisteredMcpHarness {
  readonly harnessId: HarnessId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly token: string;
}

export interface TunneledMcpCall {
  readonly callId: string;
  readonly harnessId: HarnessId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly method: string;
  readonly params: unknown;
}

type ForwardMcpCall = (call: TunneledMcpCall) => Promise<unknown>;

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function readRequestBody(req: NodeHttp.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("MCP request body exceeded limit"));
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
 * Dumb localhost HTTP MCP bridge (`127.0.0.1:0`) for local harnesses.
 *
 * Local harnesses invoke Cloud MCP tools against this loopback endpoint with a per-harness bearer
 * token; this proxy validates the token and forwards the JSON-RPC call over the Host Runner tunnel
 * straight to `ThreadDO`. Zero tool definitions or orchestration state live on the local machine.
 */
export class LocalMcpProxy {
  readonly #harnesses = new Map<string, RegisteredMcpHarness>();
  readonly #forward: ForwardMcpCall;
  #server: NodeHttp.Server | null = null;
  #baseUrl: string | null = null;

  constructor(forward: ForwardMcpCall) {
    this.#forward = forward;
  }

  async start(): Promise<string> {
    if (this.#baseUrl) return this.#baseUrl;
    const server = NodeHttp.createServer((req, res) => {
      void this.#handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("LocalMcpProxy failed to bind an ephemeral loopback port");
    }
    this.#server = server;
    this.#baseUrl = `http://127.0.0.1:${address.port}`;
    return this.#baseUrl;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#baseUrl = null;
    this.#harnesses.clear();
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  registerHarness(input: {
    readonly harnessId: HarnessId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }): { readonly mcpUrl: string; readonly token: string } {
    if (!this.#baseUrl) {
      throw new Error("LocalMcpProxy must be started before registering harnesses");
    }
    const token = NodeCrypto.randomBytes(24).toString("base64url");
    this.#harnesses.set(input.harnessId, {
      ...input,
      token,
    });
    return {
      mcpUrl: `${this.#baseUrl}/mcp/${encodeURIComponent(input.harnessId)}`,
      token,
    };
  }

  unregisterHarness(harnessId: string): void {
    this.#harnesses.delete(harnessId);
  }

  async #handleRequest(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse): Promise<void> {
    const sendJson = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
    };

    try {
      const url = new URL(req.url ?? "/", this.#baseUrl ?? "http://127.0.0.1");
      const match = /^\/mcp\/([^/]+)$/.exec(url.pathname);
      if (req.method !== "POST" || !match) {
        sendJson(404, { error: "Not Found" });
        return;
      }

      const harnessId = decodeURIComponent(match[1]!);
      const registered = this.#harnesses.get(harnessId);
      if (!registered) {
        sendJson(404, { error: "Unknown harness" });
        return;
      }

      const authHeader = req.headers.authorization ?? "";
      if (
        !authHeader.startsWith("Bearer ") ||
        !timingSafeEqual(authHeader.slice("Bearer ".length).trim(), registered.token)
      ) {
        sendJson(401, { error: "Unauthorized" });
        return;
      }

      const raw = await readRequestBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        sendJson(400, { error: "Invalid JSON" });
        return;
      }
      if (typeof parsed !== "object" || parsed === null) {
        sendJson(400, { error: "Expected JSON object" });
        return;
      }

      const obj = parsed as {
        readonly jsonrpc?: unknown;
        readonly id?: unknown;
        readonly method?: unknown;
        readonly params?: unknown;
      };
      if (typeof obj.method !== "string" || obj.method.trim().length === 0) {
        sendJson(400, { error: "Missing method" });
        return;
      }

      const callId = `mcp_${NodeCrypto.randomBytes(12).toString("base64url")}`;
      try {
        const result = await this.#forward({
          callId,
          harnessId: registered.harnessId,
          threadId: registered.threadId,
          runId: registered.runId,
          method: obj.method.trim(),
          params: obj.params ?? {},
        });
        if (obj.jsonrpc === "2.0") {
          sendJson(200, { jsonrpc: "2.0", id: obj.id ?? null, result });
        } else {
          sendJson(200, { ok: true, result });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (obj.jsonrpc === "2.0") {
          sendJson(200, {
            jsonrpc: "2.0",
            id: obj.id ?? null,
            error: { code: -32000, message },
          });
        } else {
          sendJson(502, { ok: false, error: message });
        }
      }
    } catch (error) {
      sendJson(500, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
