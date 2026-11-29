#!/usr/bin/env node
/**
 * Hotbed-style zero-disk-secret `gh` CLI shim for Dockyard 7 sandboxes.
 * Proxies GitHub REST API calls through the Worker sandbox broker (`OrgDO.proxyGitHubAPI`)
 * using the short-lived per-turn `DOCKYARD_BROKER_TOKEN` so raw GitHub tokens never touch disk.
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

function loadBrokerEnv() {
  let url = process.env.DOCKYARD_BROKER_URL ?? "";
  let token = process.env.DOCKYARD_BROKER_TOKEN ?? "";
  try {
    const raw = NodeFS.readFileSync("/tmp/dockyard-broker.env", "utf8");
    for (const line of raw.split("\n")) {
      const m = /^export\s+([A-Z0-9_]+)='([^']*)'/.exec(line.trim());
      if (!m) continue;
      if (m[1] === "DOCKYARD_BROKER_URL" && m[2]) url = m[2];
      if (m[1] === "DOCKYARD_BROKER_TOKEN" && m[2]) token = m[2];
    }
  } catch {
    // fall back to process.env
  }
  return { url, token };
}

const { url: brokerUrl, token: brokerToken } = loadBrokerEnv();

if (!brokerUrl || !brokerToken) {
  console.error("gh (dockyard7): DOCKYARD_BROKER_URL / DOCKYARD_BROKER_TOKEN not set");
  process.exit(1);
}

function inferRepoFromGit() {
  if (process.env.DOCKYARD_REPO) return process.env.DOCKYARD_REPO;
  try {
    const remote = NodeChildProcess.execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(remote);
    if (m?.[1]) return m[1];
  } catch {
    // ignore
  }
  return "";
}

async function brokerApi(input) {
  const res = await fetch(`${brokerUrl}/_sandbox-broker/gh-api`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${brokerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // plain text
  }
  if (!res.ok) {
    console.error(parsed?.error || text || `HTTP ${res.status}`);
    process.exit(1);
  }
  return parsed;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    console.log(
      "gh (dockyard7 shim): supports `gh auth status`, `gh api <path>`, `gh repo view`, `gh pr list/view`, `gh issue list/view`",
    );
    return;
  }

  if (args[0] === "--version") {
    console.log("gh version 2.60.0-dockyard7-shim");
    return;
  }

  if (args[0] === "auth" && args[1] === "token") {
    const repo = inferRepoFromGit();
    const res = await fetch(`${brokerUrl}/_sandbox-broker/git-credential`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${brokerToken}`,
        "Content-Type": "text/plain; charset=utf-8",
      },
      body: repo
        ? `protocol=https\nhost=github.com\npath=${repo}\n`
        : "protocol=https\nhost=github.com\n",
    });
    if (res.status !== 200) {
      process.exit(1);
    }
    const text = await res.text();
    const match = /^password=(.+)$/m.exec(text);
    if (!match?.[1]) {
      process.exit(1);
    }
    process.stdout.write(`${match[1].trim()}\n`);
    return;
  }

  if (args[0] === "auth" && args[1] === "status") {
    const res = await fetch(`${brokerUrl}/_sandbox-broker/gh-auth-status`, {
      headers: { Authorization: `Bearer ${brokerToken}` },
    });
    const data = await res.json();
    if (!res.ok) {
      console.error(data?.error || `HTTP ${res.status}`);
      process.exit(1);
    }
    console.log("github.com");
    console.log(`  ✓ Logged in via Dockyard 7 broker (${data.source || "hotbed-style"})`);
    if (data.repo) console.log(`  - Active repo: ${data.repo}`);
    return;
  }

  if (args[0] === "api") {
    let method = "GET";
    let apiPath = "";
    const headers = [];
    const fields = {};
    let hasFields = false;
    let explicitRepo = "";

    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if ((a === "-X" || a === "--method") && args[i + 1]) {
        method = args[++i].toUpperCase();
      } else if ((a === "-H" || a === "--header") && args[i + 1]) {
        headers.push(args[++i]);
      } else if ((a === "-R" || a === "--repo") && args[i + 1]) {
        explicitRepo = args[++i];
      } else if (
        (a === "-f" || a === "-F" || a === "--raw-field" || a === "--field") &&
        args[i + 1]
      ) {
        const kv = args[++i];
        const eq = kv.indexOf("=");
        if (eq > 0) {
          fields[kv.slice(0, eq)] = kv.slice(eq + 1);
          hasFields = true;
        }
      } else if (!a.startsWith("-") && !apiPath) {
        apiPath = a;
      }
    }

    const repo = explicitRepo || inferRepoFromGit();
    const [owner = "", name = ""] = repo.split("/");
    apiPath = apiPath.replaceAll("{owner}", owner).replaceAll("{repo}", name);
    if (!apiPath.startsWith("/")) apiPath = `/${apiPath}`;
    if (hasFields && method === "GET") method = "POST";

    const resp = await brokerApi({
      method,
      path: apiPath,
      repo,
      headers,
      body: hasFields ? JSON.stringify(fields) : undefined,
    });
    process.stdout.write(resp.body ?? "");
    if (resp.body && !resp.body.endsWith("\n")) process.stdout.write("\n");
    if (resp.statusCode >= 400) process.exit(1);
    return;
  }

  if (args[0] === "repo" && args[1] === "view") {
    const repo = args[2] && !args[2].startsWith("-") ? args[2] : inferRepoFromGit();
    if (!repo) {
      console.error("Could not determine GitHub repository.");
      process.exit(1);
    }
    const resp = await brokerApi({ method: "GET", path: `/repos/${repo}`, repo });
    const data = JSON.parse(resp.body);
    console.log(`${data.full_name} (${data.private ? "private" : "public"})`);
    if (data.description) console.log(data.description);
    console.log(`default branch: ${data.default_branch}`);
    return;
  }

  if ((args[0] === "pr" || args[0] === "issue") && args[1] === "list") {
    const repo = inferRepoFromGit();
    const endpoint =
      args[0] === "pr"
        ? `/repos/${repo}/pulls?state=open&per_page=20`
        : `/repos/${repo}/issues?state=open&per_page=20`;
    const resp = await brokerApi({ method: "GET", path: endpoint, repo });
    const items = JSON.parse(resp.body);
    for (const item of items) {
      console.log(`#${item.number}\t${item.title}\t@${item.user?.login ?? ""}`);
    }
    return;
  }

  if ((args[0] === "pr" || args[0] === "issue") && args[1] === "view" && args[2]) {
    const repo = inferRepoFromGit();
    const num = args[2].replace(/^#/, "");
    const endpoint =
      args[0] === "pr" ? `/repos/${repo}/pulls/${num}` : `/repos/${repo}/issues/${num}`;
    const resp = await brokerApi({ method: "GET", path: endpoint, repo });
    const item = JSON.parse(resp.body);
    console.log(`#${item.number} ${item.title} [${item.state}]`);
    if (item.body) console.log(`\n${item.body}`);
    return;
  }

  console.error(
    `gh (dockyard7 shim): unsupported subcommand '${args.join(" ")}'. Use \`gh api <path>\`.`,
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
