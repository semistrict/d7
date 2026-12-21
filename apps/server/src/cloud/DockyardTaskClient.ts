import {
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as DockyardLink from "./DockyardLink.ts";

const MAX_DIRTY_FILES = 20;
const MAX_RELEVANT_PATHS = 20;
const MAX_CHECKOUTS = 16;
const GIT_INSPECT_TIMEOUT_MS = 5_000;
const DOCKYARD_HTTP_TIMEOUT = Duration.seconds(30);
const EFFORT_OPTION_KEYS = ["effort", "reasoningEffort", "thought_level", "variant"] as const;

export type WorkstreamTaskTriggerKind = "immediate" | "at_time" | "after_task";
export type WorkstreamTaskGateMode = "none" | "warn_on_failing_checks";
export type WorkstreamTaskListStatus = "ready" | "scheduled" | "claimed" | "todo" | "done" | "all";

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
  readonly workstreamId?: string | undefined;
  readonly autoFileAfterMs: number;
  readonly schedule?: WorkstreamTaskScheduleInput | undefined;
  readonly provenance: WorkstreamTaskProvenance;
}

export interface DockyardListTasksQuery {
  readonly workstreamId?: string | undefined;
  readonly status?: WorkstreamTaskListStatus | undefined;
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
}

export interface DockyardUpdateWorkstreamPayload {
  readonly title?: string | undefined;
  readonly goal?: string | undefined;
  readonly status?: WorkstreamStatus | undefined;
  readonly teamSlug?: string | null | undefined;
  readonly teamId?: string | null | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
}

export interface DockyardAddWorkstreamItemPayload {
  readonly kind: WorkstreamItemKind;
  readonly title: string;
  readonly body?: string | undefined;
  readonly status?: string | null | undefined;
  readonly prompt?: string | undefined;
  readonly schedule?: WorkstreamTaskScheduleInput | undefined;
  readonly provenance?: WorkstreamTaskProvenance | undefined;
}

export interface DockyardLinkWorkstreamThreadPayload {
  readonly threadId: string;
  readonly environmentId?: string | null | undefined;
  readonly title?: string | undefined;
  readonly branch?: string | null | undefined;
  readonly shareWithWorkstream?: boolean | undefined;
}

export interface DockyardCreateWorkstreamTaskPayload {
  readonly kind: "task";
  readonly title: string;
  readonly body: string;
  readonly summary?: string | undefined;
  readonly prompt: string;
  readonly status?: string | undefined;
  readonly schedule?: WorkstreamTaskScheduleInput | undefined;
  readonly provenance: WorkstreamTaskProvenance;
}

export interface DockyardUpdateWorkstreamTaskPayload {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly summary?: string | undefined;
  readonly prompt?: string | undefined;
  readonly status?: string | null | undefined;
  readonly schedule?: WorkstreamTaskScheduleInput | undefined;
}

export type DockyardJsonObject = Record<string, unknown>;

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

const decodeJsonUnknownOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeJsonObjectEffect = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function extractErrorMessage(bodyText: string, status: number): string {
  const trimmed = bodyText.trim();
  if (trimmed.length > 0) {
    const decoded = decodeJsonUnknownOption(trimmed);
    if (Option.isSome(decoded) && Predicate.isObject(decoded.value)) {
      const record = decoded.value as Record<string, unknown>;
      const errorField = record.error;
      if (typeof errorField === "string" && errorField.trim().length > 0) {
        return errorField.trim();
      }
      const messageField = record.message;
      if (typeof messageField === "string" && messageField.trim().length > 0) {
        return messageField.trim();
      }
    } else if (Option.isNone(decoded)) {
      return trimmed.slice(0, 300);
    }
  }
  return `D7 request failed with HTTP ${status}.`;
}

function httpStatusToMcpCode(status: number): OrchestratorMcpFailure["code"] {
  if (status === 400) return "invalid_request";
  if (status === 401 || status === 403) return "capability_denied";
  return "orchestration_error";
}

function decodeJsonObject(
  bodyText: string,
): Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure> {
  if (bodyText.trim().length === 0) return Effect.succeed({});
  return decodeJsonObjectEffect(bodyText).pipe(
    Effect.tapError((cause) => Effect.logWarning("D7 returned invalid JSON response", { cause })),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "D7 returned an invalid JSON response.",
        }),
    ),
  );
}

export interface ContextProvenanceInput {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly relevantPaths?: ReadonlyArray<string> | undefined;
  readonly agentProvider?: string | undefined;
  readonly agentName?: string | undefined;
}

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
    readonly suggestTask: (
      payload: DockyardSuggestTaskPayload,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly listTasks: (
      query?: DockyardListTasksQuery,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly listWorkstreams: (
      teamSlug?: string,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly createWorkstream: (
      payload: DockyardCreateWorkstreamPayload,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly getWorkstream: (
      workstreamId: string,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly updateWorkstream: (
      workstreamId: string,
      payload: DockyardUpdateWorkstreamPayload,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly addWorkstreamItem: (
      workstreamId: string,
      payload: DockyardAddWorkstreamItemPayload,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly linkWorkstreamThread: (
      workstreamId: string,
      payload: DockyardLinkWorkstreamThreadPayload,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly createWorkstreamTask: (
      workstreamId: string,
      payload: DockyardCreateWorkstreamTaskPayload,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
    readonly updateWorkstreamTask: (
      workstreamId: string,
      itemId: string,
      payload: DockyardUpdateWorkstreamTaskPayload,
    ) => Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure>;
  }
>()("t3/cloud/DockyardTaskClient") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const pathService = yield* Path.Path;
  const dockyardLink = yield* Effect.serviceOption(DockyardLink.DockyardLink);
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const workspaceFolders = yield* Effect.serviceOption(WorkspaceFolders.WorkspaceFolders);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const gitDriver = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);

  const readCredentials = Option.isNone(dockyardLink)
    ? Effect.succeed<DockyardLink.DockyardMachineCredentials | null>(null)
    : dockyardLink.value.credentials.pipe(Effect.orElseSucceed(() => null));

  const isLinked = readCredentials.pipe(Effect.map((creds) => creds !== null));

  const requireCredentials = Effect.fn("DockyardTaskClient.requireCredentials")(function* () {
    const creds = yield* readCredentials;
    if (creds === null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "This machine is not linked to D7.",
      });
    }
    return creds;
  });

  const requestJson = Effect.fn("DockyardTaskClient.requestJson")(function* (
    method: "GET" | "POST" | "PATCH",
    pathnameAndQuery: string,
    body?: unknown,
  ) {
    const creds = yield* requireCredentials();
    const url = `${creds.origin}${pathnameAndQuery}`;
    const baseRequest = HttpClientRequest.make(method)(url).pipe(
      HttpClientRequest.setHeaders({
        Authorization: `D7-Machine ${creds.key}`,
        "X-D7-Environment-Id": creds.environmentId,
        Origin: creds.origin,
        Accept: "application/json",
      }),
    );
    const request =
      body === undefined ? baseRequest : HttpClientRequest.bodyJsonUnsafe(baseRequest, body);

    const response = yield* http.execute(request).pipe(
      Effect.timeout(DOCKYARD_HTTP_TIMEOUT),
      Effect.tapError((cause) =>
        Effect.logWarning("D7 request failed", {
          method,
          pathname: pathnameAndQuery.split("?", 1)[0],
          cause,
        }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Failed to reach D7.",
          }),
      ),
    );
    const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    if (response.status < 200 || response.status >= 300) {
      return yield* new OrchestratorMcpFailure({
        code: httpStatusToMcpCode(response.status),
        message: extractErrorMessage(text, response.status),
      });
    }
    return yield* decodeJsonObject(text);
  });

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
      const search = params.toString();
      return yield* requestJson("GET", `/api/dockyard/tasks${search ? `?${search}` : ""}`);
    }),
    listWorkstreams: Effect.fn("DockyardTaskClient.listWorkstreams")(function* (teamSlug) {
      const search = teamSlug ? `?teamSlug=${encodeURIComponent(teamSlug)}` : "";
      return yield* requestJson("GET", `/api/dockyard/workstreams${search}`);
    }),
    createWorkstream: Effect.fn("DockyardTaskClient.createWorkstream")(function* (payload) {
      return yield* requestJson("POST", "/api/dockyard/workstreams", payload);
    }),
    getWorkstream: Effect.fn("DockyardTaskClient.getWorkstream")(function* (workstreamId) {
      return yield* requestJson(
        "GET",
        `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}`,
      );
    }),
    updateWorkstream: Effect.fn("DockyardTaskClient.updateWorkstream")(
      function* (workstreamId, payload) {
        return yield* requestJson(
          "PATCH",
          `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}`,
          payload,
        );
      },
    ),
    addWorkstreamItem: Effect.fn("DockyardTaskClient.addWorkstreamItem")(
      function* (workstreamId, payload) {
        return yield* requestJson(
          "POST",
          `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items`,
          payload,
        );
      },
    ),
    linkWorkstreamThread: Effect.fn("DockyardTaskClient.linkWorkstreamThread")(
      function* (workstreamId, payload) {
        return yield* requestJson(
          "POST",
          `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/threads`,
          payload,
        );
      },
    ),
    createWorkstreamTask: Effect.fn("DockyardTaskClient.createWorkstreamTask")(
      function* (workstreamId, payload) {
        return yield* requestJson(
          "POST",
          `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items`,
          payload,
        );
      },
    ),
    updateWorkstreamTask: Effect.fn("DockyardTaskClient.updateWorkstreamTask")(
      function* (workstreamId, itemId, payload) {
        return yield* requestJson(
          "PATCH",
          `/api/dockyard/workstreams/${encodeURIComponent(workstreamId)}/items/${encodeURIComponent(itemId)}`,
          payload,
        );
      },
    ),
  });
});

export const layer = Layer.effect(DockyardTaskClient, make);
