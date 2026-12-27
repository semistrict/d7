import { DurableObject } from "cloudflare:workers";
import type { DeliveryOutcome } from "@t3tools/contracts/dockyardProtocol";
import { runSqlMigrations } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { sha256Hex } from "../lib/crypto.ts";
import {
  permits,
  resolveTarget,
  type Address,
  type Destination,
} from "../threads/IntegrationTarget.ts";

type Grant = {
  id: string;
  source: string;
  expires: number;
  proof: string | null;
  org: string | null;
  owner: string | null;
  revoked: number;
};
type Row = {
  id: string;
  digest: string;
  thread: string;
  machine: string;
  environment: string;
  status: "queued" | "accepted" | "cancelled" | "failed";
  dispatched: number;
  reason: string | null;
  body: string | null;
  attempts: number;
};
function receipt(row: Row) {
  return { id: row.id, status: row.status, ...(row.reason ? { reason: row.reason } : {}) };
}
function destination(grant: Grant): Destination | null {
  return grant.org && grant.owner && !grant.revoked
    ? { orgId: grant.org, owner: grant.owner }
    : null;
}

// One object per consent. The idempotency namespace survives both machine changes and ACKs.
export class IntegrationDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    runSqlMigrations(ctx.storage.sql, [
      {
        id: "001_integration",
        statements: [
          "CREATE TABLE IF NOT EXISTS grant_record (id TEXT PRIMARY KEY,source TEXT NOT NULL,expires INTEGER NOT NULL,proof TEXT,org TEXT,owner TEXT,revoked INTEGER NOT NULL DEFAULT 0)",
          `CREATE TABLE IF NOT EXISTS receipts (
       position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, request_key TEXT UNIQUE NOT NULL,
       digest TEXT NOT NULL, thread TEXT NOT NULL, machine TEXT NOT NULL, environment TEXT NOT NULL,
       body TEXT, status TEXT NOT NULL DEFAULT 'queued', reason TEXT, dispatched INTEGER NOT NULL DEFAULT 0,
       attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER)`,
          "CREATE INDEX IF NOT EXISTS due ON receipts(retry_at) WHERE retry_at IS NOT NULL",
          "CREATE INDEX IF NOT EXISTS waiting ON receipts(thread,position) WHERE status='queued'",
        ],
      },
    ]);
  }
  private get sql() {
    return this.ctx.storage.sql;
  }
  private get grant() {
    return this.sql.exec<Grant>("SELECT * FROM grant_record").toArray()[0];
  }
  private row(id: string) {
    return this.sql.exec<Row>("SELECT * FROM receipts WHERE id=?", id).toArray()[0];
  }

  propose(id: string, source: string, proof: string) {
    if (this.grant) return false;
    this.sql.exec(
      "INSERT INTO grant_record(id,source,expires,proof) VALUES(?,?,?,?)",
      id,
      source,
      Date.now() + 600_000,
      proof,
    );
    return true;
  }
  info(proof?: string) {
    const g = this.grant;
    if (!g || (proof !== undefined && !g.org && proof !== g.proof)) return null;
    const status = g.revoked
      ? "revoked"
      : g.org
        ? "active"
        : g.expires <= Date.now()
          ? "expired"
          : "pending";
    return { id: g.id, source: g.source, status, organizationId: g.org, owner: g.owner };
  }
  approve(proof: string, dest: Destination) {
    return (
      this.sql
        .exec(
          "UPDATE grant_record SET org=?,owner=?,proof=NULL WHERE proof=? AND org IS NULL AND revoked=0 AND expires>? RETURNING id",
          dest.orgId,
          dest.owner,
          proof,
          Date.now(),
        )
        .toArray().length === 1
    );
  }
  revoke() {
    this.sql.exec("UPDATE grant_record SET revoked=1,proof=NULL");
    this.sql.exec(
      "UPDATE receipts SET status='cancelled',body=NULL,retry_at=NULL WHERE status='queued'",
    );
    void this.ctx.storage.deleteAlarm();
  }

  async submit(key: string, address: Address, text: string) {
    const grant = this.grant;
    const dest = grant && destination(grant);
    if (!dest) return 403;
    const digest = await sha256Hex(
      JSON.stringify([address.threadId, address.environmentId ?? null, text]),
    );
    const previous = () =>
      this.sql.exec<Row>("SELECT * FROM receipts WHERE request_key=?", key).toArray()[0];
    if (this.grant?.revoked) return 403;
    const prior = previous();
    if (prior) return prior.digest === digest ? receipt(prior) : 409;
    const resolved = await resolveTarget(this.env, dest, address);
    if (this.grant?.revoked) return 403;
    const existing = previous();
    if (existing) return existing.digest === digest ? receipt(existing) : 409;
    if (typeof resolved === "number") return resolved;
    const target = resolved.target;
    const id = "del_" + crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO receipts(id,request_key,digest,thread,machine,environment,body,retry_at) VALUES(?,?,?,?,?,?,?,?)",
      id,
      key,
      digest,
      target.threadId,
      target.machineId,
      target.environmentId,
      text,
      Date.now(),
    );
    this.schedule();
    return receipt(this.row(id)!);
  }

  delivery(id: string, cancel: boolean) {
    const row = this.row(id);
    if (!row) return 404;
    if (!cancel || row.status === "cancelled") return receipt(row);
    // Once the machine may have received the frame a lost ACK is indistinguishable from a lost send.
    if (row.dispatched || row.status !== "queued") return 409;
    this.finish(id, "cancelled");
    return receipt(this.row(id)!);
  }

  private finish(id: string, status: Exclude<Row["status"], "queued">, reason?: string) {
    this.sql.exec(
      "UPDATE receipts SET status=?,reason=?,body=NULL,retry_at=NULL WHERE id=? AND status='queued'",
      status,
      reason ?? null,
      id,
    );
    this.schedule();
  }

  // A frame can wait behind another delivery or a sleeping desktop for days.
  async claim(id: string, owner: string, environment: string, thread: string) {
    const g = this.grant;
    const dest = g && destination(g);
    if (!dest || dest.owner !== owner) return false;
    const allowed = await permits(this.env, dest, thread, environment);
    const r = this.row(id);
    if (!r || r.status !== "queued" || r.environment !== environment || r.thread !== thread)
      return false;
    if (!allowed) {
      this.finish(id, "failed", "Access withdrawn");
      return false;
    }
    this.sql.exec("UPDATE receipts SET dispatched=1 WHERE id=?", id);
    return true;
  }

  async confirm(id: string, environment: string, outcome: DeliveryOutcome) {
    const row = this.row(id);
    const g = this.grant;
    const dest = g && destination(g);
    if (
      !dest ||
      !row ||
      row.status !== "queued" ||
      !row.dispatched ||
      row.environment !== environment
    )
      return;
    if (outcome.type === "accepted") this.finish(id, "accepted");
    else if (outcome.type === "refused") this.finish(id, "failed", outcome.reason);
    else {
      const resolved = await resolveTarget(this.env, dest, outcome.to);
      if (typeof resolved === "number") {
        this.finish(id, "failed", "Moved outside the linked workspace");
        return;
      }
      const { machineId, threadId, environmentId } = resolved.target;
      this.sql.exec(
        "UPDATE receipts SET machine=?,thread=?,environment=?,dispatched=0,retry_at=? WHERE id=? AND environment=? AND status='queued'",
        machineId,
        threadId,
        environmentId,
        Date.now(),
        id,
        environment,
      );
      this.schedule();
    }
  }

  private next() {
    return this.sql
      .exec<
        Row & { retry_at: number }
      >(`SELECT * FROM receipts r WHERE retry_at IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM receipts p WHERE p.thread=r.thread AND p.status='queued' AND p.position<r.position)
    ORDER BY retry_at LIMIT 1`)
      .toArray()[0];
  }
  private schedule() {
    const next = this.next();
    if (next) void this.ctx.storage.setAlarm(next.retry_at);
    else void this.ctx.storage.deleteAlarm();
  }
  override async alarm() {
    const grant = this.grant;
    const row = this.next();
    if (!grant?.owner || grant.revoked || !row) return;
    if (row.retry_at > Date.now()) {
      this.schedule();
      return;
    }
    this.sql.exec(
      "UPDATE receipts SET attempts=attempts+1,retry_at=? WHERE id=?",
      Date.now() + Math.min(60_000, 1000 * 2 ** row.attempts),
      row.id,
    );
    this.schedule();
    const queued = await this.env.MACHINE_DO.getByName(row.machine).queueIntegration(
      grant.owner,
      grant.id,
      row.id,
      row.environment,
      row.thread,
      row.body!,
    );
    if (!queued) this.finish(row.id, "failed", "Machine disconnected from account");
    else
      // An unlink clears the machine outbox. Reconcile sleeping queues to unblock later reviews.
      this.sql.exec(
        "UPDATE receipts SET retry_at=? WHERE id=? AND environment=? AND status='queued'",
        Date.now() + 6 * 60 * 60_000,
        row.id,
        row.environment,
      );
    this.schedule();
  }
}
