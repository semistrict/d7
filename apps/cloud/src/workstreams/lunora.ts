import { defineSchema, defineTable, v, type Infer } from "@lunora/server";
import {
  createShardCtxDb,
  runShardMigrations,
  type SchemaLike,
  type SqlExec,
} from "@lunora/shard-engine";
import { runSqlMigrations } from "../db/migrate.ts";

const nullableText = v.union(v.string(), v.null());
const nullableNumber = v.union(v.number(), v.null());

const schema = defineSchema({
  workstreams: defineTable({
    title: v.string(),
    goal: v.string(),
    status: v.string(),
    template: v.string(),
    team_id: nullableText,
    team_slug: nullableText,
    project_repos_json: v.string(),
    participant_user_ids_json: v.string(),
    participant_team_ids_json: v.string(),
    coordinator_json: v.optional(nullableText),
    coordinator_model_selection_json: v.optional(nullableText),
    thread_defaults_json: v.optional(nullableText),
    persistent_agent_json: v.optional(nullableText),
    created_by_user_id: v.string(),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .commitOrdered()
    .index("byTeam", ["team_slug"]),
  workstreamItems: defineTable({
    workstream_id: v.string(),
    kind: v.string(),
    title: v.string(),
    body: v.string(),
    status: nullableText,
    priority: v.optional(nullableText),
    sort_order: v.optional(nullableNumber),
    tags_json: v.optional(nullableText),
    project_repos_json: v.optional(nullableText),
    author_user_id: v.string(),
    author_display_name: v.string(),
    author_avatar_url: nullableText,
    created_at: v.number(),
    updated_at: v.number(),
    prompt: v.optional(nullableText),
    filing_state: v.string(),
    auto_file_at: v.optional(nullableNumber),
    provenance_json: v.optional(nullableText),
    schedule_json: v.optional(nullableText),
    due_at: v.optional(nullableNumber),
    depends_on_task_id: v.optional(nullableText),
    schedule_state: v.string(),
    claimed_by_user_id: v.optional(nullableText),
    claimed_by_display_name: v.optional(nullableText),
    claimed_by_avatar_url: v.optional(nullableText),
    claimed_at: v.optional(nullableNumber),
    claim_expires_at: v.optional(nullableNumber),
    linked_thread_id: v.optional(nullableText),
    linked_environment_id: v.optional(nullableText),
    completed_by_user_id: v.optional(nullableText),
    completed_by_display_name: v.optional(nullableText),
    completed_by_avatar_url: v.optional(nullableText),
    completed_at: v.optional(nullableNumber),
    outcome_summary: v.optional(nullableText),
  })
    .index("byWorkstream", ["workstream_id", "created_at"])
    .index("byFiling", ["filing_state", "auto_file_at"])
    .index("bySchedule", ["schedule_state", "due_at"])
    .index("byDependency", ["depends_on_task_id"])
    .index("byClaim", ["claimed_by_user_id"]),
  workstreamThreads: defineTable({
    workstream_id: v.string(),
    thread_id: v.string(),
    environment_id: nullableText,
    title: v.string(),
    owner_user_id: v.string(),
    owner_display_name: v.string(),
    branch: nullableText,
    linked_at: v.number(),
    role: v.optional(nullableText),
  })
    .index("byWorkstream", ["workstream_id", "linked_at"])
    .index("byThread", ["thread_id"]),
  workstreamWatches: defineTable({
    workstream: v.string(),
    machine: v.string(),
    watcher: v.string(),
    owner: v.string(),
    login: v.string(),
    ongoing: v.number(),
    launches: v.string(),
    changes: v.string(),
    delivery: nullableText,
    due: nullableNumber,
    first_change_at: v.optional(nullableNumber),
    kind: v.optional(nullableText),
    filter_threads_json: v.optional(nullableText),
    filter_events_json: v.optional(nullableText),
    explicit_watch: v.optional(nullableNumber),
    opened_at: v.optional(nullableNumber),
    hold_gen: v.optional(nullableText),
  })
    .index("byWatcher", ["workstream", "machine", "watcher"])
    .index("byDue", ["due"])
    .index("byDelivery", ["delivery"]),
  workstreamReports: defineTable({
    thread_id: v.string(),
    status: v.string(),
    finished_at: nullableNumber,
    pull_requests_json: v.string(),
    recap_json: nullableText,
    overview_json: v.optional(nullableText),
  }).index("byThread", ["thread_id"]),
  workstreamEvents: defineTable({
    workstream_id: v.string(),
    seq: v.number(),
    type: v.string(),
    summary: v.string(),
    actor_user_id: nullableText,
    actor_display_name: nullableText,
    source_thread_id: nullableText,
    item_id: nullableText,
    thread_id: nullableText,
    pr_url: nullableText,
    payload_json: nullableText,
    created_at: v.number(),
  })
    .index("byWorkstreamSeq", ["workstream_id", "seq"])
    .index("byWorkstreamTime", ["workstream_id", "created_at"]),
  cloudProjects: defineTable({
    title: v.string(),
    description: v.string(),
    repo_canonical_key: nullableText,
    repo_full_name: nullableText,
    default_branch: nullableText,
    remote_url: nullableText,
    project_icon_json: nullableText,
    favicon_data_url: v.optional(nullableText),
    scripts_json: v.string(),
    default_thread_env_mode: nullableText,
    archived_at: nullableNumber,
    created_by_user_id: v.string(),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .commitOrdered()
    .index("byRepo", ["repo_canonical_key"]),
  cloudProjectCheckouts: defineTable({
    cloud_project_id: v.string(),
    environment_id: v.string(),
    local_project_id: v.string(),
    owner_user_id: v.string(),
    owner_display_name: v.string(),
    machine_label: nullableText,
    workspace_root: nullableText,
    repo_canonical_key: nullableText,
    repo_full_name: nullableText,
    default_branch: nullableText,
    binding_source: v.string(),
    updated_at: v.number(),
  })
    .index("byProject", ["cloud_project_id", "updated_at"])
    .index("byEnvironment", ["environment_id", "local_project_id"])
    .index("byOwner", ["owner_user_id", "updated_at"]),
  cloudMemories: defineTable({
    slug: v.string(),
    summary: v.string(),
    body: v.string(),
    rationale: v.string(),
    scope: v.string(),
    project_id: nullableText,
    target_user_id: nullableText,
    target_user_display_name: nullableText,
    when_files_json: v.string(),
    author_user_id: v.string(),
    author_display_name: v.string(),
    author_avatar_url: nullableText,
    updated_by_user_id: v.string(),
    updated_by_display_name: v.string(),
    revision: v.number(),
    archived_at: nullableNumber,
    archived_reason: nullableText,
    created_at: v.number(),
    updated_at: v.number(),
  })
    .commitOrdered()
    .index("byScope", ["scope", "updated_at"])
    .index("byProject", ["project_id", "updated_at"])
    .index("byTargetUser", ["target_user_id", "updated_at"])
    .index("bySlug", ["slug"]),
  cloudMemoryRevisions: defineTable({
    memory_id: v.string(),
    revision: v.number(),
    slug: v.string(),
    summary: v.string(),
    body: v.string(),
    rationale: v.string(),
    scope: v.string(),
    project_id: nullableText,
    target_user_id: nullableText,
    when_files_json: v.string(),
    editor_user_id: v.string(),
    editor_display_name: v.string(),
    action: v.string(),
    reason: nullableText,
    created_at: v.number(),
  }).index("byMemory", ["memory_id", "revision"]),
  cloudReviews: defineTable({
    number: v.number(),
    project_id: nullableText,
    repo: nullableText,
    branch: nullableText,
    base: nullableText,
    head: nullableText,
    snapshot_of: nullableText,
    title: v.string(),
    instructions: nullableText,
    user_guidance: v.optional(nullableText),
    user_guidance_truncated: v.optional(v.union(v.boolean(), v.null())),
    summary: nullableText,
    state: v.string(),
    model: nullableText,
    implementer_model: nullableText,
    requested_thread_id: nullableText,
    implementer_thread_id: nullableText,
    environment_id: nullableText,
    workstream_id: nullableText,
    requested_by_user_id: nullableText,
    requested_by_display_name: nullableText,
    requested_by_avatar_url: nullableText,
    walkthrough_steps: nullableNumber,
    reviewers_json: v.string(),
    findings_json: v.string(),
    responses_json: v.string(),
    events_json: v.string(),
    requested_at: v.number(),
    updated_at: v.number(),
    closed_at: nullableNumber,
  })
    .commitOrdered()
    .index("byNumber", ["number"])
    .index("byProject", ["project_id", "updated_at"])
    .index("byThread", ["requested_thread_id", "updated_at"])
    .index("byRepoBranch", ["repo", "branch", "updated_at"])
    .index("byState", ["state", "updated_at"]),
  cloudReviewWalkthroughs: defineTable({
    review_id: v.string(),
    walkthrough_json: v.string(),
    updated_at: v.number(),
  }).index("byReview", ["review_id"]),
  cloudReviewSettings: defineTable({
    project_id: v.optional(nullableText),
    default_reviewer_json: nullableText,
    updated_at: v.number(),
  }).index("byProject", ["project_id"]),
  cloudReviewGuides: defineTable({
    pr_key: v.string(),
    host: v.string(),
    repository: v.string(),
    number: v.number(),
    head_sha: v.string(),
    generated_at: v.string(),
    guide_json: v.string(),
    created_by_user_id: v.string(),
    created_by_display_name: v.string(),
    created_by_login: nullableText,
    created_by_avatar_url: nullableText,
    agent_provider: nullableText,
    agent_provider_label: nullableText,
    agent_model: v.string(),
    agent_model_label: nullableText,
    revision: v.optional(v.number()),
    updated_at: v.number(),
  })
    .commitOrdered()
    .index("byPrKey", ["pr_key"])
    .index("byRepo", ["host", "repository", "number"]),
});

type Tables = typeof schema.tables;
type Projection<T extends keyof Tables> = {
  [K in keyof Tables[T]["shape"]]: Exclude<Infer<Tables[T]["shape"][K]>, undefined>;
};

export type WorkstreamRow = Projection<"workstreams"> & { id: string; sync_revision: number };
export type WorkstreamItemRow = Projection<"workstreamItems"> & { id: string };
export type WorkstreamThreadRow = Projection<"workstreamThreads">;
export type WorkstreamWatchRow = Projection<"workstreamWatches"> & { id: string };
export type WorkstreamReportRow = Projection<"workstreamReports">;
export type WorkstreamEventRow = Projection<"workstreamEvents"> & { id: string };
export type CloudProjectRow = Projection<"cloudProjects"> & { id: string; sync_revision: number };
export type CloudProjectCheckoutRow = Projection<"cloudProjectCheckouts"> & { id: string };
export type CloudMemoryRow = Projection<"cloudMemories"> & { id: string; sync_revision: number };
export type CloudMemoryRevisionRow = Projection<"cloudMemoryRevisions"> & { id: string };
export type CloudReviewRow = Projection<"cloudReviews"> & { id: string; sync_revision: number };
export type CloudReviewWalkthroughRow = Projection<"cloudReviewWalkthroughs"> & { id: string };
export type CloudReviewSettingsRow = Projection<"cloudReviewSettings"> & { id: string };
export type CloudReviewGuideRow = Projection<"cloudReviewGuides"> & {
  id: string;
  sync_revision: number;
};

// The engine accepts the server builder at runtime but its generic trigger context is narrower.
const shardSchema = schema as unknown as SchemaLike;

export const linkId = (workstream: string, thread: string) => workstream + ":" + thread;

function viewColumns(table: keyof typeof schema.tables) {
  const fields = Object.keys(schema.tables[table].shape);
  const columns = fields.map((field) => `json_extract(__doc__, '$.${field}') AS ${field}`);
  if (table === "workstreams") {
    columns.push("json_extract(__doc__, '$._commitSeq') AS sync_revision");
  }
  if (
    table === "workstreams" ||
    table === "workstreamItems" ||
    table === "workstreamWatches" ||
    table === "workstreamEvents"
  )
    columns.unshift("id");
  return columns;
}

function importTable(
  table: keyof typeof schema.tables,
  legacy: string,
  id: string,
  time: string,
  omitLegacy: ReadonlySet<string> = new Set(),
) {
  const fields = Object.keys(schema.tables[table].shape).filter((field) => !omitLegacy.has(field));
  const pairs = fields.map((field) => `'${field}', ${field}`);
  if (table === "workstreams") {
    pairs.push("'_commitSeq', 0");
  }
  // Preserve permission joins and alarm queries as read-only projections of the shard.
  return [
    `ALTER TABLE ${legacy} RENAME TO ${legacy}_pre_lunora`,
    `INSERT INTO ${table} (id, _creationTime, __doc__)
       SELECT ${id}, ${time}, json_object('_id', ${id}, '_creationTime', ${time}, ${pairs.join(", ")})
       FROM ${legacy}_pre_lunora`,
    `CREATE VIEW ${legacy} AS SELECT ${viewColumns(table).join(", ")} FROM ${table}`,
  ];
}

const cutover = {
  id: "019_lunora_workstreams",
  statements: [
    ...importTable(
      "workstreamWatches",
      "org_workstream_watches",
      "json_array(workstream,machine,watcher)",
      "COALESCE(due,0)",
      new Set([
        "first_change_at",
        "kind",
        "filter_threads_json",
        "filter_events_json",
        "explicit_watch",
        "opened_at",
        "hold_gen",
      ]),
    ),
    ...importTable(
      "workstreams",
      "org_workstreams",
      "id",
      "created_at",
      new Set([
        "coordinator_json",
        "coordinator_model_selection_json",
        "thread_defaults_json",
        "persistent_agent_json",
      ]),
    ),
    ...importTable(
      "workstreamItems",
      "org_workstream_items",
      "id",
      "created_at",
      new Set(["priority", "sort_order", "tags_json", "project_repos_json"]),
    ),
    ...importTable(
      "workstreamThreads",
      "org_workstream_threads",
      "workstream_id || ':' || thread_id",
      "linked_at",
      new Set(["role"]),
    ),
    ...importTable(
      "workstreamReports",
      "org_thread_reports",
      "'report:' || thread_id",
      "COALESCE(finished_at, 0)",
      new Set(["overview_json"]),
    ),
  ],
};

const coordinatorView = {
  id: "020_workstream_coordinator",
  statements: [
    "DROP VIEW IF EXISTS org_workstreams",
    `CREATE VIEW org_workstreams AS SELECT ${viewColumns("workstreams").join(", ")} FROM workstreams`,
  ],
};

const eventsAndDebounceView = {
  id: "021_workstream_events_and_debounce",
  statements: [
    "DROP VIEW IF EXISTS org_workstream_watches",
    `CREATE VIEW org_workstream_watches AS SELECT ${viewColumns("workstreamWatches").join(", ")} FROM workstreamWatches`,
    "DROP VIEW IF EXISTS org_workstream_events",
    `CREATE VIEW org_workstream_events AS SELECT ${viewColumns("workstreamEvents").join(", ")} FROM workstreamEvents`,
  ],
};

const threadDefaultsView = {
  id: "022_workstream_thread_defaults",
  statements: [
    "DROP VIEW IF EXISTS org_workstreams",
    `CREATE VIEW org_workstreams AS SELECT ${viewColumns("workstreams").join(", ")} FROM workstreams`,
  ],
};

const watchFiltersView = {
  id: "023_workstream_watch_filters",
  statements: [
    "DROP VIEW IF EXISTS org_workstream_watches",
    `CREATE VIEW org_workstream_watches AS SELECT ${viewColumns("workstreamWatches").join(", ")} FROM workstreamWatches`,
  ],
};

const threadRoleView = {
  id: "024_workstream_thread_role",
  statements: [
    "DROP VIEW IF EXISTS org_workstream_threads",
    `CREATE VIEW org_workstream_threads AS SELECT ${viewColumns("workstreamThreads").join(", ")} FROM workstreamThreads`,
  ],
};

const watchHoldsView = {
  id: "025_workstream_watch_holds",
  statements: [
    "DROP VIEW IF EXISTS org_workstream_watches",
    `CREATE VIEW org_workstream_watches AS SELECT ${viewColumns("workstreamWatches").join(", ")} FROM workstreamWatches`,
  ],
};

const taskPriorityView = {
  id: "026_workstream_task_priority",
  statements: [
    "DROP VIEW IF EXISTS org_workstream_items",
    `CREATE VIEW org_workstream_items AS SELECT ${viewColumns("workstreamItems").join(", ")} FROM workstreamItems`,
  ],
};

const coordinatorModelSelectionView = {
  id: "027_workstream_coordinator_model_selection",
  statements: [
    "DROP VIEW IF EXISTS org_workstreams",
    `CREATE VIEW org_workstreams AS SELECT ${viewColumns("workstreams").join(", ")} FROM workstreams`,
  ],
};

const persistentAgentView = {
  id: "028_workstream_persistent_agent",
  statements: [
    "DROP VIEW IF EXISTS org_workstreams",
    `CREATE VIEW org_workstreams AS SELECT ${viewColumns("workstreams").join(", ")} FROM workstreams`,
  ],
};

const taskOrderTagsProjectsView = {
  id: "029_workstream_task_order_tags_projects",
  statements: [
    "DROP VIEW IF EXISTS org_workstream_items",
    `CREATE VIEW org_workstream_items AS SELECT ${viewColumns("workstreamItems").join(", ")} FROM workstreamItems`,
  ],
};

const threadOverviewView = {
  id: "030_workstream_thread_overview",
  statements: [
    "DROP VIEW IF EXISTS org_thread_reports",
    `CREATE VIEW org_thread_reports AS SELECT ${viewColumns("workstreamReports").join(", ")} FROM workstreamReports`,
  ],
};

export type WorkstreamWriter = ReturnType<typeof createShardCtxDb>;

export class WorkstreamShard {
  private readonly sql: SqlExec;
  private readonly storage: DurableObjectStorage;
  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.sql = storage.sql as unknown as SqlExec;
  }

  migrate() {
    this.storage.transactionSync(() => {
      runShardMigrations(this.sql, shardSchema);
      runSqlMigrations(this.storage.sql, [
        cutover,
        coordinatorView,
        eventsAndDebounceView,
        threadDefaultsView,
        watchFiltersView,
        threadRoleView,
        watchHoldsView,
        taskPriorityView,
        coordinatorModelSelectionView,
        persistentAgentView,
        taskOrderTagsProjectsView,
        threadOverviewView,
      ]);
    });
  }

  write<T>(run: (db: WorkstreamWriter) => Promise<T>) {
    return this.storage.transaction(() =>
      run(
        createShardCtxDb({
          sql: this.sql,
          schema: shardSchema,
          inTransaction: () => true,
        }),
      ),
    );
  }
}
