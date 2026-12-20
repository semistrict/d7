import { randomToken } from "../lib/crypto.ts";
import { DurableObject } from "cloudflare:workers";
import { userProfileStub, type AppEnv } from "../env.ts";
import { runSqlMigrations } from "../db/migrate.ts";

type Reply = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
  credential?: string;
  expiresAt?: string;
};
type Machine = { owner: string; environmentId: string | null; label: string | null };

export class MachineDO extends DurableObject<AppEnv> {
  private readonly pending = new Map<string, (reply: Reply) => void>();
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    runSqlMigrations(ctx.storage.sql, [
      {
        id: "003_sign_in",
        statements: [
          "CREATE TABLE IF NOT EXISTS sign_in (id INTEGER PRIMARY KEY, challenge TEXT NOT NULL)",
        ],
      },
      {
        id: "002_pairing",
        statements: ["CREATE TABLE IF NOT EXISTS claimed (id INTEGER PRIMARY KEY)"],
      },
      {
        id: "001_machine",
        statements: [
          "CREATE TABLE IF NOT EXISTS machine (id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,environmentId TEXT,label TEXT)",
          "CREATE TABLE IF NOT EXISTS history (name TEXT, part INTEGER, content BLOB, PRIMARY KEY(name,part))",
          "CREATE TABLE IF NOT EXISTS revisions (name TEXT PRIMARY KEY, revision TEXT NOT NULL)",
        ],
      },
    ]);
  }
  private get machine() {
    return this.ctx.storage.sql
      .exec<Machine>("SELECT owner, environmentId,label FROM machine")
      .toArray()[0];
  }
  private get host() {
    return this.ctx.getWebSockets("host").find((s) => s.readyState === 1);
  }

  enroll(owner: string) {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      if (
        this.machine ||
        !sql.exec("INSERT OR IGNORE INTO claimed VALUES(1) RETURNING id").toArray().length
      )
        return false;
      sql.exec("INSERT INTO machine(id,owner) VALUES(1,?)", owner);
      return true;
    });
  }
  resume(owner: string, challenge: string) {
    if (this.machine?.owner !== owner) return false;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO sign_in VALUES(1, ?)", challenge);
    return true;
  }
  linkedOwner(environmentId: string, challenge?: string): string | null {
    if (
      challenge &&
      !this.ctx.storage.sql.exec("SELECT 1 FROM sign_in WHERE challenge=?", challenge).toArray()
        .length
    )
      return null;
    const current = this.machine;
    return current && (!current.environmentId || current.environmentId === environmentId)
      ? current.owner
      : null;
  }
  linked(environmentId: string, challenge?: string) {
    return Boolean(this.linkedOwner(environmentId, challenge));
  }
  async disconnect(id: string) {
    const current = this.machine;
    if (!current) return;
    await userProfileStub(this.env, current.owner).removeMachine(id);
    this.revoke(current.owner);
  }
  describe(owner: string) {
    const machine = this.machine;
    return machine?.owner === owner
      ? { environmentId: machine.environmentId, label: machine.label, online: Boolean(this.host) }
      : null;
  }
  revoke(owner: string) {
    if (this.machine?.owner !== owner) return;
    for (const ws of this.ctx.getWebSockets()) ws.close(4003, "Unlinked");
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM sign_in");
      this.ctx.storage.sql.exec("DELETE FROM machine");
      this.ctx.storage.sql.exec("DELETE FROM history");
      this.ctx.storage.sql.exec("DELETE FROM revisions");
    });
  }

  save(environmentId: string, name: string, revision: string, body: ArrayBuffer, keep?: string[]) {
    if (this.machine?.environmentId !== environmentId) return false;
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM history WHERE name=?", name);
      for (let start = 0; start < body.byteLength; start += 512 * 1024) {
        sql.exec(
          "INSERT INTO history VALUES(?,?,?)",
          name,
          start,
          body.slice(start, start + 512 * 1024),
        );
      }
      sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
      if (keep && name === "shell") {
        const keys = new Set(keep);
        for (const row of sql
          .exec<{ name: string }>("SELECT name FROM revisions WHERE name <> 'shell'")
          .toArray()) {
          if (keys.has(row.name)) continue;
          sql.exec("DELETE FROM history WHERE name=?", row.name);
          sql.exec("DELETE FROM revisions WHERE name=?", row.name);
        }
      }
    });
    return true;
  }
  revisions(environmentId: string) {
    if (this.machine?.environmentId !== environmentId) return null;
    return Object.fromEntries(
      this.ctx.storage.sql
        .exec<{ name: string; revision: string }>("SELECT * FROM revisions")
        .toArray()
        .map((r) => [r.name, r.revision]),
    );
  }
  history(owner: string, name: string) {
    if (this.machine?.owner !== owner) return null;
    const rows = this.ctx.storage.sql
      .exec<{ content: ArrayBuffer }>(
        "SELECT content FROM history WHERE name=? ORDER BY part",
        name,
      )
      .toArray();
    return rows.length ? new Blob(rows.map((row) => row.content)).arrayBuffer() : null;
  }
  private call(op: string, payload: unknown): Promise<Reply> {
    const ws = this.host;
    if (!ws || this.pending.size >= 128) return Promise.resolve({ status: 503 });
    const id = randomToken();
    return new Promise((resolve) => {
      const finish = (value: Reply) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ status: 504 }), 30000);
      this.pending.set(id, finish);
      try {
        ws.send(JSON.stringify([op, id, payload]));
      } catch {
        finish({ status: 503 });
      }
    });
  }
  async issueCredential(owner: string, thumbprint: string) {
    if (this.machine?.owner !== owner) return null;
    return this.call("connect", thumbprint);
  }
  override async fetch(request: Request) {
    const url = new URL(request.url);
    const machine = this.machine;
    if (!machine) return new Response(null, { status: 404 });
    if (url.hostname === "host.internal") {
      const id = url.searchParams.get("id");
      if (!id || (machine.environmentId && machine.environmentId !== id))
        return new Response(null, { status: 409 });
      this.ctx.storage.sql.exec(
        "UPDATE machine SET environmentId=?, label=?",
        id,
        url.searchParams.get("label") || id,
      );
      for (const ws of this.ctx.getWebSockets()) ws.close(4001, "Host reconnecting");
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ["host"]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const host = this.host;
    if (!host) return new Response(null, { status: 503 });
    const path = url.pathname + url.search;
    if (url.pathname === "/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const id = randomToken();
      this.ctx.acceptWebSocket(pair[1], [id]);
      pair[1].serializeAttachment(id);
      host.send(JSON.stringify(["open", id, path]));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of request.headers) {
      if (
        [
          "authorization",
          "content-type",
          "content-encoding",
          "dpop",
          "if-none-match",
          "if-modified-since",
          "accept",
          "x-t3-orchestration-protocol",
        ].includes(k)
      )
        headers[k] = v;
    }
    const body = request.body ? await request.arrayBuffer() : null;
    if (body && body.byteLength > 16 * 1024 * 1024) return new Response(null, { status: 413 });
    const reply = await this.call("http", {
      method: request.method,
      path,
      headers,
      body: body ? encode(body) : null,
    });
    return new Response(
      reply.body ? Uint8Array.from(atob(reply.body), (c) => c.charCodeAt(0)) : null,
      { status: reply.status, headers: reply.headers ?? {} },
    );
  }
  override webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const clientId: unknown = ws.deserializeAttachment();
    if (typeof clientId === "string") {
      this.host?.send(
        JSON.stringify([
          typeof raw === "string" ? "text" : "bytes",
          clientId,
          typeof raw === "string" ? raw : encode(raw),
        ]),
      );
      return;
    }
    if (ws !== this.host || typeof raw !== "string") return;
    const [op, id, value] = JSON.parse(raw) as [string, string, string];
    if (op === "reply") {
      this.pending.get(id)?.(JSON.parse(value) as Reply);
      return;
    }
    if (op === "ping") {
      ws.send('["pong"]');
      return;
    }
    const client = this.ctx.getWebSockets(id)[0];
    if (!client || client === ws) return;
    if (op === "close") client.close(1000);
    else if (op === "text") client.send(value);
    else if (op === "bytes") client.send(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
  }
  override webSocketClose(ws: WebSocket) {
    const id: unknown = ws.deserializeAttachment();
    if (typeof id === "string") this.host?.send(JSON.stringify(["close", id]));
    else if (!this.host) {
      for (const client of this.ctx.getWebSockets()) client.close(4001, "Machine offline");
      for (const finish of this.pending.values()) finish({ status: 503 });
    }
  }
}
function encode(body: ArrayBuffer) {
  const bytes = new Uint8Array(body);
  let raw = "";
  for (let i = 0; i < bytes.length; i += 32768)
    raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(raw);
}
