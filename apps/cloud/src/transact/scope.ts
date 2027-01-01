/** What a tool call says about the organization it is meant for, read before one is chosen. */
export interface ToolCallScope {
  readonly workstreamId: string | null;
  readonly localProjectId: string | null;
  readonly repo: string | null;
  readonly createsWorkstream: boolean;
  /** Adds something without naming the workstream, so nothing but the caller says where to. */
  readonly addsUnplaced: boolean;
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
const WORKSTREAM_ID = /^["'`](ws_[\w-]+)["'`]$/;
const CREATES_WORKSTREAM = /\bworkstreams\s*\.\s*create\b/;
const ADDS = /\b(?:memories|projects|reviews|tasks)\s*\.\s*(?:add|create|request|suggest)\b/;

/** What the code calls, and the workstreams it passes on, without what its text only mentions. */
function readCode(code: string): { readonly calls: string; readonly ids: ReadonlyArray<string> } {
  const ids: Array<string> = [];
  const calls = code.replace(COMMENT_OR_TEXT, (token) => {
    const id = WORKSTREAM_ID.exec(token)?.[1];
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
  // A single action is its path alone, so the same patterns find it.
  const { calls, ids } = readCode(firstFilled(input.code, body.name) ?? "");
  const workstreamId = firstFilled(
    input.workstreamId,
    input.sourceWorkstreamId,
    input.intoWorkstreamId,
    ids[0],
  );
  return {
    workstreamId,
    localProjectId: firstFilled(input.localProjectId, context.localProjectId),
    repo: firstFilled(
      input.repo,
      recordOf(context.checkout).repo,
      recordOf(Array.isArray(checkouts) ? checkouts[0] : undefined).repoFullName,
    ),
    createsWorkstream: CREATES_WORKSTREAM.test(calls),
    addsUnplaced: workstreamId === null && ADDS.test(calls),
  };
}
