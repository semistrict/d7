import { DurableObject } from "cloudflare:workers";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import type { AppEnv } from "../env.ts";
import { normalizePersonalOrgSlug, randomDnsSuffix, validateOrgDnsName } from "../lib/org-host.ts";

export interface OrgRecord {
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly isPersonal: boolean;
  readonly ownerUserId: string;
  readonly bouncerManaged?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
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
    ],
  },
  {
    id: "002_bouncer_managed",
    statements: [`ALTER TABLE orgs ADD COLUMN bouncer_managed INTEGER NOT NULL DEFAULT 0`],
  },
];

function mapOrgRow(row: {
  org_id: string;
  slug: string;
  name: string;
  is_personal: number;
  owner_user_id: string;
  bouncer_managed?: number;
  created_at: number;
  updated_at: number;
}): OrgRecord {
  return {
    orgId: row.org_id,
    slug: row.slug,
    name: row.name,
    isPersonal: row.is_personal === 1,
    ownerUserId: row.owner_user_id,
    bouncerManaged: row.bouncer_managed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Global SQLite Durable Object mapping Bouncer organization IDs (`org_...`)
 * to unique DNS-safe Dockyard 7 subdomain slugs (`<slug>.d7.semistrict.com`).
 * Authoritative org/membership/RBAC/invitation state lives in Bouncer.
 */
export class OrgRegistryDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  private allocateUniqueSlug(preferredBase: string): string {
    const baseSlug = normalizePersonalOrgSlug(preferredBase);
    for (let suffix = 0; suffix < 20; suffix++) {
      const candidate = suffix === 0 ? baseSlug : `${baseSlug}-${suffix + 1}`;
      const taken = this.ctx.storage.sql
        .exec<{ org_id: string }>("SELECT org_id FROM orgs WHERE slug = ?", candidate)
        .toArray();
      if (taken.length === 0) {
        return candidate;
      }
    }
    return `${baseSlug.slice(0, 34)}-${randomDnsSuffix(4)}`;
  }

  /**
   * Ensures a Bouncer organization (`orgId`) has a unique DNS-safe subdomain slug in Dockyard 7.
   * When `claimLegacySlug` is true, an unclaimed pre-Bouncer row (`bouncer_managed = 0`) holding
   * the exact requested slug is replaced so existing org names (e.g. `semistrict`) migrate cleanly.
   */
  async upsertOrgMapping(input: {
    readonly orgId: string;
    readonly name: string;
    readonly preferredSlug?: string;
    readonly isPersonal?: boolean;
    readonly ownerUserId?: string;
    readonly bouncerManaged?: boolean;
    readonly claimLegacySlug?: boolean;
  }): Promise<OrgRecord> {
    const now = Date.now();
    const bouncerManaged = input.bouncerManaged !== false;
    const existing = await this.getOrg(input.orgId);
    if (existing) {
      const nextName = input.name.trim() || existing.name;
      if (nextName !== existing.name || (bouncerManaged && !existing.bouncerManaged)) {
        this.ctx.storage.sql.exec(
          "UPDATE orgs SET name = ?, bouncer_managed = ?, updated_at = ? WHERE org_id = ?",
          nextName,
          bouncerManaged ? 1 : existing.bouncerManaged ? 1 : 0,
          now,
          input.orgId,
        );
      }
      return {
        ...existing,
        name: nextName,
        bouncerManaged: bouncerManaged || Boolean(existing.bouncerManaged),
        updatedAt: now,
      };
    }

    const rawPreferred = (input.preferredSlug ?? input.name).trim().toLowerCase();
    const exactCheck = validateOrgDnsName(rawPreferred);
    let slug: string;
    if (exactCheck.ok) {
      const existingBySlug = this.ctx.storage.sql
        .exec<{ org_id: string; bouncer_managed: number }>(
          "SELECT org_id, bouncer_managed FROM orgs WHERE slug = ? LIMIT 1",
          exactCheck.slug,
        )
        .toArray()[0];
      if (!existingBySlug) {
        slug = exactCheck.slug;
      } else if (input.claimLegacySlug && existingBySlug.bouncer_managed === 0) {
        this.ctx.storage.sql.exec(
          "DELETE FROM orgs WHERE org_id = ? AND bouncer_managed = 0",
          existingBySlug.org_id,
        );
        slug = exactCheck.slug;
      } else {
        slug = this.allocateUniqueSlug(exactCheck.slug);
      }
    } else {
      slug = this.allocateUniqueSlug(rawPreferred);
    }

    const displayName = input.name.trim() || slug;
    const ownerUserId = input.ownerUserId ?? "";
    this.ctx.storage.sql.exec(
      `INSERT INTO orgs (org_id, slug, name, is_personal, owner_user_id, bouncer_managed, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.orgId,
      slug,
      displayName,
      input.isPersonal ? 1 : 0,
      ownerUserId,
      bouncerManaged ? 1 : 0,
      now,
      now,
    );

    return {
      orgId: input.orgId,
      slug,
      name: displayName,
      isPersonal: Boolean(input.isPersonal),
      ownerUserId,
      bouncerManaged,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Reserves/creates a strict DNS-safe organization slug (used by local dev login).
   */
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
      slug = this.allocateUniqueSlug(input.slug ?? input.name);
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
      `INSERT INTO orgs (org_id, slug, name, is_personal, owner_user_id, bouncer_managed, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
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
      bouncerManaged: false,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Returns true if no Bouncer-managed org currently holds `slug`.
   * Pre-Bouncer legacy rows (`bouncer_managed = 0`) remain claimable when creating a Bouncer org.
   */
  async isSlugAvailable(slug: string): Promise<boolean> {
    const taken = this.ctx.storage.sql
      .exec<{ org_id: string; bouncer_managed: number }>(
        "SELECT org_id, bouncer_managed FROM orgs WHERE slug = ? LIMIT 1",
        slug.trim().toLowerCase(),
      )
      .toArray()[0];
    if (!taken) return true;
    return taken.bouncer_managed === 0;
  }

  async deleteOrgMapping(orgId: string): Promise<{ readonly deletedSlug: string | null }> {
    const existing = await this.getOrg(orgId);
    if (!existing) return { deletedSlug: null };
    this.ctx.storage.sql.exec("DELETE FROM orgs WHERE org_id = ?", orgId);
    return { deletedSlug: existing.slug };
  }

  async getOrg(orgId: string): Promise<OrgRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        org_id: string;
        slug: string;
        name: string;
        is_personal: number;
        owner_user_id: string;
        bouncer_managed: number;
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
        bouncer_managed: number;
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
}
