import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A prompt its owner sent from the web, which Dockyard 7 keeps until their machine takes it. */
export const WaitingPrompt = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: Schema.String,
  sentAt: IsoDateTime,
  /** Set once it will not be delivered anymore. It stays until its owner dismisses it. */
  failure: Schema.NullOr(Schema.Literals(["expired", "moved", "refused"])),
});
export type WaitingPrompt = typeof WaitingPrompt.Type;

/** All prompts that wait for a thread, sent to its owner whenever they change. */
export const WaitingPrompts = Schema.Struct({
  type: Schema.Literal("waiting-prompts"),
  prompts: Schema.Array(WaitingPrompt),
});
export type WaitingPrompts = typeof WaitingPrompts.Type;
