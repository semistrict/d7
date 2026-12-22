import { execFile } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 0);
const GITHUB_REPO = process.env.GITHUB_REPO || "";

const DEMO_RUNS = [
  {
    id: "1428",
    workflow: "CI / Test Suite",
    repo: "acme/orbital-engine",
    pr: "#418",
    branch: "feat/vector-cache",
    commit: "9f3c2a1",
    commitMessage: "feat(cache): bounded LRU eviction for embedding vectors",
    status: "failed",
    duration: "1m 42s",
    triggeredAt: "2m ago",
    htmlUrl: "https://github.com/acme/orbital-engine/actions/runs/1428",
    tests: [
      {
        id: "t-eviction",
        suite: "src/vectorCache.test.ts",
        name: "evicts oldest vector when inserting at maxEntries capacity",
        status: "failed",
        durationMs: 14,
        job: "unit-tests (node-22)",
        file: "src/vectorCache.ts",
        line: 14,
        expected: "cache.size === 3 (keys: ['b', 'c', 'd'])",
        received: "cache.size === 4 (keys: ['a', 'b', 'c', 'd'])",
        stack: [
          "AssertionError: expected 4 to strictly equal 3",
          "  at Context.<anonymous> (src/vectorCache.test.ts:28:24)",
          "  at VectorCache.set (src/vectorCache.ts:14:25)",
        ].join("\n"),
      },
      {
        id: "t-ttl-boundary",
        suite: "src/vectorCache.test.ts",
        name: "returns undefined exactly at ttlMs expiration boundary",
        status: "failed",
        durationMs: 6,
        job: "unit-tests (node-22)",
        file: "src/vectorCache.ts",
        line: 26,
        expected: "undefined",
        received: "[0.42, 0.88, -0.11]",
        stack: [
          "AssertionError: expected [ 0.42, 0.88, -0.11 ] to be undefined",
          "  at Context.<anonymous> (src/vectorCache.test.ts:44:31)",
          "  at VectorCache.get (src/vectorCache.ts:26:18)",
        ].join("\n"),
      },
      {
        id: "t-cosine-nan",
        suite: "src/similarity.test.ts",
        name: "handles zero-magnitude vectors without returning NaN",
        status: "failed",
        durationMs: 9,
        job: "unit-tests (node-22)",
        file: "src/similarity.ts",
        line: 19,
        expected: "0",
        received: "NaN",
        stack: [
          "AssertionError: expected NaN to strictly equal +0",
          "  at cosineSimilarity (src/similarity.ts:19:12)",
          "  at Context.<anonymous> (src/similarity.test.ts:15:19)",
        ].join("\n"),
      },
      {
        id: "t-ws-reconnect",
        suite: "src/sync/stream.test.ts",
        name: "resumes delta stream after transient socket drop",
        status: "flaky",
        durationMs: 412,
        job: "integration-tests (ubuntu-latest)",
        file: "src/sync/stream.ts",
        line: 88,
        expected: "reconnected within 250ms",
        received: "passed on retry 2/3 (389ms)",
        stack: "Retry #1 timed out after 250ms; retry #2 succeeded in 118ms.",
      },
      {
        id: "t-batch-upsert",
        suite: "src/vectorCache.test.ts",
        name: "batch inserts 1,000 embeddings under 15ms",
        status: "passed",
        durationMs: 11,
        job: "unit-tests (node-22)",
        file: "src/vectorCache.ts",
        line: 12,
      },
      {
        id: "t-dim-check",
        suite: "src/similarity.test.ts",
        name: "throws DimensionMismatchError for unequal vector lengths",
        status: "passed",
        durationMs: 3,
        job: "unit-tests (node-22)",
        file: "src/similarity.ts",
        line: 7,
      },
      {
        id: "t-snapshot-codec",
        suite: "src/storage/codec.test.ts",
        name: "round-trips Float32Array index snapshots cleanly",
        status: "passed",
        durationMs: 28,
        job: "unit-tests (node-22)",
        file: "src/storage/codec.ts",
        line: 41,
      },
    ],
  },
  {
    id: "1427",
    workflow: "CI / Test Suite",
    repo: "acme/orbital-engine",
    pr: "#418",
    branch: "feat/vector-cache",
    commit: "6c1e8b4",
    commitMessage: "chore: scaffold VectorCache types and test harness",
    status: "passed",
    duration: "1m 18s",
    triggeredAt: "34m ago",
    htmlUrl: "https://github.com/acme/orbital-engine/actions/runs/1427",
    tests: [
      {
        id: "t-batch-upsert-prev",
        suite: "src/vectorCache.test.ts",
        name: "batch inserts 1,000 embeddings under 15ms",
        status: "passed",
        durationMs: 12,
        job: "unit-tests (node-22)",
        file: "src/vectorCache.ts",
        line: 12,
      },
      {
        id: "t-dim-check-prev",
        suite: "src/similarity.test.ts",
        name: "throws DimensionMismatchError for unequal vector lengths",
        status: "passed",
        durationMs: 3,
        job: "unit-tests (node-22)",
        file: "src/similarity.ts",
        line: 7,
      },
      {
        id: "t-snapshot-codec-prev",
        suite: "src/storage/codec.test.ts",
        name: "round-trips Float32Array index snapshots cleanly",
        status: "passed",
        durationMs: 26,
        job: "unit-tests (node-22)",
        file: "src/storage/codec.ts",
        line: 41,
      },
    ],
  },
];

const state = { runs: structuredClone(DEMO_RUNS) };

async function fetchGitHubRuns(repo) {
  const { stdout } = await execFileAsync("gh", [
    "api",
    `repos/${repo}/actions/runs?per_page=5`,
    "--jq",
    ".workflow_runs",
  ]);
  const rawRuns = JSON.parse(stdout);
  const runs = [];
  for (const r of rawRuns.slice(0, 3)) {
    let jobs = [];
    try {
      const { stdout: jobsOut } = await execFileAsync("gh", [
        "api",
        `repos/${repo}/actions/runs/${r.id}/jobs?per_page=20`,
        "--jq",
        ".jobs",
      ]);
      jobs = JSON.parse(jobsOut);
    } catch {
      jobs = [];
    }
    const tests = jobs.map((job) => ({
      id: `gh-job-${job.id}`,
      suite: job.workflow_name || r.name || "workflow",
      name: job.name,
      status:
        job.conclusion === "failure" || job.conclusion === "timed_out"
          ? "failed"
          : job.conclusion === "success"
            ? "passed"
            : "flaky",
      durationMs:
        job.started_at && job.completed_at
          ? Math.max(0, new Date(job.completed_at).getTime() - new Date(job.started_at).getTime())
          : 0,
      job: job.runner_name || "github-hosted",
      file: `.github/workflows/${r.path?.split("/").pop() || "ci.yml"}`,
      line: 1,
      stack:
        job.conclusion === "failure"
          ? `Job "${job.name}" failed on GitHub Actions.\nSee ${job.html_url}`
          : undefined,
    }));
    runs.push({
      githubId: r.id,
      id: String(r.run_number || r.id),
      workflow: r.name || "GitHub Actions",
      repo,
      pr: r.pull_requests?.[0]?.number ? `#${r.pull_requests[0].number}` : r.event,
      branch: r.head_branch || "main",
      commit: (r.head_sha || "").slice(0, 7),
      commitMessage: r.display_title || r.head_commit?.message?.split("\n")[0] || "Workflow run",
      status:
        r.conclusion === "failure" ? "failed" : r.conclusion === "success" ? "passed" : "flaky",
      duration: r.status === "completed" ? "completed" : r.status,
      triggeredAt: new Date(r.created_at).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      }),
      htmlUrl: r.html_url,
      tests,
    });
  }
  return runs;
}

const HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GitHub CI Test Results</title>
  <style>
    :root {
      /* Dockyard 7 sets the variables on the right, and changes them with its theme. */
      --bg: var(--background);
      --surface: var(--card);
      --surface-2: var(--secondary);
      --line: var(--border);
      --text: var(--foreground);
      --dim: var(--muted-foreground);
      --fail: var(--destructive);
      --fail-bg: color-mix(in srgb, var(--fail) 12%, transparent);
      --flaky: var(--warning);
      --flaky-bg: color-mix(in srgb, var(--flaky) 14%, transparent);
      --pass: var(--success);
      --pass-bg: color-mix(in srgb, var(--pass) 12%, transparent);
      --link: var(--info);
      --link-bg: color-mix(in srgb, var(--link) 14%, transparent);
      --mono: var(--font-mono, ui-monospace, monospace);
      --sans: var(--font-sans, system-ui, sans-serif);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    .app {
      display: flex;
      flex-direction: column;
      height: 100%;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 14px;
      background: var(--surface);
      border-bottom: 1px solid var(--line);
    }
    .repo-meta {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .gh-icon {
      width: 18px;
      height: 18px;
      flex-shrink: 0;
      color: var(--text);
    }
    .repo-title {
      font-weight: 600;
      font-size: 13px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pr-badge {
      font-family: var(--mono);
      font-size: 11px;
      padding: 2px 6px;
      border-radius: 999px;
      background: var(--link-bg);
      color: var(--link);
      font-weight: 500;
      flex-shrink: 0;
    }
    .run-select {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 4px 8px;
      font-size: 12px;
      font-family: var(--mono);
      cursor: pointer;
    }
    .summary-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--line);
      background: var(--surface);
    }
    .commit-line {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .commit-msg {
      font-size: 12px;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .commit-sub {
      font-size: 11px;
      color: var(--dim);
      font-family: var(--mono);
    }
    .rerun-btn {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 120ms ease, border-color 120ms ease;
    }
    .rerun-btn:hover {
      background: var(--accent);
      border-color: var(--dim);
    }
    .controls {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--line);
      flex-wrap: wrap;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 9px;
      border-radius: 999px;
      border: 1px solid var(--line);
      background: transparent;
      color: var(--dim);
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      transition: all 120ms ease;
    }
    .pill:hover { color: var(--text); border-color: var(--dim); }
    .pill.active {
      background: var(--surface-2);
      color: var(--text);
      border-color: var(--link);
    }
    .pill .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
    }
    .dot-failed { background: var(--fail); }
    .dot-flaky { background: var(--flaky); }
    .dot-passed { background: var(--pass); }
    .search {
      margin-left: auto;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 4px 9px;
      color: var(--text);
      font-size: 12px;
      width: 150px;
      outline: none;
    }
    .search:focus { border-color: var(--link); }
    .agent-banner {
      display: none;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      background: var(--link-bg);
      border-bottom: 1px solid var(--line);
      font-size: 12px;
      color: var(--text);
    }
    .agent-banner.visible { display: flex; }
    .agent-pill {
      font-family: var(--mono);
      font-size: 10.5px;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--link);
      color: var(--bg);
      font-weight: 600;
    }
    .list {
      flex: 1;
      overflow-y: auto;
      padding: 10px 14px 18px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      flex-shrink: 0;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    .card.selected {
      border-color: var(--link);
      box-shadow: 0 0 0 1px var(--link-bg);
    }
    .card-header {
      width: 100%;
      background: transparent;
      border: 0;
      color: inherit;
      text-align: left;
      padding: 10px 12px;
      display: flex;
      align-items: flex-start;
      gap: 9px;
      cursor: pointer;
    }
    .card-header:hover { background: var(--surface-2); }
    .status-tag {
      font-family: var(--mono);
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      padding: 2px 6px;
      border-radius: 4px;
      flex-shrink: 0;
      margin-top: 1px;
    }
    .status-failed { background: var(--fail-bg); color: var(--fail); }
    .status-flaky { background: var(--flaky-bg); color: var(--flaky); }
    .status-passed { background: var(--pass-bg); color: var(--pass); }
    .test-info { flex: 1; min-width: 0; }
    .test-name {
      font-weight: 500;
      color: var(--text);
      font-size: 12.5px;
    }
    .test-suite {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--dim);
      margin-top: 2px;
    }
    .duration {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--dim);
      flex-shrink: 0;
    }
    .details {
      border-top: 1px solid var(--line);
      padding: 11px 12px;
      background: var(--bg);
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .diff-grid {
      display: grid;
      grid-template-columns: 72px 1fr;
      gap: 4px 8px;
      font-family: var(--mono);
      font-size: 11.5px;
    }
    .diff-label { color: var(--dim); }
    .diff-expected { color: var(--pass); }
    .diff-received { color: var(--fail); }
    .stack {
      margin: 0;
      padding: 8px 10px;
      border-radius: 6px;
      background: var(--code-background);
      border: 1px solid var(--line);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--code-foreground);
      white-space: pre-wrap;
      overflow-x: auto;
    }
    .detail-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 2px;
    }
    .job-label {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--dim);
    }
    .fix-btn {
      background: var(--primary);
      color: var(--primary-foreground);
      border: 0;
      border-radius: 6px;
      padding: 5px 11px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .fix-btn:hover { opacity: 0.9; }
  </style>
</head>
<body>
  <div class="app">
    <div class="topbar">
      <div class="repo-meta">
        <svg class="gh-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
        </svg>
        <span class="repo-title" id="repoTitle">acme/orbital-engine</span>
        <span class="pr-badge" id="prBadge">PR #418</span>
      </div>
      <select class="run-select" id="runSelect" aria-label="Select workflow run"></select>
    </div>

    <div class="summary-strip">
      <div class="commit-line">
        <div class="commit-msg" id="commitMsg">Loading GitHub Actions runs…</div>
        <div class="commit-sub" id="commitSub"></div>
      </div>
      <button class="rerun-btn" id="rerunBtn" type="button">Re-run failed</button>
    </div>

    <div class="controls">
      <button class="pill active" data-filter="all" type="button">All <span id="countAll">0</span></button>
      <button class="pill" data-filter="failed" type="button"><span class="dot dot-failed"></span>Failed <span id="countFailed">0</span></button>
      <button class="pill" data-filter="flaky" type="button"><span class="dot dot-flaky"></span>Flaky <span id="countFlaky">0</span></button>
      <button class="pill" data-filter="passed" type="button"><span class="dot dot-passed"></span>Passed <span id="countPassed">0</span></button>
      <input class="search" id="searchInput" type="search" placeholder="Filter tests…" />
    </div>

    <div class="agent-banner" id="agentBanner">
      <span class="agent-pill">Agent</span>
      <span id="agentBannerText"></span>
    </div>

    <div class="list" id="testList"></div>
  </div>

  <script>
    const ui = {
      runs: [],
      runId: null,
      filter: "all",
      query: "",
      selectedTestId: null,
    };

    function showAgentActivity(text) {
      const banner = document.getElementById("agentBanner");
      const label = document.getElementById("agentBannerText");
      label.textContent = text;
      banner.classList.add("visible");
    }

    function currentRun() {
      return ui.runs.find((r) => r.id === ui.runId) || ui.runs[0] || null;
    }

    function filteredTests(run) {
      if (!run) return [];
      const q = ui.query.trim().toLowerCase();
      return run.tests.filter((t) => {
        if (ui.filter !== "all" && t.status !== ui.filter) return false;
        if (!q) return true;
        return (
          t.name.toLowerCase().includes(q) ||
          t.suite.toLowerCase().includes(q) ||
          (t.file || "").toLowerCase().includes(q)
        );
      });
    }

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function render() {
      const run = currentRun();
      if (!run) return;

      document.getElementById("repoTitle").textContent = run.repo;
      document.getElementById("prBadge").textContent = "PR " + run.pr;
      document.getElementById("commitMsg").textContent = run.commitMessage;
      document.getElementById("commitSub").textContent =
        run.workflow + " #" + run.id + " · " + run.branch + "@" + run.commit + " · " + run.duration;

      const select = document.getElementById("runSelect");
      select.innerHTML = ui.runs
        .map((r) => {
          const fails = r.tests.filter((t) => t.status === "failed").length;
          const badge = fails > 0 ? fails + " failed" : "all green";
          return '<option value="' + escapeHtml(r.id) + '"' + (r.id === run.id ? " selected" : "") + '>Run #' + escapeHtml(r.id) + ' (' + badge + ')</option>';
        })
        .join("");

      const failedCount = run.tests.filter((t) => t.status === "failed").length;
      const flakyCount = run.tests.filter((t) => t.status === "flaky").length;
      const passedCount = run.tests.filter((t) => t.status === "passed").length;
      document.getElementById("countAll").textContent = String(run.tests.length);
      document.getElementById("countFailed").textContent = String(failedCount);
      document.getElementById("countFlaky").textContent = String(flakyCount);
      document.getElementById("countPassed").textContent = String(passedCount);

      document.querySelectorAll(".pill").forEach((el) => {
        el.classList.toggle("active", el.dataset.filter === ui.filter);
      });

      const list = document.getElementById("testList");
      const visible = filteredTests(run);
      list.innerHTML = visible
        .map((t) => {
          const isSelected = t.id === ui.selectedTestId;
          const details = isSelected
            ? '<div class="details">' +
              (t.expected
                ? '<div class="diff-grid">' +
                  '<div class="diff-label">Expected</div><div class="diff-expected">' + escapeHtml(t.expected) + '</div>' +
                  '<div class="diff-label">Received</div><div class="diff-received">' + escapeHtml(t.received) + '</div>' +
                  '</div>'
                : "") +
              (t.stack ? '<pre class="stack">' + escapeHtml(t.stack) + '</pre>' : "") +
              '<div class="detail-actions">' +
              '<span class="job-label">' + escapeHtml(t.job) + ' · ' + escapeHtml(t.file) + ':' + t.line + '</span>' +
              (t.status !== "passed"
                ? '<button class="fix-btn" type="button" data-fix-id="' + escapeHtml(t.id) + '">Ask agent to fix</button>'
                : "") +
              '</div>' +
              '</div>'
            : "";

          return (
            '<div class="card' + (isSelected ? " selected" : "") + '" data-test-id="' + escapeHtml(t.id) + '">' +
            '<button class="card-header" type="button" data-toggle-id="' + escapeHtml(t.id) + '">' +
            '<span class="status-tag status-' + escapeHtml(t.status) + '">' + escapeHtml(t.status) + '</span>' +
            '<div class="test-info">' +
            '<div class="test-name">' + escapeHtml(t.name) + '</div>' +
            '<div class="test-suite">' + escapeHtml(t.suite) + ' · ' + escapeHtml(t.file) + ':' + t.line + '</div>' +
            '</div>' +
            '<span class="duration">' + t.durationMs + 'ms</span>' +
            '</button>' +
            details +
            '</div>'
          );
        })
        .join("");

      list.querySelectorAll("[data-toggle-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.dataset.toggleId;
          ui.selectedTestId = ui.selectedTestId === id ? null : id;
          render();
        });
      });

      list.querySelectorAll("[data-fix-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const test = run.tests.find((item) => item.id === btn.dataset.fixId);
          if (!test) return;
          const prompt =
            'Fix the failing GitHub Actions test "' + test.name + '" in ' + test.file + ":" + test.line +
            " (CI run #" + run.id + "). Expected " + test.expected + " but received " + test.received + ".";
          window.site.host.suggestPrompt(prompt, { label: "Fix CI failure: " + test.file + ":" + test.line });
        });
      });
    }

    async function loadRuns() {
      const resp = await fetch("/api/runs");
      const data = await resp.json();
      if (!resp.ok) {
        document.getElementById("commitMsg").textContent = data.error;
        return;
      }
      ui.runs = data.runs;
      if (!ui.runId && ui.runs.length > 0) {
        ui.runId = ui.runs[0].id;
      }
      render();
    }

    document.getElementById("runSelect").addEventListener("change", (e) => {
      ui.runId = e.target.value;
      ui.selectedTestId = null;
      render();
    });

    document.querySelectorAll(".pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        ui.filter = btn.dataset.filter;
        render();
      });
    });

    document.getElementById("searchInput").addEventListener("input", (e) => {
      ui.query = e.target.value;
      render();
    });

    document.getElementById("rerunBtn").addEventListener("click", async () => {
      const run = currentRun();
      if (!run) return;
      const resp = await fetch("/api/runs/" + encodeURIComponent(run.id) + "/rerun", { method: "POST" });
      const data = await resp.json();
      if (!resp.ok) return showAgentActivity(data.error);
      ui.runs = data.runs;
      render();
    });

    // The tools the thread's agent sees.
    {
      document.modelContext.registerTool({
        name: "list_runs",
        description: "List GitHub Actions CI workflow runs and pass/fail/flaky test counts.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
        execute: async () => {
          showAgentActivity("Agent called list_runs()");
          return {
            selectedRunId: ui.runId,
            runs: ui.runs.map((r) => ({
              id: r.id,
              repo: r.repo,
              pr: r.pr,
              branch: r.branch,
              commit: r.commit,
              status: r.status,
              failed: r.tests.filter((t) => t.status === "failed").length,
              flaky: r.tests.filter((t) => t.status === "flaky").length,
              passed: r.tests.filter((t) => t.status === "passed").length,
            })),
          };
        },
      });

      document.modelContext.registerTool({
        name: "filter_tests",
        description: "Filter displayed CI test results by status (all, failed, flaky, passed) and optional search query.",
        inputSchema: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["all", "failed", "flaky", "passed"] },
            query: { type: "string" },
          },
        },
        execute: async ({ status, query } = {}) => {
          if (status) ui.filter = status;
          if (typeof query === "string") {
            ui.query = query;
            document.getElementById("searchInput").value = query;
          }
          showAgentActivity("Agent filtered tests → status=" + ui.filter + (ui.query ? ' query="' + ui.query + '"' : ""));
          render();
          const run = currentRun();
          const visible = filteredTests(run);
          return {
            runId: run?.id,
            filter: ui.filter,
            query: ui.query,
            count: visible.length,
            tests: visible.map((t) => ({ id: t.id, name: t.name, status: t.status, file: t.file, line: t.line })),
          };
        },
      });

      document.modelContext.registerTool({
        name: "inspect_failure",
        description: "Expand and inspect a failing or flaky test by testId or name substring, returning assertion diff and stack trace.",
        inputSchema: {
          type: "object",
          properties: {
            testId: { type: "string", description: "Test ID (e.g. t-eviction) or substring of the test name." },
          },
          required: ["testId"],
        },
        execute: async ({ testId }) => {
          const run = currentRun();
          const needle = String(testId || "").toLowerCase();
          const match =
            run?.tests.find((t) => t.id.toLowerCase() === needle) ||
            run?.tests.find((t) => t.name.toLowerCase().includes(needle)) ||
            run?.tests.find((t) => t.status === "failed");
          if (!match) {
            return { error: "Test not found" };
          }
          if (ui.filter !== "all" && match.status !== ui.filter) {
            ui.filter = "all";
          }
          ui.selectedTestId = match.id;
          showAgentActivity("Agent inspecting " + match.file + ":" + match.line);
          render();
          const el = document.querySelector('[data-test-id="' + match.id + '"]');
          el?.scrollIntoView({ behavior: "smooth", block: "center" });
          return {
            runId: run.id,
            repo: run.repo,
            pr: run.pr,
            test: match,
          };
        },
      });

      document.modelContext.registerTool({
        name: "rerun_failed_jobs",
        description: "Trigger a GitHub Actions re-run of failed jobs for the active CI run.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const run = currentRun();
          if (!run) return { error: "No active run" };
          const resp = await fetch("/api/runs/" + encodeURIComponent(run.id) + "/rerun", { method: "POST" });
          const data = await resp.json();
          if (!resp.ok) throw new Error(data.error);
          ui.runs = data.runs;
          showAgentActivity("Agent triggered rerun for CI #" + run.id);
          render();
          return { ok: true, runId: run.id };
        },
      });
    }

    loadRuns();
  </script>
</body>
</html>`;

async function rerunOnGitHub(repo, runId) {
  const run = (await fetchGitHubRuns(repo)).find((entry) => entry.id === runId);
  if (!run) throw new Error(`Run #${runId} is not among the latest runs.`);
  await execFileAsync("gh", [
    "api",
    "--method",
    "POST",
    `repos/${repo}/actions/runs/${run.githubId}/rerun-failed-jobs`,
  ]);
  return fetchGitHubRuns(repo);
}

function rerunSample(runId) {
  const run = state.runs.find((entry) => entry.id === runId);
  for (const test of run?.tests ?? []) {
    if (test.status !== "flaky") continue;
    test.status = "passed";
    test.durationMs = 114;
  }
  return state.runs;
}

async function sendJson(res, load) {
  const json = { "content-type": "application/json" };
  try {
    const runs = await load();
    res.writeHead(200, json).end(JSON.stringify({ runs }));
  } catch (error) {
    res.writeHead(502, json).end(JSON.stringify({ error: String(error.stderr || error.message) }));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}`);

  if (url.pathname === "/api/runs" && req.method === "GET") {
    return sendJson(res, () => (GITHUB_REPO ? fetchGitHubRuns(GITHUB_REPO) : state.runs));
  }

  const rerunMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/rerun$/);
  if (rerunMatch && req.method === "POST") {
    const runId = decodeURIComponent(rerunMatch[1]);
    return sendJson(res, () =>
      GITHUB_REPO ? rerunOnGitHub(GITHUB_REPO, runId) : rerunSample(runId),
    );
  }

  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(HTML);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`GitHub CI Test Results side panel listening on http://${HOST}:${actualPort}`);
});
