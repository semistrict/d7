import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SIDE_PANEL_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SIDE_PANEL_MAX_PLUGINS_PER_SCOPE = 50;
export const SIDE_PANEL_MAX_RECENT_LOGS = 80;
const SIDE_PANEL_MAX_WEBMCP_TOOLS = 64;
export const SIDE_PANEL_PROXY_ROUTE_PREFIX = "/api/side-panels/t";

const trimmedNonEmpty = (annotations: { readonly description: string }, maxLength: number) => {
  const annotated = Schema.String.annotate(annotations);
  const encoded = annotated.check(Schema.isNonEmpty(), Schema.isMaxLength(maxLength));
  return encoded.pipe(Schema.decodeTo(encoded, SchemaTransformation.trim()));
};

export const SidePanelPluginId = Schema.String.annotate({
  description: "Stable lowercase identifier for a side panel plugin (letters, digits, _ or -).",
})
  .check(Schema.isPattern(SIDE_PANEL_PLUGIN_ID_PATTERN))
  .pipe(Schema.brand("SidePanelPluginId"));
export type SidePanelPluginId = typeof SidePanelPluginId.Type;

export const SidePanelPluginKey = TrimmedNonEmptyString.check(Schema.isMaxLength(256)).pipe(
  Schema.brand("SidePanelPluginKey"),
);
export type SidePanelPluginKey = typeof SidePanelPluginKey.Type;

export const SidePanelPluginSource = Schema.Literals(["settings", "project-settings", "repo"]);
export type SidePanelPluginSource = typeof SidePanelPluginSource.Type;

export const SidePanelRuntimeStatus = Schema.Literals(["stopped", "starting", "running", "error"]);
export type SidePanelRuntimeStatus = typeof SidePanelRuntimeStatus.Type;

export const SidePanelPluginConfig = Schema.Struct({
  id: SidePanelPluginId,
  name: trimmedNonEmpty(
    { description: "Display name shown in the T3 Code right panel tab and picker." },
    80,
  ),
  description: Schema.optionalKey(
    trimmedNonEmpty(
      { description: "Short summary shown to users and agents when discovering panels." },
      500,
    ),
  ),
  command: trimmedNonEmpty(
    {
      description:
        "Shell command that launches a web server for this side panel. T3 injects PORT and T3_SIDE_PANEL_PORT.",
    },
    4096,
  ),
  cwd: Schema.optionalKey(
    trimmedNonEmpty(
      {
        description:
          "Optional working directory (relative to the project root for repo/project panels, or absolute).",
      },
      512,
    ),
  ),
  env: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
      Schema.String.check(Schema.isMaxLength(4096)),
    ).annotate({
      description: "Optional extra environment variables passed to the panel process.",
    }),
  ),
  port: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 })).annotate({
      description:
        "Optional fixed loopback port if the command ignores PORT. Omit to let T3 assign a free port.",
    }),
  ),
  readyPath: Schema.optionalKey(
    trimmedNonEmpty(
      { description: 'HTTP path probed on loopback until the server responds. Defaults to "/".' },
      256,
    ),
  ),
  addedByAgent: Schema.optionalKey(
    Schema.Struct({
      worktreePath: Schema.optionalKey(TrimmedNonEmptyString),
    }).annotate({
      description:
        "Set by T3 Code when an agent added the panel. It runs from this worktree while the worktree has its folder, and needs the user's approval to start.",
    }),
  ),
}).annotate({
  description:
    "A pluggable side panel backed by a single managed web server process that exposes WebMCP tools.",
});
export type SidePanelPluginConfig = typeof SidePanelPluginConfig.Type;

export const SidePanelWebMcpToolAnnotations = Schema.Struct({
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  readOnlyHint: Schema.optionalKey(Schema.Boolean),
  destructiveHint: Schema.optionalKey(Schema.Boolean),
  idempotentHint: Schema.optionalKey(Schema.Boolean),
  openWorldHint: Schema.optionalKey(Schema.Boolean),
});
export type SidePanelWebMcpToolAnnotations = typeof SidePanelWebMcpToolAnnotations.Type;

export const SidePanelWebMcpTool = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  description: Schema.String.check(Schema.isMaxLength(4000)),
  inputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  annotations: Schema.optionalKey(SidePanelWebMcpToolAnnotations),
});
export type SidePanelWebMcpTool = typeof SidePanelWebMcpTool.Type;

export const SidePanelSnapshot = Schema.Struct({
  pluginKey: SidePanelPluginKey,
  id: SidePanelPluginId,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  command: Schema.String,
  cwd: Schema.optionalKey(Schema.String),
  source: SidePanelPluginSource,
  projectId: Schema.optionalKey(ProjectId),
  status: SidePanelRuntimeStatus,
  requiresApproval: Schema.Boolean,
  addedByAgent: Schema.optionalKey(Schema.Boolean),
  port: Schema.NullOr(Schema.Int),
  pid: Schema.NullOr(Schema.Int),
  startedAt: Schema.NullOr(IsoDateTime),
  error: Schema.NullOr(Schema.String),
  recentLogs: Schema.Array(Schema.String),
});
export type SidePanelSnapshot = typeof SidePanelSnapshot.Type;

export const SidePanelListInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
});
export type SidePanelListInput = typeof SidePanelListInput.Type;

export const SidePanelListResult = Schema.Struct({
  panels: Schema.Array(SidePanelSnapshot),
});
export type SidePanelListResult = typeof SidePanelListResult.Type;

export const SidePanelStartInput = Schema.Struct({
  pluginKey: SidePanelPluginKey,
  projectId: Schema.optionalKey(ProjectId),
  approveRepoPlugin: Schema.optionalKey(Schema.Boolean),
});
export type SidePanelStartInput = typeof SidePanelStartInput.Type;

export const SidePanelStopInput = Schema.Struct({
  pluginKey: SidePanelPluginKey,
});
export type SidePanelStopInput = typeof SidePanelStopInput.Type;

export const SidePanelRestartInput = Schema.Struct({
  pluginKey: SidePanelPluginKey,
  projectId: Schema.optionalKey(ProjectId),
  approveRepoPlugin: Schema.optionalKey(Schema.Boolean),
});
export type SidePanelRestartInput = typeof SidePanelRestartInput.Type;

export const SidePanelCreateProxyUrlInput = Schema.Struct({
  pluginKey: SidePanelPluginKey,
});
export type SidePanelCreateProxyUrlInput = typeof SidePanelCreateProxyUrlInput.Type;

export const SidePanelCreateProxyUrlResult = Schema.Struct({
  url: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type SidePanelCreateProxyUrlResult = typeof SidePanelCreateProxyUrlResult.Type;

export const SidePanelBridgeConnectInput = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type SidePanelBridgeConnectInput = typeof SidePanelBridgeConnectInput.Type;

export const SidePanelBridgeOpenPanelCommand = Schema.TaggedStruct("open-panel", {
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  pluginKey: SidePanelPluginKey,
  title: Schema.String,
});
export type SidePanelBridgeOpenPanelCommand = typeof SidePanelBridgeOpenPanelCommand.Type;

export const SidePanelBridgeCallToolCommand = Schema.TaggedStruct("call-tool", {
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  pluginKey: SidePanelPluginKey,
  tool: TrimmedNonEmptyString,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
});
export type SidePanelBridgeCallToolCommand = typeof SidePanelBridgeCallToolCommand.Type;

export const SidePanelBridgeCommand = Schema.Union([
  SidePanelBridgeOpenPanelCommand,
  SidePanelBridgeCallToolCommand,
]);
export type SidePanelBridgeCommand = typeof SidePanelBridgeCommand.Type;

export const SidePanelBridgeReportToolsInput = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  threadId: ThreadId,
  pluginKey: SidePanelPluginKey,
  open: Schema.Boolean,
  tools: Schema.Array(SidePanelWebMcpTool).check(Schema.isMaxLength(SIDE_PANEL_MAX_WEBMCP_TOOLS)),
});
export type SidePanelBridgeReportToolsInput = typeof SidePanelBridgeReportToolsInput.Type;

export const SidePanelBridgeRespondInput = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.String),
});
export type SidePanelBridgeRespondInput = typeof SidePanelBridgeRespondInput.Type;

export const SidePanelErrorReason = Schema.Literals([
  "not-found",
  "approval-required",
  "not-running",
  "start-failed",
  "tool-not-found",
  "client-unavailable",
  "timeout",
  "execution-failed",
  "invalid-config",
]);
export type SidePanelErrorReason = typeof SidePanelErrorReason.Type;

export class SidePanelError extends Schema.TaggedError<SidePanelError>()("SidePanelError", {
  reason: SidePanelErrorReason,
  message: Schema.String,
  pluginKey: Schema.optionalKey(SidePanelPluginKey),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export function sidePanelPluginKey(
  source: SidePanelPluginSource,
  id: SidePanelPluginId,
  projectId?: ProjectId,
): SidePanelPluginKey {
  if (source === "settings") return SidePanelPluginKey.make(`global:${id}`);
  if (source === "project-settings") {
    return SidePanelPluginKey.make(`project:${projectId ?? "unknown"}:${id}`);
  }
  return SidePanelPluginKey.make(`repo:${projectId ?? "unknown"}:${id}`);
}
