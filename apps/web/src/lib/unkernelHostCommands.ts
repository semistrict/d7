import type { CommandsOption, HostCommandContext } from "unkernel-web";

export interface BrokerTokenSnapshot {
  readonly brokerOrigin: string;
  readonly brokerToken: string;
  readonly repoFullName: string | null;
  readonly expiresAt: number;
}

export interface DockyardHostCommandsOptions {
  readonly getBrokerToken: () => Promise<BrokerTokenSnapshot>;
  readonly getDefaultRepo: () => string | null;
}

interface GhApiResult {
  readonly status: number;
  readonly body: string;
  readonly headers?: Record<string, string>;
}

async function callGhApi(
  broker: BrokerTokenSnapshot,
  input: {
    readonly method?: string;
    readonly path: string;
    readonly repo?: string | null;
    readonly headers?: ReadonlyArray<string>;
    readonly body?: string;
  },
): Promise<GhApiResult> {
  const res = await fetch(`${broker.brokerOrigin}/_sandbox-broker/gh-api`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${broker.brokerToken}`,
    },
    body: JSON.stringify({
      method: input.method ?? "GET",
      path: input.path,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.headers && input.headers.length > 0 ? { headers: input.headers } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    }),
  });
  const parsed = (await res.json().catch(() => ({}))) as {
    status?: number;
    body?: string;
    headers?: Record<string, string>;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(parsed.error ?? `Dockyard GitHub broker failed (HTTP ${res.status})`);
  }
  return {
    status: parsed.status ?? 200,
    body: parsed.body ?? "",
    ...(parsed.headers ? { headers: parsed.headers } : {}),
  };
}

function parseFlagArgs(args: ReadonlyArray<string>): {
  readonly positionals: string[];
  readonly flags: Map<string, string[]>;
} {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const addFlag = (k: string, v: string) => {
    const arr = flags.get(k) ?? [];
    arr.push(v);
    flags.set(k, arr);
  };
  const VALUE_FLAGS = new Set([
    "-X",
    "--method",
    "-H",
    "--header",
    "-R",
    "--repo",
    "-f",
    "-F",
    "--field",
    "--raw-field",
    "--state",
    "--limit",
    "-L",
    "--title",
    "-t",
    "--body",
    "-b",
    "--base",
    "-B",
    "--head",
    "--json",
    "--jq",
    "--input",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    const eqIdx = a.startsWith("-") ? a.indexOf("=") : -1;
    if (eqIdx > 0) {
      addFlag(a.slice(0, eqIdx), a.slice(eqIdx + 1));
      continue;
    }
    if (VALUE_FLAGS.has(a) && i + 1 < args.length) {
      addFlag(a, args[++i]!);
      continue;
    }
    if (a.startsWith("-")) {
      addFlag(a, "true");
      continue;
    }
    positionals.push(a);
  }
  return { positionals, flags };
}

function firstFlag(flags: Map<string, string[]>, ...names: string[]): string | undefined {
  for (const name of names) {
    const vals = flags.get(name);
    if (vals && vals.length > 0) return vals[0];
  }
  return undefined;
}

function resolveTargetRepo(
  flags: Map<string, string[]>,
  ctx: HostCommandContext,
  fallbackRepo: string | null,
): string | null {
  return (
    firstFlag(flags, "-R", "--repo")?.trim() ||
    ctx.env.DOCKYARD_REPO?.trim() ||
    ctx.env.GH_REPO?.trim() ||
    fallbackRepo
  );
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function writeStreamText(
  stream: WritableStream<Uint8Array | string>,
  text: string,
): Promise<void> {
  if (!text) return;
  const writer = stream.getWriter();
  try {
    await writer.write(text);
  } finally {
    writer.releaseLock();
  }
}

/**
 * Creates `unkernel` host commands (`gh` and `git-credential-dockyard`) mounted at `/run/kw/bin/*`
 * so git and GitHub CLI work inside the browser VM with zero GitHub tokens ever touching guest memory or disk.
 */
export function createDockyardHostCommands(opts: DockyardHostCommandsOptions): CommandsOption {
  const gitCredentialDockyard = async (ctx: HostCommandContext): Promise<number> => {
    const action = ctx.args[0] ?? "get";
    if (action !== "get") {
      return 0;
    }
    const stdinText = await readStreamText(ctx.stdin);
    const broker = await opts.getBrokerToken();
    const res = await fetch(`${broker.brokerOrigin}/_sandbox-broker/git-credential`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Authorization: `Bearer ${broker.brokerToken}`,
      },
      body: stdinText,
    });
    if (res.status === 204) {
      return 0;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => `HTTP ${res.status}`);
      await writeStreamText(ctx.stderr, `git-credential-dockyard: ${errText}\n`);
      return 1;
    }
    const credText = await res.text();
    if (credText) {
      await writeStreamText(ctx.stdout, credText);
    }
    return 0;
  };

  const ghCommand = async (ctx: HostCommandContext): Promise<number> => {
    const argv = ctx.args;
    const out = (text: string) => writeStreamText(ctx.stdout, text);
    const errOut = (text: string) => writeStreamText(ctx.stderr, text);
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
      await out(
        "Dockyard 7 zero-secret gh (unkernel host command)\n" +
          "Supported: gh auth status | gh api <path> | gh repo view | gh pr <list|view|diff|checks|create> | gh issue <list|view|create|comment> | gh run <list|view>\n",
      );
      return 0;
    }
    if (argv[0] === "--version" || argv[0] === "version") {
      await out("gh version 2.65.0-dockyard-unkernel\n");
      return 0;
    }

    const broker = await opts.getBrokerToken();
    const defaultRepo = broker.repoFullName ?? opts.getDefaultRepo();
    const group = argv[0]!;
    const sub = argv[1] ?? "";
    const rest = argv.slice(group === "api" ? 1 : 2);
    const { positionals, flags } = parseFlagArgs(rest);

    try {
      if (group === "auth") {
        if (sub === "status") {
          const res = await fetch(`${broker.brokerOrigin}/_sandbox-broker/gh-auth-status`, {
            method: "GET",
            credentials: "same-origin",
            headers: { Authorization: `Bearer ${broker.brokerToken}` },
          });
          const data = (await res.json().catch(() => ({}))) as {
            authenticated?: boolean;
            githubLogin?: string | null;
            repo?: string | null;
            source?: string;
            error?: string;
          };
          if (!res.ok) {
            await errOut(`gh auth status failed: ${data.error ?? `HTTP ${res.status}`}\n`);
            return 1;
          }
          if (!data.authenticated) {
            await errOut(
              "Not logged in to GitHub. Connect GitHub in Dockyard 7 (Add GitHub repository or org settings).\n",
            );
            return 1;
          }
          await out(
            `github.com\n` +
              `  ✓ Logged in via Dockyard zero-secret broker (${data.source ?? "broker"})\n` +
              (data.githubLogin ? `  - Account: @${data.githubLogin}\n` : "") +
              (data.repo ? `  - Scoped repo: ${data.repo}\n` : "") +
              `  - Token storage: server-side only (never written to VM disk)\n`,
          );
          return 0;
        }
        await errOut(`gh auth ${sub}: managed automatically by Dockyard 7 broker.\n`);
        return 1;
      }

      if (group === "api") {
        const endpoint = positionals[0];
        if (!endpoint) {
          await errOut("Usage: gh api <endpoint> [-X METHOD] [-H Header:Val] [-f k=v]\n");
          return 1;
        }
        const repo = resolveTargetRepo(flags, ctx, defaultRepo);
        const method = (
          firstFlag(flags, "-X", "--method") ??
          (flags.has("-f") || flags.has("-F") || flags.has("--field") || flags.has("--raw-field")
            ? "POST"
            : "GET")
        ).toUpperCase();
        const headers = [...(flags.get("-H") ?? []), ...(flags.get("--header") ?? [])];
        const fields: Record<string, unknown> = {};
        let hasFields = false;
        for (const raw of [...(flags.get("-f") ?? []), ...(flags.get("--raw-field") ?? [])]) {
          const eq = raw.indexOf("=");
          if (eq > 0) {
            fields[raw.slice(0, eq)] = raw.slice(eq + 1);
            hasFields = true;
          }
        }
        for (const raw of [...(flags.get("-F") ?? []), ...(flags.get("--field") ?? [])]) {
          const eq = raw.indexOf("=");
          if (eq > 0) {
            const k = raw.slice(0, eq);
            const v = raw.slice(eq + 1);
            if (v === "true") fields[k] = true;
            else if (v === "false") fields[k] = false;
            else if (v === "null") fields[k] = null;
            else if (/^-?\d+(\.\d+)?$/.test(v)) fields[k] = Number(v);
            else fields[k] = v;
            hasFields = true;
          }
        }
        const resolvedEndpoint = repo
          ? endpoint
              .replaceAll("{owner}", repo.split("/")[0] ?? "")
              .replaceAll("{repo}", repo.split("/")[1] ?? "")
          : endpoint;
        const body = hasFields ? JSON.stringify(fields) : undefined;
        const res = await callGhApi(broker, {
          method,
          path: resolvedEndpoint,
          repo,
          headers,
          ...(body !== undefined ? { body } : {}),
        });
        if (res.body) {
          await out(res.body.endsWith("\n") ? res.body : `${res.body}\n`);
        }
        return res.status >= 200 && res.status < 300 ? 0 : 1;
      }

      const repo = resolveTargetRepo(flags, ctx, defaultRepo);
      if (!repo) {
        await errOut("Could not determine GitHub repository (pass -R owner/repo).\n");
        return 1;
      }

      if (group === "repo" && sub === "view") {
        const target = positionals[0] || repo;
        const res = await callGhApi(broker, { path: `/repos/${target}`, repo: target });
        if (res.status >= 400) {
          await errOut(`${res.body}\n`);
          return 1;
        }
        if (flags.has("--json")) {
          await out(`${res.body}\n`);
          return 0;
        }
        const data = JSON.parse(res.body) as {
          full_name?: string;
          description?: string | null;
          default_branch?: string;
          private?: boolean;
          html_url?: string;
        };
        await out(
          `${data.full_name ?? target} (${data.private ? "private" : "public"})\n` +
            `default branch: ${data.default_branch ?? "main"}\n` +
            (data.description ? `${data.description}\n` : "") +
            (data.html_url ? `${data.html_url}\n` : ""),
        );
        return 0;
      }

      if (group === "pr") {
        if (sub === "list") {
          const state = firstFlag(flags, "--state") ?? "open";
          const limit = firstFlag(flags, "--limit", "-L") ?? "20";
          const res = await callGhApi(broker, {
            path: `/repos/${repo}/pulls?state=${encodeURIComponent(state)}&per_page=${encodeURIComponent(limit)}`,
            repo,
          });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          if (flags.has("--json")) {
            await out(`${res.body}\n`);
            return 0;
          }
          const items = JSON.parse(res.body) as Array<{
            number: number;
            title: string;
            state: string;
            head?: { ref?: string };
            user?: { login?: string };
          }>;
          const lines = items.map(
            (pr) =>
              `#${pr.number}\t${pr.title}\t${pr.head?.ref ?? ""}\t${pr.state.toUpperCase()}\t@${pr.user?.login ?? ""}`,
          );
          await out(lines.length ? `${lines.join("\n")}\n` : "No pull requests match.\n");
          return 0;
        }
        if (sub === "view" && positionals[0]) {
          const num = positionals[0].replace(/^#/, "");
          const res = await callGhApi(broker, { path: `/repos/${repo}/pulls/${num}`, repo });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          if (flags.has("--json")) {
            await out(`${res.body}\n`);
            return 0;
          }
          const pr = JSON.parse(res.body) as {
            number: number;
            title: string;
            state: string;
            html_url?: string;
            body?: string | null;
            user?: { login?: string };
            head?: { ref?: string };
            base?: { ref?: string };
          };
          await out(
            `#${pr.number} ${pr.title}\n` +
              `${pr.state.toUpperCase()} · @${pr.user?.login ?? ""} · ${pr.head?.ref ?? ""} -> ${pr.base?.ref ?? ""}\n` +
              (pr.html_url ? `${pr.html_url}\n` : "") +
              (pr.body ? `\n${pr.body}\n` : ""),
          );
          return 0;
        }
        if (sub === "diff" && positionals[0]) {
          const num = positionals[0].replace(/^#/, "");
          const res = await callGhApi(broker, {
            path: `/repos/${repo}/pulls/${num}`,
            repo,
            headers: ["Accept: application/vnd.github.v3.diff"],
          });
          await out(res.body);
          return res.status < 400 ? 0 : 1;
        }
        if (sub === "checks" && positionals[0]) {
          const num = positionals[0].replace(/^#/, "");
          const prRes = await callGhApi(broker, { path: `/repos/${repo}/pulls/${num}`, repo });
          if (prRes.status >= 400) {
            await errOut(`${prRes.body}\n`);
            return 1;
          }
          const pr = JSON.parse(prRes.body) as { head?: { sha?: string } };
          const sha = pr.head?.sha;
          if (!sha) {
            await errOut("PR head SHA not found.\n");
            return 1;
          }
          const chkRes = await callGhApi(broker, {
            path: `/repos/${repo}/commits/${sha}/check-runs`,
            repo,
          });
          if (flags.has("--json")) {
            await out(`${chkRes.body}\n`);
            return chkRes.status < 400 ? 0 : 1;
          }
          const parsed = JSON.parse(chkRes.body) as {
            check_runs?: Array<{ name: string; status: string; conclusion: string | null }>;
          };
          const lines = (parsed.check_runs ?? []).map(
            (c) => `${c.name}\t${c.conclusion ?? c.status}`,
          );
          await out(lines.length ? `${lines.join("\n")}\n` : "No check runs reported.\n");
          return 0;
        }
        if (sub === "create") {
          const title = firstFlag(flags, "--title", "-t");
          const body = firstFlag(flags, "--body", "-b") ?? "";
          const base = firstFlag(flags, "--base", "-B") ?? "main";
          const head = firstFlag(flags, "--head");
          if (!title || !head) {
            await errOut(
              "Usage: gh pr create --title <title> --head <branch> [--base main] [--body <text>]\n",
            );
            return 1;
          }
          const res = await callGhApi(broker, {
            method: "POST",
            path: `/repos/${repo}/pulls`,
            repo,
            body: JSON.stringify({ title, body, base, head }),
          });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          const created = JSON.parse(res.body) as { html_url?: string };
          await out(`${created.html_url ?? res.body}\n`);
          return 0;
        }
      }

      if (group === "issue") {
        if (sub === "list") {
          const state = firstFlag(flags, "--state") ?? "open";
          const limit = firstFlag(flags, "--limit", "-L") ?? "20";
          const res = await callGhApi(broker, {
            path: `/repos/${repo}/issues?state=${encodeURIComponent(state)}&per_page=${encodeURIComponent(limit)}`,
            repo,
          });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          if (flags.has("--json")) {
            await out(`${res.body}\n`);
            return 0;
          }
          const items = (
            JSON.parse(res.body) as Array<{
              number: number;
              title: string;
              state: string;
              pull_request?: unknown;
            }>
          ).filter((i) => !i.pull_request);
          const lines = items.map((i) => `#${i.number}\t${i.title}\t${i.state.toUpperCase()}`);
          await out(lines.length ? `${lines.join("\n")}\n` : "No issues match.\n");
          return 0;
        }
        if (sub === "view" && positionals[0]) {
          const num = positionals[0].replace(/^#/, "");
          const res = await callGhApi(broker, { path: `/repos/${repo}/issues/${num}`, repo });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          if (flags.has("--json")) {
            await out(`${res.body}\n`);
            return 0;
          }
          const issue = JSON.parse(res.body) as {
            number: number;
            title: string;
            state: string;
            html_url?: string;
            body?: string | null;
          };
          await out(
            `#${issue.number} ${issue.title}\n${issue.state.toUpperCase()}\n` +
              (issue.html_url ? `${issue.html_url}\n` : "") +
              (issue.body ? `\n${issue.body}\n` : ""),
          );
          return 0;
        }
        if (sub === "create") {
          const title = firstFlag(flags, "--title", "-t");
          const body = firstFlag(flags, "--body", "-b") ?? "";
          if (!title) {
            await errOut("Usage: gh issue create --title <title> [--body <text>]\n");
            return 1;
          }
          const res = await callGhApi(broker, {
            method: "POST",
            path: `/repos/${repo}/issues`,
            repo,
            body: JSON.stringify({ title, body }),
          });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          const created = JSON.parse(res.body) as { html_url?: string };
          await out(`${created.html_url ?? res.body}\n`);
          return 0;
        }
        if (sub === "comment" && positionals[0]) {
          const num = positionals[0].replace(/^#/, "");
          const body = firstFlag(flags, "--body", "-b");
          if (!body) {
            await errOut("Usage: gh issue comment <number> --body <text>\n");
            return 1;
          }
          const res = await callGhApi(broker, {
            method: "POST",
            path: `/repos/${repo}/issues/${num}/comments`,
            repo,
            body: JSON.stringify({ body }),
          });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          const created = JSON.parse(res.body) as { html_url?: string };
          await out(`${created.html_url ?? res.body}\n`);
          return 0;
        }
      }

      if (group === "run") {
        if (sub === "list") {
          const limit = firstFlag(flags, "--limit", "-L") ?? "10";
          const res = await callGhApi(broker, {
            path: `/repos/${repo}/actions/runs?per_page=${encodeURIComponent(limit)}`,
            repo,
          });
          if (res.status >= 400) {
            await errOut(`${res.body}\n`);
            return 1;
          }
          if (flags.has("--json")) {
            await out(`${res.body}\n`);
            return 0;
          }
          const data = JSON.parse(res.body) as {
            workflow_runs?: Array<{
              id: number;
              name: string;
              status: string;
              conclusion: string | null;
              head_branch: string;
            }>;
          };
          const lines = (data.workflow_runs ?? []).map(
            (r) => `${r.id}\t${r.name}\t${r.head_branch}\t${r.conclusion ?? r.status}`,
          );
          await out(lines.length ? `${lines.join("\n")}\n` : "No workflow runs found.\n");
          return 0;
        }
        if (sub === "view" && positionals[0]) {
          const res = await callGhApi(broker, {
            path: `/repos/${repo}/actions/runs/${positionals[0]}`,
            repo,
          });
          await out(`${res.body}\n`);
          return res.status < 400 ? 0 : 1;
        }
      }

      await errOut(
        `Unsupported gh subcommand: gh ${argv.join(" ")}\nTip: use \`gh api <path>\` for any GitHub REST endpoint.\n`,
      );
      return 1;
    } catch (err) {
      await errOut(`gh error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  };

  return {
    "git-credential-dockyard": gitCredentialDockyard,
    gh: ghCommand,
  };
}
