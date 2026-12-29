import { DurableObject } from "cloudflare:workers";
import {
  launchThreadId,
  type DeliveryPolicy,
  type DeliveryOutcome,
} from "@t3tools/contracts/dockyardProtocol";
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
  source_name: string | null;
  requested_by: string | null;
  confirmation_code_hash: string | null;
  require_confirmation: number;
  expires: number;
  proof: string | null;
  org: string | null;
  owner: string | null;
  revoked: number;
  notifications: number;
  launches: number;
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
  policy: string | null;
  validated_until: number | null;
};
function policyOf(row: Row): DeliveryPolicy | undefined {
  return row.policy ? (JSON.parse(row.policy) as DeliveryPolicy) : undefined;
}
function receipt(row: Row) {
  const launched = row.status === "accepted" && policyOf(row)?.event === "launch";
  return {
    id: row.id,
    status: row.status,
    ...(row.status === "queued" && row.validated_until === 0 ? { validationRequired: true } : {}),
    ...(launched ? { threadId: launchThreadId(row.id), environmentId: row.environment } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
  };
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
      {
        id: "002_notifications",
        statements: [
          "ALTER TABLE grant_record ADD COLUMN notifications INTEGER NOT NULL DEFAULT 0",
          "ALTER TABLE grant_record ADD COLUMN launches INTEGER NOT NULL DEFAULT 0",
          "ALTER TABLE receipts ADD COLUMN policy TEXT",
          "ALTER TABLE receipts ADD COLUMN validated_until INTEGER",
        ],
      },
      {
        id: "003_link_confirmation",
        statements: [
          "ALTER TABLE grant_record ADD COLUMN source_name TEXT",
          "ALTER TABLE grant_record ADD COLUMN requested_by TEXT",
          "ALTER TABLE grant_record ADD COLUMN confirmation_code_hash TEXT",
          "ALTER TABLE grant_record ADD COLUMN require_confirmation INTEGER NOT NULL DEFAULT 0",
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

  propose(
    id: string,
    source: string,
    proof: string,
    meta?: {
      readonly sourceName?: string | null;
      readonly requestedBy?: string | null;
      readonly confirmationCodeHash?: string | null;
      readonly requireConfirmation?: boolean;
    },
  ) {
    if (this.grant) return false;
    this.sql.exec(
      `INSERT INTO grant_record(
         id, source, source_name, requested_by, confirmation_code_hash, require_confirmation, expires, proof
       ) VALUES(?,?,?,?,?,?,?,?)`,
      id,
      source,
      meta?.sourceName ?? null,
      meta?.requestedBy ?? null,
      meta?.confirmationCodeHash ?? null,
      meta?.requireConfirmation ? 1 : 0,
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
    return {
      id: g.id,
      source: g.source,
      sourceName: g.source_name ?? null,
      requestedBy: g.requested_by ?? null,
      requireConfirmation: Boolean(g.require_confirmation),
      status,
      organizationId: g.org,
      owner: g.owner,
      notifications: !!g.notifications,
      launches: !!g.launches,
    };
  }
  approve(
    proof: string,
    dest: Destination,
    confirmation?: {
      readonly confirmText?: string | null;
      readonly confirmCodeHash?: string | null;
    },
  ): "approved" | "invalid_confirmation" | "conflict" {
    const g = this.grant;
    if (!g || g.org !== null || g.revoked !== 0 || g.expires <= Date.now() || g.proof !== proof) {
      return "conflict";
    }
    const trimmedConfirm = confirmation?.confirmText?.trim() ?? "";
    const matchesCode =
      Boolean(g.confirmation_code_hash) &&
      Boolean(confirmation?.confirmCodeHash) &&
      confirmation?.confirmCodeHash === g.confirmation_code_hash;
    const matchesOrgId =
      !g.require_confirmation && trimmedConfirm.length > 0 && trimmedConfirm === g.source;
    if (!matchesCode && !matchesOrgId) {
      return "invalid_confirmation";
    }
    const updated = this.sql
      .exec(
        "UPDATE grant_record SET org=?,owner=?,proof=NULL,confirmation_code_hash=NULL WHERE proof=? AND org IS NULL AND revoked=0 AND expires>? RETURNING id",
        dest.orgId,
        dest.owner,
        proof,
        Date.now(),
      )
      .toArray().length;
    return updated === 1 ? "approved" : "conflict";
  }
  enable(dest: Destination, scope: "notifications" | "launches") {
    const grant = this.grant;
    if (!grant || grant.revoked || grant.org !== dest.orgId || grant.owner !== dest.owner)
      return false;
    this.sql.exec(
      scope === "launches"
        ? "UPDATE grant_record SET launches=1"
        : "UPDATE grant_record SET notifications=1",
    );
    return true;
  }
  revoke() {
    this.sql.exec("UPDATE grant_record SET revoked=1,proof=NULL");
    this.sql.exec(
      "UPDATE receipts SET status='cancelled',body=NULL,retry_at=NULL WHERE status='queued'",
    );
    void this.ctx.storage.deleteAlarm();
  }

  async submit(key: string, address: Address, text: string, policy?: DeliveryPolicy) {
    const grant = this.grant;
    const dest = grant && destination(grant);
    if (!dest || (policy && !(policy.event === "launch" ? grant.launches : grant.notifications)))
      return 403;
    const digest = await sha256Hex(
      JSON.stringify([
        address.threadId,
        address.environmentId ?? null,
        text,
        ...(policy ? [policy] : []),
      ]),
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
    if (policy?.event === "ci_failure" && policy.expiresAt > Date.now() + 300_000) return 400;
    const target = resolved.target;
    const id = "del_" + crypto.randomUUID();
    if (policy === undefined) {
      // Legacy Hotbed review notices are disabled in favor of native Dockyard 7 Cloud reviews.
      this.sql.exec(
        "INSERT INTO receipts(id,request_key,digest,thread,machine,environment,body,status,reason,retry_at,policy) VALUES(?,?,?,?,?,?,NULL,'cancelled',?,NULL,NULL)",
        id,
        key,
        digest,
        target.threadId,
        target.machineId,
        target.environmentId,
        "Replaced by native Dockyard 7 Cloud reviews",
      );
      return receipt(this.row(id)!);
    }
    if (policy.event === "memory") {
      // Legacy Hotbed memory notices are disabled in favor of native Dockyard 7 Cloud memories.
      this.sql.exec(
        "INSERT INTO receipts(id,request_key,digest,thread,machine,environment,body,status,reason,retry_at,policy) VALUES(?,?,?,?,?,?,NULL,'cancelled',?,NULL,?)",
        id,
        key,
        digest,
        target.threadId,
        target.machineId,
        target.environmentId,
        "Replaced by native Dockyard 7 Cloud memories",
        JSON.stringify(policy),
      );
      return receipt(this.row(id)!);
    }
    this.sql.exec(
      "INSERT INTO receipts(id,request_key,digest,thread,machine,environment,body,retry_at,policy) VALUES(?,?,?,?,?,?,?,?,?)",
      id,
      key,
      digest,
      target.threadId,
      target.machineId,
      target.environmentId,
      text,
      Date.now(),
      policy ? JSON.stringify(policy) : null,
    );
    this.schedule();
    return receipt(this.row(id)!);
  }

  validate(id: string) {
    const row = this.row(id);
    if (!row || this.grant?.revoked) return 404;
    if (row.status === "queued" && row.validated_until === 0) {
      this.sql.exec(
        "UPDATE receipts SET validated_until=?,retry_at=? WHERE id=?",
        Date.now() + 30000,
        Date.now(),
        id,
      );
      this.schedule();
    }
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
  async claim(id: string, owner: string, environment: string, thread: string, defer = false) {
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
    const policy = policyOf(r);
    if (!policy) {
      this.finish(id, "cancelled", "Replaced by native Dockyard 7 Cloud reviews");
      return false;
    }
    const now = Date.now();
    let deadline = now + 30000;
    if (policy) {
      if (policy.event === "ci_failure") {
        deadline = Math.min(deadline, policy.expiresAt);
        if (deadline <= now) {
          this.finish(id, "failed", "CI failure expired");
          return false;
        }
      }
      if (defer) {
        this.sql.exec("UPDATE receipts SET dispatched=0,retry_at=? WHERE id=?", now + 5000, id);
        this.schedule();
        return false;
      }
      if (
        policy.event === "ci_failure" ||
        policy.event === "question" ||
        policy.event === "launch"
      ) {
        if ((r.validated_until ?? 0) <= now) {
          this.sql.exec(
            "UPDATE receipts SET dispatched=0,validated_until=0,retry_at=? WHERE id=?",
            policy.event === "ci_failure" ? policy.expiresAt : null,
            id,
          );
          this.schedule();
          return false;
        }
        deadline = Math.min(deadline, r.validated_until!);
      }
    }
    this.sql.exec("UPDATE receipts SET dispatched=1 WHERE id=?", id);
    return policy ? deadline : true;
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
    const retryAt = Date.now() + Math.min(60_000, 1000 * 2 ** row.attempts);
    this.sql.exec("UPDATE receipts SET attempts=attempts+1,retry_at=? WHERE id=?", retryAt, row.id);
    this.schedule();
    const policy = policyOf(row);
    if (policy?.event === "ci_failure" && policy.expiresAt <= Date.now() && !row.dispatched) {
      this.finish(row.id, "failed", "CI failure expired");
      return;
    }
    const queued = await this.env.MACHINE_DO.getByName(row.machine).queueIntegration(
      grant.owner,
      grant.id,
      row.id,
      row.environment,
      row.thread,
      row.body!,
      policy,
    );
    if (!queued) this.finish(row.id, "failed", "Machine disconnected from account");
    else
      // An unlink clears the machine outbox. Reconcile sleeping queues to unblock later reviews.
      this.sql.exec(
        "UPDATE receipts SET retry_at=? WHERE id=? AND environment=? AND status='queued' AND retry_at=?",
        policy?.event === "ci_failure" && policy.expiresAt > Date.now()
          ? policy.expiresAt
          : Date.now() + 6 * 60 * 60_000,
        row.id,
        row.environment,
        retryAt,
      );
    this.schedule();
  }
}
