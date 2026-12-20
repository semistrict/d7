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
];

function isForgeOrgId(orgId: string): boolean {
  return (
    orgId.startsWith("gh_org_") ||
    orgId.startsWith("gh_user_") ||
    orgId.startsWith("gl_group_") ||
    orgId.startsWith("gl_user_")
  );
}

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
 * Global SQLite Durable Object mapping Forge organization IDs (`gh_org_*`, `gh_user_*`,
 * `gl_group_*`, `gl_user_*`, or `org_dev_*`) to unique DNS-safe Dockyard 7 subdomain slugs
 * (`<slug>.d7.semistrict.com`).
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
   * Ensures an organization (`orgId`) has a unique DNS-safe subdomain slug in Dockyard 7.
   * When syncing a Forge org, any stale non-forge row holding the exact requested slug is replaced
   * cleanly so real GitHub/GitLab org names claim their canonical subdomain.
   */
  async upsertOrgMapping(input: {
    readonly orgId: string;
    readonly name: string;
    readonly preferredSlug?: string;
    readonly isPersonal?: boolean;
    readonly ownerUserId?: string;
    readonly claimStaleSlug?: boolean;
  }): Promise<OrgRecord> {
    const now = Date.now();
    const existing = await this.getOrg(input.orgId);
    if (existing) {
      const nextName = input.name.trim() || existing.name;
      if (nextName !== existing.name) {
        this.ctx.storage.sql.exec(
          "UPDATE orgs SET name = ?, updated_at = ? WHERE org_id = ?",
          nextName,
          now,
          input.orgId,
        );
      }
      return {
        ...existing,
        name: nextName,
        updatedAt: now,
      };
    }

    const rawPreferred = (input.preferredSlug ?? input.name).trim().toLowerCase();
    const exactCheck = validateOrgDnsName(rawPreferred);
    const allowClaimStale = input.claimStaleSlug ?? isForgeOrgId(input.orgId);
    let slug: string;
    if (exactCheck.ok) {
      const existingBySlug = this.ctx.storage.sql
        .exec<{ org_id: string }>("SELECT org_id FROM orgs WHERE slug = ? LIMIT 1", exactCheck.slug)
        .toArray()[0];
      if (!existingBySlug) {
        slug = exactCheck.slug;
      } else if (allowClaimStale && !isForgeOrgId(existingBySlug.org_id)) {
        this.ctx.storage.sql.exec("DELETE FROM orgs WHERE org_id = ?", existingBySlug.org_id);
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
      `INSERT INTO orgs (org_id, slug, name, is_personal, owner_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.orgId,
      slug,
      displayName,
      input.isPersonal ? 1 : 0,
      ownerUserId,
      now,
      now,
    );

    return {
      orgId: input.orgId,
      slug,
      name: displayName,
      isPersonal: Boolean(input.isPersonal),
      ownerUserId,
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

  async isSlugAvailable(slug: string): Promise<boolean> {
    const taken = this.ctx.storage.sql
      .exec<{ org_id: string }>(
        "SELECT org_id FROM orgs WHERE slug = ? LIMIT 1",
        slug.trim().toLowerCase(),
      )
      .toArray()[0];
    if (!taken) return true;
    return !isForgeOrgId(taken.org_id);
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
        created_at: number;
        updated_at: number;
      }>(
        "SELECT org_id, slug, name, is_personal, owner_user_id, created_at, updated_at FROM orgs WHERE org_id = ?",
        orgId,
      )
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
      }>(
        "SELECT org_id, slug, name, is_personal, owner_user_id, created_at, updated_at FROM orgs WHERE slug = ?",
        slug.trim().toLowerCase(),
      )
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
