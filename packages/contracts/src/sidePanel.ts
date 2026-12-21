import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SidePanelId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("SidePanelId"),
);
export type SidePanelId = typeof SidePanelId.Type;

export const SidePanelName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
export const SidePanelUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));

export const MAX_THREAD_SIDE_PANELS = 20;

/** A Flamingo page shown beside a thread. Its state lives in the page's own database. */
export const ThreadSidePanel = Schema.Struct({
  id: SidePanelId,
  name: SidePanelName,
  url: SidePanelUrl,
  /** `url` is still the page of the thread this one was forked from, waiting to be copied. */
  copyPending: Schema.optionalKey(Schema.Literal(true)),
});
export type ThreadSidePanel = typeof ThreadSidePanel.Type;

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
  "copying",
  "copy-failed",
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
