import { hasDockyardPermission } from "../lib/bouncer-config.ts";
import {
  formatOrgMemberLabel,
  normalizeThreadMemberGrants,
  normalizeThreadOrgRole,
  resolveThreadAccessRole,
  type ThreadAccessRole,
  type ThreadGrantRole,
  type ThreadMemberGrant,
  type ThreadOrgRole,
} from "../lib/multiplayer.ts";

export interface OrgMemberAccessInfo {
  readonly role: string;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly isAdmin: boolean;
}

export interface SharedThreadAccessRecord {
  readonly threadId: string;
  readonly role: ThreadAccessRole;
  readonly orgRole: ThreadOrgRole;
  readonly visibility: "org" | "members";
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName: string;
  readonly ownerAvatarUrl: string | null;
  readonly sandboxId: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly liveStatus: string;
  readonly shellJson: string | null;
  readonly grants: ReadonlyArray<ThreadMemberGrant>;
  readonly updatedAt: number;
}

export interface VisibleSharedThreadEntry {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName: string;
  readonly ownerAvatarUrl: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly orgRole: ThreadOrgRole;
  readonly myRole: Exclude<ThreadAccessRole, "none">;
  readonly visibility: "org" | "members";
  readonly liveStatus: string;
  readonly grantCount: number;
  readonly shellJson: string | null;
  readonly updatedAt: number;
}

export interface PublishSharedThreadInput {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin?: string;
  readonly ownerDisplayName?: string | null;
  readonly ownerAvatarUrl?: string | null;
  readonly sandboxId?: string | null;
  readonly projectId?: string;
  readonly title?: string;
  readonly branch?: string | null;
  readonly liveStatus?: string;
  readonly shellJson?: string | null;
  readonly orgRole?: ThreadOrgRole;
  readonly grants?: ReadonlyArray<ThreadMemberGrant>;
  readonly visibility?: "org" | "members";
  readonly granteeUserIds?: ReadonlyArray<string>;
}

export interface UpdateSharedThreadLiveStateInput {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly title?: string;
  readonly branch?: string | null;
  readonly liveStatus?: string;
  readonly shellJson?: string | null;
  readonly projectId?: string;
  readonly sandboxId?: string | null;
}

export interface LegacySharedThreadSnapshotRow {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly ownerGithubLogin: string;
  readonly ownerDisplayName?: string | null;
  readonly ownerAvatarUrl?: string | null;
  readonly sandboxId?: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly branch?: string | null;
  readonly visibility: string;
  readonly orgRole?: string | null;
  readonly liveStatus?: string | null;
  readonly shellJson?: string | null;
  readonly summaryJson: string;
  readonly updatedAt: number;
}

export interface LegacySharedThreadGrantSnapshotRow {
  readonly threadId: string;
  readonly userId: string;
  readonly role: string;
  readonly createdAt: number;
}

/**
 * Owns all `org_shared_threads` and `org_shared_thread_grants` SQLite queries and ACL resolution
 * inside `OrgDO`, keeping org-wide multiplayer state isolated and ready for Wave 2 extensions.
 */
export class OrgMultiplayerStore {
  private readonly sql: SqlStorage;
  private readonly getActiveMemberAccess: (userId: string) => OrgMemberAccessInfo | null;

  constructor(
    sql: SqlStorage,
    getActiveMemberAccess: (userId: string) => OrgMemberAccessInfo | null,
  ) {
    this.sql = sql;
    this.getActiveMemberAccess = getActiveMemberAccess;
  }

  hasSharedThreadsForProject(projectId: string): boolean {
    const row = this.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM org_shared_threads WHERE project_id = ?`,
        projectId,
      )
      .toArray()[0];
    return (row?.cnt ?? 0) > 0;
  }

  syncOwnerDisplay(ownerUserId: string, displayName: string, avatarUrl: string | null): void {
    this.sql.exec(
      `UPDATE org_shared_threads SET owner_display_name = ?, owner_avatar_url = ? WHERE owner_user_id = ?`,
      displayName,
      avatarUrl,
      ownerUserId,
    );
  }

  private listGrantsForThread(threadId: string): Array<ThreadMemberGrant> {
    return this.sql
      .exec<{ user_id: string; role: string | null }>(
        `SELECT user_id, role FROM org_shared_thread_grants WHERE thread_id = ? ORDER BY user_id ASC`,
        threadId,
      )
      .toArray()
      .map((row) => ({
        userId: row.user_id,
        role: row.role === "collaborate" ? ("collaborate" as const) : ("view" as const),
      }));
  }

  private resolveOwnerDisplay(row: {
    readonly owner_user_id: string;
    readonly owner_github_login: string;
    readonly owner_display_name: string | null;
    readonly owner_avatar_url: string | null;
  }): { readonly displayName: string; readonly avatarUrl: string | null } {
    if (row.owner_display_name && row.owner_display_name.trim().length > 0) {
      return {
        displayName: row.owner_display_name.trim(),
        avatarUrl: row.owner_avatar_url ?? null,
      };
    }
    const member = this.sql
      .exec<{ display_name: string; avatar_url: string | null }>(
        `SELECT display_name, avatar_url FROM org_members WHERE user_id = ? LIMIT 1`,
        row.owner_user_id,
      )
      .toArray()[0];
    return {
      displayName: formatOrgMemberLabel({
        userId: row.owner_user_id,
        displayName: member?.display_name,
        githubLogin: row.owner_github_login,
      }),
      avatarUrl: row.owner_avatar_url ?? member?.avatar_url ?? null,
    };
  }

  getThreadAccess(threadId: string, userId: string): SharedThreadAccessRecord | null {
    const row = this.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        sandbox_id: string | null;
        project_id: string;
        title: string;
        branch: string | null;
        visibility: string;
        org_role: string | null;
        live_status: string | null;
        shell_json: string | null;
        updated_at: number;
      }>(
        `SELECT thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
                sandbox_id, project_id, title, branch, visibility, org_role, live_status, shell_json, updated_at
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return null;

    const orgRole = normalizeThreadOrgRole(row.org_role, row.visibility);
    const grants = this.listGrantsForThread(threadId);
    const grant = grants.find((g) => g.userId === userId) ?? null;
    const isOwner = userId === row.owner_user_id;
    const memberAccess = isOwner ? null : this.getActiveMemberAccess(userId);
    const canCollaborate =
      isOwner || (memberAccess !== null && hasDockyardPermission(memberAccess, "threads:write"));
    const role = resolveThreadAccessRole({
      userId,
      ownerUserId: row.owner_user_id,
      isActiveOrgMember: isOwner ? true : memberAccess !== null,
      canCollaborate,
      orgRole,
      grantRole: grant?.role ?? null,
    });
    const ownerInfo = this.resolveOwnerDisplay(row);
    const visibility: "org" | "members" = orgRole !== "none" ? "org" : "members";

    return {
      threadId: row.thread_id,
      role,
      orgRole,
      visibility,
      ownerUserId: row.owner_user_id,
      ownerGithubLogin: row.owner_github_login,
      ownerDisplayName: ownerInfo.displayName,
      ownerAvatarUrl: ownerInfo.avatarUrl,
      sandboxId: row.sandbox_id ?? null,
      projectId: row.project_id,
      title: row.title,
      branch: row.branch ?? null,
      liveStatus: row.live_status || "idle",
      shellJson: row.shell_json ?? null,
      grants,
      updatedAt: row.updated_at,
    };
  }

  publishSharedThread(input: PublishSharedThreadInput): void {
    const threadId = input.threadId.trim();
    const ownerUserId = input.ownerUserId.trim();
    if (!threadId || !ownerUserId) {
      throw new Error("threadId and ownerUserId are required to publish a shared thread.");
    }

    const existing = this.sql
      .exec<{
        owner_user_id: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        sandbox_id: string | null;
        branch: string | null;
        live_status: string | null;
        shell_json: string | null;
      }>(
        `SELECT owner_user_id, owner_display_name, owner_avatar_url, sandbox_id, branch, live_status, shell_json
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (existing && existing.owner_user_id !== ownerUserId) {
      throw new Error("Only the thread owner can modify sharing settings.");
    }

    const orgRole = normalizeThreadOrgRole(input.orgRole, input.visibility);
    const grantsProvided = input.grants !== undefined || input.granteeUserIds !== undefined;
    const effectiveGrants = grantsProvided
      ? normalizeThreadMemberGrants(input.grants, input.granteeUserIds, ownerUserId)
      : existing
        ? this.listGrantsForThread(threadId)
        : [];

    if (orgRole === "none" && effectiveGrants.length === 0) {
      this.unshareThread(threadId, ownerUserId);
      return;
    }

    const now = Date.now();
    const visibility: "org" | "members" = orgRole !== "none" ? "org" : "members";
    const ownerMember = this.sql
      .exec<{ display_name: string; avatar_url: string | null; github_login: string }>(
        `SELECT display_name, avatar_url, github_login FROM org_members WHERE user_id = ? LIMIT 1`,
        ownerUserId,
      )
      .toArray()[0];
    const ownerGithubLogin = input.ownerGithubLogin ?? ownerMember?.github_login ?? "";
    const ownerDisplayName = formatOrgMemberLabel({
      userId: ownerUserId,
      displayName: input.ownerDisplayName ?? existing?.owner_display_name,
      fallbackDisplayName: ownerMember?.display_name,
      githubLogin: ownerGithubLogin,
    });
    const ownerAvatarUrl =
      input.ownerAvatarUrl !== undefined
        ? input.ownerAvatarUrl
        : (existing?.owner_avatar_url ?? ownerMember?.avatar_url ?? null);
    const projectId = input.projectId?.trim() || "unknown";
    const title = input.title?.trim() || "Shared thread";
    const branch = input.branch !== undefined ? input.branch : (existing?.branch ?? null);
    const sandboxId =
      input.sandboxId !== undefined ? input.sandboxId : (existing?.sandbox_id ?? null);
    const liveStatus = input.liveStatus?.trim() || existing?.live_status || "idle";
    const shellJson =
      input.shellJson !== undefined ? input.shellJson : (existing?.shell_json ?? null);

    this.sql.exec(
      `INSERT INTO org_shared_threads (
         thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
         sandbox_id, project_id, title, branch, visibility, org_role, live_status, shell_json,
         summary_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         owner_github_login = excluded.owner_github_login,
         owner_display_name = excluded.owner_display_name,
         owner_avatar_url = excluded.owner_avatar_url,
         sandbox_id = COALESCE(excluded.sandbox_id, org_shared_threads.sandbox_id),
         project_id = excluded.project_id,
         title = excluded.title,
         branch = excluded.branch,
         visibility = excluded.visibility,
         org_role = excluded.org_role,
         live_status = excluded.live_status,
         shell_json = COALESCE(excluded.shell_json, org_shared_threads.shell_json),
         summary_json = '{}',
         updated_at = excluded.updated_at
       WHERE org_shared_threads.owner_user_id = excluded.owner_user_id`,
      threadId,
      ownerUserId,
      ownerGithubLogin,
      ownerDisplayName,
      ownerAvatarUrl,
      sandboxId,
      projectId,
      title,
      branch,
      visibility,
      orgRole,
      liveStatus,
      shellJson,
      now,
    );

    if (grantsProvided) {
      this.sql.exec("DELETE FROM org_shared_thread_grants WHERE thread_id = ?", threadId);
      for (const grant of effectiveGrants) {
        this.sql.exec(
          "INSERT OR REPLACE INTO org_shared_thread_grants (thread_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
          threadId,
          grant.userId,
          grant.role,
          now,
        );
      }
    }
  }

  updateSharedThreadLiveState(input: UpdateSharedThreadLiveStateInput): boolean {
    const existing = this.sql
      .exec<{
        owner_user_id: string;
        project_id: string;
        title: string;
        branch: string | null;
        live_status: string | null;
        shell_json: string | null;
        sandbox_id: string | null;
      }>(
        `SELECT owner_user_id, project_id, title, branch, live_status, shell_json, sandbox_id
         FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        input.threadId,
      )
      .toArray()[0];
    if (!existing || existing.owner_user_id !== input.ownerUserId) {
      return false;
    }
    const nextProjectId = input.projectId?.trim() || existing.project_id;
    const nextTitle = input.title?.trim() || existing.title;
    const nextBranch = input.branch !== undefined ? input.branch : existing.branch;
    const nextStatus = input.liveStatus?.trim() || existing.live_status || "idle";
    const nextShellJson = input.shellJson !== undefined ? input.shellJson : existing.shell_json;
    const nextSandboxId = input.sandboxId !== undefined ? input.sandboxId : existing.sandbox_id;
    this.sql.exec(
      `UPDATE org_shared_threads
       SET project_id = ?, title = ?, branch = ?, live_status = ?, shell_json = ?, sandbox_id = ?, updated_at = ?
       WHERE thread_id = ? AND owner_user_id = ?`,
      nextProjectId,
      nextTitle,
      nextBranch,
      nextStatus,
      nextShellJson,
      nextSandboxId,
      Date.now(),
      input.threadId,
      input.ownerUserId,
    );
    return true;
  }

  unshareThread(threadId: string, ownerUserId: string): boolean {
    const existing = this.sql
      .exec<{ owner_user_id: string }>(
        `SELECT owner_user_id FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!existing) return true;
    if (existing.owner_user_id !== ownerUserId) {
      return false;
    }
    this.sql.exec(
      "DELETE FROM org_shared_threads WHERE thread_id = ? AND owner_user_id = ?",
      threadId,
      ownerUserId,
    );
    this.sql.exec("DELETE FROM org_shared_thread_grants WHERE thread_id = ?", threadId);
    return true;
  }

  listVisibleSharedThreads(
    userId: string,
    options?: { readonly includeShellJson?: boolean },
  ): Array<VisibleSharedThreadEntry> {
    const includeShellJson = options?.includeShellJson !== false;
    const memberAccess = this.getActiveMemberAccess(userId);
    const isActiveOrgMember = memberAccess !== null;
    const canCollaborate =
      memberAccess !== null && hasDockyardPermission(memberAccess, "threads:write");

    const rows = this.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        project_id: string;
        title: string;
        branch: string | null;
        visibility: string;
        org_role: string | null;
        live_status: string | null;
        shell_json: string | null;
        updated_at: number;
      }>(
        includeShellJson
          ? `SELECT thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
                    project_id, title, branch, visibility, org_role, live_status, shell_json, updated_at
             FROM org_shared_threads
             ORDER BY updated_at DESC`
          : `SELECT thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
                    project_id, title, branch, visibility, org_role, live_status, NULL AS shell_json, updated_at
             FROM org_shared_threads
             ORDER BY updated_at DESC`,
      )
      .toArray();
    if (rows.length === 0) return [];

    const grantRows = this.sql
      .exec<{ thread_id: string; user_id: string; role: string | null }>(
        `SELECT thread_id, user_id, role FROM org_shared_thread_grants`,
      )
      .toArray();
    const grantCountByThread = new Map<string, number>();
    const userGrantByThread = new Map<string, ThreadGrantRole>();
    for (const g of grantRows) {
      grantCountByThread.set(g.thread_id, (grantCountByThread.get(g.thread_id) ?? 0) + 1);
      if (g.user_id === userId) {
        userGrantByThread.set(g.thread_id, g.role === "collaborate" ? "collaborate" : "view");
      }
    }

    const visible: Array<VisibleSharedThreadEntry> = [];
    for (const row of rows) {
      const orgRole = normalizeThreadOrgRole(row.org_role, row.visibility);
      const myRole = resolveThreadAccessRole({
        userId,
        ownerUserId: row.owner_user_id,
        isActiveOrgMember,
        canCollaborate,
        orgRole,
        grantRole: userGrantByThread.get(row.thread_id) ?? null,
      });
      if (myRole === "none") continue;
      const ownerInfo = this.resolveOwnerDisplay(row);
      visible.push({
        threadId: row.thread_id,
        ownerUserId: row.owner_user_id,
        ownerGithubLogin: row.owner_github_login,
        ownerDisplayName: ownerInfo.displayName,
        ownerAvatarUrl: ownerInfo.avatarUrl,
        projectId: row.project_id,
        title: row.title,
        branch: row.branch ?? null,
        orgRole,
        myRole,
        visibility: orgRole !== "none" ? "org" : "members",
        liveStatus: row.live_status || "idle",
        grantCount: row.owner_user_id === userId ? (grantCountByThread.get(row.thread_id) ?? 0) : 0,
        shellJson: includeShellJson ? (row.shell_json ?? null) : null,
        updatedAt: row.updated_at,
      });
    }
    return visible;
  }

  listSharedThreadAudienceUserIds(threadId: string): Array<string> {
    const row = this.sql
      .exec<{ owner_user_id: string; visibility: string; org_role: string | null }>(
        `SELECT owner_user_id, visibility, org_role FROM org_shared_threads WHERE thread_id = ? LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) return [];
    const orgRole = normalizeThreadOrgRole(row.org_role, row.visibility);
    if (orgRole === "view" || orgRole === "collaborate") {
      return this.sql
        .exec<{ user_id: string }>(
          `SELECT user_id FROM org_members WHERE status = 'active' AND user_id != ?`,
          row.owner_user_id,
        )
        .toArray()
        .map((m) => m.user_id);
    }
    return this.sql
      .exec<{ user_id: string }>(
        `SELECT g.user_id
         FROM org_shared_thread_grants g
         INNER JOIN org_members m ON m.user_id = g.user_id
         WHERE g.thread_id = ?
           AND g.user_id != ?
           AND m.status = 'active'
           AND COALESCE(g.role, 'view') IN ('view', 'collaborate')`,
        threadId,
        row.owner_user_id,
      )
      .toArray()
      .map((m) => m.user_id);
  }

  listSharedThreadIdsForOwner(ownerUserId: string): Array<string> {
    return this.sql
      .exec<{ thread_id: string }>(
        `SELECT thread_id FROM org_shared_threads WHERE owner_user_id = ?`,
        ownerUserId,
      )
      .toArray()
      .map((r) => r.thread_id);
  }

  listAllSharedThreadOwners(): Array<{ readonly threadId: string; readonly ownerUserId: string }> {
    return this.sql
      .exec<{ thread_id: string; owner_user_id: string }>(
        `SELECT thread_id, owner_user_id FROM org_shared_threads`,
      )
      .toArray()
      .map((r) => ({ threadId: r.thread_id, ownerUserId: r.owner_user_id }));
  }

  exportLegacySnapshot(): {
    readonly sharedThreads: Array<LegacySharedThreadSnapshotRow>;
    readonly sharedThreadGrants: Array<LegacySharedThreadGrantSnapshotRow>;
  } {
    const sharedRows = this.sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        owner_github_login: string;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
        sandbox_id: string | null;
        project_id: string;
        title: string;
        branch: string | null;
        visibility: string;
        org_role: string | null;
        live_status: string | null;
        shell_json: string | null;
        summary_json: string;
        updated_at: number;
      }>(
        `SELECT thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
                sandbox_id, project_id, title, branch, visibility, org_role, live_status, shell_json,
                summary_json, updated_at
         FROM org_shared_threads`,
      )
      .toArray();
    const grantRows = this.sql
      .exec<{ thread_id: string; user_id: string; role: string | null; created_at: number }>(
        `SELECT thread_id, user_id, role, created_at FROM org_shared_thread_grants`,
      )
      .toArray();

    return {
      sharedThreads: sharedRows.map((s) => ({
        threadId: s.thread_id,
        ownerUserId: s.owner_user_id,
        ownerGithubLogin: s.owner_github_login,
        ownerDisplayName: s.owner_display_name,
        ownerAvatarUrl: s.owner_avatar_url,
        sandboxId: s.sandbox_id,
        projectId: s.project_id,
        title: s.title,
        branch: s.branch,
        visibility: s.visibility,
        orgRole: normalizeThreadOrgRole(s.org_role, s.visibility),
        liveStatus: s.live_status || "idle",
        shellJson: s.shell_json,
        summaryJson: s.summary_json,
        updatedAt: s.updated_at,
      })),
      sharedThreadGrants: grantRows.map((g) => ({
        threadId: g.thread_id,
        userId: g.user_id,
        role: g.role === "collaborate" ? "collaborate" : "view",
        createdAt: g.created_at,
      })),
    };
  }

  importLegacySnapshot(input: {
    readonly sharedThreads: ReadonlyArray<LegacySharedThreadSnapshotRow>;
    readonly sharedThreadGrants?: ReadonlyArray<LegacySharedThreadGrantSnapshotRow>;
    readonly legacyUserId: string;
    readonly targetUserId: string;
  }): number {
    let sharedThreadsImported = 0;
    const ownerByThread = new Map<string, string>();
    for (const s of input.sharedThreads) {
      const exists = this.sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM org_shared_threads WHERE thread_id = ? LIMIT 1",
          s.threadId,
        )
        .toArray()[0];
      if (!exists) sharedThreadsImported += 1;
      const ownerUserId = s.ownerUserId === input.legacyUserId ? input.targetUserId : s.ownerUserId;
      ownerByThread.set(s.threadId, ownerUserId);
      const orgRole = normalizeThreadOrgRole(s.orgRole, s.visibility);
      this.sql.exec(
        `INSERT OR IGNORE INTO org_shared_threads (
           thread_id, owner_user_id, owner_github_login, owner_display_name, owner_avatar_url,
           sandbox_id, project_id, title, branch, visibility, org_role, live_status, shell_json,
           summary_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        s.threadId,
        ownerUserId,
        s.ownerGithubLogin,
        s.ownerDisplayName ?? null,
        s.ownerAvatarUrl ?? null,
        s.sandboxId ?? null,
        s.projectId,
        s.title,
        s.branch ?? null,
        s.visibility,
        orgRole,
        s.liveStatus ?? "idle",
        s.shellJson ?? null,
        s.summaryJson || "{}",
        s.updatedAt,
      );
    }

    if (Array.isArray(input.sharedThreadGrants)) {
      for (const g of input.sharedThreadGrants) {
        const userId = g.userId === input.legacyUserId ? input.targetUserId : g.userId;
        if (!userId || userId === ownerByThread.get(g.threadId)) continue;
        const role: ThreadGrantRole = g.role === "collaborate" ? "collaborate" : "view";
        this.sql.exec(
          `INSERT OR IGNORE INTO org_shared_thread_grants (thread_id, user_id, role, created_at)
           VALUES (?, ?, ?, ?)`,
          g.threadId,
          userId,
          role,
          g.createdAt,
        );
      }
    }

    return sharedThreadsImported;
  }
}
