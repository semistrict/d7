// Runs the benchmark under Node's built-in CPU profiler and sums the result per function.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const repo = path.resolve(import.meta.dirname, "../..");
const BENCHMARK = "bench/search.ts";

export async function recordProfile() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "profiler-panel-"));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--cpu-prof",
        `--cpu-prof-dir=${dir}`,
        "--cpu-prof-name=run",
        "--cpu-prof-interval=250",
        BENCHMARK,
      ],
      { cwd: repo, timeout: 60_000 },
    );
    // Repo-relative paths: they read better, and the machine's folders stay out of the panel.
    const text = await readFile(path.join(dir, "run"), "utf8");
    const profile = JSON.parse(text.replaceAll(`${pathToFileURL(repo)}/`, ""));
    return { benchmark: BENCHMARK, ...JSON.parse(stdout), hot: hotFunctions(profile), profile };
  } finally {
    await rm(dir, { recursive: true });
  }
}

function hotFunctions({ nodes, samples, timeDeltas }) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const parents = new Map(
    nodes.flatMap((node) => (node.children ?? []).map((id) => [id, node.id])),
  );
  const totals = new Map();
  samples.forEach((id, index) => {
    const seen = new Set();
    for (let at = id; at !== undefined; at = parents.get(at)) {
      const { functionName, url, lineNumber } = byId.get(at).callFrame;
      if (!functionName || !url.endsWith(".ts")) continue;
      const key = `${functionName}:${url}:${lineNumber}`;
      if (seen.has(key)) continue;
      const entry = totals.get(key) ?? {
        name: functionName,
        file: `${url}:${lineNumber + 1}`,
        selfMs: 0,
        totalMs: 0,
      };
      if (at === id) entry.selfMs += timeDeltas[index] / 1000;
      entry.totalMs += timeDeltas[index] / 1000;
      seen.add(key);
      totals.set(key, entry);
    }
  });
  return [...totals.values()]
    .map((entry) => ({
      ...entry,
      selfMs: Math.round(entry.selfMs),
      totalMs: Math.round(entry.totalMs),
    }))
    .toSorted((a, b) => b.totalMs - a.totalMs)
    .slice(0, 10);
}
