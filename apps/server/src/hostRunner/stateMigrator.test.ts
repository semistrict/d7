// oxlint-disable effecttsgo/node-builtin-import -- StateMigrator tests seed real SQLite files and verify gzip uploads and atomic checkpoints.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HostId,
  MigrationShellBatchRequest,
  MigrationThreadBundle,
} from "@t3tools/contracts/hostRunner";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runCliWith } from "../binCli.ts";
import { StateMigrator } from "./StateMigrator.ts";

function createSeededStateDb(dbPath: string, nowMs: number): void {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        scripts_json TEXT NOT NULL,
        default_model_selection_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT
      );

      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        default_provider TEXT NOT NULL,
        runtime_mode TEXT NOT NULL,
        interaction_mode TEXT NOT NULL,
        active_provider_thread_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        provider TEXT NOT NULL,
        provider_thread_id TEXT,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        completed_at TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE orchestration_v2_projection_nodes (
        node_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        parent_node_id TEXT,
        root_node_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_thread_id TEXT,
        provider_turn_id TEXT,
        runtime_request_id TEXT,
        checkpoint_scope_id TEXT,
        started_at TEXT,
        completed_at TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        node_id TEXT,
        role TEXT NOT NULL,
        streaming INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        node_id TEXT,
        provider_thread_id TEXT,
        provider_turn_id TEXT,
        parent_item_id TEXT,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE orchestration_v2_projection_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        run_id TEXT,
        node_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        ordinal_within_scope INTEGER NOT NULL,
        app_run_ordinal INTEGER,
        status TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE orchestration_v2_projection_plans (
        plan_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        node_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE orchestration_v2_projection_provider_sessions (
        provider_session_id TEXT PRIMARY KEY,
        thread_id TEXT,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        model TEXT,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);

    const isoAgo = (daysAgo: number) =>
      DateTime.formatIso(DateTime.makeUnsafe(nowMs - daysAgo * 86_400_000));

    db.prepare(
      `INSERT INTO projection_projects
       (project_id, title, workspace_root, scripts_json, default_model_selection_json, created_at, updated_at, archived_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("proj_alpha", "Alpha Repo", "/work/alpha", "[]", null, isoAgo(90), isoAgo(1), null, null);

    const insertThread = db.prepare(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
       VALUES (?, ?, ?, 'claude', 'full-access', 'default', NULL, ?, ?, ?, ?, ?)`,
    );

    // 1. Active unsettled thread with a running run (highest priority).
    insertThread.run(
      "thr_active_running",
      "proj_alpha",
      "Active Running Thread",
      isoAgo(2),
      isoAgo(0.1),
      null,
      null,
      JSON.stringify({ worktreePath: "/work/alpha/wt-active" }),
    );
    // 2. Recent settled thread (within 30 days, tier 2).
    insertThread.run(
      "thr_recent_settled",
      "proj_alpha",
      "Recent Settled Thread",
      isoAgo(10),
      isoAgo(5),
      null,
      null,
      JSON.stringify({ settledAt: isoAgo(5) }),
    );
    // 3. Old archived thread (> 60 days old) with oversized tool output (> 4 KiB) to test compaction.
    insertThread.run(
      "thr_old_archived",
      "proj_alpha",
      "Old Archived Thread",
      isoAgo(80),
      isoAgo(60),
      isoAgo(59),
      null,
      JSON.stringify({ settledAt: isoAgo(60) }),
    );

    const insertRun = db.prepare(
      `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
       VALUES (?, ?, ?, 'claude', NULL, ?, ?, ?, ?)`,
    );
    insertRun.run("run_1", "thr_active_running", 1, "running", isoAgo(0.1), null, "{}");
    insertRun.run("run_2", "thr_recent_settled", 1, "completed", isoAgo(5), isoAgo(5), "{}");
    insertRun.run("run_3", "thr_old_archived", 1, "completed", isoAgo(60), isoAgo(60), "{}");

    const hugeOutput = "X".repeat(12_000);
    const insertNode = db.prepare(
      `INSERT INTO orchestration_v2_projection_nodes
       (node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, started_at, completed_at, payload_json)
       VALUES (?, ?, ?, NULL, ?, 'tool', 'completed', ?, ?, ?)`,
    );
    insertNode.run(
      "node_active",
      "thr_active_running",
      "run_1",
      "node_active",
      isoAgo(0.1),
      null,
      JSON.stringify({ toolName: "bash", summary: "live tool", stdout: hugeOutput }),
    );
    insertNode.run(
      "node_old",
      "thr_old_archived",
      "run_3",
      "node_old",
      isoAgo(60),
      isoAgo(60),
      JSON.stringify({ toolName: "bash", summary: "old node summary", stdout: hugeOutput }),
    );

    const insertMsg = db.prepare(
      `INSERT INTO orchestration_v2_projection_messages
       (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    );
    insertMsg.run(
      "msg_1",
      "thr_active_running",
      "run_1",
      "node_active",
      "user",
      isoAgo(0.1),
      isoAgo(0.1),
      JSON.stringify({ text: "Please finish the host runner" }),
    );
    insertMsg.run(
      "msg_old",
      "thr_old_archived",
      "run_3",
      "node_old",
      "assistant",
      isoAgo(60),
      isoAgo(60),
      JSON.stringify({
        text: "Preserved full message even when steps are compacted: " + "M".repeat(6_000),
      }),
    );

    const insertTurnItem = db.prepare(
      `INSERT INTO orchestration_v2_projection_turn_items
       (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
       VALUES (?, ?, ?, ?, ?, 'command_execution', 'completed', ?, ?)`,
    );
    insertTurnItem.run(
      "item_active",
      "thr_active_running",
      "run_1",
      "node_active",
      1,
      isoAgo(0.1),
      JSON.stringify({ command: "pnpm test", summary: "active test", output: hugeOutput }),
    );
    insertTurnItem.run(
      "item_old",
      "thr_old_archived",
      "run_3",
      "node_old",
      1,
      isoAgo(60),
      JSON.stringify({ command: "cat big.log", summary: "old tool summary", output: hugeOutput }),
    );

    db.prepare(
      `INSERT INTO orchestration_v2_projection_checkpoints
       (checkpoint_id, thread_id, scope_id, run_id, node_id, ordinal_within_scope, status, captured_at, payload_json)
       VALUES (?, ?, ?, ?, ?, 1, 'captured', ?, ?)`,
    ).run(
      "cp_old",
      "thr_old_archived",
      "scope_1",
      "run_3",
      "node_old",
      isoAgo(60),
      JSON.stringify({ ref: "refs/d7/checkpoints/old", note: "preserved" }),
    );

    db.prepare(
      `INSERT INTO orchestration_v2_projection_plans
       (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
       VALUES (?, ?, ?, ?, 'implementation', 'completed', ?)`,
    ).run(
      "plan_old",
      "thr_old_archived",
      "run_3",
      "node_old",
      JSON.stringify({ title: "Preserved Plan", markdown: "Plan body" }),
    );

    db.prepare(
      `INSERT INTO orchestration_v2_projection_provider_sessions
       (provider_session_id, thread_id, provider, status, model, updated_at, payload_json)
       VALUES (?, ?, 'claude', 'idle', 'claude-sonnet', ?, ?)`,
    ).run("ps_old", "thr_old_archived", isoAgo(60), JSON.stringify({ nativeId: "abc" }));
  } finally {
    db.close();
  }
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await NodeFSP.readFile(filePath);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

describe("StateMigrator (read-only statev2.sqlite -> ThreadDO/ShellDO)", () => {
  const tempDirs: Array<string> = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("inspects DB read-only, exports shell in chunks, orders active-first, compacts old steps, gzips uploads, resumes cleanly, prioritizes threads, and detects verify mismatches", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-migrator-"));
    tempDirs.push(tmpDir);
    const dbPath = NodePath.join(tmpDir, "statev2.sqlite");
    const progressFilePath = NodePath.join(tmpDir, "progress.json");
    const nowMs = Date.parse("2027-01-01T12:00:00.000Z");

    createSeededStateDb(dbPath, nowMs);
    const initialDbSha = await sha256File(dbPath);

    const migrator = new StateMigrator();
    const hostId = "macbook-migrate" as HostId;
    const token = "secret-migrate-token";
    const cloudOrigin = "https://cloud.d7.test";

    // 1. Inspect counts accurately.
    const inspection = await migrator.inspect(dbPath);
    expect(inspection.projectCount).toBe(1);
    expect(inspection.threadCount).toBe(3);
    expect(inspection.messageCount).toBe(2);
    expect(inspection.turnItemCount).toBe(2);
    expect(inspection.activeThreadCount).toBe(2);
    expect(inspection.dbSizeBytes).toBeGreaterThan(0);

    // 2. Shell migration chunks projects and thread headers with D7-Host auth.
    const shellBatches: Array<MigrationShellBatchRequest> = [];
    const shellRes = await migrator.migrateShell({
      dbPath,
      cloudOrigin,
      hostId,
      token,
      chunkSize: 2,
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe("https://cloud.d7.test/api/dockyard/v2/migrate/shell");
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBe(`D7-Host ${token}`);
        const body = JSON.parse(String(init?.body)) as MigrationShellBatchRequest;
        shellBatches.push(body);
        return Response.json({
          importedProjects: body.projects.length,
          importedThreads: body.threads.length,
        });
      },
    });
    expect(shellRes).toEqual({
      batches: 2,
      importedProjects: 1,
      importedThreads: 3,
      dryRun: false,
    });
    expect(shellBatches).toHaveLength(2);
    expect(shellBatches[0]?.projects).toHaveLength(1);
    expect(shellBatches[0]?.threads).toHaveLength(2);
    expect(shellBatches[1]?.threads).toHaveLength(1);

    // 3. Dry-run makes zero network calls and writes no progress file.
    let dryRunFetchCalls = 0;
    const dryRunRes = await migrator.migrateThreads({
      dbPath,
      cloudOrigin,
      hostId,
      token,
      progressFilePath,
      compactOldSteps: true,
      dryRun: true,
      nowMs,
      fetchImpl: async () => {
        dryRunFetchCalls += 1;
        return Response.json({ ok: true });
      },
    });
    expect(dryRunFetchCalls).toBe(0);
    expect(dryRunRes.dryRun).toBe(true);
    expect(dryRunRes.total).toBe(3);
    expect(dryRunRes.uploaded).toBe(0);
    expect(dryRunRes.order).toEqual([
      "thr_active_running",
      "thr_recent_settled",
      "thr_old_archived",
    ]);
    await expect(NodeFSP.access(progressFilePath)).rejects.toThrow();

    // 4. Real upload with concurrency=1 to observe deterministic active-first order + gzip + compaction.
    const uploadedBundles = new Map<string, MigrationThreadBundle>();
    const uploadOrder: Array<string> = [];
    const firstRun = await migrator.migrateThreads({
      dbPath,
      cloudOrigin,
      hostId,
      token,
      progressFilePath,
      concurrency: 1,
      compactOldSteps: true,
      nowMs,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBe(`D7-Host ${token}`);
        expect(headers.get("Content-Encoding")).toBe("gzip");
        const rawBody = init?.body as Uint8Array;
        const gunzipped = NodeZlib.gunzipSync(rawBody).toString("utf8");
        const bundle = JSON.parse(gunzipped) as MigrationThreadBundle;
        expect(headers.get("X-D7-Bundle-Digest")).toBe(bundle.digest);
        expect(url).toBe(
          `https://cloud.d7.test/api/dockyard/v2/migrate/thread/${encodeURIComponent(bundle.threadId)}`,
        );
        uploadOrder.push(bundle.threadId);
        uploadedBundles.set(bundle.threadId, bundle);
        return Response.json({
          threadId: bundle.threadId,
          status: "imported",
          digest: bundle.digest,
        });
      },
    });
    expect(firstRun.uploaded).toBe(3);
    expect(firstRun.skipped).toBe(0);
    expect(firstRun.failed).toEqual([]);
    expect(uploadOrder).toEqual(["thr_active_running", "thr_recent_settled", "thr_old_archived"]);

    // Verify active thread kept full tool output; old archived thread compacted >4 KiB tool outputs
    // while preserving messages, checkpoints, plans, and providerSessions intact!
    const activeBundle = uploadedBundles.get("thr_active_running")!;
    expect(activeBundle.compactedOldSteps).toBe(false);
    expect(String(activeBundle.turnItems[0]?.payload_json).length).toBeGreaterThan(10_000);

    const oldBundle = uploadedBundles.get("thr_old_archived")!;
    expect(oldBundle.compactedOldSteps).toBe(true);
    expect(
      Buffer.byteLength(String(oldBundle.turnItems[0]?.payload_json), "utf8"),
    ).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(String(oldBundle.nodes[0]?.payload_json), "utf8")).toBeLessThanOrEqual(
      4096,
    );
    expect(String(oldBundle.turnItems[0]?.payload_json)).toContain("old tool summary");
    expect(String(oldBundle.messages[0]?.payload_json).length).toBeGreaterThan(6_000);
    expect(oldBundle.checkpoints).toHaveLength(1);
    expect(oldBundle.plans).toHaveLength(1);
    expect(oldBundle.providerSessions).toHaveLength(1);

    // 5. Resumable re-run skips all already-uploaded threads whose digest hasn't changed.
    let secondRunUploads = 0;
    const secondRun = await migrator.migrateThreads({
      dbPath,
      cloudOrigin,
      hostId,
      token,
      progressFilePath,
      compactOldSteps: true,
      nowMs,
      fetchImpl: async () => {
        secondRunUploads += 1;
        return Response.json({ ok: true });
      },
    });
    expect(secondRunUploads).toBe(0);
    expect(secondRun.uploaded).toBe(0);
    expect(secondRun.skipped).toBe(3);

    // 6. prioritizeThread() bumps a clicked thread to the front of the queue mid-flight!
    const freshMigrator = new StateMigrator();
    const prioritizedOrder: Array<string> = [];
    const prioritizedRun = await freshMigrator.migrateThreads({
      dbPath,
      cloudOrigin,
      hostId,
      token,
      concurrency: 1,
      nowMs,
      fetchImpl: async (input, init) => {
        const threadId = decodeURIComponent(String(input).split("/").pop()!);
        prioritizedOrder.push(threadId);
        // While the 1st thread (`thr_active_running`) is uploading, bump `thr_old_archived` ahead of `thr_recent_settled`.
        if (threadId === "thr_active_running") {
          freshMigrator.prioritizeThread("thr_old_archived" as ThreadId);
        }
        const gunzipped = NodeZlib.gunzipSync(init?.body as Uint8Array).toString("utf8");
        const bundle = JSON.parse(gunzipped) as MigrationThreadBundle;
        return Response.json({ threadId, status: "imported", digest: bundle.digest });
      },
    });
    expect(prioritizedRun.uploaded).toBe(3);
    expect(prioritizedOrder).toEqual([
      "thr_active_running",
      "thr_old_archived",
      "thr_recent_settled",
    ]);

    // 7. verify() detects matched, mismatched, and missing threads accurately.
    const verifyRes = await migrator.verify({
      dbPath,
      cloudOrigin,
      hostId,
      token,
      progressFilePath,
      compactOldSteps: true,
      nowMs,
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBe(`D7-Host ${token}`);
        const threadId = decodeURIComponent(String(input).split("/").pop()!);
        if (threadId === "thr_active_running") {
          const expected = uploadedBundles.get(threadId)!;
          return Response.json({
            threadId,
            present: true,
            digest: expected.digest,
            messageCount: expected.messages.length,
            turnItemCount: expected.turnItems.length,
            runCount: expected.runs.length,
          });
        }
        if (threadId === "thr_recent_settled") {
          return Response.json({
            threadId,
            present: true,
            digest: "0000000000000000000000000000000000000000000000000000000000000000",
            messageCount: 0,
            turnItemCount: 0,
            runCount: 1,
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    expect(verifyRes.total).toBe(3);
    expect(verifyRes.matched).toBe(1);
    expect(verifyRes.mismatched).toBe(1);
    expect(verifyRes.missing).toBe(1);
    expect(verifyRes.mismatchedThreads.map((t) => t.threadId)).toEqual(["thr_recent_settled"]);
    expect(verifyRes.missingThreads).toEqual(["thr_old_archived"]);

    // 8. Prove source statev2.sqlite was NEVER mutated!
    const finalDbSha = await sha256File(dbPath);
    expect(finalDbSha).toBe(initialDbSha);
  });

  effectIt.live(
    "registers `t3 host`, `t3 host start`, and `t3 host migrate` subcommands in the CLI",
    () => {
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCryptoLayer.layer,
        NetService.layer,
        FetchHttpClient.layer,
      );
      return Effect.forEach(
        [
          ["host", "--help"],
          ["host", "start", "--help"],
          ["host", "migrate", "--help"],
        ],
        (args) => runCliWith(args, { version: "0.0.0" }),
      ).pipe(Effect.provide(layer));
    },
  );
});
