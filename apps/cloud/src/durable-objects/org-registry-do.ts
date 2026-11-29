import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import { normalizePersonalOrgSlug, randomDnsSuffix, validateOrgDnsName } from "../lib/org-host.ts";

export interface OrgRecord {
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly isPersonal: boolean;
  readonly ownerUserId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface OrgInviteRecord {
  readonly inviteId: string;
  readonly orgId: string;
  readonly role: "admin" | "member";
  readonly createdByUserId: string;
  readonly maxUses: number;
  readonly uses: number;
  readonly expiresAt: number;
  readonly createdAt: number;
}

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_org_registry_init",
    statements: [
      `CREATE TABLE IF NOT EXISTS orgs (
        org_id TEXT PRIMARY KEY NOT NULL,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        is_personal INTEGER NOT NULL DEFAULT 0,
        owner_user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS invite_codes (
        invite_id TEXT PRIMARY KEY NOT NULL,
        code_hash TEXT UNIQUE NOT NULL,
        org_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        created_by_user_id TEXT NOT NULL,
        max_uses INTEGER NOT NULL DEFAULT 25,
        uses INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_invite_codes_org_id ON invite_codes (org_id)`,
    ],
  },
];

function mapOrgRow(row: {
  org_id: string;
  slug: string;
  name: string;
  is_personal: number;
  owner_user_id: string;
  created_at: number;
  updated_at: number;
}): OrgRecord {
  return {
    orgId: row.org_id,
    slug: row.slug,
    name: row.name,
    isPersonal: row.is_personal === 1,
    ownerUserId: row.owner_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Global SQLite Durable Object registry for organizations and org invite codes.
 * Accessed exclusively via Workers RPC (never on the chat hot path).
 */
export class OrgRegistryDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  async createOrg(input: {
    readonly orgId?: string;
    readonly name: string;
    readonly slug?: string;
    readonly isPersonal?: boolean;
    readonly ownerUserId: string;
  }): Promise<OrgRecord> {
    const now = Date.now();
    const orgId = input.orgId ?? `org_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    let slug: string;
    if (input.isPersonal) {
      const baseSlug = normalizePersonalOrgSlug(input.slug ?? input.name);
      slug = baseSlug;
      for (let suffix = 0; suffix < 20; suffix++) {
        const candidate = suffix === 0 ? baseSlug : `${baseSlug}-${suffix + 1}`;
        const taken = this.ctx.storage.sql
          .exec<{ org_id: string }>("SELECT org_id FROM orgs WHERE slug = ?", candidate)
          .toArray();
        if (taken.length === 0) {
          slug = candidate;
          break;
        }
        if (suffix === 19) {
          slug = `${baseSlug}-${randomDnsSuffix(4)}`;
        }
      }
    } else {
      const checked = validateOrgDnsName(input.slug ?? input.name);
      if (!checked.ok) {
        throw new Error(checked.error);
      }
      const taken = this.ctx.storage.sql
        .exec<{ org_id: string }>("SELECT org_id FROM orgs WHERE slug = ?", checked.slug)
        .toArray();
      if (taken.length > 0) {
        throw new Error(`Organization "${checked.slug}" already exists.`);
      }
      slug = checked.slug;
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO orgs (org_id, slug, name, is_personal, owner_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      orgId,
      slug,
      slug,
      input.isPersonal ? 1 : 0,
      input.ownerUserId,
      now,
      now,
    );

    return {
      orgId,
      slug,
      name: slug,
      isPersonal: Boolean(input.isPersonal),
      ownerUserId: input.ownerUserId,
      createdAt: now,
      updatedAt: now,
    };
  }

  async getOrg(orgId: string): Promise<OrgRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        org_id: string;
        slug: string;
        name: string;
        is_personal: number;
        owner_user_id: string;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM orgs WHERE org_id = ?", orgId)
      .toArray();
    return rows[0] ? mapOrgRow(rows[0]) : null;
  }

  async getOrgBySlug(slug: string): Promise<OrgRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        org_id: string;
        slug: string;
        name: string;
        is_personal: number;
        owner_user_id: string;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM orgs WHERE slug = ?", slug.trim().toLowerCase())
      .toArray();
    return rows[0] ? mapOrgRow(rows[0]) : null;
  }

  async listOrgsByIds(orgIds: ReadonlyArray<string>): Promise<Array<OrgRecord>> {
    if (orgIds.length === 0) return [];
    const results: Array<OrgRecord> = [];
    for (const orgId of orgIds) {
      const org = await this.getOrg(orgId);
      if (org) results.push(org);
    }
    return results;
  }

  async createInviteCode(input: {
    readonly orgId: string;
    readonly createdByUserId: string;
    readonly role?: "admin" | "member";
    readonly maxUses?: number;
    readonly ttlMs?: number;
  }): Promise<{ readonly inviteId: string; readonly code: string; readonly expiresAt: number }> {
    const now = Date.now();
    const inviteId = `inv_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const rawCode = `DY7-${randomToken(6)
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(0, 8)
      .toUpperCase()}`;
    const codeHash = await sha256Hex(rawCode);
    const expiresAt = now + (input.ttlMs ?? 7 * 24 * 60 * 60 * 1000);

    this.ctx.storage.sql.exec(
      `INSERT INTO invite_codes (invite_id, code_hash, org_id, role, created_by_user_id, max_uses, uses, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      inviteId,
      codeHash,
      input.orgId,
      input.role ?? "member",
      input.createdByUserId,
      input.maxUses ?? 25,
      expiresAt,
      now,
    );

    return { inviteId, code: rawCode, expiresAt };
  }

  async redeemInviteCode(
    rawCode: string,
  ): Promise<{ readonly org: OrgRecord; readonly role: "admin" | "member" } | null> {
    const normalized = rawCode.trim().toUpperCase();
    if (!normalized) return null;
    const codeHash = await sha256Hex(normalized);
    const now = Date.now();

    const rows = this.ctx.storage.sql
      .exec<{
        invite_id: string;
        org_id: string;
        role: string;
        max_uses: number;
        uses: number;
        expires_at: number;
      }>("SELECT * FROM invite_codes WHERE code_hash = ?", codeHash)
      .toArray();
    const row = rows[0];
    if (!row || row.expires_at <= now || row.uses >= row.max_uses) {
      return null;
    }

    const org = await this.getOrg(row.org_id);
    if (!org) return null;

    this.ctx.storage.sql.exec(
      "UPDATE invite_codes SET uses = uses + 1 WHERE invite_id = ?",
      row.invite_id,
    );

    return {
      org,
      role: row.role === "admin" ? "admin" : "member",
    };
  }
}
