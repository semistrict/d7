import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Terminals side by side ("right") or stacked ("down") in one tab. */
export const TerminalSplitDirection = Schema.Literals(["right", "down"]);
export type TerminalSplitDirection = typeof TerminalSplitDirection.Type;

export const TerminalPlacement = Schema.Literals(["tab", "split-right", "split-down", "panel"]);
export type TerminalPlacement = typeof TerminalPlacement.Type;

export const TerminalLayoutGroup = Schema.Struct({
  terminalIds: Schema.Array(TrimmedNonEmptyString),
  activeTerminalId: Schema.NullOr(TrimmedNonEmptyString),
  split: Schema.optionalKey(TerminalSplitDirection),
});
export type TerminalLayoutGroup = typeof TerminalLayoutGroup.Type;

/** How one client shows a thread's terminals. Every client keeps its own. */
export const TerminalLayout = Schema.Struct({
  /** Whether that client has the thread on screen now. */
  viewing: Schema.Boolean,
  drawerOpen: Schema.Boolean,
  activeTerminalId: Schema.NullOr(TrimmedNonEmptyString),
  drawer: Schema.Array(TerminalLayoutGroup),
  panel: Schema.Array(TerminalLayoutGroup),
});
export type TerminalLayout = typeof TerminalLayout.Type;

export const TerminalLayoutAction = Schema.Union([
  Schema.TaggedStruct("inspect", {}),
  Schema.TaggedStruct("place", {
    terminalId: TrimmedNonEmptyString,
    placement: TerminalPlacement,
    besideTerminalId: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("show", { terminalId: Schema.optionalKey(TrimmedNonEmptyString) }),
  Schema.TaggedStruct("hide", {}),
]);
export type TerminalLayoutAction = typeof TerminalLayoutAction.Type;

const TerminalLayoutClientId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const TerminalLayoutConnectInput = Schema.Struct({ clientId: TerminalLayoutClientId });
export type TerminalLayoutConnectInput = typeof TerminalLayoutConnectInput.Type;

export const TerminalLayoutRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  action: TerminalLayoutAction,
});
export type TerminalLayoutRequest = typeof TerminalLayoutRequest.Type;

export const TerminalLayoutRespondInput = Schema.Struct({
  clientId: TerminalLayoutClientId,
  requestId: TrimmedNonEmptyString,
  layout: TerminalLayout,
});
export type TerminalLayoutRespondInput = typeof TerminalLayoutRespondInput.Type;
