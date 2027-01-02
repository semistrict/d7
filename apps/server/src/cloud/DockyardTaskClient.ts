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
  THREAD_TOOLS_VERSION,
  type ThreadToolContext,
  ThreadToolMachineReply,
  TRANSACT_TOOL_NAME,
  WorkstreamWatchHoldSyncJson,
} from "@t3tools/contracts/dockyardProtocol";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PERSISTENT_THREAD_AVATAR_SEED_MAX_LENGTH,
  PERSISTENT_THREAD_NAME_MAX_LENGTH,
  OrchestrationV2ThreadProjectionJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffOfflineAlreadyMoved } from "@t3tools/contracts/rpc";
import {
  formatWorkstreamCoordinatorDescription,
  formatWorkstreamCoordinatorName,
} from "@t3tools/contracts/workstreams";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { isPlaceholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UserQuestions from "../questions/UserQuestions.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import {
  CallingThread,
  type DockyardJsonObject,
  makeDockyardApi,
  parseReply,
} from "./dockyardApi.ts";
import * as DockyardThreads from "./DockyardThreads.ts";
import { collectReviewUserGuidance } from "./reviewUserGuidance.ts";

const decodeThreadTools = Schema.decodeUnknownEffect(
  Schema.Struct({ tools: Schema.Array(DockyardThreadTool).check(Schema.isMaxLength(64)) }),
);
const encodeArguments = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeMachineReply = Schema.decodeUnknownOption(ThreadToolMachineReply);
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
const MAX_CHECKOUTS = 16;
const GIT_INSPECT_TIMEOUT_MS = 5_000;
const MAX_NAMED_THREADS = 100;
const QUOTED_ID = /["'`]([^"'`\s]{1,200})["'`]/g;
const COMMENT_OR_TEXT =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
const MAY_FILE_WORK = /\b(?:create|add|suggest|rollout)/;
const MAY_LINK_THREADS = /\blink/;

function stripCodeCommentsAndStrings(code: string): string {
  return code.replace(COMMENT_OR_TEXT, (token) => {
    if (!token.startsWith("`")) return " ";
    const embedded = token.match(/\$\{[^}]*/g);
    return embedded ? stripCodeCommentsAndStrings(embedded.join("\n")) : " ";
  });
}

function mayRequestCloudReview(name: string, args: Readonly<Record<string, unknown>>): boolean {
  if (name === "d7_review_request" || name === "reviews.request") return true;
  if (name !== TRANSACT_TOOL_NAME || typeof args.code !== "string") return false;
  const code = stripCodeCommentsAndStrings(args.code);
  return /\breviews\b/.test(code) && /\brequest\b/.test(code);
}

/** What agents get while the cloud's own definition has never arrived. */
const TRANSACT_TOOL_STAND_IN: DockyardThreadTool = {
  name: TRANSACT_TOOL_NAME,
  description:
    "Reads and changes everything shared in Dockyard 7 (workstreams, tasks, threads, projects, memories, code reviews, members) by running one JavaScript function in one transaction. First read its API: `async (d7) => Object.keys(d7.api)`, then `d7.api.types` and the parts you need.",
  annotations: { idempotentHint: false, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: { code: { type: "string", description: "One function, async (d7) => { … }." } },
    required: ["code"],
    additionalProperties: false,
  },
};

const EFFORT_OPTION_KEYS = ["effort", "reasoningEffort", "thought_level", "variant"] as const;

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
}

export interface DockyardCreateWorkstreamPayload {
  readonly title: string;
  readonly goal?: string | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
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
const OfflineHandoffSourceSchema = Schema.Struct({
  repository: Schema.NullOr(Schema.String),
  repositoryIdentity: Schema.optionalKey(Schema.NullOr(RepositoryIdentity)),
  sourceLabel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  scratch: Schema.optionalKey(Schema.Boolean),
  offlineHandoff: Schema.optionalKey(Schema.NullOr(ThreadHandoffOfflineAlreadyMoved)),
  snapshot: SavedThread,
});
export type OfflineHandoffSource = typeof OfflineHandoffSourceSchema.Type;
const decodeOfflineHandoffSource = Schema.decodeUnknownEffect(OfflineHandoffSourceSchema);

const workstreamPath = (workstreamId: string, ...segments: ReadonlyArray<string>) =>
  [WORKSTREAMS_PATH, ...[workstreamId, ...segments].map(encodeURIComponent)].join("/");
const threadPath = (
  threadId: string,
  resource: "access" | "fork-source" | "offline-handoff" | "workstream-context",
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
  readonly agentProvider?: string | undefined;
  readonly agentName?: string | undefined;
}

export interface ThreadToolCallOptions {
  /** Where tasks it files were found. Runs git, so only calls that may file some ask for it. */
  readonly provenance?: Effect.Effect<WorkstreamTaskProvenance> | undefined;
  readonly limit?: ThreadToolContext["limit"];
}

export interface ThreadToolCallResult {
  readonly reply: DockyardJsonObject;
  /** Workstreams the call made without saying whether the calling thread belongs in them. */
  readonly createdWorkstreamIds: ReadonlyArray<string>;
}

type DockyardReply = Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;

export class DockyardTaskClient extends Context.Service<
  DockyardTaskClient,
  {
    readonly isLinked: Effect.Effect<boolean>;
    readonly collectProvenance: (
      scope: McpInvocationContext.McpInvocationScope,
    ) => Effect.Effect<WorkstreamTaskProvenance>;
    readonly collectContextProvenance: (
      input: ContextProvenanceInput,
    ) => Effect.Effect<WorkstreamTaskProvenance>;
    readonly createWorkstream: (payload: DockyardCreateWorkstreamPayload) => DockyardReply;
    readonly listThreadTools: Effect.Effect<ReadonlyArray<DockyardThreadTool>>;
    /** Calls `d7_transact`, or one action by its path, with what only this machine knows. */
    readonly callThreadTool: (
      name: string,
      args: Readonly<Record<string, unknown>>,
      options?: ThreadToolCallOptions,
    ) => Effect.Effect<ThreadToolCallResult, OrchestratorMcpFailure>;
    readonly getWorkstream: (
      workstreamId: string,
      options?: { readonly acknowledgeObserved?: boolean },
    ) => DockyardReply;
    readonly deleteWorkstream: (workstreamId: string) => DockyardReply;
    readonly linkWorkstreamThread: (
      workstreamId: string,
      payload: DockyardLinkWorkstreamThreadPayload,
    ) => DockyardReply;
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
    /** Saved thread snapshot + repository/scratch/handoff metadata for an offline handoff. */
    readonly getOfflineHandoffSource: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
    ) => Effect.Effect<OfflineHandoffSource | null, OrchestratorMcpFailure>;
    /** Records an offline handoff departure on the source thread's DO in Dockyard 7 Cloud. */
    readonly recordOfflineHandoff: (input: {
      readonly sourceEnvironmentId: EnvironmentId;
      readonly sourceThreadId: ThreadId;
      readonly handoffId: string;
      readonly targetEnvironmentId: EnvironmentId;
      readonly targetLabel: string;
      readonly targetThreadId: ThreadId;
      readonly movedAt: string;
      readonly fidelity: "full" | "partial";
    }) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** How a thread on this machine is linked, or null when no such thread is here. */
    readonly describeThread: (threadId: ThreadId) => Effect.Effect<DescribedLocalThread | null>;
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
  let lastTools: ReadonlyArray<DockyardThreadTool> = [TRANSACT_TOOL_STAND_IN];
  const catalog = yield* Cache.makeWith(
    (_: "tools") =>
      requestJson("GET", `${DOCKYARD_THREAD_TOOLS_PATH}?v=${THREAD_TOOLS_VERSION}`).pipe(
        Effect.flatMap(decodeThreadTools),
        Effect.map(({ tools }) => tools),
        Effect.tap((tools) =>
          Effect.sync(() => {
            lastTools = tools;
          }),
        ),
        Effect.timeout("2 seconds"),
      ),
    {
      capacity: 1,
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
  const userQuestions = yield* Effect.serviceOption(UserQuestions.UserQuestions);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);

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
  ) {
    const descriptor = Option.isSome(serverEnvironment)
      ? yield* serverEnvironment.value.getDescriptor.pipe(Effect.orElseSucceed(() => null))
      : null;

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
    } satisfies WorkstreamTaskProvenance;
  });

  const collectContextProvenance = Effect.fn("DockyardTaskClient.collectContextProvenance")(
    function* (input: ContextProvenanceInput) {
      const descriptor = Option.isSome(serverEnvironment)
        ? yield* serverEnvironment.value.getDescriptor.pipe(Effect.orElseSucceed(() => null))
        : null;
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
      } satisfies WorkstreamTaskProvenance;
    },
  );

  const ensureCoordinatorPersistentIdentity = Effect.fn(
    "DockyardTaskClient.ensureCoordinatorPersistentIdentity",
  )(function* ({
    workstreamId,
    title,
    description,
    avatarSeed,
  }: NonNullable<ThreadToolMachineReply["coordinating"]>) {
    const callingThreadId = yield* CallingThread;
    if (Option.isNone(orchestrator) || !callingThreadId) return;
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

    const existingTitle = thread.title.trim();
    const keepExistingTitle =
      existingTitle.length > 0 &&
      existingTitle !== "New thread" &&
      !isPlaceholderThreadTitle(existingTitle);
    const identityName = keepExistingTitle
      ? existingTitle.slice(0, PERSISTENT_THREAD_NAME_MAX_LENGTH).trim() ||
        formatWorkstreamCoordinatorName(title)
      : formatWorkstreamCoordinatorName(title);
    const nowMs = yield* Clock.currentTimeMillis;
    yield* orchestrator.value.dispatch({
      type: "thread.persistent-identity.set",
      commandId: CommandId.make(
        `server:dockyard-coordinator-identify:${workstreamId}:${thread.id}:${nowMs}`,
      ),
      threadId: thread.id,
      persistentIdentity: {
        name: TrimmedNonEmptyString.make(identityName),
        description: TrimmedNonEmptyString.make(
          formatWorkstreamCoordinatorDescription(workstreamId, title, description),
        ),
        avatarSeed: TrimmedNonEmptyString.make(
          avatarSeed.slice(0, PERSISTENT_THREAD_AVATAR_SEED_MAX_LENGTH).trim(),
        ),
      },
    });
  });

  const describeThread = Effect.fn("DockyardTaskClient.describeThread")(function* (
    threadId: ThreadId,
  ) {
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
  });

  /** What a review of a thread's work covers: its checkout, from where it left the default branch. */
  const reviewCheckout = Effect.fn("DockyardTaskClient.reviewCheckout")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    const [cwd] = yield* collectCheckoutPaths(thread);
    if (cwd === undefined || Option.isNone(gitDriver)) return undefined;
    const git = (operation: string, ...args: ReadonlyArray<string>) =>
      gitDriver.value
        .execute({
          operation: `DockyardTaskClient.${operation}`,
          cwd,
          args,
          allowNonZeroExit: true,
          timeoutMs: GIT_INSPECT_TIMEOUT_MS,
        })
        .pipe(
          Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout.trim() : "")),
          Effect.orElseSucceed(() => ""),
        );
    const snapshot = yield* inspectCheckout(cwd);
    const defaultHead = yield* git(
      "reviewDefaultHead",
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    );
    let base = "";
    for (const ref of new Set([defaultHead, "origin/main", "origin/master"])) {
      if (ref && !base) base = yield* git("reviewMergeBase", "merge-base", "HEAD", ref);
    }
    const repo = snapshot?.remoteUrl ?? snapshot?.repoFullName;
    return {
      ...(repo ? { repo } : {}),
      ...(snapshot?.branch ? { branch: snapshot.branch } : {}),
      ...(snapshot?.headSha ? { head: snapshot.headSha } : {}),
      ...(base ? { base } : {}),
    };
  });

  /** This machine's own threads among the ids written in a call. */
  const namedThreads = Effect.fn("DockyardTaskClient.namedThreads")(function* (
    text: string,
    callerThreadId: string | undefined,
  ) {
    const named = [...text.matchAll(QUOTED_ID)].map(([, id]) => id!);
    const ids = [...new Set([...(callerThreadId ? [callerThreadId] : []), ...named])];
    const described = yield* Effect.forEach(
      ids.slice(0, MAX_NAMED_THREADS),
      (id) => describeThread(ThreadId.make(id)),
      { concurrency: 4 },
    );
    return described.filter((thread) => thread !== null);
  });

  /** The code is read for what it may do, since git and the thread store take time to ask. */
  const toolContext = Effect.fn("DockyardTaskClient.toolContext")(function* (
    name: string,
    args: Readonly<Record<string, unknown>>,
    { provenance, limit }: ThreadToolCallOptions,
  ) {
    const text =
      typeof args.code === "string"
        ? args.code
        : `${name} ${yield* encodeArguments(args).pipe(Effect.orElseSucceed(() => ""))}`;
    const callerThreadId = yield* CallingThread;
    const thread =
      callerThreadId && Option.isSome(orchestrator)
        ? yield* orchestrator.value
            .getThreadShell(ThreadId.make(callerThreadId))
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const wantsReviewContext = thread !== null && mayRequestCloudReview(name, args);
    const found = yield* Effect.all(
      {
        provenance: provenance && MAY_FILE_WORK.test(text) ? provenance : Effect.undefined,
        checkout: wantsReviewContext ? reviewCheckout(thread) : Effect.undefined,
        userGuidance:
          wantsReviewContext && Option.isSome(orchestrator)
            ? collectReviewUserGuidance({
                threadId: thread.id,
                orchestrator: orchestrator.value,
                userQuestions,
                fileSystem,
                ...(Option.isSome(serverConfig)
                  ? { attachmentsDir: serverConfig.value.attachmentsDir }
                  : {}),
              })
            : Effect.undefined,
        threads: MAY_LINK_THREADS.test(text)
          ? namedThreads(text, callerThreadId)
          : Effect.undefined,
      },
      { concurrency: "unbounded" },
    );
    const model = thread?.modelSelection.model?.trim();
    return {
      ...(model ? { model } : {}),
      ...(thread ? { localProjectId: thread.projectId } : {}),
      ...(found.provenance ? { provenance: { ...found.provenance } } : {}),
      ...(found.checkout ? { checkout: found.checkout } : {}),
      ...(found.userGuidance ? { userGuidance: found.userGuidance } : {}),
      ...(found.threads ? { threads: found.threads } : {}),
      ...(limit ? { limit } : {}),
    } satisfies ThreadToolContext;
  });

  return DockyardTaskClient.of({
    isLinked,
    collectProvenance,
    collectContextProvenance,
    createWorkstream: Effect.fn("DockyardTaskClient.createWorkstream")(function* (payload) {
      return yield* requestJson("POST", WORKSTREAMS_PATH, payload);
    }),
    listThreadTools: Cache.get(catalog, "tools").pipe(
      Effect.catch(() => Effect.sync(() => lastTools)),
    ),
    callThreadTool: Effect.fn("DockyardTaskClient.callThreadTool")(function* (
      name,
      args,
      options = {},
    ) {
      const { data, headers } = yield* requestJsonWithHeaders("POST", DOCKYARD_THREAD_TOOLS_PATH, {
        name,
        arguments: args,
        context: yield* toolContext(name, args, options),
      });
      const { machine: told, ...reply } = data;
      const machine: ThreadToolMachineReply = Option.getOrElse(
        decodeMachineReply(told),
        () => ({}),
      );
      if (machine.coordinating) {
        yield* ensureCoordinatorPersistentIdentity(machine.coordinating).pipe(Effect.ignore);
      }
      yield* applyWatchHoldHeader(headers);
      return { reply, createdWorkstreamIds: machine.createdWorkstreamIds ?? [] };
    }),
    getWorkstream: Effect.fn("DockyardTaskClient.getWorkstream")(function* (workstreamId, options) {
      const path =
        options?.acknowledgeObserved === true
          ? `${workstreamPath(workstreamId)}?acknowledgeObserved=1`
          : workstreamPath(workstreamId);
      return yield* requestJson("GET", path);
    }),
    deleteWorkstream: Effect.fn("DockyardTaskClient.deleteWorkstream")(function* (workstreamId) {
      return yield* requestJson("DELETE", workstreamPath(workstreamId));
    }),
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
    getOfflineHandoffSource: Effect.fn("DockyardTaskClient.getOfflineHandoffSource")(
      function* (threadId, environmentId) {
        const reply = yield* request(
          "GET",
          threadPath(threadId, "offline-handoff", undefined, { environmentId }),
        );
        if (reply.status === 404) return null;
        return yield* decodeOfflineHandoffSource(yield* parseReply(reply)).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Dockyard 7's offline handoff source is unreadable", {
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
      },
    ),
    recordOfflineHandoff: Effect.fn("DockyardTaskClient.recordOfflineHandoff")(function* (input) {
      const reply = yield* request("POST", threadPath(input.sourceThreadId, "offline-handoff"), {
        sourceEnvironmentId: input.sourceEnvironmentId,
        handoffId: input.handoffId,
        targetEnvironmentId: input.targetEnvironmentId,
        targetLabel: input.targetLabel,
        targetThreadId: input.targetThreadId,
        movedAt: input.movedAt,
        fidelity: input.fidelity,
      });
      yield* parseReply(reply);
    }),
    describeThread,
  });
});

export const layer = Layer.effect(DockyardTaskClient, make);
