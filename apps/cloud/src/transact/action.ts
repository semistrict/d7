import type {
  ThreadToolContext,
  ThreadToolMachineReply,
} from "@t3tools/contracts/dockyardProtocol";
import type { WorkstreamCloseSuggestion } from "@t3tools/contracts/workstreams";
import * as Schema from "effect/Schema";

import type { OrgDO } from "../durable-objects/org-do.ts";
import type { Watcher } from "../workstreams/workstreamWatches.ts";

/** Who a call is made for. */
export interface ActionCaller {
  readonly userId: string;
  readonly login: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly isAdmin: boolean;
  readonly canWrite: boolean;
  readonly machineId: string | null;
  readonly environmentId: string | null;
  /** Null for a caller outside any thread, such as an MCP client of the machine. */
  readonly threadId: string | null;
}

/** What a call leaves beside its result. */
export interface ActionExtras {
  workstreamCloseSuggestion?: WorkstreamCloseSuggestion;
  previousCoordinatorMessages?: ReadonlyArray<unknown>;
  /** People who were mentioned but cannot open the workstream. */
  uninvitedMentions?: ReadonlyArray<unknown>;
  machine?: ThreadToolMachineReply;
}

export interface ActionContext {
  readonly org: OrgDO;
  readonly caller: ActionCaller;
  readonly local: ThreadToolContext;
  /** The calling thread, for what acts as it. Throws when the call comes from outside one. */
  readonly thread: () => Watcher;
  readonly source: Watcher | undefined;
  readonly extras: ActionExtras;
  /** Runs once the transaction has committed. */
  readonly afterCommit: (effect: () => Promise<void> | void) => void;
  /** The machine then hears which threads have a watch that holds them. */
  readonly watchesChanged: () => void;
  /** How the calling agent writes a call to an action. */
  readonly nameOf: (path: string) => string;
}

/** A refusal the agent can act on. */
export class ActionError extends Schema.TaggedError<ActionError>()("ActionError", {
  status: Schema.Number,
  message: Schema.String,
}) {}
export const isRefusal = Schema.is(ActionError);
export const refusal = (status: number, message: string) => new ActionError({ status, message });

/** The tool an action was before there was only one, still called by machines that know no other. */
export interface LegacyTool {
  readonly name: string;
  readonly idempotent?: false;
  /** Whether it also works outside a thread. */
  readonly withoutThread?: true;
  /** The property its reply carried the result in. */
  readonly key?: string;
}

export interface Action {
  readonly doc: string;
  readonly input: Schema.Codec<unknown>;
  /** TypeScript for what it resolves to. */
  readonly returns: string;
  readonly writes: boolean;
  /** Changes what runs a top-level thread or is kept for everyone, so delegates may not. */
  readonly topLevel: boolean;
  readonly legacy: LegacyTool | undefined;
  /** Left out of the declaration agents read. */
  readonly hidden: boolean;
  readonly run: (input: unknown, context: ActionContext) => Promise<unknown>;
}

interface ActionSpec<Fields extends Schema.Struct.Fields> {
  readonly doc: string;
  readonly input?: Fields;
  readonly returns: string;
  readonly writes?: true;
  readonly topLevel?: true;
  readonly legacy?: LegacyTool;
  readonly hidden?: true;
  /** Maps other spellings to the fields above before they are checked. */
  readonly normalize?: (raw: unknown) => unknown;
  readonly run: (
    input: Schema.Struct<Fields>["Type"],
    context: ActionContext,
  ) => Promise<unknown> | unknown;
}

export function action<const Fields extends Schema.Struct.Fields = Record<never, never>>(
  spec: ActionSpec<Fields>,
): Action {
  const input = Schema.Struct(spec.input ?? ({} as Fields)) as unknown as Schema.Codec<
    Schema.Struct<Fields>["Type"]
  >;
  const decode = Schema.decodeUnknownSync(input, { onExcessProperty: "error" });
  return {
    doc: spec.doc,
    input: input as unknown as Schema.Codec<unknown>,
    returns: spec.returns,
    writes: spec.writes === true,
    topLevel: spec.topLevel === true,
    legacy: spec.legacy,
    hidden: spec.hidden === true,
    run: async (raw, context) => {
      const given = raw ?? {};
      let decoded: Schema.Struct<Fields>["Type"];
      try {
        decoded = decode(spec.normalize ? spec.normalize(given) : given);
      } catch (error) {
        throw refusal(400, error instanceof Error ? error.message : "Invalid input.");
      }
      return spec.run(decoded, context);
    },
  };
}

export const found = <A>(value: A | null | undefined, what: string): A => {
  if (value === null || value === undefined) throw refusal(404, `${what} not found.`);
  return value;
};

type Refusal = { readonly ok: false; readonly status?: number; readonly error: string };

/** The success of an org reply, or its refusal as an error. */
export const granted = <A extends { readonly ok: boolean }>(
  reply: A,
): Exclude<A, { readonly ok: false }> => {
  if (!reply.ok) {
    const { status, error } = reply as unknown as Refusal;
    throw refusal(status ?? 400, error);
  }
  return reply as Exclude<A, { readonly ok: false }>;
};

/** Drops absent fields, which the org reads as "set to undefined" where a key is enough. */
export const defined = <A extends object>(value: A): { [K in keyof A]: Exclude<A[K], undefined> } =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as {
    [K in keyof A]: Exclude<A[K], undefined>;
  };

export const viewerOf = ({ caller }: ActionContext) => ({
  userId: caller.userId,
  userLogin: caller.login,
  canWrite: caller.canWrite,
});

export const authorOf = ({ caller }: ActionContext) => ({
  userId: caller.userId,
  displayName: caller.displayName,
  avatarUrl: caller.avatarUrl,
});

export const originOf = ({ caller }: ActionContext) => ({
  userId: caller.userId,
  displayName: caller.displayName,
  avatarUrl: caller.avatarUrl,
  login: caller.login,
  environmentId: caller.environmentId,
  machineId: caller.machineId,
});
