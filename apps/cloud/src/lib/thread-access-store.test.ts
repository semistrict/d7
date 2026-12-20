import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import {
  THREAD_ACCESS_MIGRATION_STATEMENTS,
  THREAD_ACCESS_TEAM_MIGRATION_STATEMENTS,
  ThreadAccessStore,
  isRowVisibleToViewer,
  normalizeAccessMode,
  resolveThreadAccessRole,
  type ThreadAccessSqlLike,
} from "../durable-objects/thread-access-store.ts";
import { THREAD_MAX_COLLABORATORS } from "./workstream-types.ts";

const FIXED_EPOCH_MS = 1_766_100_000_000;

function createTestSql(): {
  readonly db: NodeSqlite.DatabaseSync;
  readonly sql: ThreadAccessSqlLike;
} {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE thread_registry (
      thread_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      sandbox_id TEXT NOT NULL,
      shell_json TEXT,
      parent_thread_id TEXT,
      root_thread_id TEXT,
      prewarmed_only INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      search_text TEXT,
      usage_json TEXT,
      usage_tz TEXT,
      pending_org_ops_json TEXT,
      created_by_user_id TEXT,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  for (const stmt of THREAD_ACCESS_MIGRATION_STATEMENTS) {
    db.exec(stmt);
  }
  for (const stmt of THREAD_ACCESS_TEAM_MIGRATION_STATEMENTS) {
    db.exec(stmt);
  }
  const sql: ThreadAccessSqlLike = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: Array<unknown>) {
      const stmt = db.prepare(query);
      const normalized = bindings.map((b) =>
        b === undefined ? null : (b as string | number | Uint8Array | null),
      );
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = stmt.all(...normalized) as Array<T>;
        return { toArray: () => rows };
      }
      stmt.run(...normalized);
      return { toArray: () => [] as Array<T> };
    },
  };
  return { db, sql };
}

function insertThread(
  sql: ThreadAccessSqlLike,
  input: {
    readonly threadId: string;
    readonly ownerUserId?: string | null;
    readonly accessMode?: string;
    readonly prewarmedOnly?: number;
    readonly deletedAt?: number | null;
    readonly updatedAt?: number;
  },
): void {
  const now = input.updatedAt ?? FIXED_EPOCH_MS;
  sql.exec(
    `INSERT INTO thread_registry (
       thread_id, project_id, sandbox_id, prewarmed_only,
       created_by_user_id, access_mode, deleted_at, created_at, updated_at
     ) VALUES (?, 'prj_1', ?, ?, ?, ?, ?, ?, ?)`,
    input.threadId,
    `dy7-pi-${input.threadId}`,
    input.prewarmedOnly ?? 0,
    input.ownerUserId ?? null,
    input.accessMode ?? "org_view",
    input.deletedAt ?? null,
    now,
    now,
  );
}

describe("resolveThreadAccessRole", () => {
  it("grants owner to the creator (or legacy null owner) when viewerCanWrite is true, else view", () => {
    expect(
      resolveThreadAccessRole({
        ownerUserId: "usr_alice",
        accessMode: "private",
        isCollaborator: false,
        viewerUserId: "usr_alice",
        viewerCanWrite: true,
      }),
    ).toBe("owner");

    expect(
      resolveThreadAccessRole({
        ownerUserId: "usr_alice",
        accessMode: "private",
        isCollaborator: false,
        viewerUserId: "usr_alice",
        viewerCanWrite: false,
      }),
    ).toBe("view");

    expect(
      resolveThreadAccessRole({
        ownerUserId: null,
        accessMode: "private",
        isCollaborator: false,
        viewerUserId: "usr_bob",
        viewerCanWrite: true,
      }),
    ).toBe("owner");

    expect(
      resolveThreadAccessRole({
        ownerUserId: null,
        accessMode: "org_view",
        isCollaborator: false,
        viewerUserId: "usr_bob",
        viewerCanWrite: false,
      }),
    ).toBe("view");
  });

  it("denies all non-owners on private threads even if listed as collaborator", () => {
    expect(
      resolveThreadAccessRole({
        ownerUserId: "usr_alice",
        accessMode: "private",
        isCollaborator: true,
        viewerUserId: "usr_bob",
        viewerCanWrite: true,
      }),
    ).toBe("none");
  });

  it("defaults org_view threads to view for non-owners and collaborate for explicit collaborators", () => {
    expect(
      resolveThreadAccessRole({
        ownerUserId: "usr_alice",
        accessMode: "org_view",
        isCollaborator: false,
        viewerUserId: "usr_bob",
        viewerCanWrite: true,
      }),
    ).toBe("view");

    expect(
      resolveThreadAccessRole({
        ownerUserId: "usr_alice",
        accessMode: "org_view",
        isCollaborator: true,
        viewerUserId: "usr_bob",
        viewerCanWrite: true,
      }),
    ).toBe("collaborate");
  });

  it("grants collaborate on org_collaborate threads to writable members and caps read-only viewers at view", () => {
    expect(
      resolveThreadAccessRole({
        ownerUserId: "usr_alice",
        accessMode: "org_collaborate",
        isCollaborator: false,
        viewerUserId: "usr_bob",
        viewerCanWrite: true,
      }),
    ).toBe("collaborate");

    expect(
      resolveThreadAccessRole({
        ownerUserId: "usr_alice",
        accessMode: "org_collaborate",
        isCollaborator: true,
        viewerUserId: "usr_viewer",
        viewerCanWrite: false,
      }),
    ).toBe("view");
  });
});

describe("ThreadAccessStore", () => {
  it("normalizes unknown or missing access modes to org_view", () => {
    expect(normalizeAccessMode("private")).toBe("private");
    expect(normalizeAccessMode("org_view")).toBe("org_view");
    expect(normalizeAccessMode("org_collaborate")).toBe("org_collaborate");
    expect(normalizeAccessMode("public")).toBe("org_view");
    expect(normalizeAccessMode(null)).toBe("org_view");
    expect(normalizeAccessMode(undefined)).toBe("org_view");
  });

  it("dedupes collaborators, excludes the owner, caps at 50, and supports removal", () => {
    const { sql } = createTestSql();
    const store = new ThreadAccessStore(sql);
    insertThread(sql, { threadId: "thr_1", ownerUserId: "usr_alice" });

    const oversized = [
      "usr_alice",
      "  usr_bob  ",
      "usr_bob",
      "",
      "   ",
      ...Array.from({ length: 65 }, (_, idx) => `usr_m_${idx}`),
    ];

    store.setThreadAccess("thr_1", {
      accessMode: "org_view",
      collaboratorUserIds: oversized,
      actingUserId: "usr_alice",
    });

    const collabs = store.getCollaboratorUserIds("thr_1");
    expect(collabs).toHaveLength(THREAD_MAX_COLLABORATORS);
    expect(collabs).not.toContain("usr_alice");
    expect(collabs[0]).toBe("usr_bob");
    expect(store.isCollaborator("thr_1", "usr_bob")).toBe(true);
    expect(store.isCollaborator("thr_1", "usr_alice")).toBe(false);

    // Replace collaborator list with a smaller set
    store.setThreadAccess("thr_1", {
      collaboratorUserIds: ["usr_carol"],
      actingUserId: "usr_alice",
    });
    expect(store.getCollaboratorUserIds("thr_1")).toEqual(["usr_carol"]);
    expect(store.isCollaborator("thr_1", "usr_bob")).toBe(false);
    expect(store.isCollaborator("thr_1", "usr_carol")).toBe(true);

    // Clean up all collaborators on delete
    store.deleteCollaboratorsForThread("thr_1");
    expect(store.getCollaboratorUserIds("thr_1")).toEqual([]);
  });

  it("lists and gets per-viewer summaries, filtering private threads and masking hidden metadata", () => {
    const { sql } = createTestSql();
    const store = new ThreadAccessStore(sql);

    insertThread(sql, {
      threadId: "thr_org_view",
      ownerUserId: "usr_alice",
      accessMode: "org_view",
      updatedAt: FIXED_EPOCH_MS + 3,
    });
    insertThread(sql, {
      threadId: "thr_private",
      ownerUserId: "usr_alice",
      accessMode: "private",
      updatedAt: FIXED_EPOCH_MS + 2,
    });
    insertThread(sql, {
      threadId: "thr_org_collab",
      ownerUserId: "usr_alice",
      accessMode: "org_collaborate",
      updatedAt: FIXED_EPOCH_MS + 1,
    });
    insertThread(sql, {
      threadId: "thr_deleted",
      ownerUserId: "usr_alice",
      deletedAt: FIXED_EPOCH_MS,
    });
    insertThread(sql, {
      threadId: "thr_prewarm",
      ownerUserId: "usr_alice",
      prewarmedOnly: 1,
    });

    store.setThreadAccess("thr_org_view", {
      collaboratorUserIds: ["usr_bob"],
      actingUserId: "usr_alice",
    });
    store.setThreadAccess("thr_private", {
      collaboratorUserIds: ["usr_bob"],
      actingUserId: "usr_alice",
    });

    const memberNames = new Map([
      ["usr_alice", "Alice"],
      ["usr_bob", "Bob"],
      ["usr_carol", "Carol"],
    ]);

    // Owner sees all 3 active threads as owner
    const aliceList = store.listThreadAccessForViewer("usr_alice", true, memberNames);
    expect(aliceList.map((a) => [a.threadId, a.myRole, a.accessMode])).toEqual([
      ["thr_org_view", "owner", "org_view"],
      ["thr_private", "owner", "private"],
      ["thr_org_collab", "owner", "org_collaborate"],
    ]);
    expect(aliceList[0]?.ownerDisplayName).toBe("Alice");

    // Bob (collaborator on thr_org_view, writable org member) does not see thr_private
    const bobList = store.listThreadAccessForViewer("usr_bob", true, memberNames);
    expect(bobList.map((a) => [a.threadId, a.myRole])).toEqual([
      ["thr_org_view", "collaborate"],
      ["thr_org_collab", "collaborate"],
    ]);

    // Carol (writable org member, not explicit collaborator) sees org_view as view, org_collaborate as collaborate
    const carolList = store.listThreadAccessForViewer("usr_carol", true, memberNames);
    expect(carolList.map((a) => [a.threadId, a.myRole])).toEqual([
      ["thr_org_view", "view"],
      ["thr_org_collab", "collaborate"],
    ]);

    // Read-only org viewer is capped at view even on org_collaborate and explicit collaborator threads
    const viewerList = store.listThreadAccessForViewer("usr_bob", false, memberNames);
    expect(viewerList.map((a) => [a.threadId, a.myRole])).toEqual([
      ["thr_org_view", "view"],
      ["thr_org_collab", "view"],
    ]);

    // Direct lookup on private thread for non-owner returns myRole: "none" with masked collaborators
    const bobPrivate = store.getThreadAccessForViewer("thr_private", "usr_bob", true, memberNames);
    expect(bobPrivate).toEqual({
      threadId: "thr_private",
      ownerUserId: null,
      ownerDisplayName: null,
      accessMode: "private",
      collaboratorUserIds: [],
      collaboratorTeamIds: [],
      myRole: "none",
    });
    expect(
      store.getThreadAccessForViewer("thr_deleted", "usr_alice", true, memberNames),
    ).toBeNull();
    expect(store.isThreadVisibleToViewer("thr_private", "usr_alice")).toBe(true);
    expect(store.isThreadVisibleToViewer("thr_private", "usr_bob")).toBe(false);
    expect(
      isRowVisibleToViewer({ access_mode: "private", created_by_user_id: "usr_alice" }, "usr_bob"),
    ).toBe(false);
    expect(
      isRowVisibleToViewer(
        { access_mode: "private", created_by_user_id: "usr_alice" },
        "usr_alice",
      ),
    ).toBe(true);
    expect(store.getPrivateThreadOwners(["thr_private", "thr_org_view", "thr_deleted"])).toEqual(
      new Map([["thr_private", "usr_alice"]]),
    );
  });

  it("atomically claims ownership on legacy null-owner threads when updating access to private", () => {
    const { sql } = createTestSql();
    const store = new ThreadAccessStore(sql);
    const memberNames = new Map([
      ["usr_alice", "Alice"],
      ["usr_bob", "Bob"],
    ]);

    insertThread(sql, {
      threadId: "thr_legacy",
      ownerUserId: null,
      accessMode: "org_view",
    });

    store.setThreadAccess("thr_legacy", {
      accessMode: "private",
      collaboratorUserIds: ["usr_alice", "usr_bob"],
      actingUserId: "usr_alice",
    });

    // Alice claimed ownership and is excluded from collaborators; Bob is hidden from the private thread.
    const aliceAccess = store.getThreadAccessForViewer(
      "thr_legacy",
      "usr_alice",
      true,
      memberNames,
    );
    expect(aliceAccess).toEqual({
      threadId: "thr_legacy",
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice",
      accessMode: "private",
      collaboratorUserIds: ["usr_bob"],
      collaboratorTeamIds: [],
      myRole: "owner",
    });

    const bobAccess = store.getThreadAccessForViewer("thr_legacy", "usr_bob", true, memberNames);
    expect(bobAccess?.myRole).toBe("none");
    expect(store.isThreadVisibleToViewer("thr_legacy", "usr_bob")).toBe(false);
    expect(store.isThreadVisibleToViewer("thr_legacy", "usr_alice")).toBe(true);
  });

  it("grants collaborate access via collaboratorTeamIds when viewer belongs to a matching team", () => {
    const { sql } = createTestSql();
    const store = new ThreadAccessStore(sql);
    const memberNames = new Map([
      ["gh:1", "Alice"],
      ["gh:2", "Bob"],
    ]);

    insertThread(sql, {
      threadId: "thr_team",
      ownerUserId: "gh:1",
      accessMode: "org_view",
    });

    store.setThreadAccess("thr_team", {
      collaboratorTeamIds: ["gh_team_10", "gh_team_10", "  gh_team_20  "],
      actingUserId: "gh:1",
    });

    expect(store.getCollaboratorTeamIds("thr_team")).toEqual(["gh_team_10", "gh_team_20"]);
    expect(store.isCollaborator("thr_team", "gh:2", ["gh_team_20"])).toBe(true);
    expect(store.isCollaborator("thr_team", "gh:2", ["gh_team_99"])).toBe(false);

    const bobWithTeam = store.getThreadAccessForViewer("thr_team", "gh:2", true, memberNames, [
      "gh_team_20",
    ]);
    expect(bobWithTeam?.myRole).toBe("collaborate");
    expect(bobWithTeam?.collaboratorTeamIds).toEqual(["gh_team_10", "gh_team_20"]);

    const bobWithoutTeam = store.getThreadAccessForViewer("thr_team", "gh:2", true, memberNames, [
      "gh_team_99",
    ]);
    expect(bobWithoutTeam?.myRole).toBe("view");

    // Read-only viewer stays view even with matching team
    const readOnlyWithTeam = store.getThreadAccessForViewer(
      "thr_team",
      "gh:2",
      false,
      memberNames,
      ["gh_team_10"],
    );
    expect(readOnlyWithTeam?.myRole).toBe("view");

    store.deleteCollaboratorsForThread("thr_team");
    expect(store.getCollaboratorTeamIds("thr_team")).toEqual([]);
  });
});
