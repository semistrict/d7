import { legacyPaths } from "./api.ts";
import { bareCode } from "./sandbox.ts";

/** What a tool call says about the organization it is meant for, read before one is chosen. */
export interface ToolCallScope {
  /** The workstream it names, or an item in one. */
  readonly workstreamId: string | null;
  readonly localProjectId: string | null;
  readonly repo: string | null;
  readonly createsWorkstream: boolean;
  /** Adds something that is in no workstream, so nothing but the caller says where to. */
  readonly addsUnplaced: boolean;
  /** Code can do more than its text shows. */
  readonly isCode: boolean;
}

const filledString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const firstFilled = (...values: ReadonlyArray<unknown>): string | null =>
  values.map(filledString).find((value) => value !== null) ?? null;

const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};

const COMMENT_OR_TEXT =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
/** A text that is an id and nothing else. One among other words is only written about. */
const PLACE_ID = /^["'`](wsi?_[\w-]+)["'`]$/;

export const CREATE_WORKSTREAM_ACTIONS = ["workstreams.create"];
/** The actions that add something which is in no workstream. */
export const ADD_UNPLACED_ACTIONS = ["memories.add", "projects.create", "reviews.request"];
const callOf = (paths: ReadonlyArray<string>) =>
  new RegExp(`\\b(?:${paths.join("|").replaceAll(".", "\\s*\\.\\s*")})\\b`);
const CREATES_WORKSTREAM = callOf(CREATE_WORKSTREAM_ACTIONS);
const ADDS_UNPLACED = callOf(ADD_UNPLACED_ACTIONS);

/** What the code calls, and the places it passes on, without what its text only mentions. */
function readCode(code: string): { readonly calls: string; readonly ids: ReadonlyArray<string> } {
  const ids: Array<string> = [];
  const calls = code.replace(COMMENT_OR_TEXT, (token) => {
    const id = PLACE_ID.exec(token)?.[1];
    if (id) ids.push(id);
    const embedded = token.startsWith("`") ? token.match(/\$\{[^}]*/g) : null;
    if (!embedded) return '""';
    const inner = readCode(embedded.join("\n"));
    ids.push(...inner.ids);
    return inner.calls;
  });
  return { calls, ids };
}

export function toolCallScope(body: Readonly<Record<string, unknown>>): ToolCallScope {
  const input = recordOf(body.arguments);
  const context = recordOf(body.context);
  const checkouts = recordOf(context.provenance).checkouts;
  const name = filledString(body.name) ?? "";
  // A single action is its path alone, so the same patterns find it.
  const code = filledString(input.code);
  const { calls, ids } = readCode(bareCode(code ?? legacyPaths.get(name) ?? name));
  const given = firstFilled(input.workstreamId, input.sourceWorkstreamId, input.intoWorkstreamId);
  return {
    workstreamId: given ?? ids[0] ?? null,
    localProjectId: firstFilled(input.localProjectId, context.localProjectId),
    repo: firstFilled(
      input.repo,
      recordOf(context.checkout).repo,
      recordOf(Array.isArray(checkouts) ? checkouts[0] : undefined).repoFullName,
    ),
    createsWorkstream: CREATES_WORKSTREAM.test(calls),
    // An id in code may be there for anything, also for a text to add.
    addsUnplaced: given === null && ADDS_UNPLACED.test(calls),
    isCode: code !== null,
  };
}
