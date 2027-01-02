// oxlint-disable effecttsgo/node-builtin-import -- StateMigrator reads local statev2.sqlite read-only and uploads gzipped thread bundles.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import * as DateTime from "effect/DateTime";

import type { IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HostId,
  MigrationShellBatchRequest,
  MigrationShellBatchResponse,
  MigrationSqlRow,
  MigrationThreadBundle,
  MigrationThreadVerifySummary,
  ShellProjectRecord,
  ShellThreadHeader,
  ShellThreadStatus,
} from "@t3tools/contracts/hostRunner";

const DEFAULT_SHELL_CHUNK_SIZE = 500;
const DEFAULT_COMPACT_OLDER_THAN_DAYS = 30;
const DEFAULT_MAX_UNCOMPACTED_PAYLOAD_BYTES = 4 * 1024;
const DEFAULT_CONCURRENCY = 4;
const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PREVIEW_CHARS = 240;

const COMPACT_KEEP_KEYS = new Set([
  "id",
  "type",
  "kind",
  "status",
  "title",
  "summary",
  "name",
  "toolName",
  "tool",
  "command",
  "exitCode",
  "error",
  "createdAt",
  "updatedAt",
  "startedAt",
  "completedAt",
  "ordinal",
  "role",
  "provider",
  "driver",
  "providerInstanceId",
  "model",
]);

export interface StateDbInspection {
  readonly projectCount: number;
  readonly threadCount: number;
  readonly messageCount: number;
  readonly turnItemCount: number;
  readonly dbSizeBytes: number;
  readonly activeThreadCount: number;
}

export interface BuildThreadBundleOptions {
  readonly compactOldSteps?: boolean;
  readonly compactOlderThanDays?: number;
  readonly maxUncompactedPayloadBytes?: number;
  readonly nowMs?: number;
  readonly projectWorkspaceRoots?: ReadonlyMap<string, string>;
}

export interface MigrateShellOptions {
  readonly dbPath: string;
  readonly cloudOrigin: string;
  readonly hostId: HostId;
  readonly token: string;
  readonly chunkSize?: number;
  readonly dryRun?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly onProgress?: (progress: {
    readonly batchIndex: number;
    readonly batchCount: number;
    readonly projectsSent: number;
    readonly threadsSent: number;
  }) => void;
}

export interface MigrateShellResult {
  readonly batches: number;
  readonly importedProjects: number;
  readonly importedThreads: number;
  readonly dryRun: boolean;
}

export interface MigrateThreadsOptions {
  readonly dbPath: string;
  readonly cloudOrigin: string;
  readonly hostId: HostId;
  readonly token: string;
  readonly progressFilePath?: string;
  readonly concurrency?: number;
  readonly compactOldSteps?: boolean;
  readonly compactOlderThanDays?: number;
  readonly dryRun?: boolean;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onThreadSettled?: (event: {
    readonly threadId: string;
    readonly outcome: "uploaded" | "skipped" | "dry_run" | "failed";
    readonly digest: string;
    readonly rawBytes: number;
    readonly compressedBytes: number;
    readonly compactedOldSteps: boolean;
    readonly error?: string;
  }) => void;
}

export interface MigrateThreadsResult {
  readonly total: number;
  readonly uploaded: number;
  readonly skipped: number;
  readonly failed: ReadonlyArray<{ readonly threadId: string; readonly error: string }>;
  readonly order: ReadonlyArray<string>;
  readonly totalRawBytes: number;
  readonly totalCompressedBytes: number;
  readonly dryRun: boolean;
}

export interface VerifyMigrationOptions {
  readonly dbPath: string;
  readonly cloudOrigin: string;
  readonly hostId: HostId;
  readonly token: string;
  readonly progressFilePath?: string;
  readonly concurrency?: number;
  readonly compactOldSteps?: boolean;
  readonly compactOlderThanDays?: number;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface MigrationVerifyResult {
  readonly total: number;
  readonly matched: number;
  readonly mismatched: number;
  readonly missing: number;
  readonly mismatchedThreads: ReadonlyArray<{
    readonly threadId: string;
    readonly expectedDigest: string;
    readonly remoteDigest: string | null;
  }>;
  readonly missingThreads: ReadonlyArray<string>;
}

interface CompletedThreadProgress {
  readonly digest: string;
  readonly uploadedAt: string;
  readonly bytesCompressed: number;
  readonly compactedOldSteps: boolean;
}

interface MigrationProgressState {
  readonly version: 1;
  readonly hostId: string;
  readonly dbPath: string;
  updatedAt: string;
  completedThreads: Record<string, CompletedThreadProgress>;
}

function openReadOnlyDb(dbPath: string): NodeSqlite.DatabaseSync {
  return new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
}

function tableExists(db: NodeSqlite.DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { readonly found?: number } | undefined;
  return row?.found === 1;
}

function countTableRows(
  db: NodeSqlite.DatabaseSync,
  tableName: string,
  whereClause?: string,
): number {
  if (!tableExists(db, tableName)) return 0;
  const sql = whereClause
    ? `SELECT COUNT(*) AS count FROM ${tableName} WHERE ${whereClause}`
    : `SELECT COUNT(*) AS count FROM ${tableName}`;
  const row = db.prepare(sql).get() as { readonly count?: number | bigint } | undefined;
  return Number(row?.count ?? 0);
}

function normalizeSqlValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("base64");
  }
  return value;
}

function normalizeSqlRow(raw: unknown): MigrationSqlRow {
  const out: Record<string, unknown> = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    out[key] = normalizeSqlValue(value);
  }
  return out;
}

function queryRows(
  db: NodeSqlite.DatabaseSync,
  tableName: string,
  sql: string,
  ...params: Array<NodeSqlite.SQLInputValue>
): Array<MigrationSqlRow> {
  if (!tableExists(db, tableName)) return [];
  const rows = db.prepare(sql).all(...params);
  return rows.map((row) => normalizeSqlRow(row));
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asIsoDateTime(value: unknown, fallback: string): IsoDateTime {
  const str = asNonEmptyString(value);
  return (str ?? fallback) as IsoDateTime;
}

function asNullableIsoDateTime(value: unknown): IsoDateTime | null {
  const str = asNonEmptyString(value);
  return str === null ? null : (str as IsoDateTime);
}

function normalizeShellStatus(rawStatus: unknown): ShellThreadStatus {
  if (typeof rawStatus !== "string") return "idle";
  const lower = rawStatus.trim().toLowerCase();
  if (
    lower === "working" ||
    lower === "running" ||
    lower === "queued" ||
    lower === "pending" ||
    lower === "in_progress"
  ) {
    return "working";
  }
  if (
    lower === "waiting" ||
    lower === "waiting_for_approval" ||
    lower === "waiting_for_input" ||
    lower === "waiting_for_children" ||
    lower === "blocked"
  ) {
    return "waiting";
  }
  if (lower === "failed" || lower === "error") {
    return "failed";
  }
  return "idle";
}

function extractMessagePreview(messageRow: MigrationSqlRow | undefined): string {
  if (!messageRow) return "";
  const payload = parseJsonObject(messageRow.payload_json);
  const candidates = [
    payload?.text,
    payload?.content,
    payload?.summary,
    payload?.message,
    messageRow.search_text,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const cleaned = candidate.replace(/\s+/g, " ").trim();
      if (cleaned.length > 0) {
        return cleaned.slice(0, MAX_PREVIEW_CHARS);
      }
    }
  }
  return "";
}

function deriveThreadStatus(
  threadPayload: Record<string, unknown> | null,
  latestRunStatus: string | null,
): ShellThreadStatus {
  if (latestRunStatus !== null) {
    const mapped = normalizeShellStatus(latestRunStatus);
    if (mapped !== "idle") return mapped;
  }
  if (threadPayload && typeof threadPayload.status === "string") {
    return normalizeShellStatus(threadPayload.status);
  }
  return "idle";
}

function deriveThreadWorkspacePath(
  threadPayload: Record<string, unknown> | null,
  projectId: string,
  projectWorkspaceRoots: ReadonlyMap<string, string>,
): string {
  const fromPayload =
    asNonEmptyString(threadPayload?.worktreePath) ?? asNonEmptyString(threadPayload?.workspacePath);
  if (fromPayload) return fromPayload;
  const fromProject = projectWorkspaceRoots.get(projectId);
  if (fromProject && fromProject.trim().length > 0) return fromProject.trim();
  return "/";
}

function loadProjectWorkspaceRootMap(db: NodeSqlite.DatabaseSync): Map<string, string> {
  const map = new Map<string, string>();
  if (!tableExists(db, "projection_projects")) return map;
  const rows = db
    .prepare("SELECT project_id, workspace_root FROM projection_projects")
    .all() as Array<{ readonly project_id?: unknown; readonly workspace_root?: unknown }>;
  for (const row of rows) {
    const id = asNonEmptyString(row.project_id);
    const root = asNonEmptyString(row.workspace_root);
    if (id && root) {
      map.set(id, root);
    }
  }
  return map;
}

function loadLatestRunStatusMap(db: NodeSqlite.DatabaseSync): Map<string, string> {
  const map = new Map<string, string>();
  if (!tableExists(db, "orchestration_v2_projection_runs")) return map;
  const rows = db
    .prepare(
      `SELECT thread_id, status
       FROM orchestration_v2_projection_runs
       ORDER BY thread_id ASC, ordinal ASC, run_id ASC`,
    )
    .all() as Array<{ readonly thread_id?: unknown; readonly status?: unknown }>;
  for (const row of rows) {
    const threadId = asNonEmptyString(row.thread_id);
    const status = asNonEmptyString(row.status);
    if (threadId && status) {
      map.set(threadId, status);
    }
  }
  return map;
}

function loadLatestMessagePreviewMap(db: NodeSqlite.DatabaseSync): Map<string, string> {
  const map = new Map<string, string>();
  if (!tableExists(db, "orchestration_v2_projection_messages")) return map;
  const rows = db
    .prepare(
      `SELECT thread_id, payload_json
       FROM orchestration_v2_projection_messages
       ORDER BY thread_id ASC, created_at ASC, message_id ASC`,
    )
    .all();
  for (const raw of rows) {
    const row = normalizeSqlRow(raw);
    const threadId = asNonEmptyString(row.thread_id);
    if (!threadId) continue;
    const preview = extractMessagePreview(row);
    if (preview.length > 0 || !map.has(threadId)) {
      map.set(threadId, preview);
    }
  }
  return map;
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJsonStringify(entryValue)}`)
    .join(",")}}`;
}

function computeCanonicalDigest(payload: unknown): string {
  return NodeCrypto.createHash("sha256").update(canonicalJsonStringify(payload)).digest("hex");
}

function compactPayloadJson(
  raw: string,
  maxBytes: number,
): { readonly value: string; readonly compacted: boolean } {
  const originalBytes = Buffer.byteLength(raw, "utf8");
  if (originalBytes <= maxBytes) {
    return { value: raw, compacted: false };
  }

  const parsed = parseJsonObject(raw);
  if (!parsed) {
    return {
      value: JSON.stringify({ _compacted: true, _originalBytes: originalBytes }),
      compacted: true,
    };
  }

  const compactObj: Record<string, unknown> = {
    _compacted: true,
    _originalBytes: originalBytes,
  };
  for (const [key, value] of Object.entries(parsed)) {
    if (!COMPACT_KEEP_KEYS.has(key)) continue;
    if (typeof value === "string") {
      compactObj[key] = value.length > 512 ? `${value.slice(0, 512)}…` : value;
    } else {
      const serialized = JSON.stringify(value);
      if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= 512) {
        compactObj[key] = value;
      }
    }
  }

  let encoded = JSON.stringify(compactObj);
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) {
    const summary = typeof parsed.summary === "string" ? parsed.summary.slice(0, 256) : undefined;
    encoded = JSON.stringify({
      _compacted: true,
      _originalBytes: originalBytes,
      ...(summary !== undefined ? { summary } : {}),
    });
  }
  return { value: encoded, compacted: true };
}

function compactStepRows(
  rows: ReadonlyArray<MigrationSqlRow>,
  maxBytes: number,
): { readonly rows: Array<MigrationSqlRow>; readonly compactedAny: boolean } {
  let compactedAny = false;
  const out = rows.map((row) => {
    const payload = row.payload_json;
    if (typeof payload !== "string") return row;
    const result = compactPayloadJson(payload, maxBytes);
    if (!result.compacted) return row;
    compactedAny = true;
    return {
      ...row,
      payload_json: result.value,
    };
  });
  return { rows: out, compactedAny };
}

function nowEpochMs(): number {
  return DateTime.toEpochMillis(DateTime.nowUnsafe());
}

function formatEpochIso(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildMigrateUrl(cloudOrigin: string, path: string): string {
  const base = cloudOrigin.endsWith("/") ? cloudOrigin : `${cloudOrigin}/`;
  return new URL(path.replace(/^\/+/, ""), base).toString();
}

async function readProgressFile(
  progressFilePath: string | undefined,
  hostId: string,
  dbPath: string,
): Promise<MigrationProgressState> {
  const empty: MigrationProgressState = {
    version: 1,
    hostId,
    dbPath,
    updatedAt: formatEpochIso(nowEpochMs()),
    completedThreads: {},
  };
  if (!progressFilePath) return empty;
  try {
    const raw = await NodeFSP.readFile(progressFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<MigrationProgressState>;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.completedThreads === "object" &&
      parsed.completedThreads !== null
    ) {
      return {
        version: 1,
        hostId,
        dbPath,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : empty.updatedAt,
        completedThreads: { ...parsed.completedThreads },
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
  return empty;
}

async function writeProgressFileAtomic(
  progressFilePath: string,
  state: MigrationProgressState,
): Promise<void> {
  const dir = NodePath.dirname(progressFilePath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = `${progressFilePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  state.updatedAt = formatEpochIso(nowEpochMs());
  await NodeFSP.writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await NodeFSP.rename(tmpPath, progressFilePath);
}

interface ThreadSortMeta {
  readonly threadId: string;
  readonly activeUnsettled: boolean;
  readonly liveRun: boolean;
  readonly recent: boolean;
  readonly archived: boolean;
  readonly deleted: boolean;
  readonly updatedMs: number;
}

function compareThreadPriority(a: ThreadSortMeta, b: ThreadSortMeta): number {
  const tier = (item: ThreadSortMeta): number => {
    if (item.activeUnsettled) return 0;
    if (!item.deleted && item.recent) return 1;
    if (!item.deleted && !item.archived) return 2;
    if (!item.deleted && item.archived) return 3;
    return 4;
  };
  const tierDiff = tier(a) - tier(b);
  if (tierDiff !== 0) return tierDiff;
  if (a.liveRun !== b.liveRun) return a.liveRun ? -1 : 1;
  if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
  return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
}

/**
 * Read-only, resumable migrator from local `statev2.sqlite` to Dockyard Cloud
 * (`/api/dockyard/v2/migrate/*`).
 */
export class StateMigrator {
  readonly #prioritizedBeforeStart: Array<string> = [];
  #activeQueue: Array<string> | null = null;

  /**
   * Inspects `statev2.sqlite` strictly read-only and returns high-level counts and file size.
   */
  async inspect(dbPath: string): Promise<StateDbInspection> {
    const stat = await NodeFSP.stat(dbPath);
    const db = openReadOnlyDb(dbPath);
    try {
      return {
        projectCount: countTableRows(db, "projection_projects"),
        threadCount: countTableRows(db, "orchestration_v2_projection_threads"),
        messageCount: countTableRows(db, "orchestration_v2_projection_messages"),
        turnItemCount: countTableRows(db, "orchestration_v2_projection_turn_items"),
        dbSizeBytes: stat.size,
        activeThreadCount: countTableRows(
          db,
          "orchestration_v2_projection_threads",
          "deleted_at IS NULL AND archived_at IS NULL",
        ),
      };
    } finally {
      db.close();
    }
  }

  /**
   * Builds a deterministic, optionally compacted `MigrationThreadBundle` from an open read-only
   * `statev2.sqlite` handle.
   */
  buildThreadBundle(
    db: NodeSqlite.DatabaseSync,
    threadId: ThreadId,
    hostId: HostId,
    opts?: BuildThreadBundleOptions,
  ): MigrationThreadBundle {
    const threadRaw = db
      .prepare("SELECT * FROM orchestration_v2_projection_threads WHERE thread_id = ?")
      .get(threadId);
    if (!threadRaw) {
      throw new Error(`Thread "${threadId}" not found in statev2.sqlite`);
    }
    const threadRow = normalizeSqlRow(threadRaw);
    const threadPayload = parseJsonObject(threadRow.payload_json);

    const projectWorkspaceRoots = opts?.projectWorkspaceRoots ?? loadProjectWorkspaceRootMap(db);
    const projectId = (asNonEmptyString(threadRow.project_id) ?? "default") as ProjectId;
    const workspacePath = deriveThreadWorkspacePath(
      threadPayload,
      projectId,
      projectWorkspaceRoots,
    );
    const nowMs = opts?.nowMs ?? nowEpochMs();
    const nowIso = formatEpochIso(nowMs);
    const createdAt = asIsoDateTime(threadRow.created_at, nowIso);
    const updatedAt = asIsoDateTime(threadRow.updated_at, createdAt);
    const archivedAt = asNullableIsoDateTime(threadRow.archived_at);
    const deletedAt = asNullableIsoDateTime(threadRow.deleted_at);
    const title = typeof threadRow.title === "string" ? threadRow.title : "";

    const runs = queryRows(
      db,
      "orchestration_v2_projection_runs",
      "SELECT * FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal ASC, run_id ASC",
      threadId,
    );
    const rawNodes = queryRows(
      db,
      "orchestration_v2_projection_nodes",
      "SELECT * FROM orchestration_v2_projection_nodes WHERE thread_id = ? ORDER BY COALESCE(started_at, '') ASC, node_id ASC",
      threadId,
    );
    const messages = queryRows(
      db,
      "orchestration_v2_projection_messages",
      "SELECT * FROM orchestration_v2_projection_messages WHERE thread_id = ? ORDER BY created_at ASC, message_id ASC",
      threadId,
    );
    const rawTurnItems = queryRows(
      db,
      "orchestration_v2_projection_turn_items",
      "SELECT * FROM orchestration_v2_projection_turn_items WHERE thread_id = ? ORDER BY ordinal ASC, turn_item_id ASC",
      threadId,
    );
    const checkpoints = queryRows(
      db,
      "orchestration_v2_projection_checkpoints",
      "SELECT * FROM orchestration_v2_projection_checkpoints WHERE thread_id = ? ORDER BY captured_at ASC, checkpoint_id ASC",
      threadId,
    );
    const plans = queryRows(
      db,
      "orchestration_v2_projection_plans",
      "SELECT * FROM orchestration_v2_projection_plans WHERE thread_id = ? ORDER BY plan_id ASC",
      threadId,
    );

    const providerSessions = tableExists(
      db,
      "orchestration_v2_projection_provider_session_bindings",
    )
      ? queryRows(
          db,
          "orchestration_v2_projection_provider_sessions",
          `SELECT * FROM orchestration_v2_projection_provider_sessions
           WHERE thread_id = ?
              OR provider_session_id IN (
                SELECT provider_session_id
                FROM orchestration_v2_projection_provider_session_bindings
                WHERE thread_id = ?
              )
           ORDER BY provider_session_id ASC`,
          threadId,
          threadId,
        )
      : queryRows(
          db,
          "orchestration_v2_projection_provider_sessions",
          "SELECT * FROM orchestration_v2_projection_provider_sessions WHERE thread_id = ? ORDER BY provider_session_id ASC",
          threadId,
        );

    const latestRun = runs[runs.length - 1];
    const latestRunStatus = asNonEmptyString(latestRun?.status);
    const status = deriveThreadStatus(threadPayload, latestRunStatus);
    const lastMessagePreview = extractMessagePreview(messages[messages.length - 1]);

    const compactOlderThanDays = opts?.compactOlderThanDays ?? DEFAULT_COMPACT_OLDER_THAN_DAYS;
    const maxUncompactedPayloadBytes =
      opts?.maxUncompactedPayloadBytes ?? DEFAULT_MAX_UNCOMPACTED_PAYLOAD_BYTES;
    const updatedMs = parseTimestampMs(updatedAt);
    const ageMs = nowMs - updatedMs;
    const eligibleForCompaction =
      opts?.compactOldSteps === true &&
      (status === "idle" || archivedAt !== null || deletedAt !== null) &&
      ageMs > compactOlderThanDays * 24 * 60 * 60 * 1000;

    let nodes = rawNodes;
    let turnItems = rawTurnItems;
    let compactedOldSteps = false;

    if (eligibleForCompaction) {
      const compactedItems = compactStepRows(rawTurnItems, maxUncompactedPayloadBytes);
      const compactedNodes = compactStepRows(rawNodes, maxUncompactedPayloadBytes);
      turnItems = compactedItems.rows;
      nodes = compactedNodes.rows;
      compactedOldSteps = compactedItems.compactedAny || compactedNodes.compactedAny;
    }

    const unsignedBundle = {
      version: 1 as const,
      hostId,
      threadId,
      projectId,
      workspacePath,
      title,
      status,
      lastMessagePreview,
      createdAt,
      updatedAt,
      archivedAt,
      deletedAt,
      compactedOldSteps,
      threadRow,
      runs,
      nodes,
      messages,
      turnItems,
      checkpoints,
      plans,
      providerSessions,
    };

    const digest = computeCanonicalDigest(unsignedBundle);
    return {
      ...unsignedBundle,
      digest,
    };
  }

  /**
   * Exports all `projection_projects` and `orchestration_v2_projection_threads` headers in chunks
   * (default 500) to `POST /api/dockyard/v2/migrate/shell`.
   */
  async migrateShell(options: MigrateShellOptions): Promise<MigrateShellResult> {
    const chunkSize = Math.max(1, options.chunkSize ?? DEFAULT_SHELL_CHUNK_SIZE);
    const fetchFn = options.fetchImpl ?? fetch;
    const db = openReadOnlyDb(options.dbPath);
    const projects: Array<ShellProjectRecord> = [];
    const threads: Array<ShellThreadHeader> = [];

    try {
      const nowIso = formatEpochIso(nowEpochMs());
      const projectRows = queryRows(
        db,
        "projection_projects",
        "SELECT * FROM projection_projects ORDER BY updated_at DESC, project_id ASC",
      );
      const workspaceRoots = new Map<string, string>();
      for (const row of projectRows) {
        const projectId = asNonEmptyString(row.project_id);
        const workspaceRoot = asNonEmptyString(row.workspace_root);
        if (!projectId || !workspaceRoot) continue;
        workspaceRoots.set(projectId, workspaceRoot);
        const createdAt = asIsoDateTime(row.created_at, nowIso);
        projects.push({
          projectId: projectId as ProjectId,
          hostId: options.hostId,
          title: typeof row.title === "string" ? row.title : projectId,
          workspaceRoot,
          scriptsJson: typeof row.scripts_json === "string" ? row.scripts_json : "[]",
          defaultModelSelectionJson:
            typeof row.default_model_selection_json === "string"
              ? row.default_model_selection_json
              : null,
          createdAt,
          updatedAt: asIsoDateTime(row.updated_at, createdAt),
          archivedAt: asNullableIsoDateTime(row.archived_at),
          deletedAt: asNullableIsoDateTime(row.deleted_at),
        });
      }

      const latestRunStatuses = loadLatestRunStatusMap(db);
      const latestMessagePreviews = loadLatestMessagePreviewMap(db);
      const threadRows = queryRows(
        db,
        "orchestration_v2_projection_threads",
        "SELECT * FROM orchestration_v2_projection_threads ORDER BY updated_at DESC, thread_id ASC",
      );
      for (const row of threadRows) {
        const threadId = asNonEmptyString(row.thread_id);
        if (!threadId) continue;
        const payload = parseJsonObject(row.payload_json);
        const projectId = (asNonEmptyString(row.project_id) ?? "default") as ProjectId;
        const workspacePath = deriveThreadWorkspacePath(payload, projectId, workspaceRoots);
        const createdAt = asIsoDateTime(row.created_at, nowIso);
        const unreadRaw = payload?.unreadCount;
        const unreadCount =
          typeof unreadRaw === "number" && Number.isInteger(unreadRaw) && unreadRaw >= 0
            ? unreadRaw
            : 0;
        threads.push({
          threadId: threadId as ThreadId,
          projectId,
          hostId: options.hostId,
          workspacePath,
          title: typeof row.title === "string" ? row.title : "",
          status: deriveThreadStatus(payload, latestRunStatuses.get(threadId) ?? null),
          unreadCount,
          lastMessagePreview: latestMessagePreviews.get(threadId) ?? "",
          createdAt,
          updatedAt: asIsoDateTime(row.updated_at, createdAt),
          archivedAt: asNullableIsoDateTime(row.archived_at),
          deletedAt: asNullableIsoDateTime(row.deleted_at),
          migrationState: "pending",
        });
      }
    } finally {
      db.close();
    }

    const projectChunks: Array<Array<ShellProjectRecord>> = [];
    for (let i = 0; i < projects.length; i += chunkSize) {
      projectChunks.push(projects.slice(i, i + chunkSize));
    }
    const threadChunks: Array<Array<ShellThreadHeader>> = [];
    for (let i = 0; i < threads.length; i += chunkSize) {
      threadChunks.push(threads.slice(i, i + chunkSize));
    }

    const batchCount = Math.max(projectChunks.length, threadChunks.length);
    if (batchCount === 0) {
      return {
        batches: 0,
        importedProjects: 0,
        importedThreads: 0,
        dryRun: options.dryRun === true,
      };
    }

    const endpoint = buildMigrateUrl(options.cloudOrigin, "/api/dockyard/v2/migrate/shell");
    let importedProjects = 0;
    let importedThreads = 0;
    let projectsSent = 0;
    let threadsSent = 0;

    for (let i = 0; i < batchCount; i += 1) {
      const batchProjects = projectChunks[i] ?? [];
      const batchThreads = threadChunks[i] ?? [];
      if (options.dryRun) {
        importedProjects += batchProjects.length;
        importedThreads += batchThreads.length;
      } else {
        const body: MigrationShellBatchRequest = {
          hostId: options.hostId,
          projects: batchProjects,
          threads: batchThreads,
        };
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            Authorization: `D7-Host ${options.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            `Shell migration batch ${i + 1}/${batchCount} failed with HTTP ${res.status}${text ? `: ${text}` : ""}`,
          );
        }
        const parsed = (await res
          .json()
          .catch(() => null)) as Partial<MigrationShellBatchResponse> | null;
        importedProjects +=
          typeof parsed?.importedProjects === "number"
            ? parsed.importedProjects
            : batchProjects.length;
        importedThreads +=
          typeof parsed?.importedThreads === "number"
            ? parsed.importedThreads
            : batchThreads.length;
      }
      projectsSent += batchProjects.length;
      threadsSent += batchThreads.length;
      options.onProgress?.({
        batchIndex: i,
        batchCount,
        projectsSent,
        threadsSent,
      });
    }

    return {
      batches: batchCount,
      importedProjects,
      importedThreads,
      dryRun: options.dryRun === true,
    };
  }

  /**
   * Moves `threadId` to the front of the migration queue (works both before and during an active
   * `migrateThreads` run so clicking an unmigrated thread prioritizes it immediately).
   */
  prioritizeThread(threadId: ThreadId): void {
    const queue = this.#activeQueue;
    if (queue) {
      const idx = queue.indexOf(threadId);
      if (idx > 0) {
        queue.splice(idx, 1);
        queue.unshift(threadId);
      }
      return;
    }
    const existing = this.#prioritizedBeforeStart.indexOf(threadId);
    if (existing >= 0) {
      this.#prioritizedBeforeStart.splice(existing, 1);
    }
    this.#prioritizedBeforeStart.unshift(threadId);
  }

  /**
   * Migrates per-thread bundles ordered active/unsettled/recent-30d first, gzip-compressed, with
   * bounded concurrency and atomic resumable checkpoint persistence.
   */
  async migrateThreads(options: MigrateThreadsOptions): Promise<MigrateThreadsResult> {
    const fetchFn = options.fetchImpl ?? fetch;
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, 32));
    const nowMs = options.nowMs ?? nowEpochMs();
    const dryRun = options.dryRun === true;

    const progress = await readProgressFile(
      options.progressFilePath,
      options.hostId,
      options.dbPath,
    );

    const db = openReadOnlyDb(options.dbPath);
    let writeChain = Promise.resolve();
    const persistProgress = () => {
      if (!options.progressFilePath || dryRun) return Promise.resolve();
      const targetPath = options.progressFilePath;
      writeChain = writeChain.then(() => writeProgressFileAtomic(targetPath, progress));
      return writeChain;
    };

    try {
      const projectWorkspaceRoots = loadProjectWorkspaceRootMap(db);
      const latestRunStatuses = loadLatestRunStatusMap(db);
      const threadRows = queryRows(
        db,
        "orchestration_v2_projection_threads",
        "SELECT thread_id, updated_at, archived_at, deleted_at, payload_json FROM orchestration_v2_projection_threads",
      );

      const metas: Array<ThreadSortMeta> = [];
      for (const row of threadRows) {
        const threadId = asNonEmptyString(row.thread_id);
        if (!threadId) continue;
        const payload = parseJsonObject(row.payload_json);
        const archived = asNullableIsoDateTime(row.archived_at) !== null;
        const deleted = asNullableIsoDateTime(row.deleted_at) !== null;
        const settled = asNonEmptyString(payload?.settledAt) !== null;
        const updatedMs = parseTimestampMs(asNonEmptyString(row.updated_at));
        const recent = nowMs - updatedMs <= RECENT_WINDOW_MS;
        const status = deriveThreadStatus(payload, latestRunStatuses.get(threadId) ?? null);
        metas.push({
          threadId,
          activeUnsettled: !deleted && !archived && !settled,
          liveRun: status === "working" || status === "waiting",
          recent,
          archived,
          deleted,
          updatedMs,
        });
      }

      metas.sort(compareThreadPriority);
      const queue = metas.map((meta) => meta.threadId);

      // Apply any prioritizeThread() calls made before migrateThreads() started.
      for (let i = this.#prioritizedBeforeStart.length - 1; i >= 0; i -= 1) {
        const id = this.#prioritizedBeforeStart[i]!;
        const idx = queue.indexOf(id);
        if (idx > 0) {
          queue.splice(idx, 1);
          queue.unshift(id);
        }
      }
      this.#prioritizedBeforeStart.length = 0;
      this.#activeQueue = queue;

      const total = queue.length;
      let uploaded = 0;
      let skipped = 0;
      let totalRawBytes = 0;
      let totalCompressedBytes = 0;
      const failed: Array<{ readonly threadId: string; readonly error: string }> = [];
      const order: Array<string> = [];

      const worker = async (): Promise<void> => {
        for (;;) {
          const threadId = queue.shift();
          if (threadId === undefined) return;
          order.push(threadId);

          let bundle: MigrationThreadBundle;
          try {
            bundle = this.buildThreadBundle(db, threadId as ThreadId, options.hostId, {
              ...(options.compactOldSteps !== undefined
                ? { compactOldSteps: options.compactOldSteps }
                : {}),
              ...(options.compactOlderThanDays !== undefined
                ? { compactOlderThanDays: options.compactOlderThanDays }
                : {}),
              nowMs,
              projectWorkspaceRoots,
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            failed.push({ threadId, error: msg });
            options.onThreadSettled?.({
              threadId,
              outcome: "failed",
              digest: "",
              rawBytes: 0,
              compressedBytes: 0,
              compactedOldSteps: false,
              error: msg,
            });
            continue;
          }

          const rawBuf = Buffer.from(JSON.stringify(bundle), "utf8");
          const existing = progress.completedThreads[threadId];
          if (existing && existing.digest === bundle.digest) {
            skipped += 1;
            options.onThreadSettled?.({
              threadId,
              outcome: "skipped",
              digest: bundle.digest,
              rawBytes: rawBuf.byteLength,
              compressedBytes: 0,
              compactedOldSteps: bundle.compactedOldSteps,
            });
            continue;
          }

          const gzipped = NodeZlib.gzipSync(rawBuf);
          totalRawBytes += rawBuf.byteLength;
          totalCompressedBytes += gzipped.byteLength;

          if (dryRun) {
            options.onThreadSettled?.({
              threadId,
              outcome: "dry_run",
              digest: bundle.digest,
              rawBytes: rawBuf.byteLength,
              compressedBytes: gzipped.byteLength,
              compactedOldSteps: bundle.compactedOldSteps,
            });
            continue;
          }

          try {
            const endpoint = buildMigrateUrl(
              options.cloudOrigin,
              `/api/dockyard/v2/migrate/thread/${encodeURIComponent(threadId)}`,
            );
            const res = await fetchFn(endpoint, {
              method: "POST",
              headers: {
                Authorization: `D7-Host ${options.token}`,
                "Content-Type": "application/json",
                "Content-Encoding": "gzip",
                "X-D7-Bundle-Digest": bundle.digest,
                "X-D7-Host-Id": options.hostId,
              },
              body: gzipped,
            });
            if (!res.ok) {
              const text = await res.text().catch(() => "");
              throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ""}`);
            }
            uploaded += 1;
            progress.completedThreads[threadId] = {
              digest: bundle.digest,
              uploadedAt: formatEpochIso(nowEpochMs()),
              bytesCompressed: gzipped.byteLength,
              compactedOldSteps: bundle.compactedOldSteps,
            };
            await persistProgress();
            options.onThreadSettled?.({
              threadId,
              outcome: "uploaded",
              digest: bundle.digest,
              rawBytes: rawBuf.byteLength,
              compressedBytes: gzipped.byteLength,
              compactedOldSteps: bundle.compactedOldSteps,
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            failed.push({ threadId, error: msg });
            options.onThreadSettled?.({
              threadId,
              outcome: "failed",
              digest: bundle.digest,
              rawBytes: rawBuf.byteLength,
              compressedBytes: gzipped.byteLength,
              compactedOldSteps: bundle.compactedOldSteps,
              error: msg,
            });
          }
        }
      };

      const workerCount = Math.min(concurrency, Math.max(1, total));
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      await writeChain;

      return {
        total,
        uploaded,
        skipped,
        failed,
        order,
        totalRawBytes,
        totalCompressedBytes,
        dryRun,
      };
    } finally {
      this.#activeQueue = null;
      db.close();
    }
  }

  /**
   * Verifies every migrated thread against `GET /api/dockyard/v2/migrate/verify/:threadId`.
   */
  async verify(options: VerifyMigrationOptions): Promise<MigrationVerifyResult> {
    const fetchFn = options.fetchImpl ?? fetch;
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, 32));
    const nowMs = options.nowMs ?? nowEpochMs();
    const progress = await readProgressFile(
      options.progressFilePath,
      options.hostId,
      options.dbPath,
    );

    const db = openReadOnlyDb(options.dbPath);
    try {
      const projectWorkspaceRoots = loadProjectWorkspaceRootMap(db);
      const threadRows = queryRows(
        db,
        "orchestration_v2_projection_threads",
        "SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id ASC",
      );
      const queue = threadRows
        .map((row) => asNonEmptyString(row.thread_id))
        .filter((id): id is string => id !== null);

      const expectedDigests = new Map<string, string>();
      for (const threadId of queue) {
        const recorded = progress.completedThreads[threadId]?.digest;
        if (recorded) {
          expectedDigests.set(threadId, recorded);
        } else {
          const bundle = this.buildThreadBundle(db, threadId as ThreadId, options.hostId, {
            ...(options.compactOldSteps !== undefined
              ? { compactOldSteps: options.compactOldSteps }
              : {}),
            ...(options.compactOlderThanDays !== undefined
              ? { compactOlderThanDays: options.compactOlderThanDays }
              : {}),
            nowMs,
            projectWorkspaceRoots,
          });
          expectedDigests.set(threadId, bundle.digest);
        }
      }

      const total = queue.length;
      let matched = 0;
      let mismatched = 0;
      let missing = 0;
      const mismatchedThreads: Array<{
        readonly threadId: string;
        readonly expectedDigest: string;
        readonly remoteDigest: string | null;
      }> = [];
      const missingThreads: Array<string> = [];

      const worker = async (): Promise<void> => {
        for (;;) {
          const threadId = queue.shift();
          if (threadId === undefined) return;
          const expectedDigest = expectedDigests.get(threadId)!;
          const endpoint = buildMigrateUrl(
            options.cloudOrigin,
            `/api/dockyard/v2/migrate/verify/${encodeURIComponent(threadId)}`,
          );
          const res = await fetchFn(endpoint, {
            method: "GET",
            headers: {
              Authorization: `D7-Host ${options.token}`,
            },
          });
          if (res.status === 404) {
            missing += 1;
            missingThreads.push(threadId);
            continue;
          }
          if (!res.ok) {
            mismatched += 1;
            mismatchedThreads.push({ threadId, expectedDigest, remoteDigest: null });
            continue;
          }
          const summary = (await res.json()) as Partial<MigrationThreadVerifySummary>;
          if (!summary.present) {
            missing += 1;
            missingThreads.push(threadId);
          } else if (summary.digest === expectedDigest) {
            matched += 1;
          } else {
            mismatched += 1;
            mismatchedThreads.push({
              threadId,
              expectedDigest,
              remoteDigest: typeof summary.digest === "string" ? summary.digest : null,
            });
          }
        }
      };

      const workerCount = Math.min(concurrency, Math.max(1, total));
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      return {
        total,
        matched,
        mismatched,
        missing,
        mismatchedThreads,
        missingThreads,
      };
    } finally {
      db.close();
    }
  }

  /**
   * Immediately builds and uploads one specific thread bundle from read-only `statev2.sqlite`
   * (used for on-demand jump-to-front migration when the user clicks an unmigrated thread).
   */
  async migrateSingleThread(options: {
    readonly dbPath: string;
    readonly threadId: ThreadId;
    readonly cloudOrigin: string;
    readonly hostId: HostId;
    readonly token: string;
    readonly progressFilePath?: string;
    readonly compactOldSteps?: boolean;
    readonly compactOlderThanDays?: number;
    readonly nowMs?: number;
    readonly fetchImpl?: typeof fetch;
  }): Promise<{
    readonly threadId: ThreadId;
    readonly status: "migrated" | "already_migrated" | "not_found";
    readonly digest: string | null;
  }> {
    const fetchFn = options.fetchImpl ?? fetch;
    const nowMs = options.nowMs ?? nowEpochMs();
    const progress = await readProgressFile(
      options.progressFilePath,
      options.hostId,
      options.dbPath,
    );

    const db = openReadOnlyDb(options.dbPath);
    try {
      const exists = queryRows(
        db,
        "orchestration_v2_projection_threads",
        "SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ? LIMIT 1",
        options.threadId,
      );
      if (exists.length === 0) {
        return { threadId: options.threadId, status: "not_found", digest: null };
      }

      const projectWorkspaceRoots = loadProjectWorkspaceRootMap(db);
      const bundle = this.buildThreadBundle(db, options.threadId, options.hostId, {
        ...(options.compactOldSteps !== undefined
          ? { compactOldSteps: options.compactOldSteps }
          : {}),
        ...(options.compactOlderThanDays !== undefined
          ? { compactOlderThanDays: options.compactOlderThanDays }
          : {}),
        nowMs,
        projectWorkspaceRoots,
      });

      const recorded = progress.completedThreads[options.threadId];
      if (recorded && recorded.digest === bundle.digest) {
        return {
          threadId: options.threadId,
          status: "already_migrated",
          digest: bundle.digest,
        };
      }

      const rawBuf = Buffer.from(JSON.stringify(bundle), "utf8");
      const gzipped = NodeZlib.gzipSync(rawBuf);
      const endpoint = buildMigrateUrl(
        options.cloudOrigin,
        `/api/dockyard/v2/migrate/thread/${encodeURIComponent(options.threadId)}`,
      );
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          Authorization: `D7-Host ${options.token}`,
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "X-D7-Bundle-Digest": bundle.digest,
          "X-D7-Host-Id": options.hostId,
        },
        body: gzipped,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ""}`);
      }

      if (options.progressFilePath) {
        progress.completedThreads[options.threadId] = {
          digest: bundle.digest,
          uploadedAt: formatEpochIso(nowEpochMs()),
          bytesCompressed: gzipped.byteLength,
          compactedOldSteps: bundle.compactedOldSteps,
        };
        await writeProgressFileAtomic(options.progressFilePath, progress);
      }

      return {
        threadId: options.threadId,
        status: "migrated",
        digest: bundle.digest,
      };
    } finally {
      db.close();
    }
  }
}
