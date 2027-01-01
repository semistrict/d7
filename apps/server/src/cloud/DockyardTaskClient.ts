import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  DOCKYARD_THREAD_TOOLS_PATH,
  DOCKYARD_WATCH_HOLD_HEADER,
  DockyardThreadTool,
  WorkstreamWatchHoldSyncJson,
} from "@t3tools/contracts/dockyardProtocol";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PERSISTENT_THREAD_AVATAR_SEED_MAX_LENGTH,
  PERSISTENT_THREAD_NAME_MAX_LENGTH,
  OrchestrationV2ThreadProjectionJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  formatWorkstreamCoordinatorDescription,
  formatWorkstreamCoordinatorName,
  workstreamCoordinatorAvatarSeed,
  type WorkstreamCoordinatorModelSelection,
  type WorkstreamPersistentAgentInput,
  type WorkstreamTaskPriority,
} from "@t3tools/contracts/workstreams";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { isPlaceholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import {
  CallingLocalProject,
  CallingThread,
  type DockyardJsonObject,
  makeDockyardApi,
  parseReply,
} from "./dockyardApi.ts";
import * as DockyardThreads from "./DockyardThreads.ts";

const decodeThreadTools = Schema.decodeUnknownEffect(
  Schema.Struct({ tools: Schema.Array(DockyardThreadTool).check(Schema.isMaxLength(64)) }),
);
const decodeWatchHoldSyncOption = Schema.decodeUnknownOption(WorkstreamWatchHoldSyncJson);
const WATCH_HOLD_HEADER_LOWER = DOCKYARD_WATCH_HOLD_HEADER.toLowerCase();

function parseWatchHoldHeader(raw: string | undefined) {
  if (!raw) return Option.none();
  try {
    return decodeWatchHoldSyncOption(decodeURIComponent(raw));
  } catch {
    return Option.none();
  }
}
const WORKSTREAMS_PATH = "/api/dockyard/workstreams";
const MAX_DIRTY_FILES = 20;
const MAX_RELEVANT_PATHS = 20;
const MAX_CHECKOUTS = 16;
const GIT_INSPECT_TIMEOUT_MS = 5_000;
const EFFORT_OPTION_KEYS = ["effort", "reasoningEffort", "thought_level", "variant"] as const;

export type WorkstreamTaskTriggerKind = "immediate" | "at_time" | "after_task";
export type WorkstreamTaskGateMode = "none" | "warn_on_failing_checks";
export type WorkstreamTaskListStatus =
  | "ready"
  | "scheduled"
  | "claimed"
  | "todo"
  | "in_progress"
  | "review"
  | "done"
  | "all";
export type WorkstreamTaskListPriority = WorkstreamTaskPriority | "none";

export interface WorkstreamTaskScheduleInput {
  readonly triggerKind?: WorkstreamTaskTriggerKind | undefined;
  readonly scheduledAt?: number | undefined;
  readonly dependsOnTaskId?: string | undefined;
  readonly delayMs?: number | undefined;
  readonly avoidWeekends?: boolean | undefined;
  readonly timezone?: string | undefined;
  readonly gateMode?: WorkstreamTaskGateMode | undefined;
}

export interface WorkstreamTaskCheckoutSnapshot {
  readonly path: string;
  readonly repoFullName: string | null;
  readonly remoteUrl: string | null;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly upstreamBranch: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly isDirty: boolean;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly dirtyFiles: ReadonlyArray<string>;
  readonly isWorktree: boolean;
}

export interface WorkstreamTaskAgentProvenance {
  readonly provider: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly providerInstanceId: string | null;
  readonly runtimeMode: string | null;
  readonly interactionMode: string | null;
  readonly persistentAgentName: string | null;
}

export interface WorkstreamTaskSourceProvenance {
  readonly threadId: string | null;
  readonly environmentId: string;
  readonly machineLabel: string;
  readonly threadTitle: string | null;
  readonly turnId: string | null;
}

export interface WorkstreamTaskProvenance {
  readonly filedByKind: "agent" | "human";
  readonly agent: WorkstreamTaskAgentProvenance | null;
  readonly source: WorkstreamTaskSourceProvenance;
  readonly checkouts: ReadonlyArray<WorkstreamTaskCheckoutSnapshot>;
  readonly relevantPaths: ReadonlyArray<string>;
}

export interface DockyardSuggestTaskPayload {
  readonly title: string;
  readonly summary?: string | undefined;
  readonly prompt: string;
  readonly priority?: WorkstreamTaskPriority | null | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
  readonly workstreamId: string;
  readonly autoFileAfterMs: number;
  readonly schedule?: WorkstreamTaskScheduleInput | undefined;
  readonly provenance: WorkstreamTaskProvenance;
}

export interface DockyardListTasksQuery {
  readonly workstreamId?: string | undefined;
  readonly status?: WorkstreamTaskListStatus | undefined;
  readonly priority?: WorkstreamTaskListPriority | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly projectRepo?: string | undefined;
  readonly search?: string | undefined;
  readonly linkedThreadId?: string | undefined;
}

export interface DockyardReorderWorkstreamTasksPayload {
  readonly taskIds: ReadonlyArray<string>;
  readonly beforeTaskId?: string | undefined;
  readonly afterTaskId?: string | undefined;
  readonly position?: "top" | "bottom" | undefined;
}

export type WorkstreamTemplate = "feature" | "migration" | "bug_sweep" | "research" | "custom";
export type WorkstreamStatus = "active" | "paused" | "completed" | "archived";
export type WorkstreamItemKind = "task" | "check" | "note";

export interface DockyardCreateWorkstreamPayload {
  readonly title: string;
  readonly goal?: string | undefined;
  readonly template?: WorkstreamTemplate | undefined;
  readonly teamSlug?: string | null | undefined;
  readonly teamId?: string | null | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
  readonly coordinatorModelSelection?: WorkstreamCoordinatorModelSelection | null | undefined;
  readonly persistentAgent?: WorkstreamPersistentAgentInput | undefined;
}

export interface DockyardUpdateWorkstreamPayload {
  readonly title?: string | undefined;
  readonly goal?: string | undefined;
  readonly status?: WorkstreamStatus | undefined;
  readonly template?: WorkstreamTemplate | undefined;
  readonly teamSlug?: string | null | undefined;
  readonly teamId?: string | null | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
  readonly coordinatorModelSelection?: WorkstreamCoordinatorModelSelection | null | undefined;
  readonly persistentAgent?: WorkstreamPersistentAgentInput | null | undefined;
}

export interface DockyardAddWorkstreamItemPayload {
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body?: string | undefined;
  readonly summary?: string | undefined;
  readonly status?: string | null | undefined;
  readonly priority?: WorkstreamTaskPriority | null | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
  readonly prompt?: string | undefined;
  readonly schedule?: WorkstreamTaskScheduleInput | undefined;
  readonly provenance?: WorkstreamTaskProvenance | undefined;
}

export interface DockyardLinkWorkstreamThreadPayload {
  readonly threadId: string;
  readonly environmentId?: string | null | undefined;
  readonly title?: string | undefined;
  readonly branch?: string | null | undefined;
  readonly followLaunch?: boolean | undefined;
  readonly shareWithWorkstream?: boolean | undefined;
}

export type DescribedLocalThread = DockyardLinkWorkstreamThreadPayload;

export interface DockyardUpdateWorkstreamItemPayload {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly prompt?: string | undefined;
  readonly status?: string | null | undefined;
  readonly priority?: WorkstreamTaskPriority | null | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
  readonly schedule?: WorkstreamTaskScheduleInput | null | undefined;
}

export interface DockyardParticipantsPayload {
  readonly addUserIds?: ReadonlyArray<string> | undefined;
  readonly removeUserIds?: ReadonlyArray<string> | undefined;
  readonly addTeamIds?: ReadonlyArray<string> | undefined;
  readonly removeTeamIds?: ReadonlyArray<string> | undefined;
}

export type WorkstreamTaskAction =
  | "claim"
  | "release"
  | "complete"
  | "snooze"
  | "pause"
  | "hold"
  | "file";

/** A workstream that a thread is linked to. Archived ones are never listed. */
export interface ThreadWorkstream {
  readonly workstreamId: string;
  readonly title: string;
  /** Absent from an older Dockyard 7. */
  readonly status?: string | undefined;
}

const decodeThreadWorkstreams = Schema.decodeUnknownOption(
  Schema.Struct({
    workstreams: Schema.Array(
      Schema.Struct({
        workstreamId: Schema.String,
        title: Schema.String,
        status: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const decodeThreadAccess = Schema.decodeUnknownOption(
  Schema.Struct({
    access: Schema.optional(
      Schema.Struct({
        environmentId: Schema.optional(Schema.NullOr(Schema.String)),
        title: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
);

/** What Dockyard 7 keeps of a thread: the newest part of it, as its machine last uploaded it. */
const SavedThread = Schema.Struct({
  projection: OrchestrationV2ThreadProjectionJson.mapFields(
    Struct.pick(["thread", "runs", "providerTurns", "messages", "visibleTurnItems", "updatedAt"]),
  ),
  /** Absent from cloud machines, which answer with the whole thread. */
  hasMoreHistory: Schema.optional(Schema.Boolean),
});
export type SavedThread = typeof SavedThread.Type;
const decodeSavedThread = Schema.decodeUnknownEffect(Schema.Struct({ snapshot: SavedThread }));

const workstreamPath = (workstreamId: string, ...segments: ReadonlyArray<string>) =>
  [WORKSTREAMS_PATH, ...[workstreamId, ...segments].map(encodeURIComponent)].join("/");
const threadPath = (
  threadId: string,
  resource: "access" | "fork-source" | "workstream-context",
  workstreamId?: string,
  extraParams?: Readonly<Record<string, string>>,
) => {
  const base = `/api/dockyard/threads/${encodeURIComponent(threadId)}/${resource}`;
  const params = new URLSearchParams();
  if (workstreamId) params.set("workstreamId", workstreamId);
  if (extraParams) {
    for (const [key, value] of Object.entries(extraParams)) {
      params.set(key, value);
    }
  }
  const search = params.toString();
  return search ? `${base}?${search}` : base;
};

export function sanitizeGitRemoteUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    } catch {
      return trimmed.replace(/\/\/[^/@\s]+@/, "//");
    }
  }

  const scpMatch = /^([^@\s/]+)@([^:\s/]+):(.+)$/.exec(trimmed);
  if (scpMatch) {
    const userPart = scpMatch[1]!;
    const host = scpMatch[2]!;
    const pathPart = scpMatch[3]!;
    if (userPart.includes(":")) {
      return `${host}:${pathPart}`;
    }
    return `${userPart}@${host}:${pathPart}`;
  }

  return trimmed;
}

export function extractRepoFullName(remoteUrl: string | null | undefined): string | null {
  const sanitized = sanitizeGitRemoteUrl(remoteUrl);
  if (sanitized === null) return null;

  let rawPath: string | null = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(sanitized)) {
    try {
      const parsed = new URL(sanitized);
      if (parsed.protocol === "file:") return null;
      rawPath = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    const scpMatch = /^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/.exec(sanitized);
    if (scpMatch?.[2]) {
      rawPath = scpMatch[2];
    }
  }

  if (rawPath === null) return null;
  const cleaned = rawPath
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const segments = cleaned.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) return null;
  return segments.join("/");
}

function extractEffortFromModelSelection(
  selection: Pick<ModelSelection, "options"> | { readonly options?: unknown } | null | undefined,
): string | null {
  const options = selection?.options;
  if (options == null) return null;

  if (Array.isArray(options)) {
    for (const key of EFFORT_OPTION_KEYS) {
      for (const entry of options) {
        if (
          Predicate.isObject(entry) &&
          entry.id === key &&
          typeof entry.value === "string" &&
          entry.value.trim().length > 0
        ) {
          return entry.value.trim();
        }
      }
    }
    return null;
  }

  if (Predicate.isObject(options)) {
    const record = options as Record<string, unknown>;
    for (const key of EFFORT_OPTION_KEYS) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  return null;
}

function sanitizeRelevantPaths(paths: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  if (!paths || paths.length === 0) return [];
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_RELEVANT_PATHS) break;
  }
  return result;
}

function nthSpaceTail(entry: string, spaceCount: number): string {
  let index = 0;
  for (let count = 0; count < spaceCount; count += 1) {
    const next = entry.indexOf(" ", index);
    if (next === -1) return "";
    index = next + 1;
  }
  return entry.slice(index);
}

interface ParsedPorcelainStatus {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly upstreamBranch: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly dirtyFiles: ReadonlyArray<string>;
}

function parsePorcelainV2NullSeparated(stdout: string): ParsedPorcelainStatus {
  let branch: string | null = null;
  let headSha: string | null = null;
  let upstreamBranch: string | null = null;
  let aheadCount = 0;
  let behindCount = 0;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  const dirtySeen = new Set<string>();
  const dirtyFiles: Array<string> = [];

  const recordDirtyFile = (filePath: string) => {
    const trimmed = filePath.trim();
    if (trimmed.length === 0 || dirtySeen.has(trimmed) || dirtyFiles.length >= MAX_DIRTY_FILES) {
      return;
    }
    dirtySeen.add(trimmed);
    dirtyFiles.push(trimmed);
  };

  const tokens = stdout.split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;

    if (token.startsWith("# branch.oid ")) {
      const value = token.slice("# branch.oid ".length).trim();
      headSha = value === "(initial)" || value.length === 0 ? null : value;
    } else if (token.startsWith("# branch.head ")) {
      const value = token.slice("# branch.head ".length).trim();
      branch = value === "(detached)" || value.length === 0 ? null : value;
    } else if (token.startsWith("# branch.upstream ")) {
      const value = token.slice("# branch.upstream ".length).trim();
      upstreamBranch = value.length === 0 ? null : value;
    } else if (token.startsWith("# branch.ab ")) {
      const match = /^\+(\d+)\s+-(\d+)$/.exec(token.slice("# branch.ab ".length).trim());
      if (match) {
        aheadCount = Number.parseInt(match[1]!, 10);
        behindCount = Number.parseInt(match[2]!, 10);
      }
    } else if (token.startsWith("1 ")) {
      const xy = token.slice(2, 4);
      if (xy[0] && xy[0] !== ".") stagedCount += 1;
      if (xy[1] && xy[1] !== ".") unstagedCount += 1;
      recordDirtyFile(nthSpaceTail(token, 8));
    } else if (token.startsWith("2 ")) {
      const xy = token.slice(2, 4);
      if (xy[0] && xy[0] !== ".") stagedCount += 1;
      if (xy[1] && xy[1] !== ".") unstagedCount += 1;
      recordDirtyFile(nthSpaceTail(token, 9));
      // Rename/copy entries place the original path in the immediately following NUL token.
      index += 1;
    } else if (token.startsWith("u ")) {
      unstagedCount += 1;
      recordDirtyFile(nthSpaceTail(token, 10));
    } else if (token.startsWith("? ")) {
      untrackedCount += 1;
      recordDirtyFile(token.slice(2));
    }
  }

  return {
    branch,
    headSha,
    upstreamBranch,
    aheadCount,
    behindCount,
    stagedCount,
    unstagedCount,
    untrackedCount,
    dirtyFiles,
  };
}

export interface ContextProvenanceInput {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly relevantPaths?: ReadonlyArray<string> | undefined;
  readonly agentProvider?: string | undefined;
  readonly agentName?: string | undefined;
}

type DockyardReply = Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;

export class DockyardTaskClient extends Context.Service<
  DockyardTaskClient,
  {
    readonly isLinked: Effect.Effect<boolean>;
    readonly collectProvenance: (
      scope: McpInvocationContext.McpInvocationScope,
      relevantPaths?: ReadonlyArray<string>,
    ) => Effect.Effect<WorkstreamTaskProvenance>;
    readonly collectContextProvenance: (
      input: ContextProvenanceInput,
    ) => Effect.Effect<WorkstreamTaskProvenance>;
    readonly suggestTask: (payload: DockyardSuggestTaskPayload) => DockyardReply;
    readonly listTasks: (query?: DockyardListTasksQuery) => DockyardReply;
    readonly listWorkstreams: (query?: {
      readonly teamSlug?: string | undefined;
      readonly includeThreads?: boolean | undefined;
    }) => DockyardReply;
    readonly createWorkstream: (payload: DockyardCreateWorkstreamPayload) => DockyardReply;
    readonly listThreadTools: (
      threadId?: ThreadId,
    ) => Effect.Effect<ReadonlyArray<DockyardThreadTool>>;
    readonly callThreadTool: (
      name: string,
      args: Readonly<Record<string, unknown>>,
    ) => DockyardReply;
    readonly getWorkstream: (
      workstreamId: string,
      options?: { readonly acknowledgeObserved?: boolean },
    ) => DockyardReply;
    readonly updateWorkstream: (
      workstreamId: string,
      payload: DockyardUpdateWorkstreamPayload,
    ) => DockyardReply;
    readonly deleteWorkstream: (workstreamId: string) => DockyardReply;
    readonly mergeWorkstreams: (
      intoWorkstreamId: string,
      workstreamIds: ReadonlyArray<string>,
    ) => DockyardReply;
    /** Where workstreams stand: one, or those of a thread, or all of the user's active ones. */
    readonly catchUp: (query: {
      readonly workstreamId?: string | undefined;
      readonly threadId?: string | undefined;
    }) => DockyardReply;
    readonly updateParticipants: (
      workstreamId: string,
      payload: DockyardParticipantsPayload,
    ) => DockyardReply;
    readonly addWorkstreamItem: (
      workstreamId: string,
      payload: DockyardAddWorkstreamItemPayload,
    ) => DockyardReply;
    readonly updateWorkstreamItem: (
      workstreamId: string,
      itemId: string,
      payload: DockyardUpdateWorkstreamItemPayload,
    ) => DockyardReply;
    readonly deleteWorkstreamItem: (workstreamId: string, itemId: string) => DockyardReply;
    readonly reorderWorkstreamTasks: (
      workstreamId: string,
      payload: DockyardReorderWorkstreamTasksPayload,
    ) => DockyardReply;
    readonly runTaskAction: (
      workstreamId: string,
      itemId: string,
      action: WorkstreamTaskAction,
      payload: DockyardJsonObject,
    ) => DockyardReply;
    readonly linkWorkstreamThread: (
      workstreamId: string,
      payload: DockyardLinkWorkstreamThreadPayload,
    ) => DockyardReply;
    readonly unlinkWorkstreamThread: (workstreamId: string, threadId: string) => DockyardReply;
    /** Oldest link first. */
    readonly listThreadWorkstreams: (
      threadId: string,
      options?: { readonly workstreamId?: string | undefined },
    ) => Effect.Effect<ReadonlyArray<ThreadWorkstream>, OrchestratorMcpFailure>;
    /** Dockyard 7's own record of a thread, or null when it has none this account may open. */
    readonly getSharedThread: (
      threadId: string,
      options?: { readonly workstreamId?: string | undefined },
    ) => Effect.Effect<DockyardLinkWorkstreamThreadPayload | null, OrchestratorMcpFailure>;
    /** The copy Dockyard 7 keeps of a thread, or null when it has none this account may read. */
    readonly getSavedThread: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
    ) => Effect.Effect<SavedThread | null, OrchestratorMcpFailure>;
    /** How a thread on this machine is linked, or null when no such thread is here. */
    readonly describeThread: (threadId: ThreadId) => Effect.Effect<DescribedLocalThread | null>;
    /** The active organization, its members and its teams. */
    readonly getOrganization: Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
  }
>()("t3/cloud/DockyardTaskClient") {}

const make = Effect.gen(function* () {
  const { credentials, request, requestJson, requestJsonWithHeaders } = yield* makeDockyardApi;
  const dockyardThreads = yield* Effect.serviceOption(DockyardThreads.DockyardThreads);

  const applyWatchHoldHeader = Effect.fnUntraced(function* (
    headers: Readonly<Record<string, string | undefined>>,
  ) {
    if (Option.isNone(dockyardThreads)) return;
    const callerThreadId = yield* CallingThread;
    if (callerThreadId === undefined) return;
    const parsed = parseWatchHoldHeader(
      headers[WATCH_HOLD_HEADER_LOWER] ?? headers[DOCKYARD_WATCH_HOLD_HEADER],
    );
    if (Option.isNone(parsed)) return;
    const callerId = ThreadId.make(callerThreadId);
    yield* dockyardThreads.value.syncThreadHolds(callerId, parsed.value.holds, parsed.value.seq);
  });
  const NO_THREAD_CATALOG_KEY = "__org__";
  // A new thread gets a fresh list; outside clients share the org catalog cache key.
  const catalogs = yield* Cache.makeWith(
    (key: string) =>
      requestJson("GET", DOCKYARD_THREAD_TOOLS_PATH).pipe(
        Effect.provideService(
          CallingThread,
          key === NO_THREAD_CATALOG_KEY ? undefined : ThreadId.make(key),
        ),
        Effect.flatMap(decodeThreadTools),
        Effect.map(({ tools }) => tools),
        Effect.timeout("2 seconds"),
      ),
    {
      capacity: 256,
      timeToLive: (exit) => (exit._tag === "Success" ? "5 minutes" : "5 seconds"),
    },
  );
  const pathService = yield* Path.Path;
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const workspaceFolders = yield* Effect.serviceOption(WorkspaceFolders.WorkspaceFolders);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const gitDriver = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);

  const isLinked = credentials.pipe(Effect.map((creds) => creds !== null));

  const inspectCheckout = Effect.fn("DockyardTaskClient.inspectCheckout")(function* (cwd: string) {
    if (Option.isNone(gitDriver)) return null;
    const git = gitDriver.value;
    const [statusResult, remoteResult, gitDirResult] = yield* Effect.all(
      [
        git
          .execute({
            operation: "DockyardTaskClient.status",
            cwd,
            args: ["status", "--porcelain=v2", "--branch", "-z"],
            allowNonZeroExit: true,
            timeoutMs: GIT_INSPECT_TIMEOUT_MS,
          })
          .pipe(Effect.orElseSucceed(() => null)),
        git
          .execute({
            operation: "DockyardTaskClient.remoteUrl",
            cwd,
            args: ["remote", "get-url", "origin"],
            allowNonZeroExit: true,
            timeoutMs: GIT_INSPECT_TIMEOUT_MS,
          })
          .pipe(Effect.orElseSucceed(() => null)),
        git
          .execute({
            operation: "DockyardTaskClient.worktreeCheck",
            cwd,
            args: ["rev-parse", "--git-dir", "--git-common-dir"],
            allowNonZeroExit: true,
            timeoutMs: GIT_INSPECT_TIMEOUT_MS,
          })
          .pipe(Effect.orElseSucceed(() => null)),
      ],
      { concurrency: "unbounded" },
    );

    if (statusResult === null || statusResult.exitCode !== 0) {
      return null;
    }

    const parsed = parsePorcelainV2NullSeparated(statusResult.stdout);
    const remoteUrl =
      remoteResult !== null && remoteResult.exitCode === 0
        ? sanitizeGitRemoteUrl(remoteResult.stdout)
        : null;
    const repoFullName = extractRepoFullName(remoteUrl);

    let isWorktree = false;
    if (gitDirResult !== null && gitDirResult.exitCode === 0) {
      const lines = gitDirResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length >= 2) {
        isWorktree = pathService.resolve(cwd, lines[0]!) !== pathService.resolve(cwd, lines[1]!);
      }
    }

    return {
      path: cwd,
      repoFullName,
      remoteUrl,
      branch: parsed.branch,
      headSha: parsed.headSha,
      upstreamBranch: parsed.upstreamBranch,
      aheadCount: parsed.aheadCount,
      behindCount: parsed.behindCount,
      isDirty: parsed.stagedCount > 0 || parsed.unstagedCount > 0 || parsed.untrackedCount > 0,
      stagedCount: parsed.stagedCount,
      unstagedCount: parsed.unstagedCount,
      untrackedCount: parsed.untrackedCount,
      dirtyFiles: parsed.dirtyFiles,
      isWorktree,
    } satisfies WorkstreamTaskCheckoutSnapshot;
  });

  const collectCheckoutPaths = Effect.fn("DockyardTaskClient.collectCheckoutPaths")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    const candidates: Array<string> = [];
    const seen = new Set<string>();
    const addCandidate = (candidate: string | null | undefined) => {
      if (!candidate) return;
      const trimmed = candidate.trim();
      if (trimmed.length === 0) return;
      const resolved = pathService.resolve(trimmed);
      if (seen.has(resolved) || candidates.length >= MAX_CHECKOUTS) return;
      seen.add(resolved);
      candidates.push(trimmed);
    };

    const project = Option.isSome(projectService)
      ? yield* projectService.value
          .getById(thread.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();

    addCandidate(
      thread.worktreePath ?? (Option.isSome(project) ? project.value.workspaceRoot : null),
    );

    if (Option.isSome(workspaceFolders)) {
      const folders = yield* workspaceFolders.value
        .forThread({ projectId: thread.projectId, worktreePath: thread.worktreePath })
        .pipe(Effect.orElseSucceed(() => ({ folders: [], extraRoots: [] })));
      for (const folder of folders.folders) {
        if (folder.isGitRepository) {
          addCandidate(folder.path);
        }
      }
    } else if (Option.isSome(project) && project.value.trackedFolders !== undefined) {
      for (const folder of project.value.trackedFolders) {
        addCandidate(folder.path);
      }
    }

    return candidates;
  });

  const resolveProviderDriver = Effect.fn("DockyardTaskClient.resolveProviderDriver")(function* (
    instanceId: string,
  ) {
    if (Option.isNone(providerRegistry)) return instanceId;
    const providers = yield* providerRegistry.value.getProviders.pipe(
      Effect.orElseSucceed(() => []),
    );
    return providers.find((candidate) => candidate.instanceId === instanceId)?.driver ?? instanceId;
  });

  const collectProvenance = Effect.fn("DockyardTaskClient.collectProvenance")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    relevantPaths?: ReadonlyArray<string>,
  ) {
    const descriptor = Option.isSome(serverEnvironment)
      ? yield* serverEnvironment.value.getDescriptor.pipe(Effect.orElseSucceed(() => null))
      : null;

    const cleanPaths = sanitizeRelevantPaths(relevantPaths);
    const environmentId = descriptor?.environmentId ?? scope.environmentId;
    const machineLabel = descriptor?.label ?? "";

    if (scope.thread === undefined) {
      return {
        filedByKind: "human" as const,
        agent: null,
        source: {
          threadId: null,
          environmentId,
          machineLabel,
          threadTitle: null,
          turnId: null,
        },
        checkouts: [],
        relevantPaths: cleanPaths,
      } satisfies WorkstreamTaskProvenance;
    }

    const thread = Option.isSome(orchestrator)
      ? yield* orchestrator.value
          .getThreadShell(scope.thread.threadId)
          .pipe(Effect.orElseSucceed(() => null))
      : null;

    const providerInstanceId = thread?.providerInstanceId ?? scope.thread.providerInstanceId;
    const selectionInstanceId = thread?.modelSelection.instanceId ?? providerInstanceId;
    const provider = yield* resolveProviderDriver(selectionInstanceId);

    const checkoutPaths = thread === null ? [] : yield* collectCheckoutPaths(thread);
    const inspected = yield* Effect.forEach(checkoutPaths, inspectCheckout, { concurrency: 4 });
    const checkouts = inspected.filter(
      (snapshot): snapshot is WorkstreamTaskCheckoutSnapshot => snapshot !== null,
    );

    return {
      filedByKind: "agent" as const,
      agent: {
        provider,
        model: thread?.modelSelection.model ?? null,
        effort: thread === null ? null : extractEffortFromModelSelection(thread.modelSelection),
        providerInstanceId,
        runtimeMode: thread?.runtimeMode ?? null,
        interactionMode: thread?.interactionMode ?? null,
        persistentAgentName: thread?.persistentIdentity?.name ?? null,
      },
      source: {
        threadId: scope.thread.threadId,
        environmentId,
        machineLabel,
        threadTitle: thread?.title ?? null,
        turnId: thread?.activeRunId ?? thread?.latestRunId ?? null,
      },
      checkouts,
      relevantPaths: cleanPaths,
    } satisfies WorkstreamTaskProvenance;
  });

  const collectContextProvenance = Effect.fn("DockyardTaskClient.collectContextProvenance")(
    function* (input: ContextProvenanceInput) {
      const descriptor = Option.isSome(serverEnvironment)
        ? yield* serverEnvironment.value.getDescriptor.pipe(Effect.orElseSucceed(() => null))
        : null;
      const cleanPaths = sanitizeRelevantPaths(input.relevantPaths);
      const environmentId = descriptor?.environmentId ?? "";
      const machineLabel = descriptor?.label ?? "";

      const thread =
        input.threadId !== undefined && Option.isSome(orchestrator)
          ? yield* orchestrator.value
              .getThreadShell(input.threadId)
              .pipe(Effect.orElseSucceed(() => null))
          : null;

      let checkoutPaths: ReadonlyArray<string> = [];
      if (thread !== null) {
        checkoutPaths = yield* collectCheckoutPaths(thread);
      } else if (input.projectId !== undefined && Option.isSome(projectService)) {
        const project = yield* projectService.value
          .getById(input.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(project)) {
          const paths: Array<string> = [project.value.workspaceRoot];
          if (project.value.trackedFolders !== undefined) {
            for (const folder of project.value.trackedFolders) {
              if (paths.length < MAX_CHECKOUTS && !paths.includes(folder.path)) {
                paths.push(folder.path);
              }
            }
          }
          checkoutPaths = paths;
        }
      }

      const inspected = yield* Effect.forEach(checkoutPaths, inspectCheckout, { concurrency: 4 });
      const checkouts = inspected.filter(
        (snapshot): snapshot is WorkstreamTaskCheckoutSnapshot => snapshot !== null,
      );

      const agentProvider = input.agentProvider ?? null;
      return {
        filedByKind: agentProvider ? ("agent" as const) : ("human" as const),
        agent: agentProvider
          ? {
              provider: agentProvider,
              model: null,
              effort: null,
              providerInstanceId: null,
              runtimeMode: null,
              interactionMode: null,
              persistentAgentName: input.agentName ?? null,
            }
          : null,
        source: {
          threadId: input.threadId ?? null,
          environmentId,
          machineLabel,
          threadTitle: thread?.title ?? null,
          turnId: thread?.activeRunId ?? thread?.latestRunId ?? null,
        },
        checkouts,
        relevantPaths: cleanPaths,
      } satisfies WorkstreamTaskProvenance;
    },
  );

  const ensureCoordinatorPersistentIdentity = Effect.fn(
    "DockyardTaskClient.ensureCoordinatorPersistentIdentity",
  )(function* (args: Readonly<Record<string, unknown>>, result: DockyardJsonObject) {
    if (Option.isNone(orchestrator)) return;
    const callingThreadId = yield* CallingThread;
    if (!callingThreadId) return;

    const coordinator =
      Predicate.isObject(result.coordinator) && !Array.isArray(result.coordinator)
        ? (result.coordinator as Record<string, unknown>)
        : null;
    if (coordinator?.threadId !== callingThreadId) return;

    const rawWorkstreamId =
      typeof result.workstreamId === "string"
        ? result.workstreamId.trim()
        : typeof args.workstreamId === "string"
          ? args.workstreamId.trim()
          : "";
    if (!rawWorkstreamId) return;

    const thread = yield* orchestrator.value
      .getThreadShell(ThreadId.make(callingThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.lineage.parentThreadId !== null ||
      thread.persistentIdentity != null
    ) {
      return;
    }

    let workstreamTitle =
      typeof result.workstreamTitle === "string" ? result.workstreamTitle.trim() : "";
    let routingDescription =
      Predicate.isObject(result.persistentAgent) &&
      !Array.isArray(result.persistentAgent) &&
      typeof (result.persistentAgent as Record<string, unknown>).description === "string"
        ? ((result.persistentAgent as Record<string, unknown>).description as string).trim()
        : typeof result.workstreamGoal === "string"
          ? result.workstreamGoal.trim()
          : "";
    if (!workstreamTitle || !routingDescription) {
      const detail = yield* requestJson("GET", workstreamPath(rawWorkstreamId)).pipe(
        Effect.orElseSucceed(() => null),
      );
      const ws =
        detail !== null &&
        Predicate.isObject(detail.workstream) &&
        !Array.isArray(detail.workstream)
          ? (detail.workstream as Record<string, unknown>)
          : null;
      if (!workstreamTitle && typeof ws?.title === "string") {
        workstreamTitle = ws.title.trim();
      }
      if (!routingDescription && ws !== null) {
        const pa =
          Predicate.isObject(ws.persistentAgent) && !Array.isArray(ws.persistentAgent)
            ? (ws.persistentAgent as Record<string, unknown>)
            : null;
        routingDescription =
          (typeof pa?.description === "string" ? pa.description.trim() : "") ||
          (typeof ws.goal === "string" ? ws.goal.trim() : "");
      }
    }

    const existingTitle = thread.title.trim();
    const keepExistingTitle =
      existingTitle.length > 0 &&
      existingTitle !== "New thread" &&
      !isPlaceholderThreadTitle(existingTitle);
    const identityName = keepExistingTitle
      ? existingTitle.slice(0, PERSISTENT_THREAD_NAME_MAX_LENGTH).trim() ||
        formatWorkstreamCoordinatorName(workstreamTitle)
      : formatWorkstreamCoordinatorName(workstreamTitle);
    const identityDescription = formatWorkstreamCoordinatorDescription(
      rawWorkstreamId,
      workstreamTitle,
      routingDescription,
    );
    const rawAvatarSeed =
      typeof coordinator.avatarSeed === "string" && coordinator.avatarSeed.trim().length > 0
        ? coordinator.avatarSeed.trim()
        : workstreamCoordinatorAvatarSeed(rawWorkstreamId);
    const identityAvatarSeed = rawAvatarSeed
      .slice(0, PERSISTENT_THREAD_AVATAR_SEED_MAX_LENGTH)
      .trim();

    const nowMs = yield* Clock.currentTimeMillis;
    yield* orchestrator.value.dispatch({
      type: "thread.persistent-identity.set",
      commandId: CommandId.make(
        `server:dockyard-coordinator-identify:${rawWorkstreamId}:${thread.id}:${nowMs}`,
      ),
      threadId: thread.id,
      persistentIdentity: {
        name: TrimmedNonEmptyString.make(identityName),
        description: TrimmedNonEmptyString.make(identityDescription),
        avatarSeed: TrimmedNonEmptyString.make(identityAvatarSeed),
      },
    });
  });

  return DockyardTaskClient.of({
    isLinked,
    collectProvenance,
    collectContextProvenance,
    suggestTask: Effect.fn("DockyardTaskClient.suggestTask")(function* (payload) {
      return yield* requestJson("POST", "/api/dockyard/tasks/suggest", payload);
    }),
    listTasks: Effect.fn("DockyardTaskClient.listTasks")(function* (query) {
      const params = new URLSearchParams();
      if (query?.workstreamId !== undefined) {
        params.set("workstreamId", query.workstreamId);
      }
      if (query?.status !== undefined) {
        params.set("status", query.status);
      }
      if (query?.priority !== undefined) {
        params.set("priority", query.priority);
      }
      if (query?.tags !== undefined) {
        for (const tag of query.tags) {
          params.append("tag", tag);
        }
      }
      if (query?.projectRepo !== undefined) {
        params.set("projectRepo", query.projectRepo);
      }
      if (query?.search !== undefined) {
        params.set("search", query.search);
      }
      if (query?.linkedThreadId !== undefined) {
        params.set("linkedThreadId", query.linkedThreadId);
      }
      const search = params.toString();
      return yield* requestJson("GET", `/api/dockyard/tasks${search ? `?${search}` : ""}`);
    }),
    listWorkstreams: Effect.fn("DockyardTaskClient.listWorkstreams")(function* (query) {
      const params = new URLSearchParams();
      if (query?.teamSlug !== undefined) params.set("teamSlug", query.teamSlug);
      if (query?.includeThreads === true) params.set("include", "threads");
      const search = params.toString();
      return yield* requestJson("GET", `${WORKSTREAMS_PATH}${search ? `?${search}` : ""}`);
    }),
    createWorkstream: Effect.fn("DockyardTaskClient.createWorkstream")(function* (payload) {
      return yield* requestJson("POST", WORKSTREAMS_PATH, payload);
    }),
    listThreadTools: Effect.fn("DockyardTaskClient.listThreadTools")((threadId) =>
      Cache.get(catalogs, threadId ?? NO_THREAD_CATALOG_KEY).pipe(Effect.orElseSucceed(() => [])),
    ),
    callThreadTool: Effect.fn("DockyardTaskClient.callThreadTool")(function* (name, args) {
      let effectiveArgs: Record<string, unknown> = { ...args };
      let callingLocalProjectId: string | undefined;
      if (name.startsWith("d7_review_")) {
        const callerThreadId = yield* CallingThread;
        if (callerThreadId && Option.isSome(orchestrator)) {
          const thread = yield* orchestrator.value
            .getThreadShell(ThreadId.make(callerThreadId))
            .pipe(Effect.orElseSucceed(() => null));
          callingLocalProjectId = thread?.projectId;
          const model = thread?.modelSelection.model?.trim() || undefined;
          if (name === "d7_review_request") {
            if (!effectiveArgs.implementerModel && model) {
              effectiveArgs.implementerModel = model;
            }
            if (!effectiveArgs.localProjectId && thread?.projectId) {
              effectiveArgs.localProjectId = thread.projectId;
            }
            if (
              thread &&
              (!effectiveArgs.repo ||
                !effectiveArgs.branch ||
                !effectiveArgs.head ||
                !effectiveArgs.base)
            ) {
              const checkoutPaths = yield* collectCheckoutPaths(thread).pipe(
                Effect.orElseSucceed(() => [] as Array<string>),
              );
              const primaryPath = checkoutPaths[0];
              if (primaryPath) {
                const snapshot = yield* inspectCheckout(primaryPath).pipe(
                  Effect.orElseSucceed(() => null),
                );
                if (snapshot) {
                  if (!effectiveArgs.repo && snapshot.remoteUrl) {
                    effectiveArgs.repo = snapshot.remoteUrl;
                  } else if (!effectiveArgs.repo && snapshot.repoFullName) {
                    effectiveArgs.repo = snapshot.repoFullName;
                  }
                  if (!effectiveArgs.branch && snapshot.branch) {
                    effectiveArgs.branch = snapshot.branch;
                  }
                  if (!effectiveArgs.head && snapshot.headSha) {
                    effectiveArgs.head = snapshot.headSha;
                  }
                }
                if (!effectiveArgs.base && Option.isSome(gitDriver)) {
                  const defaultHead = yield* gitDriver.value
                    .execute({
                      operation: "DockyardTaskClient.reviewDefaultHead",
                      cwd: primaryPath,
                      args: ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
                      allowNonZeroExit: true,
                      timeoutMs: GIT_INSPECT_TIMEOUT_MS,
                    })
                    .pipe(Effect.orElseSucceed(() => null));
                  const candidates = [
                    ...(defaultHead && defaultHead.exitCode === 0 && defaultHead.stdout.trim()
                      ? [defaultHead.stdout.trim()]
                      : []),
                    "origin/main",
                    "origin/master",
                  ];
                  for (const ref of new Set(candidates)) {
                    const baseRef = yield* gitDriver.value
                      .execute({
                        operation: "DockyardTaskClient.reviewMergeBase",
                        cwd: primaryPath,
                        args: ["merge-base", "HEAD", ref],
                        allowNonZeroExit: true,
                        timeoutMs: GIT_INSPECT_TIMEOUT_MS,
                      })
                      .pipe(Effect.orElseSucceed(() => null));
                    if (baseRef && baseRef.exitCode === 0 && baseRef.stdout.trim()) {
                      effectiveArgs.base = baseRef.stdout.trim();
                      break;
                    }
                  }
                }
              }
            }
          } else if (
            (name === "d7_review_start" ||
              name === "d7_review_findings" ||
              name === "d7_review_finish" ||
              name === "d7_review_triage" ||
              name === "d7_review_respond") &&
            !effectiveArgs.model &&
            model
          ) {
            effectiveArgs.model = model;
          }
        }
      }
      const { data: result, headers } = yield* requestJsonWithHeaders(
        "POST",
        DOCKYARD_THREAD_TOOLS_PATH,
        {
          name,
          arguments: effectiveArgs,
        },
      ).pipe(Effect.provideService(CallingLocalProject, callingLocalProjectId));
      if (name === "d7_set_workstream_coordinator" && args.active === true) {
        yield* ensureCoordinatorPersistentIdentity(args, result).pipe(Effect.ignore);
      }
      yield* applyWatchHoldHeader(headers);
      return result;
    }),
    getWorkstream: Effect.fn("DockyardTaskClient.getWorkstream")(function* (workstreamId, options) {
      const path =
        options?.acknowledgeObserved === true
          ? `${workstreamPath(workstreamId)}?acknowledgeObserved=1`
          : workstreamPath(workstreamId);
      return yield* requestJson("GET", path);
    }),
    updateWorkstream: Effect.fn("DockyardTaskClient.updateWorkstream")(
      function* (workstreamId, payload) {
        return yield* requestJson("PATCH", workstreamPath(workstreamId), payload);
      },
    ),
    deleteWorkstream: Effect.fn("DockyardTaskClient.deleteWorkstream")(function* (workstreamId) {
      return yield* requestJson("DELETE", workstreamPath(workstreamId));
    }),
    mergeWorkstreams: Effect.fn("DockyardTaskClient.mergeWorkstreams")(
      function* (intoWorkstreamId, workstreamIds) {
        return yield* requestJson("POST", workstreamPath(intoWorkstreamId, "merge"), {
          workstreamIds,
        });
      },
    ),
    catchUp: Effect.fn("DockyardTaskClient.catchUp")(function* ({ workstreamId, threadId }) {
      const params = new URLSearchParams();
      if (workstreamId !== undefined) params.set("workstreamId", workstreamId);
      if (threadId !== undefined) params.set("threadId", threadId);
      const search = params.toString();
      return yield* requestJson("GET", `/api/dockyard/catch-up${search ? `?${search}` : ""}`);
    }),
    updateParticipants: Effect.fn("DockyardTaskClient.updateParticipants")(
      function* (workstreamId, payload) {
        return yield* requestJson("PUT", workstreamPath(workstreamId, "participants"), payload);
      },
    ),
    addWorkstreamItem: Effect.fn("DockyardTaskClient.addWorkstreamItem")(
      function* (workstreamId, payload) {
        return yield* requestJson("POST", workstreamPath(workstreamId, "items"), payload);
      },
    ),
    updateWorkstreamItem: Effect.fn("DockyardTaskClient.updateWorkstreamItem")(
      function* (workstreamId, itemId, payload) {
        return yield* requestJson("PATCH", workstreamPath(workstreamId, "items", itemId), payload);
      },
    ),
    deleteWorkstreamItem: Effect.fn("DockyardTaskClient.deleteWorkstreamItem")(
      function* (workstreamId, itemId) {
        return yield* requestJson("DELETE", workstreamPath(workstreamId, "items", itemId));
      },
    ),
    reorderWorkstreamTasks: Effect.fn("DockyardTaskClient.reorderWorkstreamTasks")(
      function* (workstreamId, payload) {
        return yield* requestJson(
          "POST",
          workstreamPath(workstreamId, "tasks", "reorder"),
          payload,
        );
      },
    ),
    runTaskAction: Effect.fn("DockyardTaskClient.runTaskAction")(
      function* (workstreamId, itemId, action, payload) {
        return yield* requestJson(
          "POST",
          workstreamPath(workstreamId, "items", itemId, action),
          payload,
        );
      },
    ),
    linkWorkstreamThread: Effect.fn("DockyardTaskClient.linkWorkstreamThread")(
      function* (workstreamId, payload) {
        const { data: result, headers } = yield* requestJsonWithHeaders(
          "POST",
          workstreamPath(workstreamId, "threads"),
          payload,
        );
        yield* applyWatchHoldHeader(headers);
        return result;
      },
    ),
    unlinkWorkstreamThread: Effect.fn("DockyardTaskClient.unlinkWorkstreamThread")(
      function* (workstreamId, threadId) {
        return yield* requestJson("DELETE", workstreamPath(workstreamId, "threads", threadId));
      },
    ),
    listThreadWorkstreams: Effect.fn("DockyardTaskClient.listThreadWorkstreams")(
      function* (threadId, options) {
        const response = yield* requestJson(
          "GET",
          threadPath(threadId, "workstream-context", options?.workstreamId, { allLinks: "1" }),
        );
        return Option.match(decodeThreadWorkstreams(response), {
          onNone: () => [],
          onSome: ({ workstreams }) => workstreams,
        });
      },
    ),
    getSharedThread: Effect.fn("DockyardTaskClient.getSharedThread")(function* (threadId, options) {
      const { status, text } = yield* request(
        "GET",
        threadPath(threadId, "access", options?.workstreamId),
      );
      if (status === 404) return null;
      const { access } = yield* parseReply({ status, text }).pipe(
        Effect.map((reply) =>
          Option.getOrElse(decodeThreadAccess(reply), () => ({ access: undefined })),
        ),
      );
      if (access === undefined) return null;
      return {
        threadId,
        environmentId: access.environmentId ?? null,
        ...(access.title ? { title: access.title } : {}),
      };
    }),
    getSavedThread: Effect.fn("DockyardTaskClient.getSavedThread")(
      function* (threadId, environmentId) {
        const reply = yield* request(
          "GET",
          threadPath(threadId, "fork-source", undefined, { environmentId }),
        );
        if (reply.status === 404) return null;
        const { snapshot } = yield* decodeSavedThread(yield* parseReply(reply)).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Dockyard 7's saved copy of a thread is unreadable", {
              threadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Dockyard 7's saved copy of this thread is unreadable.",
              }),
          ),
        );
        return snapshot;
      },
    ),
    describeThread: Effect.fn("DockyardTaskClient.describeThread")(function* (threadId) {
      const thread = Option.isSome(orchestrator)
        ? yield* orchestrator.value.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))
        : null;
      if (thread === null || thread.deletedAt !== null) return null;
      const environmentId = Option.isSome(serverEnvironment)
        ? yield* serverEnvironment.value.getEnvironmentId
        : undefined;
      // Without a worktree the thread has no branch of its own, only its project's checkout.
      const branch =
        thread.branch ??
        (thread.worktreePath === null
          ? null
          : ((yield* inspectCheckout(thread.worktreePath))?.branch ?? null));
      return {
        threadId,
        ...(environmentId === undefined ? {} : { environmentId }),
        title: thread.title,
        ...(branch === null ? {} : { branch }),
      };
    }),
    getOrganization: requestJson("GET", "/api/dockyard/context"),
  });
});

export const layer = Layer.effect(DockyardTaskClient, make);
