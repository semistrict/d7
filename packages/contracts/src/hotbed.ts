import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const HotbedCommandState = Schema.Literals(["queued", "running", "parked", "paused"]);
export type HotbedCommandState = typeof HotbedCommandState.Type;

const HotbedCompletedCommandState = Schema.Literals(["succeeded", "failed", "cancelled"]);

export const HotbedAnyCommandState = Schema.Literals([
  "queued",
  "running",
  "parked",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
]);
export type HotbedAnyCommandState = typeof HotbedAnyCommandState.Type;

export const HotbedCommandProgress = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  percent: Schema.optionalKey(Schema.Number),
  done: Schema.optionalKey(Schema.Number),
  total: Schema.optionalKey(Schema.Number),
  etaSeconds: Schema.optionalKey(Schema.Number),
  updatedAt: Schema.optionalKey(Schema.Number),
});
export type HotbedCommandProgress = typeof HotbedCommandProgress.Type;

const HotbedThreadCommandBaseFields = {
  id: TrimmedNonEmptyString,
  workspaceId: Schema.optionalKey(Schema.String),
  node: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  argv: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  progress: Schema.optionalKey(HotbedCommandProgress),
  queuedAt: Schema.optionalKey(Schema.Number),
  startedAt: Schema.optionalKey(Schema.Number),
  cockpitUrl: Schema.optionalKey(Schema.String),
};

export const HotbedThreadCommand = Schema.Struct({
  ...HotbedThreadCommandBaseFields,
  state: HotbedCommandState,
});
export type HotbedThreadCommand = typeof HotbedThreadCommand.Type;

export const HotbedCompletedThreadCommand = Schema.Struct({
  ...HotbedThreadCommandBaseFields,
  state: HotbedCompletedCommandState,
  exitCode: Schema.optionalKey(Schema.Number),
  endedAt: Schema.optionalKey(Schema.Number),
});
export type HotbedCompletedThreadCommand = typeof HotbedCompletedThreadCommand.Type;

export type HotbedAnyThreadCommand = HotbedThreadCommand | HotbedCompletedThreadCommand;

export const HotbedThreadCommandsInput = Schema.Struct({
  threadId: ThreadId,
});
export type HotbedThreadCommandsInput = typeof HotbedThreadCommandsInput.Type;

export const HotbedThreadCommandsResult = Schema.Struct({
  sessionId: Schema.NullOr(TrimmedNonEmptyString),
  cockpitUrl: Schema.NullOr(Schema.String),
  commands: Schema.Array(HotbedThreadCommand),
  completedCommands: Schema.optionalKey(Schema.Array(HotbedCompletedThreadCommand)),
});
export type HotbedThreadCommandsResult = typeof HotbedThreadCommandsResult.Type;

export const HotbedStopCommandInput = Schema.Struct({
  commandId: TrimmedNonEmptyString,
  sessionId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HotbedStopCommandInput = typeof HotbedStopCommandInput.Type;

export const HotbedCommandErrorReason = Schema.Literals([
  "unavailable",
  "not-found",
  "timeout",
  "unauthorized",
  "failed",
]);
export type HotbedCommandErrorReason = typeof HotbedCommandErrorReason.Type;

export class HotbedCommandError extends Schema.TaggedError<HotbedCommandError>()(
  "HotbedCommandError",
  {
    reason: HotbedCommandErrorReason,
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Hotbed is not available on this environment.";
      case "not-found":
        return "That Hotbed command was not found.";
      case "timeout":
        return "Hotbed did not respond in time.";
      case "unauthorized":
        return "Hotbed is not signed in on this environment.";
      case "failed":
        return "Hotbed could not complete the request.";
    }
  }
}
