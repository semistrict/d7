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
import type {
  RealtimeVoiceToolRequest,
  RealtimeVoiceToolResult,
} from "@t3tools/contracts/realtimeVoice";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import * as DockyardTaskClient from "../cloud/DockyardTaskClient.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as RealtimeVoiceConversationStore from "./RealtimeVoiceConversationStore.ts";
import * as ThreadDesk from "./ThreadDesk.ts";
import * as ThreadStarter from "./ThreadStarter.ts";
import {
  isWorkstreamTool,
  runWorkstreamTool,
  workstreamToolScope,
} from "./voiceWorkstreamTools.ts";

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
};

export function requiredScopeForRealtimeTool(name: string): AuthEnvironmentScope | null {
  if (isWorkstreamTool(name)) return workstreamToolScope(name);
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
  const threadDesk = yield* ThreadDesk.ThreadDesk;
  const threadStarter = yield* ThreadStarter.ThreadStarter;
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

  const execute = Effect.fn("RealtimeVoiceTools.execute")(function* (
    input: RealtimeVoiceToolRequest,
  ): Effect.fn.Return<RealtimeVoiceToolResult> {
    yield* Effect.annotateCurrentSpan({ toolName: input.name });
    const args = parseArgs(input.argumentsJson);
    if (args === null) {
      return errorResult("Invalid JSON arguments.");
    }

    if (isWorkstreamTool(input.name)) {
      if (Option.isNone(dockyardTaskClientOption)) {
        return errorResult("Dockyard 7 client is not available on this server.");
      }
      return yield* runWorkstreamTool(dockyardTaskClientOption.value, input.name, args, input).pipe(
        Effect.match({ onSuccess: okResult, onFailure: (error) => errorResult(error.message) }),
      );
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
        const workspace =
          args.workspace === "project_folder" ? ("project_folder" as const) : ("worktree" as const);
        return yield* threadStarter.start({ project, title, prompt, workspace }).pipe(
          Effect.map((started) =>
            okResult({ ...started, projectId: project.id, title, startedPrompt: Boolean(prompt) }),
          ),
          Effect.catchTags({
            ThreadStarterError: (error) => Effect.succeed(errorResult(error.message)),
          }),
        );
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

      default:
        return errorResult(`Unknown workspace tool: ${input.name}`);
    }
  });

  return RealtimeVoiceTools.of({ execute });
});

export const layer = Layer.effect(RealtimeVoiceTools, make);
