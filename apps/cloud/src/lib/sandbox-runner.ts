import {
  type SandboxPersistenceStatus,
  type SandboxPersistResult,
} from "../durable-objects/sandbox-vm-do.ts";
import { sandboxVmStub, threadComputeStub, type AppEnv } from "../env.ts";

export {
  hubIdForOrg,
  hubIdForUserOrg,
  isDurablePiSandboxId,
  vmIdForDurablePiThread,
  vmIdForProviderProbe,
  vmIdForRepoBase,
  vmIdForThread,
  vmIdForUserOrg,
} from "./sandbox-ids.ts";

export async function persistSandboxState(
  env: AppEnv,
  sandboxId: string,
  workspaceDir?: string,
): Promise<SandboxPersistResult> {
  return threadComputeStub(env, sandboxId).persistState({
    ...(workspaceDir ? { workspaceDir } : {}),
    takeSnapshot: true,
  });
}

export async function getSandboxPersistenceStatus(
  env: AppEnv,
  sandboxId: string,
): Promise<SandboxPersistenceStatus> {
  return threadComputeStub(env, sandboxId).getPersistenceStatus();
}

export async function forceSnapshotAndDestroySandbox(
  env: AppEnv,
  sandboxId: string,
  workspaceDir?: string,
): Promise<SandboxPersistResult> {
  return threadComputeStub(env, sandboxId).forceSnapshotAndDestroy(
    workspaceDir ? { workspaceDir } : undefined,
  );
}

export async function forceDestroySandboxOnly(env: AppEnv, sandboxId: string): Promise<void> {
  await threadComputeStub(env, sandboxId).forceDestroyOnly();
}

export async function clearSandboxSnapshotOnly(env: AppEnv, sandboxId: string): Promise<void> {
  await threadComputeStub(env, sandboxId).clearSnapshotOnly();
}

export async function runSandboxExec(
  env: AppEnv,
  sandboxId: string,
  argv: readonly [string, ...string[]],
  options?: {
    readonly orgId?: string;
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly timeout?: number;
  },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  return threadComputeStub(env, sandboxId).execOutput(argv, {
    ...(options?.orgId ? { orgId: options.orgId } : {}),
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    ...(options?.env ? { env: options.env } : {}),
    ...(options?.timeout ? { timeoutMs: options.timeout } : {}),
  });
}

function authSandboxIdForOrgUser(orgId: string, userId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-12);
  const cleanUser = userId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  return `dy7-auth-${cleanOrg}-${cleanUser}`.toLowerCase();
}

const ANTIGRAVITY_LOGIN_HELPER_JS = `
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");

const dir = process.argv[2];
const acpDir = path.join(dir, "antigravity-acp");
const tmpDir = path.join(acpDir, "tmp");
fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(acpDir, "settings.json"), JSON.stringify({ auth: { type: "oauth-personal" } }) + "\\n", { mode: 0o600 });

const env = { ...process.env };
delete env.DISPLAY;
delete env.WAYLAND_DISPLAY;
env.GEMINI_HOME = dir;
env.AGY_ACP_FORCE_FILE_STORAGE = "1";
env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
env.PYTHONUNBUFFERED = "1";
env.TMPDIR = tmpDir;
if (fs.existsSync("/etc/ssl/certs/ca-certificates.crt")) {
  env.SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
}

const child = cp.spawn("antigravity", ["acp", "--gemini-dir", dir, "--app-data-dir", "antigravity-acp", "--login"], {
  cwd: dir,
  env,
  stdio: ["pipe", "pipe", "pipe"],
});

let stderrText = "";
let buf = "";
child.stdout.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("https://accounts.google.com/")) {
      fs.writeFileSync(path.join(dir, "url.txt"), trimmed, { mode: 0o600 });
    }
  }
});
child.stderr.on("data", (chunk) => {
  stderrText += chunk.toString("utf8");
  const match = stderrText.match(/https:\\/\\/accounts\\.google\\.com\\/[^\\s"']+/);
  if (match && !fs.existsSync(path.join(dir, "url.txt"))) {
    fs.writeFileSync(path.join(dir, "url.txt"), match[0], { mode: 0o600 });
  }
});

const codePath = path.join(dir, "code.txt");
const poll = setInterval(() => {
  if (fs.existsSync(codePath)) {
    clearInterval(poll);
    const code = fs.readFileSync(codePath, "utf8").trim();
    child.stdin.write(code + "\\n");
    child.stdin.end();
  }
}, 150);

const timeout = setTimeout(() => {
  clearInterval(poll);
  try { child.kill("SIGTERM"); } catch {}
  fs.writeFileSync(path.join(dir, "done.json"), JSON.stringify({ ok: false, error: "Sign-in timed out" }));
  process.exit(1);
}, 10 * 60 * 1000);

child.on("close", (exitCode) => {
  clearInterval(poll);
  clearTimeout(timeout);
  const candidates = ["antigravity-oauth-token", "acp_token.json"];
  const foundFile = candidates.find((name) => fs.existsSync(path.join(acpDir, name)));
  if (exitCode === 0 && foundFile) {
    fs.writeFileSync(path.join(dir, "done.json"), JSON.stringify({ ok: true, tokenFile: foundFile }));
    process.exit(0);
  }
  fs.writeFileSync(
    path.join(dir, "done.json"),
    JSON.stringify({ ok: false, error: stderrText.trim() || ("antigravity --login exited with " + exitCode) }),
  );
  process.exit(1);
});
`;

export async function startAntigravityOAuthInSandbox(params: {
  readonly env: AppEnv;
  readonly orgId: string;
  readonly userId: string;
}): Promise<{ readonly stateId: string; readonly authorizeUrl: string }> {
  const sandboxId = authSandboxIdForOrgUser(params.orgId, params.userId);
  const vm = sandboxVmStub(params.env, sandboxId);
  const stateId = `agy_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  const loginDir = `/tmp/${stateId}`;
  const helperPath = "/tmp/dockyard7-agy-login.cjs";

  await vm.writeFile(helperPath, ANTIGRAVITY_LOGIN_HELPER_JS, { orgId: params.orgId });
  await vm.mkdir(loginDir, { orgId: params.orgId });

  await vm.execOutput(
    ["/bin/bash", "-lc", `nohup node "${helperPath}" "${loginDir}" >/dev/null 2>&1 &`],
    { orgId: params.orgId, timeoutMs: 15_000, markDirty: false },
  );

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const check = await runSandboxExec(
      params.env,
      sandboxId,
      [
        "/bin/bash",
        "-lc",
        `if [ -f "${loginDir}/url.txt" ]; then cat "${loginDir}/url.txt"; elif [ -f "${loginDir}/done.json" ]; then echo "DONE:$(cat "${loginDir}/done.json")"; fi`,
      ],
      { orgId: params.orgId, timeout: 10_000 },
    );
    const out = check.stdout.trim();
    if (out.startsWith("https://accounts.google.com/")) {
      return { stateId, authorizeUrl: out };
    }
    if (out.startsWith("DONE:")) {
      const parsed = JSON.parse(out.slice(5)) as { error?: string };
      throw new Error(parsed.error || "Antigravity Google sign-in failed to start.");
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error("Timed out waiting for Antigravity to generate a Google sign-in URL.");
}

export async function completeAntigravityOAuthInSandbox(params: {
  readonly env: AppEnv;
  readonly orgId: string;
  readonly userId: string;
  readonly stateId: string;
  readonly code: string;
}): Promise<{ readonly tokenJson: string; readonly accountLabel: string }> {
  if (!/^agy_[a-zA-Z0-9]{10,32}$/.test(params.stateId)) {
    throw new Error("Invalid Antigravity sign-in state.");
  }
  const sandboxId = authSandboxIdForOrgUser(params.orgId, params.userId);
  const vm = sandboxVmStub(params.env, sandboxId);
  const loginDir = `/tmp/${params.stateId}`;

  await vm.writeFile(`${loginDir}/code.txt`, `${params.code.trim()}\n`, { orgId: params.orgId });

  const deadline = Date.now() + 30_000;
  try {
    while (Date.now() < deadline) {
      const check = await runSandboxExec(
        params.env,
        sandboxId,
        [
          "/bin/bash",
          "-lc",
          `if [ -f "${loginDir}/done.json" ]; then cat "${loginDir}/done.json"; fi`,
        ],
        { orgId: params.orgId, timeout: 10_000 },
      );
      const out = check.stdout.trim();
      if (out) {
        const status = JSON.parse(out) as { ok?: boolean; error?: string; tokenFile?: string };
        if (!status.ok) {
          throw new Error(status.error || "Antigravity rejected the Google sign-in code.");
        }
        const tokenFile = status.tokenFile || "antigravity-oauth-token";
        const tokenRes = await runSandboxExec(
          params.env,
          sandboxId,
          ["cat", `${loginDir}/antigravity-acp/${tokenFile}`],
          { orgId: params.orgId, timeout: 10_000 },
        );
        const tokenJson = tokenRes.stdout.trim();
        if (!tokenJson) {
          throw new Error(`Antigravity sign-in finished without writing ${tokenFile}.`);
        }
        let accountLabel = "Google OAuth";
        try {
          const parsed = JSON.parse(tokenJson) as { email?: string; account?: string };
          if (typeof parsed.email === "string" && parsed.email) {
            accountLabel = parsed.email;
          }
        } catch {
          // keep default label
        }
        return { tokenJson, accountLabel };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("Timed out verifying Google sign-in code with Antigravity.");
  } finally {
    await vm
      .execOutput(["rm", "-rf", loginDir], { orgId: params.orgId, markDirty: false })
      .catch(() => {});
  }
}
