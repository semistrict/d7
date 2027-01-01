import type {
  ThreadToolContext,
  WorkstreamWatchHoldSync,
} from "@t3tools/contracts/dockyardProtocol";

import type { OrgDO } from "../durable-objects/org-do.ts";
import {
  isRefusal,
  refusal,
  type Action,
  type ActionCaller,
  type ActionContext,
  type ActionError,
  type ActionExtras,
} from "./action.ts";
import { actions } from "./api.ts";
import { declarationParts } from "./declaration.ts";
import { loadScript, type ScriptHost, type ScriptReply } from "./sandbox.ts";

/** What a model can still read in one go. */
const MAX_RESULT_CHARS = 60_000;

export interface TransactRequest {
  readonly work: (
    | { readonly code: string }
    | {
        /** One action, for callers that do not write code. */
        readonly path: string;
        readonly input: unknown;
      }
  ) & {
    /** The tools that agents on the calling machine know the actions by, where it is an old one. */
    readonly legacyNames?: Readonly<Record<string, string>>;
  };
  readonly caller: ActionCaller;
  readonly local: ThreadToolContext;
}

export type TransactReply =
  | (ScriptReply & {
      readonly ok: true;
      readonly extras: ActionExtras;
      /** What now holds the calling thread's watches, when the work changed them. */
      readonly watchHolds: WorkstreamWatchHoldSync | null;
    })
  | { readonly ok: false; readonly status: number; readonly error: string };

/** The parts of the organization's object a transaction needs beside its actions. */
export interface TransactHost {
  readonly org: OrgDO;
  readonly loader: WorkerLoader | undefined;
  /** One inside another is undone alone, and saved only with the outer one. */
  readonly transaction: <A>(body: () => Promise<A>) => Promise<A>;
}

const STATUS_BY_PREFIX: ReadonlyArray<readonly [prefix: RegExp, status: number]> = [
  [/^[A-Z_]+_CONFLICT:/, 409],
  [/^[A-Z_]+_FORBIDDEN:/, 403],
  [/^[A-Z_]+_INVALID:/, 400],
  [/^Forbidden: /, 403],
];

/** Errors inside the organization carry their kind in the message, which has to survive RPC. */
function refusalOf(error: unknown): ActionError {
  if (isRefusal(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  for (const [prefix, status] of STATUS_BY_PREFIX) {
    if (prefix.test(message)) return refusal(status, message.replace(prefix, ""));
  }
  return refusal(400, message || "The call failed.");
}

function checkAllowed(
  path: string,
  action: Action,
  { canWrite, misplaced }: ActionCaller,
  limit: ThreadToolContext["limit"],
) {
  if (action.writes && !canWrite) {
    throw refusal(403, "Your role in this organization may read but not change things.");
  }
  if (misplaced?.includes(path)) {
    throw refusal(
      409,
      `It is not clear which organization this is for. Write it out as d7.${path}(…), in code of its own.`,
    );
  }
  if (limit && (limit.to === "reads" ? action.writes : action.topLevel)) {
    throw refusal(403, limit.reason);
  }
}

/** Runs a script, or one action, in a single transaction: all of it is saved, or none. */
export async function transact(
  host: TransactHost,
  { work, caller, local }: TransactRequest,
): Promise<TransactReply> {
  let extras: ActionExtras = {};
  const source =
    caller.threadId !== null && caller.machineId !== null
      ? {
          machine: caller.machineId,
          watcher: caller.threadId,
          owner: caller.userId,
          login: caller.login,
        }
      : undefined;
  let watchesChanged = false;
  const context: Omit<ActionContext, "extras"> = {
    org: host.org,
    caller,
    local,
    source,
    thread: () => {
      if (!source) throw refusal(400, "This needs an open thread to act for.");
      return source;
    },
    watchesChanged: () => {
      watchesChanged = true;
    },
    legacyNames: work.legacyNames,
  };

  const call: ScriptHost = async (path, input) => {
    const action = actions.get(path);
    if (!action) throw refusal(404, `There is no action ${path}.`);
    checkAllowed(path, action, caller, local.limit);
    // Code may handle a refusal and go on, so what a refused call already did must not stay.
    const left = { ...extras };
    try {
      const result = await host.transaction(() => action.run(input, { ...context, extras: left }));
      extras = left;
      return result;
    } catch (error) {
      throw refusalOf(error);
    }
  };

  try {
    const reply: ScriptReply =
      "code" in work
        ? await host.transaction(await scriptWork(host.loader, work.code, caller, call))
        : { result: JSON.stringify(await call(work.path, work.input)) };
    const watchHolds =
      watchesChanged && source
        ? await host.org.syncMachineWatchHolds(source.owner, source.machine, source.watcher)
        : null;
    return { ok: true, ...reply, extras, watchHolds };
  } catch (error) {
    const { status, message } = refusalOf(error);
    return { ok: false, status, error: message };
  }
}

async function scriptWork(
  loader: WorkerLoader | undefined,
  code: string,
  caller: ActionCaller,
  call: ScriptHost,
): Promise<() => Promise<ScriptReply>> {
  if (!loader) throw refusal(503, "This Dockyard 7 server cannot run code.");
  const run = await loadScript(loader, code, caller, { api: declarationParts });
  return async () => {
    // Nested transactions are savepoints, so two calls at once would undo each other's work.
    let previous: Promise<unknown> = Promise.resolve();
    let ended = false;
    try {
      const reply = await run((path, input) => {
        const next = previous.then(() => {
          if (ended) throw refusal(400, "the code has already ended.");
          return call(path, input);
        });
        previous = next.catch(() => undefined);
        return next;
      });
      if (reply.result !== undefined && reply.result.length > MAX_RESULT_CHARS) {
        throw refusal(
          413,
          `The result has ${reply.result.length} characters, more than ${MAX_RESULT_CHARS}. Return only the fields you need.`,
        );
      }
      return reply;
    } catch (error) {
      const { status, message } = refusalOf(error);
      throw refusal(status, `${message.replace(/\.$/, "")}. Nothing was changed.`);
    } finally {
      ended = true;
      // A call still running would otherwise write after the rollback.
      await previous;
    }
  };
}
