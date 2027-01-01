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

const WORKSTREAM_ID = /\bws_[\w-]+/;
const CREATES_WORKSTREAM = /\bworkstreams\s*\.\s*create\b/;
const ADDS = /\b(?:memories|projects|reviews|tasks)\s*\.\s*(?:add|create|request|suggest)\b/;

export function toolCallScope(body: Readonly<Record<string, unknown>>): ToolCallScope {
  const input = recordOf(body.arguments);
  const context = recordOf(body.context);
  const checkouts = recordOf(context.provenance).checkouts;
  // A single action is its path alone, so the same patterns find it.
  const code = firstFilled(input.code, body.name) ?? "";
  const workstreamId =
    firstFilled(input.workstreamId, input.sourceWorkstreamId, input.intoWorkstreamId) ??
    WORKSTREAM_ID.exec(code)?.[0] ??
    null;
  return {
    workstreamId,
    localProjectId: firstFilled(input.localProjectId, context.localProjectId),
    repo: firstFilled(
      input.repo,
      recordOf(context.checkout).repo,
      recordOf(Array.isArray(checkouts) ? checkouts[0] : undefined).repoFullName,
    ),
    createsWorkstream: workstreamId === null && CREATES_WORKSTREAM.test(code),
    addsUnplaced: workstreamId === null && ADDS.test(code),
  };
}
