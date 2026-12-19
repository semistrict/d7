import * as NodeSqlite from "node:sqlite";
import { createRegistry } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  THREAD_ACCESS_MIGRATION_STATEMENTS,
  ThreadAccessStore,
} from "../durable-objects/thread-access-store.ts";
import {
  WORKSTREAM_MIGRATION_STATEMENTS,
  WorkstreamStore,
  detectTrackNeedsHuman,
  parseTrackSummaryFromShell,
  type WorkstreamSqlLike,
} from "../durable-objects/workstream-store.ts";
import {
  WORKSTREAM_BRIEF_MAX_CHARS,
  WORKSTREAM_GOAL_MAX_CHARS,
  WORKSTREAM_ITEM_BODY_MAX_CHARS,
  WORKSTREAM_ITEM_EVIDENCE_MAX_CHARS,
  WORKSTREAM_MAX_ITEMS,
  WORKSTREAM_TITLE_MAX_CHARS,
  type WorkstreamDetail,
  type WorkstreamItemRecord,
  type WorkstreamSummary,
} from "./workstream-types.ts";
import {
  WORKSTREAM_TOOL_NAMES,
  createWorkstreamToolsExtension,
  type WorkstreamToolHost,
} from "./workstream-tools.ts";

const FIXED_EPOCH_MS = 1_766_100_000_000;

function createTestSql(): {
  readonly db: NodeSqlite.DatabaseSync;
  readonly sql: WorkstreamSqlLike;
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
  for (const stmt of WORKSTREAM_MIGRATION_STATEMENTS) {
    db.exec(stmt);
  }
  for (const stmt of THREAD_ACCESS_MIGRATION_STATEMENTS) {
    db.exec(stmt);
  }
  const sql: WorkstreamSqlLike = {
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

function insertThreadRow(
  sql: WorkstreamSqlLike,
  input: {
    readonly threadId: string;
    readonly projectId?: string;
    readonly workstreamId?: string | null;
    readonly shell?: Record<string, unknown> | null;
    readonly createdByUserId?: string | null;
    readonly prewarmedOnly?: number;
    readonly deletedAt?: number | null;
    readonly updatedAt?: number;
  },
): void {
  const now = input.updatedAt ?? FIXED_EPOCH_MS;
  sql.exec(
    `INSERT INTO thread_registry (
       thread_id, project_id, sandbox_id, shell_json, prewarmed_only,
       created_by_user_id, workstream_id, deleted_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.threadId,
    input.projectId ?? "prj_1",
    `dy7-pi-${input.threadId}`,
    input.shell ? JSON.stringify(input.shell) : null,
    input.prewarmedOnly ?? 0,
    input.createdByUserId ?? null,
    input.workstreamId ?? null,
    input.deletedAt ?? null,
    now,
    now,
  );
}

describe("WorkstreamStore", () => {
  it("creates, updates, lists, and deletes workstreams while clamping caps and unlinking threads", () => {
    const { sql } = createTestSql();
    const store = new WorkstreamStore(sql);

    const created = store.createWorkstream({
      title: `  ${"A".repeat(250)}  `,
      goal: "G".repeat(1500),
      brief: "B".repeat(WORKSTREAM_BRIEF_MAX_CHARS + 500),
      template: "migration",
      projectId: "prj_core",
      defaultBranch: "main",
      createdByUserId: "usr_1",
      createdByName: "Alice",
      initialTasks: [
        "Set up schema",
        { title: "Migrate API", body: "Step 2", status: "in_progress" },
      ],
      initialChecks: ["All unit tests pass"],
    });

    expect(created.workstream.title.length).toBe(WORKSTREAM_TITLE_MAX_CHARS);
    expect(created.workstream.goal.length).toBe(WORKSTREAM_GOAL_MAX_CHARS);
    expect(created.workstream.brief.length).toBe(WORKSTREAM_BRIEF_MAX_CHARS);
    expect(created.workstream.template).toBe("migration");
    expect(created.items).toHaveLength(3);
    expect(created.items.filter((i) => i.kind === "task")).toHaveLength(2);
    expect(created.items.filter((i) => i.kind === "check")).toHaveLength(1);

    const updated = store.updateWorkstream(created.workstream.id, {
      title: "Zero-Downtime DB Migration",
      status: "paused",
    });
    expect(updated?.title).toBe("Zero-Downtime DB Migration");
    expect(updated?.status).toBe("paused");

    insertThreadRow(sql, {
      threadId: "thr_1",
      workstreamId: created.workstream.id,
      createdByUserId: "usr_1",
      shell: { title: "Worker 1", status: "running", branch: "feat/migrate" },
    });
    expect(store.countTracksForWorkstream(created.workstream.id)).toBe(1);

    const deleted = store.deleteWorkstream(created.workstream.id);
    expect(deleted).toBe(true);
    expect(store.deleteWorkstream(created.workstream.id)).toBe(false);
    expect(store.getWorkstreamDetail(created.workstream.id)).toBeNull();
    expect(store.getWorkstreamIdForThread("thr_1")).toBeNull();
    expect(store.listWorkstreams().workstreams).toHaveLength(0);
  });

  it("enforces item validation, default statuses, body/evidence caps, and the 200-item limit", () => {
    const { sql } = createTestSql();
    const store = new WorkstreamStore(sql);
    const { workstream } = store.createWorkstream({ title: "Cap Test" });

    expect(() => store.createWorkstream({ title: "   " })).toThrow(/title is required/i);
    expect(() =>
      store.createItem(workstream.id, { kind: "task", title: "Bad status", status: "invalid" }),
    ).toThrow(/Invalid task status/i);
    expect(() =>
      store.createItem(workstream.id, { kind: "check", title: "Bad check", status: "done" }),
    ).toThrow(/Invalid check status/i);

    const task = store.createItem(workstream.id, {
      kind: "task",
      title: "Implement store",
      body: "x".repeat(WORKSTREAM_ITEM_BODY_MAX_CHARS + 100),
      evidence: "e".repeat(WORKSTREAM_ITEM_EVIDENCE_MAX_CHARS + 100),
    });
    expect(task.status).toBe("todo");
    expect(task.body.length).toBe(WORKSTREAM_ITEM_BODY_MAX_CHARS);
    expect(task.evidence?.length).toBe(WORKSTREAM_ITEM_EVIDENCE_MAX_CHARS);

    const check = store.createItem(workstream.id, {
      kind: "check",
      title: "Typecheck clean",
    });
    expect(check.status).toBe("pending");

    const note = store.createItem(workstream.id, {
      kind: "note",
      title: "Decision: SQLite in DO",
    });
    expect(note.status).toBe("open");

    // Fill up to 200 items total (3 already created)
    for (let i = 3; i < WORKSTREAM_MAX_ITEMS; i++) {
      store.createItem(workstream.id, { kind: "note", title: `Note ${i}` });
    }
    expect(() =>
      store.createItem(workstream.id, { kind: "note", title: "Item 201 should fail" }),
    ).toThrow(/limit \(200\) reached/);
  });

  it("aggregates task, check, note, active track, and needsHuman counts accurately", () => {
    const { sql } = createTestSql();
    const store = new WorkstreamStore(sql);
    const { workstream } = store.createWorkstream({ title: "Multiplayer Workstreams" });

    const t1 = store.createItem(workstream.id, { kind: "task", title: "Backend", status: "done" });
    store.createItem(workstream.id, { kind: "task", title: "Frontend", status: "in_progress" });
    store.createItem(workstream.id, { kind: "check", title: "Lint", status: "passing" });
    store.createItem(workstream.id, { kind: "check", title: "E2E", status: "failing" });
    store.createItem(workstream.id, { kind: "check", title: "Perf", status: "pending" });
    store.createItem(workstream.id, { kind: "note", title: "Wire contract locked" });
    expect(t1.status).toBe("done");

    insertThreadRow(sql, {
      threadId: "thr_active",
      workstreamId: workstream.id,
      createdByUserId: "usr_a",
      shell: {
        title: "API Track",
        status: "running",
        branch: "feat/api",
        pendingRuntimeRequest: null,
        hasActionableProposedPlan: false,
      },
    });
    insertThreadRow(sql, {
      threadId: "thr_waiting",
      workstreamId: workstream.id,
      createdByUserId: "usr_b",
      shell: {
        title: "Approval Track",
        status: "waiting",
        branch: "feat/db",
        pendingRuntimeRequest: {
          id: "req_1",
          kind: "command_approval",
          createdAt: "2026-12-19T00:00:00.000Z",
        },
      },
    });
    insertThreadRow(sql, {
      threadId: "thr_idle",
      workstreamId: workstream.id,
      createdByUserId: "usr_a",
      shell: { title: "Done Track", status: "completed", branch: null },
    });
    // Deleted and prewarmed rows must be ignored
    insertThreadRow(sql, {
      threadId: "thr_deleted",
      workstreamId: workstream.id,
      deletedAt: FIXED_EPOCH_MS,
      shell: { title: "Deleted", status: "running" },
    });
    insertThreadRow(sql, {
      threadId: "thr_prewarm",
      workstreamId: workstream.id,
      prewarmedOnly: 1,
      shell: { title: "Prewarm", status: "idle" },
    });

    const memberNames = new Map([
      ["usr_a", "Alice"],
      ["usr_b", "Bob"],
    ]);
    const summary = store.getWorkstreamSummary(workstream.id, memberNames);
    expect(summary).not.toBeNull();
    expect(summary?.trackCount).toBe(3);
    expect(summary?.activeTrackCount).toBe(2);
    expect(summary?.needsHumanCount).toBe(1);
    expect(summary?.taskCounts).toEqual({ total: 2, done: 1 });
    expect(summary?.checkCounts).toEqual({ total: 3, passing: 1, failing: 1 });
    expect(summary?.noteCount).toBe(1);

    const tracks = store.listTracksForWorkstream(workstream.id, memberNames);
    expect(tracks.find((t) => t.threadId === "thr_waiting")?.createdByName).toBe("Bob");
    expect(tracks.find((t) => t.threadId === "thr_waiting")?.needsHuman).toBe(true);
    expect(tracks.find((t) => t.threadId === "thr_active")?.needsHuman).toBe(false);

    // Link and unlink transitions
    insertThreadRow(sql, {
      threadId: "thr_unlinked",
      shell: { title: "Existing", status: "idle" },
    });
    const linkRes = store.linkThread("thr_unlinked", workstream.id);
    expect(linkRes).toEqual({
      previousWorkstreamId: null,
      workstreamId: workstream.id,
      found: true,
    });
    expect(store.countTracksForWorkstream(workstream.id)).toBe(4);

    const unlinkRes = store.linkThread("thr_unlinked", null);
    expect(unlinkRes).toEqual({
      previousWorkstreamId: workstream.id,
      workstreamId: null,
      found: true,
    });
    expect(store.countTracksForWorkstream(workstream.id)).toBe(3);
  });

  it("detects needsHuman across OrchestrationV2ThreadShell and legacy approval fields", () => {
    expect(detectTrackNeedsHuman(null)).toBe(false);
    expect(
      detectTrackNeedsHuman({
        status: "running",
        activityRunStatus: "running",
        pendingRuntimeRequest: null,
        hasActionableProposedPlan: false,
      }),
    ).toBe(false);
    expect(detectTrackNeedsHuman({ status: "waiting" })).toBe(false);
    expect(detectTrackNeedsHuman({ status: "running", activityRunStatus: "waiting" })).toBe(false);
    expect(
      detectTrackNeedsHuman({
        status: "running",
        pendingRuntimeRequest: { id: "r0", kind: "user_input", blocking: false },
      }),
    ).toBe(false);
    expect(
      detectTrackNeedsHuman({
        status: "running",
        pendingRuntimeRequest: { id: "r1", kind: "user_input", createdAt: "2026-12-19T00:00:00Z" },
      }),
    ).toBe(true);
    expect(detectTrackNeedsHuman({ status: "idle", hasActionableProposedPlan: true })).toBe(true);
    expect(detectTrackNeedsHuman({ status: "idle", pendingGuestMessageCount: 1 })).toBe(true);

    const parsed = parseTrackSummaryFromShell({
      threadId: "thr_x",
      workstreamId: "ws_1",
      projectId: "unknown",
      shell: {
        title: "Refactor Auth",
        status: "running",
        pendingRuntimeRequest: { id: "req_1", kind: "approval", blocking: true },
        branch: "feat/auth",
        projectId: "prj_real",
        updatedAt: "2026-12-19T05:00:00.000Z",
      },
      createdByUserId: "usr_1",
      createdByName: "Alice",
      fallbackUpdatedAtMs: 0,
    });
    expect(parsed).toEqual({
      threadId: "thr_x",
      workstreamId: "ws_1",
      projectId: "prj_real",
      title: "Refactor Auth",
      status: "running",
      branch: "feat/auth",
      needsHuman: true,
      createdByUserId: "usr_1",
      createdByName: "Alice",
      updatedAt: "2026-12-19T05:00:00.000Z",
      accessMode: "org_view",
      myRole: "view",
    });
  });

  it("populates accessMode/myRole on workstream tracks and filters private tracks per viewer", () => {
    const { sql } = createTestSql();
    const store = new WorkstreamStore(sql);
    const accessStore = new ThreadAccessStore(sql);
    const { workstream } = store.createWorkstream({ title: "Access Filtering" });

    insertThreadRow(sql, {
      threadId: "thr_view",
      workstreamId: workstream.id,
      createdByUserId: "usr_alice",
      shell: { title: "Org View Track", status: "running" },
    });
    insertThreadRow(sql, {
      threadId: "thr_priv",
      workstreamId: workstream.id,
      createdByUserId: "usr_alice",
      shell: { title: "Private Track", status: "running" },
    });
    accessStore.setThreadAccess("thr_priv", {
      accessMode: "private",
      actingUserId: "usr_alice",
    });
    accessStore.setThreadAccess("thr_view", {
      collaboratorUserIds: ["usr_bob"],
      actingUserId: "usr_alice",
    });

    const memberNames = new Map([["usr_alice", "Alice"]]);
    const aliceTracks = store.listTracksForWorkstream(workstream.id, memberNames, {
      userId: "usr_alice",
      canWrite: true,
    });
    expect(
      aliceTracks
        .map((t) => [t.threadId, t.accessMode, t.myRole])
        .sort((a, b) => a[0]!.localeCompare(b[0]!)),
    ).toEqual([
      ["thr_priv", "private", "owner"],
      ["thr_view", "org_view", "owner"],
    ]);

    const bobTracks = store.listTracksForWorkstream(workstream.id, memberNames, {
      userId: "usr_bob",
      canWrite: true,
    });
    expect(bobTracks.map((t) => [t.threadId, t.accessMode, t.myRole])).toEqual([
      ["thr_view", "org_view", "collaborate"],
    ]);

    const carolTracks = store.listTracksForWorkstream(workstream.id, memberNames, {
      userId: "usr_carol",
      canWrite: true,
    });
    expect(carolTracks.map((t) => [t.threadId, t.accessMode, t.myRole])).toEqual([
      ["thr_view", "org_view", "view"],
    ]);
  });
});

describe("createWorkstreamToolsExtension", () => {
  it("registers all 5 workstream tools and executes them against the host", async () => {
    const sampleSummary: WorkstreamSummary = {
      id: "ws_demo",
      title: "Ship Workstreams",
      goal: "Parallel multiplayer agents",
      template: "feature",
      status: "active",
      projectId: "prj_1",
      defaultBranch: "main",
      brief: "Detailed brief",
      createdByUserId: "usr_1",
      createdByName: "Alice",
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      trackCount: 1,
      activeTrackCount: 1,
      needsHumanCount: 0,
      taskCounts: { total: 1, done: 0 },
      checkCounts: { total: 1, passing: 1, failing: 0 },
      noteCount: 1,
    };
    const sampleItem: WorkstreamItemRecord = {
      id: "wsi_1",
      workstreamId: "ws_demo",
      kind: "task",
      title: "Build backend",
      body: "",
      status: "in_progress",
      threadId: "thr_parent",
      assigneeUserId: null,
      assigneeName: null,
      evidence: null,
      author: { kind: "agent", threadId: "thr_parent", displayName: "Orchestrator" },
      position: 0,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    };
    const sampleDetail: WorkstreamDetail = {
      workstream: sampleSummary,
      items: [sampleItem],
      tracks: [],
    };

    const host: WorkstreamToolHost = {
      getWorkstreamId: () => "ws_demo",
      getThreadId: () => "thr_parent",
      getWorkstream: vi.fn(async () => sampleDetail),
      upsertTask: vi.fn(async () => ({ item: sampleItem, workstream: sampleSummary })),
      upsertCheck: vi.fn(async () => ({
        item: { ...sampleItem, kind: "check" as const, status: "passing" },
        workstream: sampleSummary,
      })),
      addNote: vi.fn(async () => ({
        item: { ...sampleItem, kind: "note" as const, status: "open" },
        workstream: sampleSummary,
      })),
      spawnTrack: vi.fn(async () => ({
        threadId: "thr_child",
        title: "Worker 1",
        branch: "feat/worker-1",
        workstreamId: "ws_demo",
      })),
    };

    const ext = createWorkstreamToolsExtension(host);
    const registry = createRegistry();
    registry.install(ext);

    const tools = ext.tools ?? [];
    const sections = ext.sections ?? [];
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toEqual([...WORKSTREAM_TOOL_NAMES]);
    expect(sections).toHaveLength(1);
    const promptText = sections[0]!.render({} as never, {} as never);
    expect(promptText).toContain("ws_demo");
    expect(promptText).toContain("workstream_spawn_track");

    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = {} as never;
    const signal = {} as never;

    const getRes = await byName.get("workstream_get")!.execute({} as never, ctx, signal);
    expect(getRes.isError).toBeFalsy();
    expect(host.getWorkstream).toHaveBeenCalledTimes(1);

    const taskRes = await byName
      .get("workstream_upsert_task")!
      .execute(
        { title: "Build backend", status: "in_progress", linkCurrentThread: true } as never,
        ctx,
        signal,
      );
    expect(taskRes.isError).toBeFalsy();
    expect(host.upsertTask).toHaveBeenCalledWith({
      title: "Build backend",
      status: "in_progress",
      linkCurrentThread: true,
    });

    const checkRes = await byName
      .get("workstream_upsert_check")!
      .execute(
        { title: "Tests pass", status: "passing", evidence: "24/24 passed" } as never,
        ctx,
        signal,
      );
    expect(checkRes.isError).toBeFalsy();

    const noteRes = await byName
      .get("workstream_add_note")!
      .execute({ title: "API ready", body: "All endpoints live" } as never, ctx, signal);
    expect(noteRes.isError).toBeFalsy();

    const spawnRes = await byName
      .get("workstream_spawn_track")!
      .execute(
        { title: "Worker 1", prompt: "Implement UI", branch: "feat/worker-1" } as never,
        ctx,
        signal,
      );
    expect(spawnRes.isError).toBeFalsy();
    expect(host.spawnTrack).toHaveBeenCalledWith({
      title: "Worker 1",
      prompt: "Implement UI",
      branch: "feat/worker-1",
    });

    // Error propagation check
    (host.spawnTrack as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      error: "Workstream track limit (12) reached.",
    });
    const errRes = await byName
      .get("workstream_spawn_track")!
      .execute({ title: "Worker 13", prompt: "Too many" } as never, ctx, signal);
    expect(errRes.isError).toBe(true);
  });
});
