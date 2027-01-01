import * as Schema from "effect/Schema";

export const Row = Schema.Struct({
  model: Schema.String,
  loading: Schema.String,
  tools: Schema.Literals(["specialized", "transact"]),
  case: Schema.String,
  sample: Schema.Number,
  problems: Schema.Array(Schema.String),
  /** Calls of the cloud's tools. Searching for a tool is a turn, not a call. */
  calls: Schema.Number,
  failedCalls: Schema.Number,
  turns: Schema.Number,
  /** All the model read over all its turns, cached or not. */
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  /** At API prices, also on a subscription. */
  costUsd: Schema.Number,
  seconds: Schema.Number,
});
export type Row = typeof Row.Type;

const MEASURES = [
  ["turns", "turns", 1],
  ["calls", "calls", 1],
  ["inputTokens", "input tokens", 0],
  ["outputTokens", "output tokens", 0],
  ["costUsd", "cost, $", 3],
  ["seconds", "seconds", 0],
] as const;

const mean = (rows: ReadonlyArray<Row>, key: (typeof MEASURES)[number][0]) =>
  rows.reduce((sum, row) => sum + row[key], 0) / rows.length;
const passed = (rows: ReadonlyArray<Row>) =>
  `${rows.filter(({ problems }) => problems.length === 0).length}/${rows.length}`;
const change = (before: number, after: number) =>
  before === 0
    ? ""
    : `${after >= before ? "+" : "−"}${Math.abs((after / before - 1) * 100).toFixed(0)}%`;

/** The comparison as Markdown. Every number is a mean over samples, failed ones included. */
export function summarize(input: {
  readonly rows: ReadonlyArray<Row>;
  readonly baseline: ReadonlyArray<Row>;
  readonly planned: number;
  readonly definitions: Readonly<Record<Row["tools"], ReadonlyArray<unknown>>>;
}): string {
  const all = [...input.baseline, ...input.rows];
  const ofArm = (rows: ReadonlyArray<Row>, tools: Row["tools"]) =>
    rows.filter((row) => row.tools === tools);
  const compare = (name: string, rows: ReadonlyArray<Row>) => {
    const [before, after] = [ofArm(rows, "specialized"), ofArm(rows, "transact")];
    const cells = MEASURES.map(([key, , digits]) => {
      if (before.length === 0 || after.length === 0) {
        return mean(before.length === 0 ? after : before, key).toFixed(digits);
      }
      const [old, now] = [mean(before, key), mean(after, key)];
      return `${old.toFixed(digits)} → ${now.toFixed(digits)} (${change(old, now)})`;
    });
    return `| ${name} | ${passed(before)} → ${passed(after)} | ${cells.join(" | ")} |`;
  };
  const settings = [...new Set(all.map(({ model, loading }) => `${model}, tools by ${loading}`))];
  const problems = input.rows.flatMap((row) =>
    row.problems.map((problem) => `- ${row.case} ${row.tools} #${row.sample}: ${problem}`),
  );
  return `${[
    `# Cloud tools: specialized → transact`,
    "",
    `${settings.join("; ")}. Means per sample. ${input.rows.length} of ${input.planned} samples ran, for $${input.rows.reduce((sum, { costUsd }) => sum + costUsd, 0).toFixed(2)} at API prices.`,
    "",
    `Definitions: ${(["specialized", "transact"] as const)
      .map(
        (tools) =>
          `${input.definitions[tools].length} ${tools}, ${JSON.stringify(input.definitions[tools]).length} characters`,
      )
      .join("; ")}.`,
    "",
    `| case | passed | ${MEASURES.map(([, title]) => title).join(" | ")} |`,
    `| --- | --- |${" --- |".repeat(MEASURES.length)}`,
    ...[...new Set(all.map((row) => row.case))].map((id) =>
      compare(
        id,
        all.filter((row) => row.case === id),
      ),
    ),
    compare("**all**", all),
    "",
    "## Problems",
    "",
    ...(problems.length > 0 ? problems : ["None."]),
  ].join("\n")}\n`;
}
