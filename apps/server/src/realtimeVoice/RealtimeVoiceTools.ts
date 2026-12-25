import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import type {
  RealtimeVoiceToolRequest,
  RealtimeVoiceToolResult,
} from "@t3tools/contracts/realtimeVoice";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import type { DockyardJsonObject } from "../cloud/dockyardApi.ts";
import * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as RealtimeVoiceConversationStore from "./RealtimeVoiceConversationStore.ts";
import * as ThreadDesk from "./ThreadDesk.ts";

const MAX_TOOL_OUTPUT_CHARS = 14_000;
const COMMAND_TIMEOUT_DURATION = "25 seconds";

const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeRequestId = Schema.decodeUnknownOption(RuntimeRequestId);
const decodeCommandId = Schema.decodeUnknownSync(CommandId);
const decodeMessageId = Schema.decodeUnknownSync(MessageId);
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const TOOL_REQUIRED_SCOPES: Readonly<Record<string, AuthEnvironmentScope>> = {
  list_projects: AuthOrchestrationReadScope,
  brief_threads: AuthOrchestrationReadScope,
  answer_thread: AuthOrchestrationOperateScope,
  list_threads: AuthOrchestrationReadScope,
  read_thread: AuthOrchestrationReadScope,
  create_thread: AuthOrchestrationOperateScope,
  send_to_thread: AuthOrchestrationOperateScope,
  interrupt_thread: AuthOrchestrationOperateScope,
  list_files: AuthFilesystemReadScope,
  read_file: AuthFilesystemReadScope,
  search_code: AuthFilesystemReadScope,
  git_status: AuthFilesystemReadScope,
  git_diff: AuthFilesystemReadScope,
  write_file: AuthFilesystemWriteScope,
  edit_file: AuthFilesystemWriteScope,
  run_command: AuthTerminalOperateScope,
  search_orb_history: AuthOrchestrationReadScope,
  file_system_issue: AuthOrchestrationOperateScope,
  list_system_issues: AuthOrchestrationReadScope,
  d7_list_workstreams: AuthOrchestrationReadScope,
  d7_create_workstream: AuthOrchestrationOperateScope,
  d7_get_workstream: AuthOrchestrationReadScope,
  d7_update_workstream: AuthOrchestrationOperateScope,
  d7_add_workstream_item: AuthOrchestrationOperateScope,
  d7_link_workstream_thread: AuthOrchestrationOperateScope,
  d7_suggest_task: AuthOrchestrationOperateScope,
  d7_schedule_rollout: AuthOrchestrationOperateScope,
  d7_list_tasks: AuthOrchestrationReadScope,
};

export function requiredScopeForRealtimeTool(name: string): AuthEnvironmentScope | null {
  return TOOL_REQUIRED_SCOPES[name] ?? null;
}

function truncateText(value: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n…[truncated ${value.length - maxChars} chars]`;
}

function stringifyOutput(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= MAX_TOOL_OUTPUT_CHARS) return serialized;
    return JSON.stringify({
      truncated: true,
      originalChars: serialized.length,
      preview: serialized.slice(0, Math.max(256, MAX_TOOL_OUTPUT_CHARS - 256)),
    });
  } catch {
    return JSON.stringify({ error: "Could not serialize tool output." });
  }
}

function collectBoundedStream<E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxChars: number,
): Effect.Effect<string, E> {
  return stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => ({ text: "", truncatedChars: 0 }),
      (acc, chunk) => {
        if (acc.text.length >= maxChars) {
          return { text: acc.text, truncatedChars: acc.truncatedChars + chunk.length };
        }
        const remaining = maxChars - acc.text.length;
        if (chunk.length <= remaining) {
          return { text: acc.text + chunk, truncatedChars: acc.truncatedChars };
        }
        return {
          text: acc.text + chunk.slice(0, remaining),
          truncatedChars: acc.truncatedChars + (chunk.length - remaining),
        };
      },
    ),
    Effect.map(({ text, truncatedChars }) =>
      truncatedChars > 0 ? `${text}\n…[truncated ${truncatedChars} chars]` : text,
    ),
  );
}

function isNotFoundPlatformError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const reason = (error as { reason?: { _tag?: string } }).reason;
  if (reason?._tag === "NotFound") return true;
  const code = (error as { code?: string }).code;
  return code === "ENOENT";
}

function renderSystemIssuesMarkdown(records: ReadonlyArray<Record<string, unknown>>): string {
  const lines = ["# System Issues", ""];
  for (const record of records) {
    const id = typeof record.id === "string" ? record.id : "unknown";
    const title = typeof record.title === "string" ? record.title : "(untitled)";
    const createdAt = typeof record.createdAt === "string" ? record.createdAt : "";
    const source = typeof record.source === "string" ? record.source : "orb";
    const category = typeof record.category === "string" ? record.category : "orb";
    const severity = typeof record.severity === "string" ? record.severity : "medium";
    const status = typeof record.status === "string" ? record.status : "open";
    const description = typeof record.description === "string" ? record.description : "";
    lines.push(
      `## [${id}] ${title}`,
      `- **Filed:** ${createdAt} | **Source:** ${source} | **Category:** ${category} | **Severity:** ${severity} | **Status:** ${status}`,
      "",
      description,
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

function parseArgs(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asRawString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown, maxItems = 20): Array<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: Array<string> = [];
  for (const item of value) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length > 0) {
        result.push(trimmed);
        if (result.length >= maxItems) break;
      }
    }
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseThreadReply(args: Record<string, unknown>): ThreadDesk.ThreadReply | null {
  if (args.decision === "approve" || args.decision === "decline") return { type: args.decision };
  if (args.decision !== undefined || !Array.isArray(args.answers)) return null;
  const answers: Array<ThreadDesk.SpokenAnswer> = [];
  for (const entry of args.answers) {
    const record = asRecord(entry);
    const questionId = asRawString(record?.questionId);
    const values = asStringArray(record?.values);
    if (questionId === undefined || values === undefined) return null;
    answers.push({ questionId, values });
  }
  return { type: "answer", answers };
}

const DEFAULT_AUTO_FILE_AFTER_MS = 6_000;
const MS_PER_HOUR = 3_600_000;

const VALID_WORKSTREAM_TEMPLATES = new Set<DockyardTaskClient.WorkstreamTemplate>([
  "feature",
  "migration",
  "bug_sweep",
  "research",
  "custom",
]);
const VALID_WORKSTREAM_STATUSES = new Set<DockyardTaskClient.WorkstreamStatus>([
  "active",
  "paused",
  "completed",
  "archived",
]);
const VALID_WORKSTREAM_ITEM_KINDS = new Set<DockyardTaskClient.WorkstreamItemKind>([
  "task",
  "check",
  "note",
]);
const VALID_TASK_TRIGGER_KINDS = new Set<DockyardTaskClient.WorkstreamTaskTriggerKind>([
  "immediate",
  "at_time",
  "after_task",
]);
const VALID_TASK_GATE_MODES = new Set<DockyardTaskClient.WorkstreamTaskGateMode>([
  "none",
  "warn_on_failing_checks",
]);
const VALID_TASK_LIST_STATUSES = new Set<DockyardTaskClient.WorkstreamTaskListStatus>([
  "ready",
  "scheduled",
  "claimed",
  "todo",
  "done",
  "all",
]);

function parseDockyardSchedule(raw: unknown):
  | {
      readonly ok: true;
      readonly schedule: DockyardTaskClient.WorkstreamTaskScheduleInput | undefined;
    }
  | { readonly ok: false; readonly error: string } {
  if (raw === undefined) return { ok: true, schedule: undefined };
  const record = asRecord(raw);
  if (!record) {
    return { ok: false, error: "schedule must be an object." };
  }

  let scheduledAt: number | undefined;
  const scheduledAtIso = asString(record.scheduledAtIso);
  if (scheduledAtIso !== undefined) {
    const parsed = Date.parse(scheduledAtIso);
    if (Number.isNaN(parsed)) {
      return { ok: false, error: "schedule.scheduledAtIso must be a valid ISO-8601 timestamp." };
    }
    scheduledAt = parsed;
  }

  const delayHours = asNumber(record.delayHours);
  if (delayHours !== undefined && delayHours < 0) {
    return { ok: false, error: "schedule.delayHours must be >= 0." };
  }
  const delayMs = delayHours === undefined ? undefined : Math.round(delayHours * MS_PER_HOUR);

  const dependsOnTaskId = asString(record.dependsOnTaskId);
  const rawTriggerKind = asString(record.triggerKind);
  if (
    rawTriggerKind !== undefined &&
    !VALID_TASK_TRIGGER_KINDS.has(rawTriggerKind as DockyardTaskClient.WorkstreamTaskTriggerKind)
  ) {
    return { ok: false, error: "schedule.triggerKind must be immediate, at_time, or after_task." };
  }
  const triggerKind: DockyardTaskClient.WorkstreamTaskTriggerKind =
    (rawTriggerKind as DockyardTaskClient.WorkstreamTaskTriggerKind | undefined) ??
    (dependsOnTaskId !== undefined
      ? "after_task"
      : scheduledAt !== undefined
        ? "at_time"
        : "immediate");

  const rawGateMode = asString(record.gateMode);
  if (
    rawGateMode !== undefined &&
    !VALID_TASK_GATE_MODES.has(rawGateMode as DockyardTaskClient.WorkstreamTaskGateMode)
  ) {
    return { ok: false, error: "schedule.gateMode must be none or warn_on_failing_checks." };
  }

  const avoidWeekends = asBoolean(record.avoidWeekends);
  const timezone = asString(record.timezone);

  return {
    ok: true,
    schedule: {
      triggerKind,
      ...(scheduledAt === undefined ? {} : { scheduledAt }),
      ...(dependsOnTaskId === undefined ? {} : { dependsOnTaskId }),
      ...(delayMs === undefined ? {} : { delayMs }),
      ...(avoidWeekends === undefined ? {} : { avoidWeekends }),
      ...(timezone === undefined ? {} : { timezone }),
      ...(rawGateMode === undefined
        ? {}
        : { gateMode: rawGateMode as DockyardTaskClient.WorkstreamTaskGateMode }),
    },
  };
}

function extractCreatedTaskId(response: DockyardJsonObject): string | null {
  const item = asRecord(response.item);
  if (item && typeof item.id === "string") return item.id;
  if (typeof response.id === "string") return response.id;
  return null;
}

function okResult(payload: unknown): RealtimeVoiceToolResult {
  return { ok: true, outputJson: stringifyOutput(payload) };
}

function errorResult(message: string): RealtimeVoiceToolResult {
  return { ok: false, outputJson: stringifyOutput({ error: message }) };
}

export class RealtimeVoiceTools extends Context.Service<
  RealtimeVoiceTools,
  {
    readonly execute: (input: RealtimeVoiceToolRequest) => Effect.Effect<RealtimeVoiceToolResult>;
  }
>()("t3/realtimeVoice/RealtimeVoiceTools") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagement.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadDesk = yield* ThreadDesk.ThreadDesk;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const gitManager = yield* GitManager.GitManager;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const hostCwd = yield* HostProcess.WorkingDirectory;
  const conversationStore = yield* RealtimeVoiceConversationStore.RealtimeVoiceConversationStore;
  const dockyardTaskClientOption = yield* Effect.serviceOption(
    DockyardTaskClient.DockyardTaskClient,
  );

  const runDockyard = Effect.fnUntraced(function* <A>(
    run: (
      client: Context.Service.Shape<typeof DockyardTaskClient.DockyardTaskClient>,
    ) => Effect.Effect<A, { readonly message: string }>,
  ): Effect.fn.Return<RealtimeVoiceToolResult> {
    if (Option.isNone(dockyardTaskClientOption)) {
      return errorResult("Dockyard 7 client is not available on this server.");
    }
    const client = dockyardTaskClientOption.value;
    const outcome = yield* Effect.result(run(client));
    if (Result.isFailure(outcome)) {
      return errorResult(outcome.failure.message);
    }
    return okResult(outcome.success);
  });

  const systemIssuesJsonlPath = path.join(serverConfig.stateDir, "system-issues.jsonl");
  const systemIssuesMarkdownPath = path.join(serverConfig.stateDir, "system-issues.md");
  const systemIssuesSemaphore = Semaphore.makeUnsafe(1);

  const isExistingDir = (dir: string) =>
    fileSystem.stat(dir).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const resolveProject = Effect.fnUntraced(function* (
    requestedProjectId: string | undefined,
    contextProjectId: ProjectId | undefined,
  ) {
    const candidate = requestedProjectId
      ? Option.getOrUndefined(decodeProjectId(requestedProjectId))
      : contextProjectId;
    if (candidate) {
      const found = yield* projects.getById(candidate).pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(found)) {
        if (requestedProjectId || (yield* isExistingDir(found.value.workspaceRoot))) {
          return found.value;
        }
        return null;
      }
      if (!requestedProjectId) {
        return null;
      }
    }
    const snapshot = yield* projects.snapshot.pipe(
      Effect.map((s) => s.projects),
      Effect.orElseSucceed(() => []),
    );
    if (requestedProjectId) {
      const lowered = requestedProjectId.toLowerCase();
      const byName = snapshot.find(
        (project) =>
          project.title.toLowerCase() === lowered ||
          project.workspaceRoot.toLowerCase().endsWith(`/${lowered}`),
      );
      return byName ?? null;
    }
    if (contextProjectId) {
      return null;
    }
    for (const project of snapshot) {
      if (yield* isExistingDir(project.workspaceRoot)) {
        return project;
      }
    }
    return snapshot[0] ?? null;
  });

  const resolveThreadContext = Effect.fnUntraced(function* (
    requestedThreadId: string | undefined,
    contextThreadId: ThreadId | undefined,
  ) {
    const candidate = requestedThreadId
      ? Option.getOrUndefined(decodeThreadId(requestedThreadId))
      : contextThreadId;
    if (!candidate) return null;
    const shell = yield* threadManagement
      .getThreadShell(candidate)
      .pipe(Effect.orElseSucceed(() => null));
    if (!shell) return null;
    return shell;
  });

  const runShell = Effect.fn("RealtimeVoiceTools.runShell")(function* (
    cwd: string,
    command: string,
  ) {
    const child =
      platform === "win32"
        ? ChildProcess.make("cmd", ["/c", command], { cwd, stdin: "ignore" })
        : ChildProcess.make("/bin/sh", ["-lc", command], { cwd, stdin: "ignore" });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(child);
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectBoundedStream(handle.stdout, 8_000),
            collectBoundedStream(handle.stderr, 4_000),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return {
          exitCode: Number(exitCode),
          stdout,
          stderr,
        };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: COMMAND_TIMEOUT_DURATION,
        orElse: () =>
          Effect.succeed({
            exitCode: 124,
            stdout: "",
            stderr: "Command timed out after 25 seconds.",
          }),
      }),
    );
  });

  const pickDefaultModelSelection = Effect.fnUntraced(function* () {
    const providers = yield* providerRegistry.getProviders;
    const ready =
      providers.find(
        (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
      ) ?? providers.find((provider) => provider.enabled && provider.models.length > 0);
    if (!ready) return null;
    const model = ready.models[0];
    if (!model) return null;
    return createModelSelection(ready.instanceId, model.slug);
  });

  const execute = Effect.fn("RealtimeVoiceTools.execute")(function* (
    input: RealtimeVoiceToolRequest,
  ): Effect.fn.Return<RealtimeVoiceToolResult> {
    yield* Effect.annotateCurrentSpan({ toolName: input.name });
    const args = parseArgs(input.argumentsJson);
    if (args === null) {
      return errorResult("Invalid JSON arguments.");
    }

    switch (input.name) {
      case "list_projects": {
        const snapshot = yield* projects.snapshot.pipe(
          Effect.map((s) => s.projects),
          Effect.orElseSucceed(() => []),
        );
        const enriched = yield* Effect.forEach(snapshot, (project) =>
          isExistingDir(project.workspaceRoot).pipe(
            Effect.map((exists) => ({
              id: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              exists,
            })),
          ),
        );
        return okResult({ projects: enriched });
      }

      case "brief_threads":
        return yield* threadDesk.brief().pipe(
          Effect.map(okResult),
          Effect.catchTags({
            ThreadDeskError: (error) => Effect.succeed(errorResult(error.message)),
          }),
        );

      case "answer_thread": {
        const threadId = Option.getOrUndefined(decodeThreadId(args.threadId));
        const requestId = Option.getOrUndefined(decodeRequestId(args.requestId));
        const reply = parseThreadReply(args);
        if (threadId === undefined || requestId === undefined || reply === null) {
          return errorResult(
            "Give threadId and requestId from brief_threads, and either decision or answers.",
          );
        }
        return yield* threadDesk.reply({ threadId, requestId, reply }).pipe(
          Effect.map((replied) => okResult({ ...replied, sent: reply.type })),
          Effect.catchTags({
            ThreadDeskError: (error) => Effect.succeed(errorResult(error.message)),
          }),
        );
      }

      case "list_threads": {
        const requestedProject = asString(args.projectId);
        const projectId = requestedProject
          ? Option.getOrUndefined(decodeProjectId(requestedProject))
          : undefined;
        const limit = Math.min(Math.max(1, Math.floor(asNumber(args.limit) ?? 15)), 40);
        const listed = yield* threadManagement
          .listProjectThreads({ projectId, includeSubagents: false })
          .pipe(Effect.orElseSucceed(() => []));
        return okResult({
          threads: listed.slice(0, limit).map((entry) => ({
            id: entry.id,
            title: entry.title,
            projectId: entry.projectId,
            settled: entry.settledAt !== null,
            updatedAt: entry.updatedAt,
          })),
        });
      }

      case "read_thread": {
        const shell = yield* resolveThreadContext(asString(args.threadId), input.threadId);
        if (!shell) return errorResult("No matching thread found.");
        const projection = yield* threadManagement
          .getThreadProjection(shell.id)
          .pipe(Effect.orElseSucceed(() => null));
        if (!projection) return errorResult("Could not load thread details.");
        const messageLimit = Math.min(
          Math.max(1, Math.floor(asNumber(args.messageLimit) ?? 10)),
          25,
        );
        const latest = projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
        const messages = projection.messages.slice(-messageLimit).map((message) => ({
          role: message.role,
          text: truncateText(message.text, 1_500),
          createdAt: message.createdAt,
        }));
        return okResult({
          threadId: shell.id,
          title: shell.title,
          projectId: shell.projectId,
          branch: shell.branch ?? null,
          activeRunStatus: latest?.status ?? null,
          messages,
        });
      }

      case "create_thread": {
        const title = asString(args.title) ?? "Voice session task";
        const prompt = asString(args.prompt);
        const requestedProjectId = asString(args.projectId);
        if (!requestedProjectId && !input.projectId) {
          const allProjects = yield* projects.snapshot.pipe(
            Effect.map((s) => s.projects),
            Effect.orElseSucceed(() => []),
          );
          if (allProjects.length > 1) {
            return errorResult(
              "Multiple projects exist and no active project context was provided. Specify projectId explicitly.",
            );
          }
        }
        const project = yield* resolveProject(requestedProjectId, input.projectId);
        if (!project) return errorResult("No project found to launch a thread in.");
        const modelSelection = yield* pickDefaultModelSelection();
        if (!modelSelection) {
          return errorResult("No enabled provider with an available model is ready.");
        }
        const commandUuid = yield* randomUuidV4;
        const messageUuid = yield* randomUuidV4;
        const launched = yield* threadLaunch
          .launch({
            commandId: decodeCommandId(`live-voice-${commandUuid}`),
            projectId: project.id,
            title,
            titleRenamed: true,
            modelSelection,
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            ...(prompt
              ? {
                  initialMessage: {
                    messageId: decodeMessageId(`live-voice-msg-${messageUuid}`),
                    text: prompt,
                    attachments: [],
                  },
                }
              : {}),
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.result);
        if (Result.isFailure(launched)) {
          return errorResult(`Could not launch thread: ${launched.failure.message}`);
        }
        return okResult({
          threadId: launched.success.threadId,
          projectId: project.id,
          title,
          startedPrompt: Boolean(prompt),
        });
      }

      case "send_to_thread": {
        const text = asString(args.text);
        if (!text) return errorResult("Message text is required.");
        const shell = yield* resolveThreadContext(asString(args.threadId), input.threadId);
        if (!shell) return errorResult("No matching thread found.");
        const mode = args.mode === "queue" ? "queue" : "steer";
        const commandUuid = yield* randomUuidV4;
        const messageUuid = yield* randomUuidV4;
        const sent = yield* threadManagement
          .sendToThread({
            projectId: shell.projectId,
            commandId: decodeCommandId(`live-voice-${commandUuid}`),
            threadId: shell.id,
            messageId: decodeMessageId(`live-voice-msg-${messageUuid}`),
            text,
            attachments: [],
            mode,
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.result);
        if (Result.isFailure(sent)) {
          return errorResult(`Could not send message: ${sent.failure.message}`);
        }
        return okResult({
          threadId: shell.id,
          mode,
          sent: true,
        });
      }

      case "interrupt_thread": {
        const shell = yield* resolveThreadContext(asString(args.threadId), input.threadId);
        if (!shell) return errorResult("No matching thread found.");
        const commandUuid = yield* randomUuidV4;
        const interrupted = yield* threadManagement
          .interruptThread({
            projectId: shell.projectId,
            commandId: decodeCommandId(`live-voice-${commandUuid}`),
            threadId: shell.id,
            reason: "Interrupted via Orb",
          })
          .pipe(Effect.result);
        if (Result.isFailure(interrupted)) {
          return errorResult(`Could not interrupt thread: ${interrupted.failure.message}`);
        }
        return okResult({
          threadId: shell.id,
          result: interrupted.success.type,
        });
      }

      case "list_files": {
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        if (!project) return errorResult("No project found.");
        const query = asString(args.query);
        const limit = Math.min(Math.max(1, Math.floor(asNumber(args.limit) ?? 40)), 100);
        if (query) {
          const found = yield* workspaceEntries
            .search({ cwd: project.workspaceRoot, query, limit })
            .pipe(Effect.result);
          if (Result.isFailure(found)) return errorResult(found.failure.message);
          return okResult({
            project: project.title,
            entries: found.success.entries.map((entry) => ({
              path: entry.path,
              kind: entry.kind,
            })),
            truncated: found.success.truncated,
          });
        }
        const listed = yield* workspaceEntries
          .list({ cwd: project.workspaceRoot })
          .pipe(Effect.result);
        if (Result.isFailure(listed)) return errorResult(listed.failure.message);
        return okResult({
          project: project.title,
          entries: listed.success.entries.slice(0, limit).map((entry) => ({
            path: entry.path,
            kind: entry.kind,
          })),
          truncated: listed.success.truncated || listed.success.entries.length > limit,
        });
      }

      case "read_file": {
        const relativePath = asString(args.path);
        if (!relativePath) return errorResult("File path is required.");
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        if (!project) return errorResult("No project found.");
        const read = yield* workspaceFileSystem
          .readFile({ cwd: project.workspaceRoot, relativePath })
          .pipe(Effect.result);
        if (Result.isFailure(read)) return errorResult(read.failure.message);
        const lines = read.success.contents.split("\n");
        const start = Math.max(1, Math.floor(asNumber(args.startLine) ?? 1));
        const end = Math.min(
          lines.length,
          Math.max(start, Math.floor(asNumber(args.endLine) ?? start + 149)),
        );
        const slice = lines
          .slice(start - 1, end)
          .map((line, index) => `${start + index}: ${line}`)
          .join("\n");
        return okResult({
          path: read.success.relativePath,
          totalLines: lines.length,
          startLine: start,
          endLine: end,
          content: truncateText(slice, 10_000),
        });
      }

      case "search_code": {
        const query = asString(args.query);
        if (!query) return errorResult("Search query is required.");
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        if (!project) return errorResult("No project found.");
        const limit = Math.min(Math.max(1, Math.floor(asNumber(args.limit) ?? 20)), 50);
        const searched = yield* workspaceEntries
          .searchContents({
            cwd: project.workspaceRoot,
            query,
            limit,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
          })
          .pipe(Effect.result);
        if (Result.isFailure(searched)) return errorResult(searched.failure.message);
        return okResult({
          project: project.title,
          matches: searched.success.matches.slice(0, limit).map((match) => ({
            path: match.path,
            line: match.lineNumber,
            text: truncateText(match.lineContent, 240),
          })),
          truncated: searched.success.truncated,
        });
      }

      case "write_file": {
        const relativePath = asString(args.path);
        const contents = asRawString(args.content);
        if (!relativePath || contents === undefined) {
          return errorResult("Both path and content are required.");
        }
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        if (!project) return errorResult("No project found.");
        const written = yield* workspaceFileSystem
          .writeFile({ cwd: project.workspaceRoot, relativePath, contents })
          .pipe(Effect.result);
        if (Result.isFailure(written)) return errorResult(written.failure.message);
        return okResult({
          path: written.success.relativePath,
          bytesWritten: Buffer.byteLength(contents, "utf8"),
        });
      }

      case "edit_file": {
        const relativePath = asString(args.path);
        const target = asRawString(args.target);
        const replacement = asRawString(args.replacement);
        if (!relativePath || !target || replacement === undefined) {
          return errorResult("path, target, and replacement are required.");
        }
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        if (!project) return errorResult("No project found.");
        const read = yield* workspaceFileSystem
          .readFile({ cwd: project.workspaceRoot, relativePath })
          .pipe(Effect.result);
        if (Result.isFailure(read)) return errorResult(read.failure.message);
        if (read.success.truncated) {
          return errorResult(
            `Cannot edit "${relativePath}" because it exceeds the 1 MiB preview limit and would be truncated.`,
          );
        }
        if (!read.success.contents.includes(target)) {
          return errorResult("Target text was not found in the file.");
        }
        const updated = read.success.contents.replaceAll(target, replacement);
        const written = yield* workspaceFileSystem
          .writeFile({ cwd: project.workspaceRoot, relativePath, contents: updated })
          .pipe(Effect.result);
        if (Result.isFailure(written)) return errorResult(written.failure.message);
        return okResult({
          path: written.success.relativePath,
          updated: true,
        });
      }

      case "git_status": {
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        if (!project) return errorResult("No project found.");
        const status = yield* gitManager
          .localStatus({ cwd: project.workspaceRoot })
          .pipe(Effect.result);
        if (Result.isFailure(status)) return errorResult(status.failure.message);
        return okResult({
          project: project.title,
          isRepo: status.success.isRepo,
          branch: status.success.refName,
          hasWorkingTreeChanges: status.success.hasWorkingTreeChanges,
          workingTree: status.success.workingTree,
        });
      }

      case "git_diff": {
        const requestedProjectId = asString(args.projectId);
        const project = yield* resolveProject(requestedProjectId, input.projectId);
        if (!project) {
          return errorResult(
            requestedProjectId ? `Unknown project "${requestedProjectId}".` : "No project found.",
          );
        }
        const staged = asBoolean(args.staged) === true;
        const targetPath = asString(args.path);
        const gitArgs = ["diff", "--stat=100", "--patch", "--no-color"];
        if (staged) gitArgs.push("--staged");
        if (targetPath) gitArgs.push("--", targetPath);
        const output = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make("git", gitArgs, {
                cwd: project.workspaceRoot,
                stdin: "ignore",
              }),
            );
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                collectBoundedStream(handle.stdout, 10_000),
                collectBoundedStream(handle.stderr, 4_000),
                handle.exitCode,
              ],
              { concurrency: "unbounded" },
            );
            return { exitCode: Number(exitCode), stdout, stderr };
          }),
        ).pipe(
          Effect.timeoutOrElse({
            duration: COMMAND_TIMEOUT_DURATION,
            orElse: () =>
              Effect.succeed({
                exitCode: 124,
                stdout: "",
                stderr: "git diff timed out after 25 seconds.",
              }),
          }),
          Effect.result,
        );
        if (Result.isFailure(output)) {
          return errorResult("Failed to run git diff.");
        }
        if (output.success.exitCode !== 0) {
          return errorResult(
            output.success.stderr.trim() ||
              `git diff failed with exit code ${output.success.exitCode}.`,
          );
        }
        return okResult({
          project: project.title,
          staged,
          diff: output.success.stdout || "(no diff)",
        });
      }

      case "run_command": {
        const command = asString(args.command);
        if (!command) return errorResult("Command is required.");
        const requestedProjectId = asString(args.projectId);
        const explicitTarget = requestedProjectId ?? input.projectId;
        const project = yield* resolveProject(requestedProjectId, input.projectId);
        if (explicitTarget && !project) {
          return errorResult(`Unknown or unavailable project "${explicitTarget}".`);
        }
        const projectExists = project ? yield* isExistingDir(project.workspaceRoot) : false;
        if (explicitTarget && project && !projectExists) {
          return errorResult(
            `Workspace directory for project "${project.title}" does not exist on disk.`,
          );
        }
        const cwd = project && projectExists ? project.workspaceRoot : hostCwd;
        const result = yield* runShell(cwd, command).pipe(Effect.result);
        if (Result.isFailure(result)) {
          return errorResult(`Failed to start shell command in ${cwd}: ${result.failure.message}`);
        }
        return okResult({
          project: project && projectExists ? project.title : null,
          cwd,
          ...result.success,
        });
      }

      case "search_orb_history": {
        const query = asString(args.query);
        if (!query) return errorResult("Search query is required.");
        const limit = asNumber(args.limit) ?? 12;
        const matches = yield* conversationStore.search(query, limit);
        return okResult({
          query,
          count: matches.length,
          matches: matches.map((item) => ({
            seq: item.seq,
            role: item.role,
            text: item.text.slice(0, 600),
            createdAt: DateTime.formatIso(DateTime.makeUnsafe(item.createdAt)),
            ...(item.toolName ? { toolName: item.toolName } : {}),
          })),
        });
      }

      case "file_system_issue": {
        const title = asString(args.title)?.trim();
        const description = asString(args.description)?.trim();
        if (!title || !description) {
          return errorResult("Both title and description are required to file a system issue.");
        }
        const allowedCategories = new Set([
          "orb",
          "mini-orb",
          "voice",
          "ui",
          "provider",
          "backend",
          "other",
        ]);
        const allowedSeverities = new Set(["low", "medium", "high", "critical"]);
        const rawCategory = asString(args.category)?.trim().toLowerCase() ?? "orb";
        const category = allowedCategories.has(rawCategory) ? rawCategory : "orb";
        const rawSeverity = asString(args.severity)?.trim().toLowerCase() ?? "medium";
        const severity = allowedSeverities.has(rawSeverity) ? rawSeverity : "medium";
        const source = asString(args.source)?.trim() === "mini-orb" ? "mini-orb" : "orb";
        const now = yield* DateTime.now;
        const createdAt = DateTime.formatIso(now);
        const uuid = yield* randomUuidV4;
        const id = `sys-${uuid.slice(0, 8)}`;

        const recentTurns = yield* conversationStore.getSnapshot().pipe(
          Effect.map((snap) =>
            snap.messages.slice(-4).map((m) => ({
              role: m.role,
              text: m.text.slice(0, 240),
            })),
          ),
          Effect.orElseSucceed(() => [] as ReadonlyArray<{ role: string; text: string }>),
        );

        const record = {
          id,
          createdAt,
          status: "open",
          title: title.slice(0, 200),
          description: description.slice(0, 4000),
          category,
          severity,
          source,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(recentTurns.length > 0 ? { recentContext: recentTurns } : {}),
        };

        const persistResult = yield* systemIssuesSemaphore
          .withPermits(1)(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(serverConfig.stateDir, { recursive: true });
              const existingJsonl = yield* fileSystem
                .readFileString(systemIssuesJsonlPath)
                .pipe(Effect.catchIf(isNotFoundPlatformError, () => Effect.succeed("")));
              const parsedRecords: Array<Record<string, unknown>> = [];
              for (const line of existingJsonl.split("\n")) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                const decoded = decodeJsonLine(trimmed);
                if (
                  Option.isSome(decoded) &&
                  decoded.value !== null &&
                  typeof decoded.value === "object" &&
                  !Array.isArray(decoded.value)
                ) {
                  parsedRecords.push(decoded.value as Record<string, unknown>);
                }
              }
              parsedRecords.push(record);
              const nextJsonl = `${parsedRecords.map((item) => encodeJsonLine(item)).join("\n")}\n`;
              const tmpJsonlPath = `${systemIssuesJsonlPath}.${uuid.slice(0, 8)}.tmp`;
              yield* fileSystem.writeFileString(tmpJsonlPath, nextJsonl);
              yield* fileSystem.rename(tmpJsonlPath, systemIssuesJsonlPath);

              // JSONL is authoritative and committed above; treat Markdown refresh as best-effort
              // so a failed derived view write never causes callers to duplicate the committed record.
              const mdWrite = yield* Effect.gen(function* () {
                const nextMd = renderSystemIssuesMarkdown(parsedRecords);
                const tmpMdPath = `${systemIssuesMarkdownPath}.${uuid.slice(0, 8)}.tmp`;
                yield* fileSystem.writeFileString(tmpMdPath, nextMd);
                yield* fileSystem.rename(tmpMdPath, systemIssuesMarkdownPath);
              }).pipe(Effect.result);

              return {
                markdownSynced: Result.isSuccess(mdWrite),
                ...(Result.isFailure(mdWrite) ? { markdownWarning: mdWrite.failure.message } : {}),
              };
            }),
          )
          .pipe(Effect.result);

        if (Result.isFailure(persistResult)) {
          return errorResult(`Failed to persist system issue: ${persistResult.failure.message}`);
        }

        if (!persistResult.success.markdownSynced) {
          yield* Effect.logWarning("liveVoice.systemIssue.markdownRefreshFailed", {
            id,
            warning: persistResult.success.markdownWarning,
          });
        }

        yield* Effect.logInfo("liveVoice.systemIssue.filed", {
          id,
          category,
          severity,
          source,
          path: systemIssuesJsonlPath,
          markdownSynced: persistResult.success.markdownSynced,
        });

        return okResult({
          filed: true,
          id,
          title: record.title,
          category,
          severity,
          source,
          createdAt,
          jsonlPath: systemIssuesJsonlPath,
          markdownPath: systemIssuesMarkdownPath,
          markdownSynced: persistResult.success.markdownSynced,
        });
      }

      case "list_system_issues": {
        const limit = Math.max(1, Math.min(50, Math.round(asNumber(args.limit) ?? 20)));
        const categoryFilter = asString(args.category)?.trim().toLowerCase();
        const rawResult = yield* fileSystem.readFileString(systemIssuesJsonlPath).pipe(
          Effect.catchIf(isNotFoundPlatformError, () => Effect.succeed("")),
          Effect.result,
        );
        if (Result.isFailure(rawResult)) {
          return errorResult(`Failed to read system issues: ${rawResult.failure.message}`);
        }
        const raw = rawResult.success;
        const parsed: Array<Record<string, unknown>> = [];
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const decoded = decodeJsonLine(trimmed);
          if (
            Option.isSome(decoded) &&
            decoded.value !== null &&
            typeof decoded.value === "object" &&
            !Array.isArray(decoded.value)
          ) {
            const entry = decoded.value as Record<string, unknown>;
            if (categoryFilter && entry.category !== categoryFilter) continue;
            parsed.push(entry);
          }
        }
        const recent = parsed
          .slice(-limit)
          .reverse()
          .map((entry) => ({
            id: entry.id,
            createdAt: entry.createdAt,
            status: entry.status,
            title: typeof entry.title === "string" ? entry.title.slice(0, 160) : "",
            description:
              typeof entry.description === "string" ? truncateText(entry.description, 400) : "",
            category: entry.category,
            severity: entry.severity,
            source: entry.source,
          }));
        return okResult({
          count: recent.length,
          total: parsed.length,
          jsonlPath: systemIssuesJsonlPath,
          markdownPath: systemIssuesMarkdownPath,
          issues: recent,
        });
      }

      case "d7_list_workstreams": {
        const teamSlug = asString(args.teamSlug);
        return yield* runDockyard((client) => client.listWorkstreams(teamSlug));
      }

      case "d7_create_workstream": {
        const title = asString(args.title);
        if (!title) return errorResult("title is required.");
        const goal = asRawString(args.goal);
        const rawTemplate = asString(args.template);
        if (
          rawTemplate !== undefined &&
          !VALID_WORKSTREAM_TEMPLATES.has(rawTemplate as DockyardTaskClient.WorkstreamTemplate)
        ) {
          return errorResult(
            "template must be one of: feature, migration, bug_sweep, research, custom.",
          );
        }
        const teamSlug = asString(args.teamSlug);
        const teamId = asString(args.teamId);
        const projectRepos = asStringArray(args.projectRepos, 12);
        const linkCurrentThread = asBoolean(args.linkCurrentThread);

        return yield* runDockyard((client) =>
          Effect.gen(function* () {
            const provenance =
              projectRepos === undefined || linkCurrentThread === true
                ? yield* client.collectContextProvenance({
                    threadId: input.threadId,
                    projectId: input.projectId,
                    agentProvider: "orb",
                    agentName: "Orb",
                  })
                : null;
            const defaultRepo = provenance?.checkouts[0]?.repoFullName ?? null;
            const resolvedProjectRepos =
              projectRepos !== undefined ? projectRepos : defaultRepo ? [defaultRepo] : undefined;

            const created = yield* client.createWorkstream({
              title: title.slice(0, 200),
              ...(goal === undefined ? {} : { goal: goal.slice(0, 2_000) }),
              ...(rawTemplate === undefined
                ? {}
                : { template: rawTemplate as DockyardTaskClient.WorkstreamTemplate }),
              ...(teamSlug === undefined ? {} : { teamSlug }),
              ...(teamId === undefined ? {} : { teamId }),
              ...(resolvedProjectRepos === undefined ? {} : { projectRepos: resolvedProjectRepos }),
            });

            const createdWorkstream = asRecord(created.workstream);
            const createdWorkstreamId =
              createdWorkstream && typeof createdWorkstream.id === "string"
                ? createdWorkstream.id
                : null;
            const currentThreadId = input.threadId ?? null;

            if (linkCurrentThread === true && createdWorkstreamId && currentThreadId) {
              const resolvedTitle = provenance?.source.threadTitle ?? undefined;
              const resolvedBranch = provenance?.checkouts[0]?.branch ?? undefined;
              yield* client.linkWorkstreamThread(createdWorkstreamId, {
                threadId: currentThreadId,
                ...(provenance?.source.environmentId
                  ? { environmentId: provenance.source.environmentId }
                  : {}),
                ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
                ...(resolvedBranch === undefined ? {} : { branch: resolvedBranch }),
              });
              return { ...created, linkedCurrentThread: true };
            }

            if (currentThreadId && linkCurrentThread !== false) {
              return {
                ...created,
                linkedCurrentThread: false,
                offerLinkCurrentThread: true,
                hint: "Offer the user the option to link this active thread into the new workstream using d7_link_workstream_thread.",
              };
            }

            return created;
          }),
        );
      }

      case "d7_get_workstream": {
        const workstreamId = asString(args.workstreamId);
        if (!workstreamId) return errorResult("workstreamId is required.");
        return yield* runDockyard((client) => client.getWorkstream(workstreamId));
      }

      case "d7_update_workstream": {
        const workstreamId = asString(args.workstreamId);
        if (!workstreamId) return errorResult("workstreamId is required.");
        const title = asString(args.title);
        const goal = asRawString(args.goal);
        const rawStatus = asString(args.status);
        if (
          rawStatus !== undefined &&
          !VALID_WORKSTREAM_STATUSES.has(rawStatus as DockyardTaskClient.WorkstreamStatus)
        ) {
          return errorResult("status must be one of: active, paused, completed, archived.");
        }
        const rawTeamSlug = args.teamSlug === null ? null : asRawString(args.teamSlug);
        const teamSlug =
          rawTeamSlug === undefined
            ? undefined
            : rawTeamSlug === null || rawTeamSlug.trim() === ""
              ? null
              : rawTeamSlug.trim();
        const rawTeamId = args.teamId === null ? null : asRawString(args.teamId);
        const teamId =
          rawTeamId === undefined
            ? undefined
            : rawTeamId === null || rawTeamId.trim() === ""
              ? null
              : rawTeamId.trim();
        const projectRepos = asStringArray(args.projectRepos, 12);

        return yield* runDockyard((client) =>
          client.updateWorkstream(workstreamId, {
            ...(title === undefined ? {} : { title: title.slice(0, 200) }),
            ...(goal === undefined ? {} : { goal: goal.slice(0, 2_000) }),
            ...(rawStatus === undefined
              ? {}
              : { status: rawStatus as DockyardTaskClient.WorkstreamStatus }),
            ...(teamSlug === undefined ? {} : { teamSlug }),
            ...(teamId === undefined ? {} : { teamId }),
            ...(projectRepos === undefined ? {} : { projectRepos }),
          }),
        );
      }

      case "d7_add_workstream_item": {
        const workstreamId = asString(args.workstreamId);
        if (!workstreamId) return errorResult("workstreamId is required.");
        const rawKind = asString(args.kind);
        if (
          !rawKind ||
          !VALID_WORKSTREAM_ITEM_KINDS.has(rawKind as DockyardTaskClient.WorkstreamItemKind)
        ) {
          return errorResult("kind must be one of: task, check, note.");
        }
        const kind = rawKind as DockyardTaskClient.WorkstreamItemKind;
        const title = asString(args.title);
        if (!title) return errorResult("title is required.");
        const body = asRawString(args.body);
        const status = asString(args.status);
        const prompt = asString(args.prompt);
        const relevantPaths = asStringArray(args.relevantPaths, 20);
        const parsedSchedule = parseDockyardSchedule(args.schedule);
        if (!parsedSchedule.ok) {
          return errorResult(parsedSchedule.error);
        }

        return yield* runDockyard((client) =>
          Effect.gen(function* () {
            const provenance =
              kind === "task"
                ? yield* client.collectContextProvenance({
                    threadId: input.threadId,
                    projectId: input.projectId,
                    relevantPaths,
                    agentProvider: "orb",
                    agentName: "Orb",
                  })
                : undefined;
            return yield* client.addWorkstreamItem(workstreamId, {
              kind,
              title: title.slice(0, 200),
              ...(body === undefined ? {} : { body: body.slice(0, 4_000) }),
              ...(status === undefined ? {} : { status }),
              ...(prompt === undefined ? {} : { prompt: prompt.slice(0, 50_000) }),
              ...(parsedSchedule.schedule === undefined
                ? {}
                : { schedule: parsedSchedule.schedule }),
              ...(provenance === undefined ? {} : { provenance }),
            });
          }),
        );
      }

      case "d7_link_workstream_thread": {
        const workstreamId = asString(args.workstreamId);
        if (!workstreamId) return errorResult("workstreamId is required.");
        const requestedThreadId = asString(args.threadId);
        const threadId = requestedThreadId ?? input.threadId;
        if (!threadId) {
          return errorResult("threadId is required when no thread is currently active.");
        }
        const title = asString(args.title);
        const branch = asString(args.branch);

        return yield* runDockyard((client) =>
          Effect.gen(function* () {
            const decodedThreadId = Option.getOrUndefined(decodeThreadId(threadId));
            const provenance = yield* client.collectContextProvenance({
              threadId: decodedThreadId,
              projectId: input.projectId,
              agentProvider: "orb",
              agentName: "Orb",
            });
            const resolvedTitle = title ?? provenance.source.threadTitle ?? undefined;
            const resolvedBranch = branch ?? provenance.checkouts[0]?.branch ?? undefined;
            return yield* client.linkWorkstreamThread(workstreamId, {
              threadId,
              ...(provenance.source.environmentId
                ? { environmentId: provenance.source.environmentId }
                : {}),
              ...(resolvedTitle === undefined ? {} : { title: resolvedTitle.slice(0, 200) }),
              ...(resolvedBranch === undefined ? {} : { branch: resolvedBranch }),
            });
          }),
        );
      }

      case "d7_suggest_task": {
        const title = asString(args.title);
        if (!title) return errorResult("title is required.");
        const prompt = asString(args.prompt);
        if (!prompt) return errorResult("prompt is required.");
        const summary = asString(args.summary);
        const workstreamId = asString(args.workstreamId);
        const relevantPaths = asStringArray(args.relevantPaths, 20);
        const rawAutoFileAfterMs = asNumber(args.autoFileAfterMs);
        const autoFileAfterMs =
          rawAutoFileAfterMs === undefined
            ? DEFAULT_AUTO_FILE_AFTER_MS
            : Math.max(0, Math.min(60_000, Math.round(rawAutoFileAfterMs)));
        const parsedSchedule = parseDockyardSchedule(args.schedule);
        if (!parsedSchedule.ok) {
          return errorResult(parsedSchedule.error);
        }

        return yield* runDockyard((client) =>
          Effect.gen(function* () {
            const provenance = yield* client.collectContextProvenance({
              threadId: input.threadId,
              projectId: input.projectId,
              relevantPaths,
              agentProvider: "orb",
              agentName: "Orb",
            });
            return yield* client.suggestTask({
              title: title.slice(0, 200),
              ...(summary ? { summary: summary.slice(0, 2_000) } : {}),
              prompt: prompt.slice(0, 50_000),
              ...(workstreamId === undefined ? {} : { workstreamId }),
              autoFileAfterMs,
              ...(parsedSchedule.schedule === undefined
                ? {}
                : { schedule: parsedSchedule.schedule }),
              provenance,
            });
          }),
        );
      }

      case "d7_schedule_rollout": {
        const workstreamId = asString(args.workstreamId);
        if (!workstreamId) return errorResult("workstreamId is required.");
        if (!Array.isArray(args.stages) || args.stages.length === 0 || args.stages.length > 10) {
          return errorResult("stages must be an array of 1 to 10 rollout stages.");
        }
        const relevantPaths = asStringArray(args.relevantPaths, 20);

        interface ParsedStage {
          readonly title: string;
          readonly prompt: string;
          readonly summary: string | undefined;
          readonly scheduledAt: number | undefined;
          readonly delayHoursAfterPrevious: number | undefined;
          readonly avoidWeekends: boolean | undefined;
          readonly timezone: string | undefined;
          readonly gateMode: DockyardTaskClient.WorkstreamTaskGateMode | undefined;
        }

        const parsedStages: Array<ParsedStage> = [];
        for (let index = 0; index < args.stages.length; index += 1) {
          const stage = asRecord(args.stages[index]);
          if (!stage) {
            return errorResult(`stages[${index}] must be an object.`);
          }
          const stageTitle = asString(stage.title);
          const stagePrompt = asString(stage.prompt);
          if (!stageTitle || !stagePrompt) {
            return errorResult(`stages[${index}] requires both title and prompt.`);
          }
          const delayHoursAfterPrevious = asNumber(stage.delayHoursAfterPrevious);
          if (index === 0 && delayHoursAfterPrevious !== undefined) {
            return errorResult(
              "Stage 1 cannot set delayHoursAfterPrevious because there is no previous stage.",
            );
          }
          if (delayHoursAfterPrevious !== undefined && delayHoursAfterPrevious < 0) {
            return errorResult(`stages[${index}].delayHoursAfterPrevious must be >= 0.`);
          }
          let scheduledAt: number | undefined;
          const scheduledAtIso = asString(stage.scheduledAtIso);
          if (scheduledAtIso !== undefined) {
            const parsed = Date.parse(scheduledAtIso);
            if (Number.isNaN(parsed)) {
              return errorResult(
                `stages[${index}].scheduledAtIso must be a valid ISO-8601 timestamp.`,
              );
            }
            scheduledAt = parsed;
          }
          const rawGateMode = asString(stage.gateMode);
          if (
            rawGateMode !== undefined &&
            !VALID_TASK_GATE_MODES.has(rawGateMode as DockyardTaskClient.WorkstreamTaskGateMode)
          ) {
            return errorResult(`stages[${index}].gateMode must be none or warn_on_failing_checks.`);
          }
          parsedStages.push({
            title: stageTitle.slice(0, 200),
            prompt: stagePrompt.slice(0, 50_000),
            summary: asString(stage.summary)?.slice(0, 2_000),
            scheduledAt,
            delayHoursAfterPrevious,
            avoidWeekends: asBoolean(stage.avoidWeekends),
            timezone: asString(stage.timezone),
            gateMode: rawGateMode as DockyardTaskClient.WorkstreamTaskGateMode | undefined,
          });
        }

        return yield* runDockyard((client) =>
          Effect.gen(function* () {
            const provenance = yield* client.collectContextProvenance({
              threadId: input.threadId,
              projectId: input.projectId,
              relevantPaths,
              agentProvider: "orb",
              agentName: "Orb",
            });
            const createdStages: Array<{
              readonly index: number;
              readonly taskId: string;
              readonly title: string;
              readonly dependsOnTaskId: string | null;
              readonly scheduledAt: number | null;
              readonly delayMs: number | null;
            }> = [];

            for (let index = 0; index < parsedStages.length; index += 1) {
              const stage = parsedStages[index]!;
              const previousTaskId = index > 0 ? (createdStages[index - 1]?.taskId ?? null) : null;
              const delayMs =
                stage.delayHoursAfterPrevious === undefined
                  ? undefined
                  : Math.round(stage.delayHoursAfterPrevious * MS_PER_HOUR);

              let dependsOnTaskId: string | null = null;
              let schedule: DockyardTaskClient.WorkstreamTaskScheduleInput;
              if (delayMs !== undefined && previousTaskId !== null) {
                dependsOnTaskId = previousTaskId;
                schedule = {
                  triggerKind: "after_task",
                  dependsOnTaskId,
                  delayMs,
                  ...(stage.scheduledAt === undefined ? {} : { scheduledAt: stage.scheduledAt }),
                  ...(stage.avoidWeekends === undefined
                    ? {}
                    : { avoidWeekends: stage.avoidWeekends }),
                  ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
                  ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
                };
              } else if (stage.scheduledAt !== undefined) {
                schedule = {
                  triggerKind: "at_time",
                  scheduledAt: stage.scheduledAt,
                  ...(stage.avoidWeekends === undefined
                    ? {}
                    : { avoidWeekends: stage.avoidWeekends }),
                  ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
                  ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
                };
              } else if (previousTaskId !== null) {
                dependsOnTaskId = previousTaskId;
                schedule = {
                  triggerKind: "after_task",
                  dependsOnTaskId,
                  delayMs: 0,
                  ...(stage.avoidWeekends === undefined
                    ? {}
                    : { avoidWeekends: stage.avoidWeekends }),
                  ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
                  ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
                };
              } else {
                schedule = {
                  triggerKind: "immediate",
                  ...(stage.avoidWeekends === undefined
                    ? {}
                    : { avoidWeekends: stage.avoidWeekends }),
                  ...(stage.timezone === undefined ? {} : { timezone: stage.timezone }),
                  ...(stage.gateMode === undefined ? {} : { gateMode: stage.gateMode }),
                };
              }

              const created = yield* client.createWorkstreamTask(workstreamId, {
                kind: "task",
                title: stage.title,
                body: stage.summary || stage.prompt,
                ...(stage.summary ? { summary: stage.summary } : {}),
                prompt: stage.prompt,
                schedule,
                provenance,
              });
              const taskId = extractCreatedTaskId(created);
              if (taskId === null) {
                return yield* Effect.fail({
                  message: `D7 did not return an item id for rollout stage ${index + 1}.`,
                });
              }

              createdStages.push({
                index,
                taskId,
                title: stage.title,
                dependsOnTaskId,
                scheduledAt: stage.scheduledAt ?? null,
                delayMs: schedule.delayMs ?? null,
              });
            }

            return {
              workstreamId,
              stages: createdStages,
            };
          }),
        );
      }

      case "d7_list_tasks": {
        const workstreamId = asString(args.workstreamId);
        const rawStatus = asString(args.status);
        if (
          rawStatus !== undefined &&
          !VALID_TASK_LIST_STATUSES.has(rawStatus as DockyardTaskClient.WorkstreamTaskListStatus)
        ) {
          return errorResult("status must be one of: ready, scheduled, claimed, todo, done, all.");
        }
        return yield* runDockyard((client) =>
          client.listTasks({
            ...(workstreamId === undefined ? {} : { workstreamId }),
            ...(rawStatus === undefined
              ? {}
              : { status: rawStatus as DockyardTaskClient.WorkstreamTaskListStatus }),
          }),
        );
      }

      default:
        return errorResult(`Unknown workspace tool: ${input.name}`);
    }
  });

  return RealtimeVoiceTools.of({ execute });
});

export const layer = Layer.effect(RealtimeVoiceTools, make);
