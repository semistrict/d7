import {
  WORKSTREAM_BRIEF_MAX_CHARS,
  WORKSTREAM_CHECK_STATUSES,
  WORKSTREAM_GOAL_MAX_CHARS,
  WORKSTREAM_ITEM_BODY_MAX_CHARS,
  WORKSTREAM_ITEM_EVIDENCE_MAX_CHARS,
  WORKSTREAM_ITEM_KINDS,
  WORKSTREAM_ITEM_TITLE_MAX_CHARS,
  WORKSTREAM_MAX_ITEMS,
  WORKSTREAM_MAX_SPLITS,
  WORKSTREAM_STATUSES,
  WORKSTREAM_TASK_STATUSES,
  WORKSTREAM_TEMPLATES,
  WORKSTREAM_TITLE_MAX_CHARS,
  type CreateWorkstreamInput,
  type CreateWorkstreamItemInput,
  type SplitWorkstreamInput,
  type ThreadAccessMode,
  type ThreadAccessRole,
  type UpdateWorkstreamItemPatch,
  type UpdateWorkstreamPatch,
  type WorkstreamAuthor,
  type WorkstreamDetail,
  type WorkstreamInitialItemInput,
  type WorkstreamItemKind,
  type WorkstreamItemRecord,
  type WorkstreamRecord,
  type WorkstreamStatus,
  type WorkstreamSummary,
  type WorkstreamTemplate,
  type WorkstreamTrackSummary,
} from "../lib/workstream-types.ts";
import {
  hasMatchingTeamId,
  normalizeAccessMode,
  resolveThreadAccessRole,
} from "./thread-access-store.ts";

export interface WorkstreamViewerContext {
  readonly userId: string;
  readonly canWrite: boolean;
  readonly teamIds?: ReadonlyArray<string> | ReadonlySet<string>;
}

export interface WorkstreamSqlLike {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: Array<unknown>
  ): { toArray(): Array<T> };
}

export const WORKSTREAM_MIGRATION_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS workstreams (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '',
    template TEXT NOT NULL DEFAULT 'feature',
    status TEXT NOT NULL DEFAULT 'active',
    project_id TEXT,
    default_branch TEXT,
    brief TEXT NOT NULL DEFAULT '',
    created_by_user_id TEXT,
    created_by_name TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workstream_items (
    id TEXT PRIMARY KEY,
    workstream_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo',
    thread_id TEXT,
    assignee_user_id TEXT,
    assignee_name TEXT,
    evidence TEXT,
    author_json TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_workstream_items_ws ON workstream_items (workstream_id, kind, position, created_at)`,
  `ALTER TABLE thread_registry ADD COLUMN workstream_id TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_thread_registry_ws ON thread_registry (workstream_id)`,
];

export const WORKSTREAM_TEAM_MIGRATION_STATEMENTS: ReadonlyArray<string> = [
  `ALTER TABLE workstreams ADD COLUMN team_id TEXT`,
  `ALTER TABLE workstreams ADD COLUMN team_slug TEXT`,
  `ALTER TABLE workstreams ADD COLUMN team_name TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_workstreams_team ON workstreams (team_id)`,
];

const LIVE_TRACK_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

export type WorkstreamStoreError = Error & {
  readonly statusCode: number;
};

export function createWorkstreamStoreError(
  message: string,
  statusCode = 400,
): WorkstreamStoreError {
  const err = new Error(message) as Error & { statusCode: number };
  err.name = "WorkstreamStoreError";
  err.statusCode = statusCode;
  return err;
}

export function isWorkstreamStoreError(err: unknown): err is WorkstreamStoreError {
  return (
    err instanceof Error &&
    err.name === "WorkstreamStoreError" &&
    typeof (err as { statusCode?: unknown }).statusCode === "number"
  );
}

type WorkstreamRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly template: string;
  readonly status: string;
  readonly project_id: string | null;
  readonly default_branch: string | null;
  readonly team_id?: string | null;
  readonly team_slug?: string | null;
  readonly team_name?: string | null;
  readonly brief: string;
  readonly created_by_user_id: string | null;
  readonly created_by_name: string | null;
  readonly created_at: string;
  readonly updated_at: string;
};

type WorkstreamItemRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly workstream_id: string;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly status: string;
  readonly thread_id: string | null;
  readonly assignee_user_id: string | null;
  readonly assignee_name: string | null;
  readonly evidence: string | null;
  readonly author_json: string | null;
  readonly position: number;
  readonly created_at: string;
  readonly updated_at: string;
};

type ThreadTrackRow = {
  [key: string]: SqlStorageValue;
  readonly thread_id: string;
  readonly workstream_id: string | null;
  readonly project_id: string | null;
  readonly shell_json: string | null;
  readonly created_by_user_id: string | null;
  readonly access_mode?: string | null;
  readonly updated_at: number;
};

function clampString(value: string, maxChars: number): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function normalizeOptionalId(value: string | null | undefined, maxChars = 128): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return clampString(trimmed, maxChars);
}

function normalizeWorkstreamTemplate(raw: unknown): WorkstreamTemplate {
  if (typeof raw === "string" && WORKSTREAM_TEMPLATES.has(raw as WorkstreamTemplate)) {
    return raw as WorkstreamTemplate;
  }
  return "feature";
}

function normalizeWorkstreamStatus(raw: unknown): WorkstreamStatus {
  if (typeof raw === "string" && WORKSTREAM_STATUSES.has(raw as WorkstreamStatus)) {
    return raw as WorkstreamStatus;
  }
  return "active";
}

function defaultStatusForItemKind(kind: WorkstreamItemKind): string {
  switch (kind) {
    case "task":
      return "todo";
    case "check":
      return "pending";
    case "note":
      return "open";
  }
}

function normalizeItemStatus(kind: WorkstreamItemKind, raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") {
    return defaultStatusForItemKind(kind);
  }
  if (typeof raw !== "string") {
    throw createWorkstreamStoreError(`Invalid status for ${kind} item.`);
  }
  const trimmed = raw.trim();
  if (kind === "task") {
    if (!WORKSTREAM_TASK_STATUSES.has(trimmed as "todo" | "in_progress" | "review" | "done")) {
      throw createWorkstreamStoreError(
        `Invalid task status "${trimmed}". Expected one of: todo, in_progress, review, done.`,
      );
    }
    return trimmed;
  }
  if (kind === "check") {
    if (!WORKSTREAM_CHECK_STATUSES.has(trimmed as "pending" | "passing" | "failing")) {
      throw createWorkstreamStoreError(
        `Invalid check status "${trimmed}". Expected one of: pending, passing, failing.`,
      );
    }
    return trimmed;
  }
  return clampString(trimmed || "open", 32);
}

function normalizeAuthor(author: WorkstreamAuthor | null | undefined): WorkstreamAuthor | null {
  if (!author || typeof author !== "object") return null;
  const kind = author.kind === "agent" ? "agent" : "human";
  const displayName = clampString(
    typeof author.displayName === "string" && author.displayName.trim()
      ? author.displayName.trim()
      : kind === "agent"
        ? "Agent"
        : "Teammate",
    128,
  );
  return {
    kind,
    ...(author.userId !== undefined ? { userId: normalizeOptionalId(author.userId) } : {}),
    ...(author.threadId !== undefined ? { threadId: normalizeOptionalId(author.threadId) } : {}),
    displayName,
    ...(author.avatarUrl !== undefined
      ? { avatarUrl: normalizeOptionalId(author.avatarUrl, 2048) }
      : {}),
  };
}

function parseAuthorJson(raw: string | null): WorkstreamAuthor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as WorkstreamAuthor;
    return normalizeAuthor(parsed);
  } catch {
    return null;
  }
}

function rowToWorkstream(row: WorkstreamRow): WorkstreamRecord {
  return {
    id: row.id,
    title: row.title,
    goal: row.goal,
    template: normalizeWorkstreamTemplate(row.template),
    status: normalizeWorkstreamStatus(row.status),
    projectId: row.project_id ?? null,
    defaultBranch: row.default_branch ?? null,
    teamId: row.team_id ?? null,
    teamSlug: row.team_slug ?? null,
    teamName: row.team_name ?? null,
    brief: row.brief,
    createdByUserId: row.created_by_user_id ?? null,
    createdByName: row.created_by_name ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToItem(row: WorkstreamItemRow): WorkstreamItemRecord {
  const kind: WorkstreamItemKind = WORKSTREAM_ITEM_KINDS.has(row.kind as WorkstreamItemKind)
    ? (row.kind as WorkstreamItemKind)
    : "note";
  return {
    id: row.id,
    workstreamId: row.workstream_id,
    kind,
    title: row.title,
    body: row.body,
    status: row.status,
    threadId: row.thread_id ?? null,
    assigneeUserId: row.assignee_user_id ?? null,
    assigneeName: row.assignee_name ?? null,
    evidence: row.evidence ?? null,
    author: parseAuthorJson(row.author_json),
    position: Number.isFinite(row.position) ? row.position : 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function detectTrackNeedsHuman(shell: Record<string, unknown> | null): boolean {
  if (!shell) return false;
  // Match packages/client-runtime/src/state/threadStatus.ts: blocking runtime requests,
  // actionable proposed plans, and pending guest messages require human attention.
  const req = shell.pendingRuntimeRequest;
  if (req && typeof req === "object" && !Array.isArray(req)) {
    if ((req as { blocking?: unknown }).blocking !== false) {
      return true;
    }
  }
  if (shell.hasActionableProposedPlan === true) return true;
  if (typeof shell.pendingGuestMessageCount === "number" && shell.pendingGuestMessageCount > 0) {
    return true;
  }
  return false;
}

export function isTrackStatusActive(status: string): boolean {
  return LIVE_TRACK_STATUSES.has(status);
}

export function parseTrackSummaryFromShell(input: {
  readonly threadId: string;
  readonly workstreamId: string;
  readonly projectId: string | null;
  readonly shell: Record<string, unknown> | null;
  readonly createdByUserId: string | null;
  readonly createdByName: string | null;
  readonly fallbackUpdatedAtMs: number;
  readonly accessMode?: ThreadAccessMode;
  readonly myRole?: ThreadAccessRole;
}): WorkstreamTrackSummary {
  const shell = input.shell;
  const titleRaw = typeof shell?.title === "string" ? shell.title.trim() : "";
  const statusRaw = typeof shell?.status === "string" ? shell.status.trim() : "";
  const branchRaw = typeof shell?.branch === "string" ? shell.branch.trim() : "";
  const updatedAtRaw = typeof shell?.updatedAt === "string" ? shell.updatedAt.trim() : "";
  const projectIdRaw = typeof shell?.projectId === "string" ? shell.projectId.trim() : "";
  const projectId =
    projectIdRaw && projectIdRaw !== "unknown"
      ? projectIdRaw
      : input.projectId && input.projectId !== "unknown"
        ? input.projectId
        : null;

  return {
    threadId: input.threadId,
    workstreamId: input.workstreamId,
    projectId,
    title: titleRaw || "Untitled track",
    status: statusRaw || "idle",
    branch: branchRaw || null,
    needsHuman: detectTrackNeedsHuman(shell),
    createdByUserId: input.createdByUserId,
    createdByName: input.createdByName,
    updatedAt:
      updatedAtRaw ||
      new Date(
        Number.isFinite(input.fallbackUpdatedAtMs) ? input.fallbackUpdatedAtMs : Date.now(),
      ).toISOString(),
    accessMode: input.accessMode ?? "org_view",
    myRole: input.myRole ?? "view",
  };
}

function parseShellJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function prepareInitialItems(
  kind: "task" | "check",
  raw: ReadonlyArray<string | WorkstreamInitialItemInput> | undefined,
): Array<{
  readonly title: string;
  readonly body: string;
  readonly status: string;
  readonly position: number;
}> {
  if (!Array.isArray(raw)) return [];
  const defaultStatus = kind === "task" ? "todo" : "pending";
  const prepared: Array<{
    readonly title: string;
    readonly body: string;
    readonly status: string;
    readonly position: number;
  }> = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const title = clampString(entry.trim(), WORKSTREAM_ITEM_TITLE_MAX_CHARS);
      if (!title) continue;
      prepared.push({
        title,
        body: "",
        status: defaultStatus,
        position: prepared.length,
      });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const title = clampString(
      typeof entry.title === "string" ? entry.title.trim() : "",
      WORKSTREAM_ITEM_TITLE_MAX_CHARS,
    );
    if (!title) continue;
    prepared.push({
      title,
      body:
        typeof entry.body === "string"
          ? clampString(entry.body, WORKSTREAM_ITEM_BODY_MAX_CHARS)
          : "",
      status: normalizeItemStatus(kind, entry.status ?? defaultStatus),
      position: prepared.length,
    });
  }
  return prepared;
}

export interface SplitWorkstreamStoreResult {
  readonly source: WorkstreamSummary;
  readonly sourceOrgSummary: WorkstreamSummary;
  readonly removedSourceItemIds: ReadonlyArray<string>;
  readonly sourceAuditNote: WorkstreamItemRecord | null;
  readonly created: ReadonlyArray<{
    readonly workstream: WorkstreamSummary;
    readonly orgSummary: WorkstreamSummary;
    readonly items: ReadonlyArray<WorkstreamItemRecord>;
    readonly movedItemIds: ReadonlyArray<string>;
    readonly movedThreadIds: ReadonlyArray<string>;
  }>;
  readonly movedThreads: ReadonlyArray<{
    readonly threadId: string;
    readonly previousWorkstreamId: string | null;
    readonly newWorkstreamId: string;
  }>;
  readonly skippedThreadIds: ReadonlyArray<string>;
}

function resolveDefaultAuthor(
  author: WorkstreamAuthor | null | undefined,
  createdByUserId: string | null,
  createdByName: string | null,
): WorkstreamAuthor | null {
  return (
    author ??
    (createdByName
      ? {
          kind: "human",
          userId: createdByUserId,
          displayName: createdByName,
        }
      : null)
  );
}

export function summarizeWorkstream(
  record: WorkstreamRecord,
  items: ReadonlyArray<WorkstreamItemRecord>,
  tracks: ReadonlyArray<WorkstreamTrackSummary>,
): WorkstreamSummary {
  let activeTrackCount = 0;
  let needsHumanCount = 0;
  for (const track of tracks) {
    if (isTrackStatusActive(track.status)) activeTrackCount++;
    if (track.needsHuman) needsHumanCount++;
  }

  let taskTotal = 0;
  let taskDone = 0;
  let checkTotal = 0;
  let checkPassing = 0;
  let checkFailing = 0;
  let noteCount = 0;

  for (const item of items) {
    if (item.kind === "task") {
      taskTotal++;
      if (item.status === "done") taskDone++;
    } else if (item.kind === "check") {
      checkTotal++;
      if (item.status === "passing") checkPassing++;
      else if (item.status === "failing") checkFailing++;
    } else if (item.kind === "note") {
      noteCount++;
    }
  }

  return {
    ...record,
    trackCount: tracks.length,
    activeTrackCount,
    needsHumanCount,
    taskCounts: { total: taskTotal, done: taskDone },
    checkCounts: { total: checkTotal, passing: checkPassing, failing: checkFailing },
    noteCount,
  };
}

export class WorkstreamStore {
  private readonly sql: WorkstreamSqlLike;

  constructor(sql: WorkstreamSqlLike) {
    this.sql = sql;
  }

  listWorkstreams(
    memberNames?: ReadonlyMap<string, string>,
    viewer?: WorkstreamViewerContext,
    filter?: { readonly teamSlug?: string | null; readonly teamId?: string | null },
  ): {
    readonly workstreams: Array<WorkstreamSummary>;
    readonly tracks: Array<WorkstreamTrackSummary>;
  } {
    const wsRows = this.sql
      .exec<WorkstreamRow>(`SELECT * FROM workstreams ORDER BY updated_at DESC, created_at DESC`)
      .toArray();
    const itemRows = this.sql
      .exec<WorkstreamItemRow>(
        `SELECT * FROM workstream_items ORDER BY position ASC, created_at ASC`,
      )
      .toArray();
    const tracks = this.listAllWorkstreamTracks(memberNames, viewer);

    const itemsByWs = new Map<string, Array<WorkstreamItemRecord>>();
    for (const row of itemRows) {
      const item = rowToItem(row);
      const list = itemsByWs.get(item.workstreamId);
      if (list) list.push(item);
      else itemsByWs.set(item.workstreamId, [item]);
    }

    const tracksByWs = new Map<string, Array<WorkstreamTrackSummary>>();
    for (const track of tracks) {
      const list = tracksByWs.get(track.workstreamId);
      if (list) list.push(track);
      else tracksByWs.set(track.workstreamId, [track]);
    }

    const filterTeamSlug = filter?.teamSlug?.trim().toLowerCase() || null;
    const filterTeamId = filter?.teamId?.trim() || null;
    const filteredRows =
      filterTeamSlug || filterTeamId
        ? wsRows.filter((row) => {
            if (filterTeamId && row.team_id === filterTeamId) return true;
            if (filterTeamSlug && row.team_slug?.toLowerCase() === filterTeamSlug) return true;
            return false;
          })
        : wsRows;

    const workstreams = filteredRows.map((row) => {
      const record = rowToWorkstream(row);
      return summarizeWorkstream(
        record,
        itemsByWs.get(record.id) ?? [],
        tracksByWs.get(record.id) ?? [],
      );
    });

    const visibleWsIds =
      filterTeamSlug || filterTeamId ? new Set(workstreams.map((w) => w.id)) : null;
    const filteredTracks = visibleWsIds
      ? tracks.filter((t) => visibleWsIds.has(t.workstreamId))
      : tracks;

    return { workstreams, tracks: filteredTracks };
  }

  getWorkstream(workstreamId: string): WorkstreamRecord | null {
    const row = this.sql
      .exec<WorkstreamRow>(`SELECT * FROM workstreams WHERE id = ? LIMIT 1`, workstreamId)
      .toArray()[0];
    return row ? rowToWorkstream(row) : null;
  }

  listItemsForWorkstream(workstreamId: string): Array<WorkstreamItemRecord> {
    return this.sql
      .exec<WorkstreamItemRow>(
        `SELECT * FROM workstream_items WHERE workstream_id = ? ORDER BY kind ASC, position ASC, created_at ASC`,
        workstreamId,
      )
      .toArray()
      .map(rowToItem);
  }

  getItem(workstreamId: string, itemId: string): WorkstreamItemRecord | null {
    const row = this.sql
      .exec<WorkstreamItemRow>(
        `SELECT * FROM workstream_items WHERE workstream_id = ? AND id = ? LIMIT 1`,
        workstreamId,
        itemId,
      )
      .toArray()[0];
    return row ? rowToItem(row) : null;
  }

  getWorkstreamDetail(
    workstreamId: string,
    memberNames?: ReadonlyMap<string, string>,
    viewer?: WorkstreamViewerContext,
  ): WorkstreamDetail | null {
    const workstream = this.getWorkstream(workstreamId);
    if (!workstream) return null;
    const items = this.listItemsForWorkstream(workstreamId);
    const tracks = this.listTracksForWorkstream(workstreamId, memberNames, viewer);
    return { workstream, items, tracks };
  }

  getWorkstreamSummary(
    workstreamId: string,
    memberNames?: ReadonlyMap<string, string>,
    viewer?: WorkstreamViewerContext,
  ): WorkstreamSummary | null {
    const detail = this.getWorkstreamDetail(workstreamId, memberNames, viewer);
    if (!detail) return null;
    return summarizeWorkstream(detail.workstream, detail.items, detail.tracks);
  }

  createWorkstream(input: CreateWorkstreamInput): WorkstreamDetail {
    const title = clampString(
      typeof input.title === "string" ? input.title.trim() : "",
      WORKSTREAM_TITLE_MAX_CHARS,
    );
    if (!title) {
      throw createWorkstreamStoreError("Workstream title is required.");
    }
    const goal = clampString(
      typeof input.goal === "string" ? input.goal.trim() : "",
      WORKSTREAM_GOAL_MAX_CHARS,
    );
    const brief = clampString(
      typeof input.brief === "string" ? input.brief : "",
      WORKSTREAM_BRIEF_MAX_CHARS,
    );
    if (
      input.template !== undefined &&
      input.template !== null &&
      !WORKSTREAM_TEMPLATES.has(input.template as WorkstreamTemplate)
    ) {
      throw createWorkstreamStoreError(`Invalid workstream template "${String(input.template)}".`);
    }
    if (
      input.status !== undefined &&
      input.status !== null &&
      !WORKSTREAM_STATUSES.has(input.status as WorkstreamStatus)
    ) {
      throw createWorkstreamStoreError(`Invalid workstream status "${String(input.status)}".`);
    }

    const template = normalizeWorkstreamTemplate(input.template);
    const status = normalizeWorkstreamStatus(input.status);
    const projectId = normalizeOptionalId(input.projectId);
    const defaultBranch = normalizeOptionalId(input.defaultBranch, 256);
    const teamId = normalizeOptionalId(input.teamId);
    const teamSlug = normalizeOptionalId(input.teamSlug, 128);
    const teamName = normalizeOptionalId(input.teamName, 128);
    const createdByUserId = normalizeOptionalId(input.createdByUserId);
    const createdByName = normalizeOptionalId(input.createdByName, 128);
    const preparedTasks = prepareInitialItems("task", input.initialTasks);
    const preparedChecks = prepareInitialItems("check", input.initialChecks);

    if (preparedTasks.length + preparedChecks.length > WORKSTREAM_MAX_ITEMS) {
      throw createWorkstreamStoreError(
        `A workstream cannot exceed ${WORKSTREAM_MAX_ITEMS} initial items.`,
        400,
      );
    }

    const nowIso = new Date().toISOString();
    const workstream = this.insertWorkstreamRow({
      title,
      goal,
      template,
      status,
      projectId,
      defaultBranch,
      teamId,
      teamSlug,
      teamName,
      brief,
      createdByUserId,
      createdByName,
      nowIso,
    });
    const id = workstream.id;

    const createdItems: Array<WorkstreamItemRecord> = [];
    const defaultAuthor = resolveDefaultAuthor(input.author, createdByUserId, createdByName);

    for (const task of preparedTasks) {
      createdItems.push(
        this.createItem(id, {
          kind: "task",
          title: task.title,
          body: task.body,
          status: task.status,
          author: defaultAuthor,
          position: task.position,
        }),
      );
    }

    for (const check of preparedChecks) {
      createdItems.push(
        this.createItem(id, {
          kind: "check",
          title: check.title,
          body: check.body,
          status: check.status,
          author: defaultAuthor,
          position: check.position,
        }),
      );
    }

    return {
      workstream,
      items: createdItems,
      tracks: [],
    };
  }

  private insertWorkstreamRow(row: {
    readonly title: string;
    readonly goal: string;
    readonly template: WorkstreamTemplate;
    readonly status: WorkstreamStatus;
    readonly projectId: string | null;
    readonly defaultBranch: string | null;
    readonly teamId: string | null;
    readonly teamSlug: string | null;
    readonly teamName: string | null;
    readonly brief: string;
    readonly createdByUserId: string | null;
    readonly createdByName: string | null;
    readonly nowIso: string;
  }): WorkstreamRecord {
    const id = `ws_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    this.sql.exec(
      `INSERT INTO workstreams (
         id, title, goal, template, status, project_id, default_branch,
         team_id, team_slug, team_name, brief,
         created_by_user_id, created_by_name, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      row.title,
      row.goal,
      row.template,
      row.status,
      row.projectId,
      row.defaultBranch,
      row.teamId,
      row.teamSlug,
      row.teamName,
      row.brief,
      row.createdByUserId,
      row.createdByName,
      row.nowIso,
      row.nowIso,
    );
    return {
      id,
      title: row.title,
      goal: row.goal,
      template: row.template,
      status: row.status,
      projectId: row.projectId,
      defaultBranch: row.defaultBranch,
      teamId: row.teamId,
      teamSlug: row.teamSlug,
      teamName: row.teamName,
      brief: row.brief,
      createdByUserId: row.createdByUserId,
      createdByName: row.createdByName,
      createdAt: row.nowIso,
      updatedAt: row.nowIso,
    };
  }

  updateWorkstream(workstreamId: string, patch: UpdateWorkstreamPatch): WorkstreamRecord | null {
    const existing = this.getWorkstream(workstreamId);
    if (!existing) return null;

    let title = existing.title;
    if (patch.title !== undefined) {
      const next = clampString(patch.title.trim(), WORKSTREAM_TITLE_MAX_CHARS);
      if (!next) throw createWorkstreamStoreError("Workstream title cannot be empty.");
      title = next;
    }

    const goal =
      patch.goal !== undefined
        ? clampString(patch.goal.trim(), WORKSTREAM_GOAL_MAX_CHARS)
        : existing.goal;

    let template = existing.template;
    if (patch.template !== undefined) {
      if (!WORKSTREAM_TEMPLATES.has(patch.template as WorkstreamTemplate)) {
        throw createWorkstreamStoreError(
          `Invalid workstream template "${String(patch.template)}".`,
        );
      }
      template = patch.template as WorkstreamTemplate;
    }

    let status = existing.status;
    if (patch.status !== undefined) {
      if (!WORKSTREAM_STATUSES.has(patch.status as WorkstreamStatus)) {
        throw createWorkstreamStoreError(`Invalid workstream status "${String(patch.status)}".`);
      }
      status = patch.status as WorkstreamStatus;
    }

    const projectId =
      patch.projectId !== undefined ? normalizeOptionalId(patch.projectId) : existing.projectId;
    const defaultBranch =
      patch.defaultBranch !== undefined
        ? normalizeOptionalId(patch.defaultBranch, 256)
        : existing.defaultBranch;
    const teamId = patch.teamId !== undefined ? normalizeOptionalId(patch.teamId) : existing.teamId;
    const teamSlug =
      patch.teamSlug !== undefined ? normalizeOptionalId(patch.teamSlug, 128) : existing.teamSlug;
    const teamName =
      patch.teamName !== undefined ? normalizeOptionalId(patch.teamName, 128) : existing.teamName;
    const brief =
      patch.brief !== undefined
        ? clampString(patch.brief, WORKSTREAM_BRIEF_MAX_CHARS)
        : existing.brief;
    const updatedAt = new Date().toISOString();

    this.sql.exec(
      `UPDATE workstreams
       SET title = ?, goal = ?, template = ?, status = ?, project_id = ?, default_branch = ?,
           team_id = ?, team_slug = ?, team_name = ?, brief = ?, updated_at = ?
       WHERE id = ?`,
      title,
      goal,
      template,
      status,
      projectId,
      defaultBranch,
      teamId,
      teamSlug,
      teamName,
      brief,
      updatedAt,
      workstreamId,
    );

    return {
      ...existing,
      title,
      goal,
      template,
      status,
      projectId,
      defaultBranch,
      teamId,
      teamSlug,
      teamName,
      brief,
      updatedAt,
    };
  }

  deleteWorkstream(workstreamId: string): boolean {
    const existing = this.getWorkstream(workstreamId);
    if (!existing) return false;
    this.sql.exec(
      `UPDATE thread_registry SET workstream_id = NULL WHERE workstream_id = ?`,
      workstreamId,
    );
    this.sql.exec(`DELETE FROM workstream_items WHERE workstream_id = ?`, workstreamId);
    this.sql.exec(`DELETE FROM workstreams WHERE id = ?`, workstreamId);
    return true;
  }

  splitWorkstream(
    input: SplitWorkstreamInput,
    options?: {
      readonly memberNames?: ReadonlyMap<string, string> | undefined;
      readonly viewer?: WorkstreamViewerContext | undefined;
      readonly authorizeThreadMove?: ((threadId: string) => boolean) | undefined;
      readonly onThreadLinked?: ((threadId: string) => void) | undefined;
    },
  ): SplitWorkstreamStoreResult {
    const source = this.getWorkstream(input.sourceWorkstreamId);
    if (!source) {
      throw createWorkstreamStoreError(`Workstream "${input.sourceWorkstreamId}" not found.`, 404);
    }
    if (!Array.isArray(input.splits) || input.splits.length === 0) {
      throw createWorkstreamStoreError("At least 1 split specification is required.", 400);
    }
    if (input.splits.length > WORKSTREAM_MAX_SPLITS) {
      throw createWorkstreamStoreError(
        `Cannot split into more than ${WORKSTREAM_MAX_SPLITS} workstreams at once.`,
        400,
      );
    }

    const sourcePatch = input.sourcePatch;
    if (sourcePatch) {
      if (sourcePatch.title !== undefined) {
        const nextTitle = clampString(sourcePatch.title.trim(), WORKSTREAM_TITLE_MAX_CHARS);
        if (!nextTitle) {
          throw createWorkstreamStoreError("Workstream title cannot be empty.", 400);
        }
      }
      if (
        sourcePatch.status !== undefined &&
        !WORKSTREAM_STATUSES.has(sourcePatch.status as WorkstreamStatus)
      ) {
        throw createWorkstreamStoreError(
          `Invalid workstream status "${String(sourcePatch.status)}".`,
          400,
        );
      }
    }

    const sourceItems = this.listItemsForWorkstream(source.id);
    const sourceItemsById = new Map(sourceItems.map((item) => [item.id, item]));
    const claimedMovedItemIds = new Set<string>();
    const claimedKeptItemIds = new Set<string>();

    const preparedSplits = input.splits.map((spec, idx) => {
      if (!spec || typeof spec !== "object") {
        throw createWorkstreamStoreError(`Split #${idx + 1} must be an object.`, 400);
      }
      const title = clampString(
        typeof spec.title === "string" ? spec.title.trim() : "",
        WORKSTREAM_TITLE_MAX_CHARS,
      );
      if (!title) {
        throw createWorkstreamStoreError(`Split #${idx + 1} title is required.`, 400);
      }
      if (
        spec.template !== undefined &&
        spec.template !== null &&
        !WORKSTREAM_TEMPLATES.has(spec.template as WorkstreamTemplate)
      ) {
        throw createWorkstreamStoreError(
          `Invalid workstream template "${String(spec.template)}".`,
          400,
        );
      }
      const template = normalizeWorkstreamTemplate(spec.template ?? source.template);
      const goal = clampString(
        typeof spec.goal === "string" ? spec.goal.trim() : "",
        WORKSTREAM_GOAL_MAX_CHARS,
      );
      const brief = clampString(
        typeof spec.brief === "string" ? spec.brief : "",
        WORKSTREAM_BRIEF_MAX_CHARS,
      );
      const projectId =
        spec.projectId !== undefined ? normalizeOptionalId(spec.projectId) : source.projectId;
      const defaultBranch =
        spec.defaultBranch !== undefined
          ? normalizeOptionalId(spec.defaultBranch, 256)
          : source.defaultBranch;
      const teamTouched =
        spec.teamId !== undefined || spec.teamSlug !== undefined || spec.teamName !== undefined;
      const teamId = teamTouched ? normalizeOptionalId(spec.teamId) : source.teamId;
      const teamSlug = teamTouched ? normalizeOptionalId(spec.teamSlug, 128) : source.teamSlug;
      const teamName = teamTouched ? normalizeOptionalId(spec.teamName, 128) : source.teamName;
      const keepInSource = Boolean(spec.keepInSource);

      const seenItemIds = new Set<string>();
      const matchedItems: Array<WorkstreamItemRecord> = [];
      if (Array.isArray(spec.itemIds)) {
        for (const rawId of spec.itemIds) {
          if (typeof rawId !== "string") continue;
          const itemId = rawId.trim();
          if (!itemId || seenItemIds.has(itemId)) continue;
          seenItemIds.add(itemId);
          const found = sourceItemsById.get(itemId);
          if (!found) {
            throw createWorkstreamStoreError(
              `Item "${itemId}" not found in source workstream "${source.id}".`,
              404,
            );
          }
          if (!keepInSource) {
            if (claimedMovedItemIds.has(itemId)) {
              throw createWorkstreamStoreError(
                `Item "${itemId}" cannot be moved into multiple split workstreams.`,
                400,
              );
            }
            if (claimedKeptItemIds.has(itemId)) {
              throw createWorkstreamStoreError(
                `Item "${itemId}" cannot be both moved and kept in source across split workstreams.`,
                400,
              );
            }
            claimedMovedItemIds.add(itemId);
          } else {
            if (claimedMovedItemIds.has(itemId)) {
              throw createWorkstreamStoreError(
                `Item "${itemId}" cannot be both moved and kept in source across split workstreams.`,
                400,
              );
            }
            claimedKeptItemIds.add(itemId);
          }
          matchedItems.push(found);
        }
      }

      const seenThreadIds = new Set<string>();
      const threadIds: Array<string> = [];
      if (Array.isArray(spec.threadIds)) {
        for (const rawTid of spec.threadIds) {
          if (typeof rawTid !== "string") continue;
          const tid = rawTid.trim();
          if (!tid || seenThreadIds.has(tid)) continue;
          seenThreadIds.add(tid);
          threadIds.push(tid);
        }
      }

      const initialTasks = prepareInitialItems("task", spec.initialTasks);
      const initialChecks = prepareInitialItems("check", spec.initialChecks);
      if (matchedItems.length + initialTasks.length + initialChecks.length > WORKSTREAM_MAX_ITEMS) {
        throw createWorkstreamStoreError(
          `Split "${title}" exceeds the ${WORKSTREAM_MAX_ITEMS}-item limit.`,
          400,
        );
      }

      return {
        title,
        goal,
        brief,
        template,
        projectId,
        defaultBranch,
        teamId,
        teamSlug,
        teamName,
        keepInSource,
        matchedItems,
        threadIds,
        initialTasks,
        initialChecks,
      };
    });

    const nowIso = new Date().toISOString();
    const createdByUserId = normalizeOptionalId(input.createdByUserId);
    const createdByName = normalizeOptionalId(input.createdByName, 128);
    const defaultAuthor = resolveDefaultAuthor(input.author, createdByUserId, createdByName);
    const trimmedNote = typeof input.note === "string" ? input.note.trim() : "";

    const removedSourceItemIds: Array<string> = [];
    const movedThreads: Array<{
      readonly threadId: string;
      readonly previousWorkstreamId: string | null;
      readonly newWorkstreamId: string;
    }> = [];
    const skippedThreadIds: Array<string> = [];
    const alreadyMovedThreadIds = new Set<string>();

    const createdEntriesMeta: Array<{
      readonly id: string;
      readonly title: string;
      readonly items: Array<WorkstreamItemRecord>;
      readonly movedItemIds: Array<string>;
      readonly movedThreadIds: Array<string>;
    }> = [];

    for (const split of preparedSplits) {
      const { id: newWsId } = this.insertWorkstreamRow({
        title: split.title,
        goal: split.goal,
        template: split.template,
        status: "active",
        projectId: split.projectId,
        defaultBranch: split.defaultBranch,
        teamId: split.teamId,
        teamSlug: split.teamSlug,
        teamName: split.teamName,
        brief: split.brief,
        createdByUserId,
        createdByName,
        nowIso,
      });

      const posByKind: Record<WorkstreamItemKind, number> = { task: 0, check: 0, note: 0 };
      const createdItems: Array<WorkstreamItemRecord> = [];
      const movedItemIds: Array<string> = [];

      for (const srcItem of split.matchedItems) {
        const position = posByKind[srcItem.kind]++;
        if (!split.keepInSource) {
          this.sql.exec(
            `UPDATE workstream_items
             SET workstream_id = ?, position = ?, updated_at = ?
             WHERE workstream_id = ? AND id = ?`,
            newWsId,
            position,
            nowIso,
            source.id,
            srcItem.id,
          );
          removedSourceItemIds.push(srcItem.id);
          movedItemIds.push(srcItem.id);
          createdItems.push({
            ...srcItem,
            workstreamId: newWsId,
            position,
            updatedAt: nowIso,
          });
        } else {
          const copied = this.createItem(newWsId, {
            kind: srcItem.kind,
            title: srcItem.title,
            body: srcItem.body,
            status: srcItem.status,
            threadId: srcItem.threadId,
            assigneeUserId: srcItem.assigneeUserId,
            assigneeName: srcItem.assigneeName,
            evidence: srcItem.evidence,
            author: srcItem.author,
            position,
          });
          movedItemIds.push(copied.id);
          createdItems.push(copied);
        }
      }

      for (const task of split.initialTasks) {
        const position = posByKind.task++;
        createdItems.push(
          this.createItem(newWsId, {
            kind: "task",
            title: task.title,
            body: task.body,
            status: task.status,
            author: defaultAuthor,
            position,
          }),
        );
      }

      for (const check of split.initialChecks) {
        const position = posByKind.check++;
        createdItems.push(
          this.createItem(newWsId, {
            kind: "check",
            title: check.title,
            body: check.body,
            status: check.status,
            author: defaultAuthor,
            position,
          }),
        );
      }

      if (createdItems.length < WORKSTREAM_MAX_ITEMS) {
        const provenanceLines = [`Split from workstream "${source.title}" (${source.id}).`];
        if (trimmedNote) {
          provenanceLines.push("", trimmedNote);
        }
        createdItems.push(
          this.createItem(newWsId, {
            kind: "note",
            title: `Split from "${source.title}"`,
            body: provenanceLines.join("\n"),
            status: "open",
            author: defaultAuthor,
            position: posByKind.note++,
          }),
        );
      }

      const movedThreadIds: Array<string> = [];
      for (const tid of split.threadIds) {
        if (alreadyMovedThreadIds.has(tid)) {
          skippedThreadIds.push(tid);
          continue;
        }
        if (options?.authorizeThreadMove && !options.authorizeThreadMove(tid)) {
          skippedThreadIds.push(tid);
          continue;
        }
        const linked = this.linkThread(tid, newWsId);
        if (!linked.found) {
          skippedThreadIds.push(tid);
          continue;
        }
        options?.onThreadLinked?.(tid);
        alreadyMovedThreadIds.add(tid);
        movedThreadIds.push(tid);
        movedThreads.push({
          threadId: tid,
          previousWorkstreamId: linked.previousWorkstreamId,
          newWorkstreamId: newWsId,
        });
      }

      createdEntriesMeta.push({
        id: newWsId,
        title: split.title,
        items: createdItems,
        movedItemIds,
        movedThreadIds,
      });
    }

    if (
      sourcePatch &&
      (sourcePatch.title !== undefined ||
        sourcePatch.goal !== undefined ||
        sourcePatch.brief !== undefined ||
        sourcePatch.status !== undefined)
    ) {
      this.updateWorkstream(source.id, {
        ...(sourcePatch.title !== undefined ? { title: sourcePatch.title } : {}),
        ...(sourcePatch.goal !== undefined ? { goal: sourcePatch.goal } : {}),
        ...(sourcePatch.brief !== undefined ? { brief: sourcePatch.brief } : {}),
        ...(sourcePatch.status !== undefined ? { status: sourcePatch.status } : {}),
      });
    } else {
      this.touchWorkstream(source.id, nowIso);
    }

    const remainingSourceCount = sourceItems.length - removedSourceItemIds.length;
    let sourceAuditNote: WorkstreamItemRecord | null = null;
    if (remainingSourceCount < WORKSTREAM_MAX_ITEMS) {
      const summaryLines = createdEntriesMeta.map((c) => `- ${c.title} (${c.id})`);
      if (trimmedNote) {
        summaryLines.push("", trimmedNote);
      }
      sourceAuditNote = this.createItem(source.id, {
        kind: "note",
        title: `Split into ${createdEntriesMeta.length} workstream${createdEntriesMeta.length === 1 ? "" : "s"}`,
        body: summaryLines.join("\n"),
        status: "open",
        author: defaultAuthor,
      });
    }

    const sourceSummary = this.getWorkstreamSummary(
      source.id,
      options?.memberNames,
      options?.viewer,
    )!;
    const sourceOrgSummary = this.getWorkstreamSummary(source.id, options?.memberNames)!;
    const created = createdEntriesMeta.map((entry) => ({
      workstream: this.getWorkstreamSummary(entry.id, options?.memberNames, options?.viewer)!,
      orgSummary: this.getWorkstreamSummary(entry.id, options?.memberNames)!,
      items: entry.items,
      movedItemIds: entry.movedItemIds,
      movedThreadIds: entry.movedThreadIds,
    }));

    return {
      source: sourceSummary,
      sourceOrgSummary,
      removedSourceItemIds,
      sourceAuditNote,
      created,
      movedThreads,
      skippedThreadIds,
    };
  }

  createItem(workstreamId: string, input: CreateWorkstreamItemInput): WorkstreamItemRecord {
    const existingWs = this.getWorkstream(workstreamId);
    if (!existingWs) {
      throw createWorkstreamStoreError(`Workstream "${workstreamId}" not found.`, 404);
    }
    if (!WORKSTREAM_ITEM_KINDS.has(input.kind)) {
      throw createWorkstreamStoreError(`Invalid item kind "${String(input.kind)}".`);
    }

    const countRow = this.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM workstream_items WHERE workstream_id = ?`,
        workstreamId,
      )
      .toArray()[0];
    if ((countRow?.cnt ?? 0) >= WORKSTREAM_MAX_ITEMS) {
      throw createWorkstreamStoreError(
        `Workstream item limit (${WORKSTREAM_MAX_ITEMS}) reached.`,
        409,
      );
    }

    const title = clampString(
      typeof input.title === "string" ? input.title.trim() : "",
      WORKSTREAM_ITEM_TITLE_MAX_CHARS,
    );
    if (!title) {
      throw createWorkstreamStoreError("Item title is required.");
    }
    const body = clampString(
      typeof input.body === "string" ? input.body : "",
      WORKSTREAM_ITEM_BODY_MAX_CHARS,
    );
    const status = normalizeItemStatus(input.kind, input.status);
    const threadId = normalizeOptionalId(input.threadId);
    const assigneeUserId = normalizeOptionalId(input.assigneeUserId);
    const assigneeName = normalizeOptionalId(input.assigneeName, 128);
    const evidence =
      typeof input.evidence === "string" && input.evidence.length > 0
        ? clampString(input.evidence, WORKSTREAM_ITEM_EVIDENCE_MAX_CHARS)
        : null;
    const author = normalizeAuthor(input.author);

    let position: number;
    if (typeof input.position === "number" && Number.isFinite(input.position)) {
      position = Math.trunc(input.position);
    } else {
      const maxPosRow = this.sql
        .exec<{ max_pos: number | null }>(
          `SELECT MAX(position) AS max_pos FROM workstream_items WHERE workstream_id = ? AND kind = ?`,
          workstreamId,
          input.kind,
        )
        .toArray()[0];
      position =
        maxPosRow?.max_pos === null || maxPosRow?.max_pos === undefined ? 0 : maxPosRow.max_pos + 1;
    }

    const id = `wsi_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    this.sql.exec(
      `INSERT INTO workstream_items (
         id, workstream_id, kind, title, body, status, thread_id,
         assignee_user_id, assignee_name, evidence, author_json, position, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      workstreamId,
      input.kind,
      title,
      body,
      status,
      threadId,
      assigneeUserId,
      assigneeName,
      evidence,
      author ? JSON.stringify(author) : null,
      position,
      nowIso,
      nowIso,
    );
    this.touchWorkstream(workstreamId, nowIso);

    return {
      id,
      workstreamId,
      kind: input.kind,
      title,
      body,
      status,
      threadId,
      assigneeUserId,
      assigneeName,
      evidence,
      author,
      position,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  updateItem(
    workstreamId: string,
    itemId: string,
    patch: UpdateWorkstreamItemPatch,
  ): WorkstreamItemRecord | null {
    const existing = this.getItem(workstreamId, itemId);
    if (!existing) return null;

    let title = existing.title;
    if (patch.title !== undefined) {
      const next = clampString(patch.title.trim(), WORKSTREAM_ITEM_TITLE_MAX_CHARS);
      if (!next) throw createWorkstreamStoreError("Item title cannot be empty.");
      title = next;
    }

    const body =
      patch.body !== undefined
        ? clampString(patch.body, WORKSTREAM_ITEM_BODY_MAX_CHARS)
        : existing.body;
    const status =
      patch.status !== undefined
        ? normalizeItemStatus(existing.kind, patch.status)
        : existing.status;
    const threadId =
      patch.threadId !== undefined ? normalizeOptionalId(patch.threadId) : existing.threadId;
    const assigneeUserId =
      patch.assigneeUserId !== undefined
        ? normalizeOptionalId(patch.assigneeUserId)
        : existing.assigneeUserId;
    const assigneeName =
      patch.assigneeName !== undefined
        ? normalizeOptionalId(patch.assigneeName, 128)
        : existing.assigneeName;
    const evidence =
      patch.evidence !== undefined
        ? typeof patch.evidence === "string" && patch.evidence.length > 0
          ? clampString(patch.evidence, WORKSTREAM_ITEM_EVIDENCE_MAX_CHARS)
          : null
        : existing.evidence;
    const position =
      patch.position !== undefined && Number.isFinite(patch.position)
        ? Math.trunc(patch.position)
        : existing.position;
    const updatedAt = new Date().toISOString();

    this.sql.exec(
      `UPDATE workstream_items
       SET title = ?, body = ?, status = ?, thread_id = ?, assignee_user_id = ?, assignee_name = ?,
           evidence = ?, position = ?, updated_at = ?
       WHERE workstream_id = ? AND id = ?`,
      title,
      body,
      status,
      threadId,
      assigneeUserId,
      assigneeName,
      evidence,
      position,
      updatedAt,
      workstreamId,
      itemId,
    );
    this.touchWorkstream(workstreamId, updatedAt);

    return {
      ...existing,
      title,
      body,
      status,
      threadId,
      assigneeUserId,
      assigneeName,
      evidence,
      position,
      updatedAt,
    };
  }

  deleteItem(workstreamId: string, itemId: string): boolean {
    const existing = this.getItem(workstreamId, itemId);
    if (!existing) return false;
    this.sql.exec(
      `DELETE FROM workstream_items WHERE workstream_id = ? AND id = ?`,
      workstreamId,
      itemId,
    );
    this.touchWorkstream(workstreamId, new Date().toISOString());
    return true;
  }

  linkThread(
    threadId: string,
    workstreamId: string | null,
  ): {
    readonly previousWorkstreamId: string | null;
    readonly workstreamId: string | null;
    readonly found: boolean;
  } {
    if (workstreamId !== null && !this.getWorkstream(workstreamId)) {
      throw createWorkstreamStoreError(`Workstream "${workstreamId}" not found.`, 404);
    }
    const row = this.sql
      .exec<{ workstream_id: string | null }>(
        `SELECT workstream_id FROM thread_registry WHERE thread_id = ? AND deleted_at IS NULL LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    if (!row) {
      return { previousWorkstreamId: null, workstreamId, found: false };
    }
    const previousWorkstreamId = row.workstream_id ?? null;
    this.sql.exec(
      `UPDATE thread_registry SET workstream_id = ? WHERE thread_id = ? AND deleted_at IS NULL`,
      workstreamId,
      threadId,
    );
    const nowIso = new Date().toISOString();
    if (previousWorkstreamId && previousWorkstreamId !== workstreamId) {
      this.touchWorkstream(previousWorkstreamId, nowIso);
    }
    if (workstreamId) {
      this.touchWorkstream(workstreamId, nowIso);
    }
    return { previousWorkstreamId, workstreamId, found: true };
  }

  getWorkstreamIdForThread(threadId: string): string | null {
    const row = this.sql
      .exec<{ workstream_id: string | null }>(
        `SELECT workstream_id FROM thread_registry WHERE thread_id = ? AND deleted_at IS NULL LIMIT 1`,
        threadId,
      )
      .toArray()[0];
    return row?.workstream_id ?? null;
  }

  private loadCollaboratorsByThread(
    threadIds: ReadonlyArray<string>,
  ): ReadonlyMap<string, ReadonlySet<string>> {
    const map = new Map<string, Set<string>>();
    if (threadIds.length === 0) return map;
    const placeholders = threadIds.map(() => "?").join(", ");
    try {
      const rows = this.sql
        .exec<{ thread_id: string; user_id: string }>(
          `SELECT thread_id, user_id FROM thread_collaborators WHERE thread_id IN (${placeholders})`,
          ...threadIds,
        )
        .toArray();
      for (const row of rows) {
        let set = map.get(row.thread_id);
        if (!set) {
          set = new Set<string>();
          map.set(row.thread_id, set);
        }
        set.add(row.user_id);
      }
    } catch {
      // ignore if migration has not run yet
    }
    return map;
  }

  private loadTeamCollaboratorsByThread(
    threadIds: ReadonlyArray<string>,
  ): ReadonlyMap<string, ReadonlySet<string>> {
    const map = new Map<string, Set<string>>();
    if (threadIds.length === 0) return map;
    const placeholders = threadIds.map(() => "?").join(", ");
    try {
      const rows = this.sql
        .exec<{ thread_id: string; team_id: string }>(
          `SELECT thread_id, team_id FROM thread_team_collaborators WHERE thread_id IN (${placeholders})`,
          ...threadIds,
        )
        .toArray();
      for (const row of rows) {
        let set = map.get(row.thread_id);
        if (!set) {
          set = new Set<string>();
          map.set(row.thread_id, set);
        }
        set.add(row.team_id);
      }
    } catch {
      // ignore if migration has not run yet
    }
    return map;
  }

  private parseTrackRows(
    rows: ReadonlyArray<ThreadTrackRow>,
    fallbackWorkstreamId: string | null,
    memberNames?: ReadonlyMap<string, string>,
  ): Array<{
    readonly row: ThreadTrackRow;
    readonly workstreamId: string;
    readonly accessMode: ThreadAccessMode;
    readonly baseTrack: Omit<WorkstreamTrackSummary, "myRole">;
  }> {
    const parsed: Array<{
      readonly row: ThreadTrackRow;
      readonly workstreamId: string;
      readonly accessMode: ThreadAccessMode;
      readonly baseTrack: Omit<WorkstreamTrackSummary, "myRole">;
    }> = [];
    for (const row of rows) {
      const wsId = row.workstream_id ?? fallbackWorkstreamId;
      if (!wsId) continue;
      const accessMode = normalizeAccessMode(row.access_mode);
      const summary = parseTrackSummaryFromShell({
        threadId: row.thread_id,
        workstreamId: wsId,
        projectId: row.project_id ?? null,
        shell: parseShellJson(row.shell_json),
        createdByUserId: row.created_by_user_id ?? null,
        createdByName: (row.created_by_user_id && memberNames?.get(row.created_by_user_id)) ?? null,
        fallbackUpdatedAtMs: row.updated_at,
        accessMode,
      });
      parsed.push({ row, workstreamId: wsId, accessMode, baseTrack: summary });
    }
    return parsed;
  }

  private projectTracksForViewer(
    parsedRows: ReadonlyArray<{
      readonly row: ThreadTrackRow;
      readonly accessMode: ThreadAccessMode;
      readonly baseTrack: Omit<WorkstreamTrackSummary, "myRole">;
    }>,
    collabsByThread: ReadonlyMap<string, ReadonlySet<string>>,
    teamCollabsByThread: ReadonlyMap<string, ReadonlySet<string>>,
    viewer?: WorkstreamViewerContext,
  ): Array<WorkstreamTrackSummary> {
    const tracks: Array<WorkstreamTrackSummary> = [];
    for (const item of parsedRows) {
      const { row, accessMode, baseTrack } = item;
      const myRole: ThreadAccessRole = viewer
        ? resolveThreadAccessRole({
            ownerUserId: row.created_by_user_id ?? null,
            accessMode,
            isCollaborator: collabsByThread.get(row.thread_id)?.has(viewer.userId) ?? false,
            isTeamCollaborator: hasMatchingTeamId(
              teamCollabsByThread.get(row.thread_id),
              viewer.teamIds,
            ),
            viewerUserId: viewer.userId,
            viewerCanWrite: viewer.canWrite,
          })
        : accessMode === "private"
          ? "none"
          : accessMode === "org_collaborate"
            ? "collaborate"
            : "view";
      if (myRole === "none") continue;
      tracks.push({ ...baseTrack, myRole });
    }
    return tracks;
  }

  private mapTrackRows(
    rows: ReadonlyArray<ThreadTrackRow>,
    fallbackWorkstreamId: string | null,
    memberNames?: ReadonlyMap<string, string>,
    viewer?: WorkstreamViewerContext,
  ): Array<WorkstreamTrackSummary> {
    const parsedRows = this.parseTrackRows(rows, fallbackWorkstreamId, memberNames);
    const threadIds = parsedRows.map((p) => p.row.thread_id);
    const collabsByThread = viewer
      ? this.loadCollaboratorsByThread(threadIds)
      : new Map<string, ReadonlySet<string>>();
    const teamCollabsByThread =
      viewer && viewer.teamIds
        ? this.loadTeamCollaboratorsByThread(threadIds)
        : new Map<string, ReadonlySet<string>>();
    return this.projectTracksForViewer(parsedRows, collabsByThread, teamCollabsByThread, viewer);
  }

  private queryTrackRows(workstreamId?: string): Array<ThreadTrackRow> {
    const filter = workstreamId ? "workstream_id = ?" : "workstream_id IS NOT NULL";
    return this.sql
      .exec<ThreadTrackRow>(
        `SELECT thread_id, workstream_id, project_id, shell_json, created_by_user_id, access_mode, updated_at
         FROM thread_registry
         WHERE ${filter} AND deleted_at IS NULL AND prewarmed_only = 0
         ORDER BY updated_at DESC`,
        ...(workstreamId ? [workstreamId] : []),
      )
      .toArray();
  }

  prepareTracksBroadcast(
    workstreamId: string,
    memberNames?: ReadonlyMap<string, string>,
  ): {
    readonly forViewer: (viewer?: WorkstreamViewerContext) => {
      readonly tracks: Array<WorkstreamTrackSummary>;
      readonly workstream: WorkstreamSummary;
    };
  } | null {
    const workstream = this.getWorkstream(workstreamId);
    if (!workstream) return null;
    const items = this.listItemsForWorkstream(workstreamId);
    const parsedRows = this.parseTrackRows(
      this.queryTrackRows(workstreamId),
      workstreamId,
      memberNames,
    );
    const threadIds = parsedRows.map((p) => p.row.thread_id);
    const collabsByThread = this.loadCollaboratorsByThread(threadIds);
    const teamCollabsByThread = this.loadTeamCollaboratorsByThread(threadIds);
    return {
      forViewer: (viewer?: WorkstreamViewerContext) => {
        const tracks = this.projectTracksForViewer(
          parsedRows,
          collabsByThread,
          teamCollabsByThread,
          viewer,
        );
        return {
          tracks,
          workstream: summarizeWorkstream(workstream, items, tracks),
        };
      },
    };
  }

  listTracksForWorkstream(
    workstreamId: string,
    memberNames?: ReadonlyMap<string, string>,
    viewer?: WorkstreamViewerContext,
  ): Array<WorkstreamTrackSummary> {
    return this.mapTrackRows(this.queryTrackRows(workstreamId), workstreamId, memberNames, viewer);
  }

  listAllWorkstreamTracks(
    memberNames?: ReadonlyMap<string, string>,
    viewer?: WorkstreamViewerContext,
  ): Array<WorkstreamTrackSummary> {
    return this.mapTrackRows(this.queryTrackRows(), null, memberNames, viewer);
  }

  countTracksForWorkstream(workstreamId: string): number {
    const row = this.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM thread_registry
         WHERE workstream_id = ? AND deleted_at IS NULL AND prewarmed_only = 0`,
        workstreamId,
      )
      .toArray()[0];
    return row?.cnt ?? 0;
  }

  private touchWorkstream(workstreamId: string, iso: string): void {
    this.sql.exec(`UPDATE workstreams SET updated_at = ? WHERE id = ?`, iso, workstreamId);
  }
}
