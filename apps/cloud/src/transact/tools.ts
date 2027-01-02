/**
 * The cloud's MCP tools (`GET`/`POST /api/dockyard/thread-tools`). Machines fetch them, so a change
 * here reaches every install when the cloud deploys.
 */
import {
  DOCKYARD_WATCH_HOLD_HEADER,
  ThreadToolContext,
  TRANSACT_TOOL_NAME,
  type DockyardThreadTool,
} from "@t3tools/contracts/dockyardProtocol";
import * as Schema from "effect/Schema";

import { isRefusal, refusal, type ActionCaller } from "./action.ts";
import { actions, legacyPaths } from "./api.ts";
import { declaration, inputJsonSchema } from "./declaration.ts";
import type { TransactReply, TransactRequest } from "./transact.ts";

export const transactTool: DockyardThreadTool = {
  name: TRANSACT_TOOL_NAME,
  description: `Reads and changes everything shared in Dockyard 7 by running one JavaScript function in one transaction. Covers workstreams with their tasks, checks, notes, rollouts, threads, coordinator, events and watches; follow-up task suggestions; catch-up summaries; cloud projects; memories; code reviews; and members.

All of it is saved together, or nothing if the function throws. So do the whole job in one call: look things up, decide in code, write, and return only the fields you need. To stop without saving, throw.

async (d7) => {
  const workstream = await d7.workstreams.get("ws_…");
  const items = await workstream.items();
  const stale = items.filter((item) => item.kind === "task" && item.status === "review");
  for (const task of stale) await task.complete();
  await workstream.addItem({ kind: "note", title: "Closed what was in review" });
  return stale.map(({ id, title }) => ({ id, title }));
}

The d7 API is declared in the description of \`code\`. If you cannot see it, read \`async (d7) => Object.keys(d7.api)\`, then \`d7.api.types\` and the parts you need. There is no network, file system or Node, and it has 5 seconds.`,
  annotations: { idempotentHint: false, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      code: {
        type: "string",
        minLength: 1,
        description: `One function, async (d7) => { … }, in JavaScript. Calls return objects: their fields, as they were then, and methods, which are async and return what is new. A refusal throws. Wherever an id is asked, the object will do. Calls chain: await d7.tasks.get("wsi_…").complete().\n\n${declaration}`,
      },
    },
    required: ["code"],
    additionalProperties: false,
  },
};

const legacyTools = [...legacyPaths].map(([name, path]) => {
  const action = actions.get(path)!;
  return {
    tool: {
      name,
      description: action.doc,
      annotations: {
        idempotentHint: action.legacy?.idempotent !== false,
        destructiveHint: false,
      },
      inputSchema: inputJsonSchema(action) as DockyardThreadTool["inputSchema"],
    } satisfies DockyardThreadTool,
    withoutThread: action.legacy?.withoutThread === true,
  };
});

/**
 * Machines that do not ask for the one tool alone have their own copies of the rest of the old
 * ones, so they keep these too.
 */
export const legacyCatalog = (hasThread: boolean): ReadonlyArray<DockyardThreadTool> => [
  transactTool,
  ...legacyTools.flatMap(({ tool, withoutThread }) => (hasThread || withoutThread ? [tool] : [])),
];

const legacyNames = Object.fromEntries([...legacyPaths].map(([name, path]) => [path, name]));

const decodeContext = Schema.decodeUnknownSync(ThreadToolContext);

/** The old tools took as arguments what now comes as context. */
function legacyInput(raw: Readonly<Record<string, unknown>>, context: ThreadToolContext) {
  const { model, implementerModel, localProjectId, number, ...input } = raw;
  const given = model ?? implementerModel;
  return {
    input: { ...input, ...(number === undefined ? {} : { reviewId: number }) },
    local: {
      ...context,
      ...(typeof given === "string" && given.trim() ? { model: given.trim() } : {}),
      ...(typeof localProjectId === "string" && localProjectId.trim()
        ? { localProjectId: localProjectId.trim() }
        : {}),
    },
  };
}

function requestOf(
  caller: ActionCaller,
  body: Readonly<Record<string, unknown>> | null,
): TransactRequest {
  const name = typeof body?.name === "string" ? body.name : "";
  const input = body?.arguments;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw refusal(400, "Expected a tool arguments object.");
  }
  const given = input as Readonly<Record<string, unknown>>;
  let local: ThreadToolContext;
  try {
    local = decodeContext(body?.context ?? {});
  } catch (error) {
    throw refusal(400, error instanceof Error ? error.message : "Invalid context.");
  }
  if (name === TRANSACT_TOOL_NAME) {
    if (typeof given.code !== "string" || given.code.trim().length === 0) {
      throw refusal(400, "code is required: async (d7) => { ... }");
    }
    // A machine that sends no context is an old one, whose reviewers have only the old tools.
    const old = body?.context === undefined;
    return { work: { code: given.code, ...(old ? { legacyNames } : {}) }, caller, local };
  }
  const path = legacyPaths.get(name);
  if (path !== undefined) {
    const legacy = legacyInput(given, local);
    return { work: { path, input: legacy.input, legacyNames }, caller, local: legacy.local };
  }
  if (actions.has(name)) return { work: { path: name, input: given }, caller, local };
  throw refusal(404, "Unknown D7 thread tool.");
}

function replyBody(name: unknown, reply: Extract<TransactReply, { readonly ok: true }>) {
  const { extras, logs } = reply;
  const result: unknown = reply.result === undefined ? null : JSON.parse(reply.result);
  const legacyPath = typeof name === "string" ? legacyPaths.get(name) : undefined;
  if (legacyPath === undefined) return { result, ...extras, ...(logs ? { logs } : {}) };
  const key = actions.get(legacyPath)?.legacy?.key;
  const { workstreamCloseSuggestion } = extras;
  return {
    ...(key === undefined ? (result as object) : { [key]: result }),
    ...(workstreamCloseSuggestion ? { workstreamCloseSuggestion } : {}),
  };
}

/** Answers one tool call: the script tool, one of the tools it replaced, or an action by its path. */
export async function callThreadTool(
  // RPC's own types give up on results with `unknown` parts.
  org: { readonly transact: (request: TransactRequest) => PromiseLike<unknown> },
  caller: ActionCaller,
  body: Readonly<Record<string, unknown>> | null,
): Promise<Response> {
  let request: TransactRequest;
  try {
    request = requestOf(caller, body);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return Response.json({ error: error.message }, { status: error.status });
  }
  const reply = (await org.transact(request)) as TransactReply;
  if (!reply.ok) return Response.json({ error: reply.error }, { status: reply.status });
  return Response.json(replyBody(body?.name, reply), {
    headers:
      reply.watchHolds === null
        ? {}
        : { [DOCKYARD_WATCH_HOLD_HEADER]: encodeURIComponent(JSON.stringify(reply.watchHolds)) },
  });
}
