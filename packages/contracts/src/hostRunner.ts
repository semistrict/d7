/**
 * Wire contract for the Dockyard 7 Host Runner <-> Cloud (`HostDO` / `ThreadDO` / `ShellDO`) seam.
 *
 * The local Host Runner holds zero thread history and offers only narrow, local-machine abilities:
 * supervised harness processes with sequence-numbered output replay, workspace-scoped FS/Git RPCs,
 * and a localhost MCP HTTP bridge forwarding tool calls straight into `ThreadDO`.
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

export const HOST_RUNNER_PROTOCOL_VERSION = 1;
export const HOST_RUNNER_WS_PATH = "/_d7/host";

export const HostId = TrimmedNonEmptyString;
export type HostId = typeof HostId.Type;

export const HarnessId = TrimmedNonEmptyString;
export type HarnessId = typeof HarnessId.Type;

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

export const HostCapabilities = Schema.Struct({
  protocolVersion: Schema.Int,
  hostId: HostId,
  label: TrimmedNonEmptyString,
  os: Schema.Literals(["darwin", "linux", "win32"]),
  arch: TrimmedNonEmptyString,
  workspaces: Schema.Array(HostWorkspaceRoot),
  harnesses: Schema.Array(TrimmedNonEmptyString),
  activeHarnesses: Schema.Array(ActiveHarnessSummary),
});
export type HostCapabilities = typeof HostCapabilities.Type;

export const HostRpcMethod = Schema.Literals([
  "harness.spawn",
  "harness.send",
  "harness.resume",
  "harness.ack",
  "harness.kill",
  "fs.list",
  "fs.read",
  "fs.write",
  "git.status",
  "git.diff",
]);
export type HostRpcMethod = typeof HostRpcMethod.Type;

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
});
export type ShellThreadHeader = typeof ShellThreadHeader.Type;

export const ShellClientEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("shell.snapshot"),
    threads: Schema.Array(ShellThreadHeader),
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
