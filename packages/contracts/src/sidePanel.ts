import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SidePanelId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("SidePanelId"),
);
export type SidePanelId = typeof SidePanelId.Type;

export const SidePanelName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const SidePanelUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));

export const MAX_THREAD_SIDE_PANELS = 20;

export const SidePanelPluginId = Schema.String.annotate({
  description: "Stable lowercase identifier for a side panel (letters, digits, _ or -).",
})
  .check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/))
  .pipe(Schema.brand("SidePanelPluginId"));
export type SidePanelPluginId = typeof SidePanelPluginId.Type;

const flamingoPanelContent = {
  name: SidePanelName,
  url: SidePanelUrl,
  /**
   * Makes the panel invalid. Forks were once saved with their source's panels and this set, `url`
   * still being the source's page, so reading one without it would share that page's data.
   */
  copyPending: Schema.optionalKey(Schema.Never),
};
const pluginPanelContent = {
  name: SidePanelName,
  /** Looked up in the thread's project each time, so the thread follows changes to the plugin. */
  plugin: SidePanelPluginId,
};

/** What a side panel shows: a Flamingo page, or the page of a process on this machine. */
export const SidePanelContent = Schema.Union([
  Schema.Struct(flamingoPanelContent),
  Schema.Struct(pluginPanelContent),
]);
export type SidePanelContent = typeof SidePanelContent.Type;

/** A Flamingo page shown beside a thread. Its state lives in the page's own database. */
export const FlamingoSidePanel = Schema.Struct({ id: SidePanelId, ...flamingoPanelContent });
export type FlamingoSidePanel = typeof FlamingoSidePanel.Type;
/** A thread's Flamingo panels as another machine hands them over. */
export const MovedSidePanels = Schema.Array(
  Schema.Struct({
    ...FlamingoSidePanel.fields,
    copyPending: Schema.optionalKey(Schema.Literal(true)),
  }),
)
  .check(Schema.isMaxLength(MAX_THREAD_SIDE_PANELS))
  .pipe(
    Schema.decodeTo(
      Schema.Array(Schema.toType(FlamingoSidePanel)),
      SchemaTransformation.transform({
        // An older machine still sends a fork's panels that were never copied.
        decode: (panels): ReadonlyArray<FlamingoSidePanel> =>
          panels.flatMap(({ copyPending, ...panel }) => (copyPending ? [] : [panel])),
        encode: (panels) => panels.map(({ id, name, url }) => ({ id, name, url })),
      }),
    ),
  );

/** A page served by one of the project's side panel plugins. */
const PluginSidePanel = Schema.Struct({ id: SidePanelId, ...pluginPanelContent });
export type PluginSidePanel = typeof PluginSidePanel.Type;

export const ThreadSidePanel = Schema.Union([FlamingoSidePanel, PluginSidePanel]);
export type ThreadSidePanel = typeof ThreadSidePanel.Type;

export const isPluginSidePanel = (panel: ThreadSidePanel): panel is PluginSidePanel =>
  "plugin" in panel;

export const MAX_SIDE_PANEL_PLUGINS_PER_SCOPE = 50;
export const SIDE_PANEL_PAGE_ROUTE_PREFIX = "/api/side-panels/t";

const describedText = (description: string, maxLength: number) => {
  const encoded = Schema.String.annotate({ description }).check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(maxLength),
  );
  return encoded.pipe(Schema.decodeTo(encoded, SchemaTransformation.trim()));
};

export const SidePanelPluginConfig = Schema.Struct({
  id: SidePanelPluginId,
  name: describedText("Name shown on the panel's tab.", 80),
  description: Schema.optionalKey(
    describedText("What the panel shows, for people and agents choosing one.", 500),
  ),
  command: describedText(
    "Shell command that serves the panel's web page on 127.0.0.1 at the port in PORT. T3_SIDE_PANEL_STORAGE_DIR names a folder that keeps the panel's data between runs.",
    4096,
  ),
  cwd: Schema.optionalKey(
    describedText(
      "Folder the command runs in: absolute, or relative to the project's folder. A panel in the global settings is relative to the home folder.",
      512,
    ),
  ),
  env: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
      Schema.String.check(Schema.isMaxLength(4096)),
    ).annotate({ description: "Extra environment variables for the command." }),
  ),
  port: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 })).annotate({
      description: "Fixed port, for a command that ignores PORT. Omit to get a free one.",
    }),
  ),
  addedByAgent: Schema.optionalKey(
    Schema.Struct({ worktreePath: Schema.optionalKey(TrimmedNonEmptyString) }).annotate({
      description:
        "Set by T3 Code when an agent added the panel. It runs from this worktree while the worktree has its folder, and needs the user's approval to start.",
    }),
  ),
}).annotate({
  description: "A side panel: a web page served by one process, shown beside the chat.",
});
export type SidePanelPluginConfig = typeof SidePanelPluginConfig.Type;

export const SidePanelPluginSource = Schema.Literals(["settings", "project-settings", "repo"]);
export type SidePanelPluginSource = typeof SidePanelPluginSource.Type;

/** One of a project's side panel plugins and its process, which all of its threads share. */
export const SidePanelPlugin = Schema.Struct({
  id: SidePanelPluginId,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  source: SidePanelPluginSource,
  addedByAgent: Schema.Boolean,
  command: Schema.String,
  /** The absolute folder it runs in. */
  directory: Schema.String,
  /**
   * Set while the user has yet to trust a command someone else wrote. Starting it takes the digest
   * of what they were shown: this command, folder and environment.
   */
  approval: Schema.NullOr(
    Schema.Struct({
      digest: Schema.String,
      env: Schema.Record(Schema.String, Schema.String),
    }),
  ),
  process: Schema.Union([
    Schema.TaggedStruct("stopped", {
      /** The user stopped it, so showing the panel does not start it again. */
      byUser: Schema.Boolean,
    }),
    Schema.TaggedStruct("starting", {}),
    Schema.TaggedStruct("running", { runId: TrimmedNonEmptyString }),
    Schema.TaggedStruct("failed", { error: Schema.String }),
  ]),
  recentLogs: Schema.Array(Schema.String),
});
export type SidePanelPlugin = typeof SidePanelPlugin.Type;

export const SidePanelPluginsInput = Schema.Struct({ projectId: ProjectId });
export type SidePanelPluginsInput = typeof SidePanelPluginsInput.Type;
export const SidePanelPlugins = Schema.Struct({ plugins: Schema.Array(SidePanelPlugin) });
export type SidePanelPlugins = typeof SidePanelPlugins.Type;

export const SidePanelPluginInput = Schema.Struct({
  projectId: ProjectId,
  plugin: SidePanelPluginId,
});
export type SidePanelPluginInput = typeof SidePanelPluginInput.Type;

export const SidePanelStartPluginInput = Schema.Struct({
  ...SidePanelPluginInput.fields,
  /** The digest from `SidePanelPlugin.approval`, once the user trusts what it stands for. */
  approve: Schema.optionalKey(Schema.String),
  /** Ends a run that is starting or running first. */
  restart: Schema.optionalKey(Schema.Boolean),
});
export type SidePanelStartPluginInput = typeof SidePanelStartPluginInput.Type;

/** The page's path on this environment. It holds the credential, and works while the run lasts. */
export const SidePanelPage = Schema.Struct({
  runId: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
});
export type SidePanelPage = typeof SidePanelPage.Type;

/**
 * For a teammate's live view of a thread: where they can look at its local pages. A page of the
 * thread that is not listed is not running.
 */
export const SharedSidePanelPages = Schema.Struct({
  type: Schema.Literal("side-panels"),
  pages: Schema.Array(Schema.Struct({ panelId: SidePanelId, url: Schema.String })),
});
export type SharedSidePanelPages = typeof SharedSidePanelPages.Type;

export class SidePanelError extends Schema.TaggedError<SidePanelError>()("SidePanelError", {
  reason: Schema.Literals([
    "not-found",
    "approval-required",
    "not-running",
    "start-failed",
    "invalid-config",
    "save-failed",
  ]),
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export const SidePanelTool = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  description: Schema.String.check(Schema.isMaxLength(4096)),
  inputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  annotations: Schema.optionalKey(
    Schema.Struct({
      title: Schema.optionalKey(Schema.String),
      readOnlyHint: Schema.optionalKey(Schema.Boolean),
      destructiveHint: Schema.optionalKey(Schema.Boolean),
      idempotentHint: Schema.optionalKey(Schema.Boolean),
      openWorldHint: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type SidePanelTool = typeof SidePanelTool.Type;

/** What an open panel shows. Only a `ready` one answers tool calls. */
export const SidePanelStatus = Schema.Literals([
  "loading",
  "sign-in",
  "no-access",
  "not-found",
  "needs-approval",
  "starting",
  "stopped",
  "failed",
  "unreachable",
  "ready",
]);
export type SidePanelStatus = typeof SidePanelStatus.Type;

const SidePanelClientId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const SidePanelRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const SidePanelRequest = Schema.Struct({
  requestId: SidePanelRequestId,
  threadId: ThreadId,
  panelId: SidePanelId,
  action: Schema.Union([
    Schema.TaggedStruct("open", {}),
    Schema.TaggedStruct("call", {
      tool: Schema.String,
      arguments: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ]),
});
export type SidePanelRequest = typeof SidePanelRequest.Type;

export const SidePanelConnectInput = Schema.Struct({ clientId: SidePanelClientId });
export type SidePanelConnectInput = typeof SidePanelConnectInput.Type;

/** Everything this client has not answered yet: a client may see only the latest message. */
export const SidePanelRequests = Schema.Struct({
  /** New each time the client connects, when the server knows none of its open panels. */
  connectionId: TrimmedNonEmptyString,
  requests: Schema.Array(SidePanelRequest),
});
export type SidePanelRequests = typeof SidePanelRequests.Type;

export const SidePanelReportInput = Schema.Struct({
  clientId: SidePanelClientId,
  threadId: ThreadId,
  panelId: SidePanelId,
  /** Null once the client has closed the panel. */
  panel: Schema.NullOr(
    Schema.Struct({
      status: SidePanelStatus,
      tools: Schema.Array(SidePanelTool).check(Schema.isMaxLength(64)),
    }),
  ),
});
export type SidePanelReportInput = typeof SidePanelReportInput.Type;

export const SidePanelOutcome = Schema.Union([
  Schema.TaggedStruct("done", { result: Schema.optionalKey(Schema.Unknown) }),
  Schema.TaggedStruct("failed", { error: Schema.String }),
]);
export type SidePanelOutcome = typeof SidePanelOutcome.Type;

export const SidePanelRespondInput = Schema.Struct({
  clientId: SidePanelClientId,
  requestId: SidePanelRequestId,
  outcome: SidePanelOutcome,
});
export type SidePanelRespondInput = typeof SidePanelRespondInput.Type;
