#!/usr/bin/env node
// An eval script, not server code: it reads and writes files directly.
// oxlint-disable effecttsgo/node-builtin-import
/**
 * Gives an agent the same cloud work with `d7_transact` and with the tools it replaced, and
 * compares what each got right and what it took. See README.md.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { TRANSACT_TOOL_NAME } from "@t3tools/contracts/dockyardProtocol";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { transactTool } from "../../apps/cloud/src/transact/tools.ts";
import { runClaudeCode, serveMcp } from "../shared/claude-code.ts";
import { type Case, cases, grade } from "./cases.ts";
import { openCloud } from "./org.ts";
import { Row, summarize } from "./report.ts";
import { callSpecialized, specializedTools } from "./specialized.ts";

const ARMS = ["specialized", "transact"] as const;
type Arm = (typeof ARMS)[number];

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "claude-sonnet-5-6" },
    effort: { type: "string", default: "medium" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string", default: "4" },
    tools: { type: "string", multiple: true },
    // `search`: the agent finds tools with ToolSearch, as in a T3 thread. `upfront`: it has them all.
    loading: { type: "string", default: "search" },
    baseline: { type: "string" },
  },
});
if (!values.out) {
  throw new Error("Use --out <directory> [--model <id>] [--tools specialized|transact].");
}
const outDirectory = values.out;
const arms = ARMS.filter((arm) => values.tools?.includes(arm) ?? true);
const selected = values.case ? cases.filter(({ id }) => values.case!.includes(id)) : cases;
const nativeTools = [
  "Read",
  "Glob",
  "Grep",
  ...(values.loading === "upfront" ? [] : ["ToolSearch"]),
];

/** All an agent is told beside the tools. Both arms get it, so it names no tool. */
const SITUATION =
  "You work in the repository acme/shop. This thread belongs to Alice and is linked to Acme's Dockyard 7 organization. Dockyard 7 is where the team shares its workstreams, tasks, code reviews and memories; you reach it with your MCP tools. Alice is away: do the work without asking, then reply briefly.";

const encodeRow = Schema.encodeSync(Schema.fromJsonString(Row));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeRow = Schema.decodeUnknownSync(Schema.fromJsonString(Row));

const runSample = Effect.fn("evaluateCloudTools.sample")(function* (
  entry: Case,
  arm: Arm,
  sample: number,
) {
  const org = yield* Effect.promise(() => cloud.createOrg());
  const before = yield* Effect.promise(() => org.read());
  const calls: Array<{ name: string; input: unknown; text: string; isError: boolean }> = [];
  const url = yield* serveMcp(
    arm === "transact" ? [transactTool] : specializedTools,
    (name, input) =>
      Effect.promise(async () => {
        const answer =
          arm === "transact"
            ? await org.call(TRANSACT_TOOL_NAME, input)
            : await callSpecialized(org.call, name, input);
        calls.push({ name, input, ...answer });
        return answer;
      }),
  );
  const run = yield* runClaudeCode({
    prompt: entry.prompt(org),
    append: SITUATION,
    model: values.model,
    effort: values.effort,
    maxTurns: 40,
    files: undefined,
    mcpUrl: url,
    tools: nativeTools,
  });
  if (run.error) return yield* Effect.die(new Error(run.error));
  const problems = [
    ...grade(entry, before, yield* Effect.promise(() => org.read()), run.answer),
    ...(run.stopReason === "max_steps" ? ["It did not finish in 40 turns."] : []),
  ];
  NodeFS.writeFileSync(
    NodePath.join(outDirectory, `${entry.id}.${arm}.${sample}.json`),
    encodeJson({ problems, calls, answer: run.answer, responses: run.responses }),
  );
  const { usage } = run;
  return {
    model: values.model,
    loading: values.loading,
    tools: arm,
    case: entry.id,
    sample,
    problems,
    calls: calls.length,
    failedCalls: calls.filter(({ isError }) => isError).length,
    turns: run.responses.length,
    inputTokens:
      (usage?.input_tokens ?? 0) +
      (usage?.cache_creation_input_tokens ?? 0) +
      (usage?.cache_read_input_tokens ?? 0),
    outputTokens: usage?.output_tokens ?? 0,
    costUsd: run.costUsd ?? 0,
    seconds: (run.durationMs ?? 0) / 1000,
  } satisfies Row;
}, Effect.scoped);

// Read before the run: the baseline may be the results file this run overwrites.
const baseline = values.baseline
  ? NodeFS.readFileSync(values.baseline, "utf8")
      .trim()
      .split("\n")
      .map((line) => decodeRow(line))
  : [];
NodeFS.mkdirSync(outDirectory, { recursive: true });

const cloud = await openCloud();
const samples = Array.from({ length: Number(values.samples) }, (_, index) => index);
const rows = await Effect.runPromise(
  Effect.forEach(
    selected.flatMap((entry) =>
      samples.flatMap((sample) => arms.map((arm) => ({ entry, sample, arm }))),
    ),
    ({ entry, sample, arm }) =>
      runSample(entry, arm, sample).pipe(
        Effect.tap((row) =>
          Effect.sync(() =>
            process.stderr.write(
              `${entry.id} ${arm} #${sample}: ${row.problems.length === 0 ? "pass" : row.problems.join("; ")} (${row.turns} turns, ${row.seconds.toFixed(0)} s)\n`,
            ),
          ),
        ),
        // A sample that could not run says nothing about the tools, so it is no row.
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            process.stderr.write(`${entry.id} ${arm} #${sample} did not run: ${String(cause)}\n`);
            return undefined;
          }),
        ),
      ),
    { concurrency: Number(values.concurrency) },
  ).pipe(Effect.provide(NodeServices.layer)),
).finally(cloud.close);
const done = rows.filter((row) => row !== undefined);
NodeFS.writeFileSync(
  NodePath.join(outDirectory, "results.ndjson"),
  `${done.map((row) => encodeRow(row)).join("\n")}\n`,
);
const report = summarize({
  rows: done,
  // An arm this run has too is compared with itself in this run.
  baseline: baseline.filter((row) => !arms.some((arm) => arm === row.tools)),
  planned: rows.length,
  definitions: { specialized: specializedTools, transact: [transactTool] },
});
NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), report);
process.stdout.write(report);
