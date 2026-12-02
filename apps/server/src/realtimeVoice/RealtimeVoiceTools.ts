import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  CommandId,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ProjectId,
  ThreadId,
  type AuthEnvironmentScope,
  type RealtimeVoiceToolRequest,
  type RealtimeVoiceToolResult,
} from "@t3tools/contracts";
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
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as RealtimeVoiceConversationStore from "./RealtimeVoiceConversationStore.ts";

const MAX_TOOL_OUTPUT_CHARS = 14_000;
const COMMAND_TIMEOUT_DURATION = "25 seconds";

const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeCommandId = Schema.decodeUnknownSync(CommandId);
const decodeMessageId = Schema.decodeUnknownSync(MessageId);
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const TOOL_REQUIRED_SCOPES: Readonly<Record<string, AuthEnvironmentScope>> = {
  list_projects: AuthOrchestrationReadScope,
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
  return TOOL_REQUIRED_SCOPES[name] ?? null;
}

function truncateText(value: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n…[truncated ${value.length - maxChars} chars]`;
}

function stringifyOutput(value: unknown): string {
  try {
    return truncateText(JSON.stringify(value));
  } catch {
    return JSON.stringify({ error: "Could not serialize tool output." });
  }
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

  const systemIssuesJsonlPath = path.join(serverConfig.stateDir, "system-issues.jsonl");
  const systemIssuesMarkdownPath = path.join(serverConfig.stateDir, "system-issues.md");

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
      if (byName) return byName;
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
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return {
          exitCode: Number(exitCode),
          stdout: truncateText(stdout, 8_000),
          stderr: truncateText(stderr, 4_000),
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
        const latest = ThreadManagement.latestRun(projection);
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
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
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
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        if (!project) return errorResult("No project found.");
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
                handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
                handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
                handle.exitCode,
              ],
              { concurrency: "unbounded" },
            );
            return { exitCode: Number(exitCode), stdout, stderr };
          }),
        ).pipe(Effect.result);
        if (Result.isFailure(output)) {
          return errorResult("Failed to run git diff.");
        }
        return okResult({
          project: project.title,
          staged,
          diff: truncateText(output.success.stdout || output.success.stderr || "(no diff)", 10_000),
        });
      }

      case "run_command": {
        const command = asString(args.command);
        if (!command) return errorResult("Command is required.");
        const project = yield* resolveProject(asString(args.projectId), input.projectId);
        const projectExists = project ? yield* isExistingDir(project.workspaceRoot) : false;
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

        yield* fileSystem
          .makeDirectory(serverConfig.stateDir, { recursive: true })
          .pipe(Effect.ignore);
        const existingJsonl = yield* fileSystem
          .readFileString(systemIssuesJsonlPath)
          .pipe(Effect.orElseSucceed(() => ""));
        const nextJsonl = `${existingJsonl}${encodeJsonLine(record)}\n`;
        yield* fileSystem.writeFileString(systemIssuesJsonlPath, nextJsonl).pipe(Effect.ignore);

        const existingMd = yield* fileSystem
          .readFileString(systemIssuesMarkdownPath)
          .pipe(Effect.orElseSucceed(() => "# System Issues\n\n"));
        const mdEntry = [
          `## [${id}] ${record.title}`,
          `- **Filed:** ${createdAt} | **Source:** ${source} | **Category:** ${category} | **Severity:** ${severity} | **Status:** open`,
          "",
          record.description,
          "",
        ].join("\n");
        yield* fileSystem
          .writeFileString(systemIssuesMarkdownPath, `${existingMd}${mdEntry}\n`)
          .pipe(Effect.ignore);

        yield* Effect.logInfo("liveVoice.systemIssue.filed", {
          id,
          title: record.title,
          category,
          severity,
          source,
          path: systemIssuesJsonlPath,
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
        });
      }

      case "list_system_issues": {
        const limit = Math.max(1, Math.min(50, Math.round(asNumber(args.limit) ?? 20)));
        const categoryFilter = asString(args.category)?.trim().toLowerCase();
        const raw = yield* fileSystem
          .readFileString(systemIssuesJsonlPath)
          .pipe(Effect.orElseSucceed(() => ""));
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
        const recent = parsed.slice(-limit).reverse();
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
