/**
 * Wire contract for the Dockyard 7 Host Runner <-> Cloud (`HostDO` / `ThreadDO` / `ShellDO`) seam
 * and the `statev2.sqlite` -> per-thread `ThreadDO` + `ShellDO` migration protocol.
 */
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const HOST_RUNNER_PROTOCOL_VERSION = 2;
export const HOST_RUNNER_WS_PATH = "/_d7/host";

export const HostId = TrimmedNonEmptyString;
export type HostId = typeof HostId.Type;

export const HarnessId = TrimmedNonEmptyString;
export type HarnessId = typeof HarnessId.Type;

export const PtyId = TrimmedNonEmptyString;
export type PtyId = typeof PtyId.Type;

export const HostWorkspaceRoot = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
});
export type HostWorkspaceRoot = typeof HostWorkspaceRoot.Type;

export const ActiveHarnessSummary = Schema.Struct({
  harnessId: HarnessId,
  threadId: ThreadId,
  runId: RunId,
  lastSeq: NonNegativeInt,
  exited: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String),
});
export type ActiveHarnessSummary = typeof ActiveHarnessSummary.Type;

export const ActivePtySummary = Schema.Struct({
  ptyId: PtyId,
  threadId: Schema.NullOr(ThreadId),
  cwd: TrimmedNonEmptyString,
  cols: Schema.Int,
  rows: Schema.Int,
  lastSeq: NonNegativeInt,
  exited: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
});
export type ActivePtySummary = typeof ActivePtySummary.Type;

export const DiscoveredHostProvider = Schema.Struct({
  id: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  installed: Schema.Boolean,
  resolvedPath: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
});
export type DiscoveredHostProvider = typeof DiscoveredHostProvider.Type;

export const HostMigrationPhase = Schema.Literals(["idle", "shell", "threads", "done", "error"]);
export type HostMigrationPhase = typeof HostMigrationPhase.Type;

export const HostMigrationProgress = Schema.Struct({
  phase: HostMigrationPhase,
  dbPath: Schema.NullOr(Schema.String),
  totalThreads: NonNegativeInt,
  uploadedThreads: NonNegativeInt,
  skippedThreads: NonNegativeInt,
  failedThreads: NonNegativeInt,
  activeThreadId: Schema.NullOr(ThreadId),
  lastError: Schema.NullOr(Schema.String),
});
export type HostMigrationProgress = typeof HostMigrationProgress.Type;

export const HostCapabilities = Schema.Struct({
  protocolVersion: Schema.Int,
  hostId: HostId,
  label: TrimmedNonEmptyString,
  os: Schema.Literals(["darwin", "linux", "win32"]),
  arch: TrimmedNonEmptyString,
  workspaces: Schema.Array(HostWorkspaceRoot),
  harnesses: Schema.Array(TrimmedNonEmptyString),
  activeHarnesses: Schema.Array(ActiveHarnessSummary),
  activePtys: Schema.optional(Schema.Array(ActivePtySummary)),
  loopbackUrl: Schema.optional(Schema.NullOr(Schema.String)),
  migration: Schema.optional(Schema.NullOr(HostMigrationProgress)),
});
export type HostCapabilities = typeof HostCapabilities.Type;

export const HostRpcMethod = Schema.Literals([
  "harness.spawn",
  "harness.send",
  "harness.resume",
  "harness.ack",
  "harness.kill",
  "pty.spawn",
  "pty.write",
  "pty.resize",
  "pty.resume",
  "pty.ack",
  "pty.kill",
  "pty.list",
  "fs.list",
  "fs.read",
  "fs.write",
  "fs.search",
  "git.status",
  "git.diff",
  "git.branches",
  "git.worktreeCreate",
  "git.worktreeRemove",
  "git.checkpointCapture",
  "git.checkpointRestore",
  "host.discoverProviders",
  "migrate.prioritize",
  "migrate.status",
]);
export type HostRpcMethod = typeof HostRpcMethod.Type;

export const MigratePrioritizeParams = Schema.Struct({
  threadId: ThreadId,
});
export type MigratePrioritizeParams = typeof MigratePrioritizeParams.Type;

export const MigratePrioritizeResult = Schema.Struct({
  threadId: ThreadId,
  status: Schema.Literals(["migrated", "already_migrated", "not_found", "failed"]),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MigratePrioritizeResult = typeof MigratePrioritizeResult.Type;

export const HarnessSpawnParams = Schema.Struct({
  harnessId: HarnessId,
  threadId: ThreadId,
  runId: RunId,
  workspacePath: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  initialStdin: Schema.optional(Schema.String),
});
export type HarnessSpawnParams = typeof HarnessSpawnParams.Type;

export const HarnessSpawnResult = Schema.Struct({
  harnessId: HarnessId,
  pid: Schema.Int,
  mcpUrl: TrimmedNonEmptyString,
});
export type HarnessSpawnResult = typeof HarnessSpawnResult.Type;

export const HarnessSendParams = Schema.Struct({
  harnessId: HarnessId,
  data: Schema.String,
});
export type HarnessSendParams = typeof HarnessSendParams.Type;

export const HarnessResumeParams = Schema.Struct({
  harnessId: HarnessId,
  fromSeq: NonNegativeInt,
});
export type HarnessResumeParams = typeof HarnessResumeParams.Type;

export const HarnessResumeResult = Schema.Struct({
  harnessId: HarnessId,
  replayedCount: NonNegativeInt,
  lastSeq: NonNegativeInt,
  exited: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
});
export type HarnessResumeResult = typeof HarnessResumeResult.Type;

export const HarnessAckParams = Schema.Struct({
  harnessId: HarnessId,
  seq: NonNegativeInt,
});
export type HarnessAckParams = typeof HarnessAckParams.Type;

export const HarnessKillParams = Schema.Struct({
  harnessId: HarnessId,
  signal: Schema.optional(Schema.Literals(["SIGTERM", "SIGKILL", "SIGINT"])),
});
export type HarnessKillParams = typeof HarnessKillParams.Type;

export const PtySpawnParams = Schema.Struct({
  ptyId: PtyId,
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  workspacePath: TrimmedNonEmptyString,
  shell: Schema.optional(TrimmedNonEmptyString),
  args: Schema.optional(Schema.Array(Schema.String)),
  cols: Schema.optional(Schema.Int),
  rows: Schema.optional(Schema.Int),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type PtySpawnParams = typeof PtySpawnParams.Type;

export const PtySpawnResult = Schema.Struct({
  ptyId: PtyId,
  pid: Schema.Int,
  cols: Schema.Int,
  rows: Schema.Int,
});
export type PtySpawnResult = typeof PtySpawnResult.Type;

export const PtyWriteParams = Schema.Struct({
  ptyId: PtyId,
  data: Schema.String,
});
export type PtyWriteParams = typeof PtyWriteParams.Type;

export const PtyResizeParams = Schema.Struct({
  ptyId: PtyId,
  cols: Schema.Int,
  rows: Schema.Int,
});
export type PtyResizeParams = typeof PtyResizeParams.Type;

export const PtyResumeParams = Schema.Struct({
  ptyId: PtyId,
  fromSeq: NonNegativeInt,
});
export type PtyResumeParams = typeof PtyResumeParams.Type;

export const PtyResumeResult = Schema.Struct({
  ptyId: PtyId,
  replayedCount: NonNegativeInt,
  lastSeq: NonNegativeInt,
  exited: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  truncated: Schema.Boolean,
});
export type PtyResumeResult = typeof PtyResumeResult.Type;

export const PtyAckParams = Schema.Struct({
  ptyId: PtyId,
  seq: NonNegativeInt,
});
export type PtyAckParams = typeof PtyAckParams.Type;

export const PtyKillParams = Schema.Struct({
  ptyId: PtyId,
  signal: Schema.optional(Schema.Literals(["SIGTERM", "SIGKILL", "SIGINT"])),
});
export type PtyKillParams = typeof PtyKillParams.Type;

export const FsListParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  relativePath: Schema.optional(Schema.String),
});
export type FsListParams = typeof FsListParams.Type;

export const FsListEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  path: Schema.String,
  kind: Schema.Literals(["file", "directory", "symlink", "other"]),
  size: Schema.optional(NonNegativeInt),
});
export type FsListEntry = typeof FsListEntry.Type;

export const FsReadParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  maxBytes: Schema.optional(NonNegativeInt),
});
export type FsReadParams = typeof FsReadParams.Type;

export const FsWriteParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  content: Schema.String,
});
export type FsWriteParams = typeof FsWriteParams.Type;

export const FsSearchParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  query: TrimmedNonEmptyString,
  maxResults: Schema.optional(NonNegativeInt),
});
export type FsSearchParams = typeof FsSearchParams.Type;

export const FsSearchMatch = Schema.Struct({
  path: Schema.String,
  line: Schema.Int,
  text: Schema.String,
});
export type FsSearchMatch = typeof FsSearchMatch.Type;

export const GitStatusParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
});
export type GitStatusParams = typeof GitStatusParams.Type;

export const GitDiffParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  staged: Schema.optional(Schema.Boolean),
  path: Schema.optional(Schema.String),
  maxBytes: Schema.optional(NonNegativeInt),
});
export type GitDiffParams = typeof GitDiffParams.Type;

export const GitBranchesParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
});
export type GitBranchesParams = typeof GitBranchesParams.Type;

export const GitWorktreeCreateParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  baseRef: Schema.optional(TrimmedNonEmptyString),
  worktreePath: TrimmedNonEmptyString,
});
export type GitWorktreeCreateParams = typeof GitWorktreeCreateParams.Type;

export const GitWorktreeRemoveParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  worktreePath: TrimmedNonEmptyString,
  force: Schema.optional(Schema.Boolean),
});
export type GitWorktreeRemoveParams = typeof GitWorktreeRemoveParams.Type;

export const GitCheckpointCaptureParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  refName: TrimmedNonEmptyString,
  message: Schema.optional(Schema.String),
});
export type GitCheckpointCaptureParams = typeof GitCheckpointCaptureParams.Type;

export const GitCheckpointRestoreParams = Schema.Struct({
  workspacePath: TrimmedNonEmptyString,
  commitSha: TrimmedNonEmptyString,
});
export type GitCheckpointRestoreParams = typeof GitCheckpointRestoreParams.Type;

export const CloudToHostFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("host.rpc.request"),
    requestId: TrimmedNonEmptyString,
    method: HostRpcMethod,
    params: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("host.mcp.response"),
    callId: TrimmedNonEmptyString,
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("host.mcp.response"),
    callId: TrimmedNonEmptyString,
    ok: Schema.Literal(false),
    error: Schema.String,
  }),
]);
export type CloudToHostFrame = typeof CloudToHostFrame.Type;
export const CloudToHostFrameJson = Schema.fromJsonString(CloudToHostFrame);

export const HostToCloudFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("host.hello"),
    capabilities: HostCapabilities,
  }),
  Schema.Struct({
    type: Schema.Literal("host.rpc.response"),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("host.rpc.response"),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(false),
    error: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("harness.output"),
    harnessId: HarnessId,
    threadId: ThreadId,
    runId: RunId,
    seq: NonNegativeInt,
    stream: Schema.Literals(["stdout", "stderr"]),
    data: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("harness.exit"),
    harnessId: HarnessId,
    threadId: ThreadId,
    runId: RunId,
    seq: NonNegativeInt,
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("pty.output"),
    ptyId: PtyId,
    threadId: Schema.NullOr(ThreadId),
    seq: NonNegativeInt,
    data: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("pty.exit"),
    ptyId: PtyId,
    threadId: Schema.NullOr(ThreadId),
    seq: NonNegativeInt,
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("host.mcp.request"),
    callId: TrimmedNonEmptyString,
    harnessId: HarnessId,
    threadId: ThreadId,
    runId: RunId,
    method: TrimmedNonEmptyString,
    params: Schema.Unknown,
  }),
]);
export type HostToCloudFrame = typeof HostToCloudFrame.Type;
export const HostToCloudFrameJson = Schema.fromJsonString(HostToCloudFrame);

export const ShellThreadStatus = Schema.Literals(["idle", "working", "waiting", "failed"]);
export type ShellThreadStatus = typeof ShellThreadStatus.Type;

export const ShellProjectRecord = Schema.Struct({
  projectId: ProjectId,
  hostId: HostId,
  title: Schema.String,
  workspaceRoot: TrimmedNonEmptyString,
  scriptsJson: Schema.String,
  defaultModelSelectionJson: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type ShellProjectRecord = typeof ShellProjectRecord.Type;

export const ShellThreadHeader = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  hostId: HostId,
  workspacePath: TrimmedNonEmptyString,
  title: Schema.String,
  status: ShellThreadStatus,
  unreadCount: NonNegativeInt,
  lastMessagePreview: Schema.String,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
  deletedAt: Schema.NullOr(IsoDateTime),
  migrationState: Schema.optional(Schema.Literals(["native", "pending", "migrated"])),
});
export type ShellThreadHeader = typeof ShellThreadHeader.Type;

export const ShellClientEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("shell.snapshot"),
    projects: Schema.optional(Schema.Array(ShellProjectRecord)),
    threads: Schema.Array(ShellThreadHeader),
  }),
  Schema.Struct({
    type: Schema.Literal("shell.project.upserted"),
    project: ShellProjectRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("shell.thread.upserted"),
    thread: ShellThreadHeader,
  }),
  Schema.Struct({
    type: Schema.Literal("shell.thread.deleted"),
    threadId: ThreadId,
  }),
]);
export type ShellClientEvent = typeof ShellClientEvent.Type;

export const ThreadClientEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.output"),
    threadId: ThreadId,
    runId: RunId,
    harnessId: HarnessId,
    seq: NonNegativeInt,
    stream: Schema.Literals(["stdout", "stderr"]),
    data: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pty.output"),
    threadId: ThreadId,
    ptyId: PtyId,
    seq: NonNegativeInt,
    data: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pty.exit"),
    threadId: ThreadId,
    ptyId: PtyId,
    seq: NonNegativeInt,
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.mcp.call"),
    threadId: ThreadId,
    runId: RunId,
    method: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.run.completed"),
    threadId: ThreadId,
    runId: RunId,
    harnessId: HarnessId,
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.String),
  }),
]);
export type ThreadClientEvent = typeof ThreadClientEvent.Type;

export const MigrationSqlRow = Schema.Record(Schema.String, Schema.Unknown);
export type MigrationSqlRow = typeof MigrationSqlRow.Type;

export const MigrationShellBatchRequest = Schema.Struct({
  hostId: HostId,
  projects: Schema.Array(ShellProjectRecord),
  threads: Schema.Array(ShellThreadHeader),
});
export type MigrationShellBatchRequest = typeof MigrationShellBatchRequest.Type;

export const MigrationShellBatchResponse = Schema.Struct({
  importedProjects: NonNegativeInt,
  importedThreads: NonNegativeInt,
});
export type MigrationShellBatchResponse = typeof MigrationShellBatchResponse.Type;

export const MigrationThreadBundle = Schema.Struct({
  version: Schema.Literal(1),
  hostId: HostId,
  threadId: ThreadId,
  projectId: ProjectId,
  workspacePath: TrimmedNonEmptyString,
  title: Schema.String,
  status: ShellThreadStatus,
  lastMessagePreview: Schema.String,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
  deletedAt: Schema.NullOr(IsoDateTime),
  digest: TrimmedNonEmptyString,
  compactedOldSteps: Schema.Boolean,
  threadRow: MigrationSqlRow,
  runs: Schema.Array(MigrationSqlRow),
  nodes: Schema.Array(MigrationSqlRow),
  messages: Schema.Array(MigrationSqlRow),
  turnItems: Schema.Array(MigrationSqlRow),
  checkpoints: Schema.Array(MigrationSqlRow),
  plans: Schema.Array(MigrationSqlRow),
  providerSessions: Schema.Array(MigrationSqlRow),
});
export type MigrationThreadBundle = typeof MigrationThreadBundle.Type;

export const MigrationThreadImportResult = Schema.Struct({
  threadId: ThreadId,
  status: Schema.Literals(["imported", "already_current"]),
  digest: TrimmedNonEmptyString,
  counts: Schema.Struct({
    runs: NonNegativeInt,
    nodes: NonNegativeInt,
    messages: NonNegativeInt,
    turnItems: NonNegativeInt,
    checkpoints: NonNegativeInt,
    plans: NonNegativeInt,
  }),
});
export type MigrationThreadImportResult = typeof MigrationThreadImportResult.Type;

export const MigrationThreadVerifySummary = Schema.Struct({
  threadId: ThreadId,
  present: Schema.Boolean,
  digest: Schema.NullOr(Schema.String),
  messageCount: NonNegativeInt,
  turnItemCount: NonNegativeInt,
  runCount: NonNegativeInt,
});
export type MigrationThreadVerifySummary = typeof MigrationThreadVerifySummary.Type;
