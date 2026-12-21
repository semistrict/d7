// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-fetch -- standalone Playwright multiplayer E2E harness with no Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

export const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const CLOUD_DIR = NodePath.join(REPO_ROOT, "apps/cloud");
const WEB_DIST_INDEX = NodePath.join(REPO_ROOT, "apps/web/dist/index.html");
const GITEA_SCRIPT = NodePath.join(REPO_ROOT, "scripts/dev-gitea-multiplayer.sh");

export interface GiteaUserCredentials {
  readonly username: string;
  readonly password: string;
  readonly displayName: string;
}

export const GITEA_USERS = {
  alice: {
    username: "alice",
    password: "password123",
    displayName: "Alice Chen",
  },
  bob: {
    username: "bob",
    password: "password123",
    displayName: "Bob Rivera",
  },
  carol: {
    username: "carol",
    password: "password123",
    displayName: "Carol Patel",
  },
} as const satisfies Record<string, GiteaUserCredentials>;

export interface DockyardUserSession {
  readonly label: string;
  readonly user: GiteaUserCredentials;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly apiJson: <T = unknown>(
    path: string,
    init?: { method?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<{ status: number; ok: boolean; data: T }>;
  readonly switchToOrg: (orgSlug: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface LocalLaptopInstance {
  readonly label: string;
  readonly url: string;
  readonly pairingUrl: string;
  readonly homeDir: string;
  readonly workspaceDir: string;
  readonly environmentId: string;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly stop: () => Promise<void>;
}

export interface MultiplayerHarnessOptions {
  readonly headed: boolean;
  readonly skipWebBuild: boolean;
  readonly keepRunning: boolean;
  readonly cloudPort: number;
  readonly giteaPort: number;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

export async function waitUntil<T>(
  description: string,
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 20_000,
  intervalMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await NodeTimersPromises.setTimeout(intervalMs);
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}${suffix}`);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate free TCP port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function isHttpUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2_500) });
    return res.status > 0;
  } catch {
    return false;
  }
}

function runSyncOrThrow(command: string, args: string[], cwd: string): void {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(" ")}`);
  }
}

function stopChild(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export class MultiplayerHarness {
  readonly cloudOrigin: string;
  readonly giteaOrigin: string;
  private browser: Browser | null = null;
  private cloudChild: NodeChildProcess.ChildProcess | null = null;
  private readonly sessions: DockyardUserSession[] = [];
  private readonly laptops: LocalLaptopInstance[] = [];
  private readonly options: MultiplayerHarnessOptions;
  private readonly stopCallbacks: Array<() => void> = [];

  constructor(options: MultiplayerHarnessOptions) {
    this.options = options;
    this.cloudOrigin = `http://localhost:${options.cloudPort}`;
    this.giteaOrigin = `http://127.0.0.1:${options.giteaPort}`;
  }

  async start(): Promise<void> {
    const devVarsPath = NodePath.join(CLOUD_DIR, ".dev.vars.gitea");
    const needWriteDevVars = !NodeFS.existsSync(devVarsPath);
    console.log(`[harness] Ensuring local Gitea (${this.giteaOrigin}) is running and seeded...`);
    runSyncOrThrow(GITEA_SCRIPT, needWriteDevVars ? ["--write-dev-vars"] : [], REPO_ROOT);

    if (!this.options.skipWebBuild || !NodeFS.existsSync(WEB_DIST_INDEX)) {
      console.log("[harness] Building apps/web dist bundle...");
      runSyncOrThrow("pnpm", ["--dir", CLOUD_DIR, "run", "build:web"], REPO_ROOT);
    }

    const cloudAlreadyUp = await isHttpUp(`${this.cloudOrigin}/api/auth/login`);
    if (cloudAlreadyUp) {
      const loginHtml = await fetch(`${this.cloudOrigin}/api/auth/login`).then((r) => r.text());
      if (!loginHtml.includes("Gitea")) {
        throw new Error(
          `Existing server on ${this.cloudOrigin} is not running in Gitea mode. Stop it or pass --cloud-port.`,
        );
      }
      console.log(`[harness] Reusing running Gitea-mode Dockyard Cloud at ${this.cloudOrigin}`);
    } else {
      console.log(
        `[harness] Starting Dockyard Cloud (cf dev --mode gitea) at ${this.cloudOrigin}...`,
      );
      const child = NodeChildProcess.spawn(
        "pnpm",
        [
          "--dir",
          CLOUD_DIR,
          "exec",
          "cf",
          "dev",
          "--mode",
          "gitea",
          "--",
          "--port",
          String(this.options.cloudPort),
          "--strictPort",
        ],
        {
          cwd: REPO_ROOT,
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
        },
      );
      this.cloudChild = child;
      let bootLogs = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        bootLogs += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        bootLogs += chunk.toString();
      });
      await waitUntil(
        `Dockyard Cloud at ${this.cloudOrigin}/api/auth/login`,
        async () => {
          if (child.exitCode !== null) {
            throw new Error(`cf dev exited early (${child.exitCode}):\n${bootLogs.slice(-2000)}`);
          }
          if (!(await isHttpUp(`${this.cloudOrigin}/api/auth/login`))) return false;
          const res = await fetch(`${this.cloudOrigin}/api/auth/login`);
          if (!res.ok) return false;
          const html = await res.text();
          return html.includes("Gitea");
        },
        45_000,
        300,
      );
      console.log(`[harness] Dockyard Cloud ready at ${this.cloudOrigin}`);
    }

    this.browser = await chromium.launch({
      headless: !this.options.headed,
    });
  }

  async createUserSession(label: string, user: GiteaUserCredentials): Promise<DockyardUserSession> {
    assert(this.browser, "Harness must be started before creating user sessions");
    const context = await this.browser.newContext({
      viewport: { width: 1280, height: 840 },
    });
    const page = await context.newPage();

    console.log(`[session:${label}] Signing in via Gitea OAuth2 as ${user.username}...`);
    await page.goto(`${this.cloudOrigin}/api/auth/login`, { waitUntil: "domcontentloaded" });
    if (page.url().startsWith(this.cloudOrigin)) {
      const startBtn = page.locator("#start-btn");
      await startBtn.waitFor({ state: "visible", timeout: 15_000 });
      const btnText = await startBtn.innerText();
      assert(
        btnText.includes("Sign in with Gitea"),
        `Expected "Sign in with Gitea" button, got "${btnText}"`,
      );
      await startBtn.click();
    }

    await page.waitForURL((u) => u.origin === this.giteaOrigin, { timeout: 15_000 });
    if (page.url().includes("/user/login")) {
      await page.fill('input[name="user_name"]', user.username);
      await page.fill('input[name="password"]', user.password);
      await page.locator("form button.ui.primary.button").first().click();
    }

    await waitUntil(
      `${label} Gitea OAuth consent or redirect back to ${this.cloudOrigin}`,
      async () => {
        const currentUrl = page.url();
        if (currentUrl.startsWith(this.cloudOrigin) && !currentUrl.includes("/api/auth/login")) {
          return true;
        }
        const grantBtn = page.locator(
          'button[name="granted"][value="true"], button:has-text("Authorize Application")',
        );
        if ((await grantBtn.count()) > 0 && (await grantBtn.first().isVisible())) {
          await grantBtn.first().click();
        }
        return false;
      },
      25_000,
      250,
    );

    await waitUntil(
      `${label} hydrated Dockyard 7 workspace`,
      async () => {
        const switcher = page.locator('[data-dockyard-org-switcher="true"]');
        if (await switcher.isVisible().catch(() => false)) {
          return true;
        }
        if (page.url().includes("/welcome")) {
          const startWelcome = page.locator('main button:has-text("Start")').first();
          if (await startWelcome.isVisible().catch(() => false)) {
            await startWelcome.click().catch(() => {});
          }
        }
        return false;
      },
      25_000,
      250,
    );

    const apiJson: DockyardUserSession["apiJson"] = async <T = unknown>(
      path: string,
      init?: { method?: string; body?: unknown; headers?: Record<string, string> },
    ) => {
      return page.evaluate(
        async ({ reqPath, reqInit }) => {
          const headers: Record<string, string> = { ...reqInit?.headers };
          let body: string | undefined;
          if (reqInit?.body !== undefined) {
            headers["Content-Type"] = "application/json";
            body = JSON.stringify(reqInit.body);
          }
          const res = await fetch(reqPath, {
            method: reqInit?.method ?? "GET",
            credentials: "include",
            headers,
            ...(body !== undefined ? { body } : {}),
          });
          const text = await res.text();
          let data: unknown = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = text;
          }
          return { status: res.status, ok: res.ok, data };
        },
        { reqPath: path, reqInit: init },
      ) as Promise<{ status: number; ok: boolean; data: T }>;
    };

    const switchToOrg = async (orgSlug: string) => {
      const ctxRes = await apiJson<{
        activeOrg: { orgId: string; slug: string };
        orgs: Array<{ orgId: string; slug: string; name: string }>;
      }>("/api/dockyard/context");
      assert(ctxRes.ok, `GET /api/dockyard/context failed (${ctxRes.status})`);
      if (ctxRes.data.activeOrg.slug === orgSlug) return;
      const target = ctxRes.data.orgs.find((o) => o.slug === orgSlug);
      assert(
        target,
        `User ${user.username} does not have org "${orgSlug}" (available: ${ctxRes.data.orgs.map((o) => o.slug).join(", ")})`,
      );
      const sw = await apiJson("/api/dockyard/orgs/switch", {
        method: "POST",
        body: { orgId: target.orgId },
      });
      assert(sw.ok, `POST /api/dockyard/orgs/switch to ${orgSlug} failed (${sw.status})`);
      await page.goto(`${this.cloudOrigin}/`, { waitUntil: "domcontentloaded" });
      await page
        .locator('[data-dockyard-org-switcher="true"]')
        .waitFor({ state: "visible", timeout: 20_000 });
      await waitUntil(
        `${label} switched to org ${orgSlug}`,
        async () => {
          const text = await page.locator('[data-dockyard-org-switcher="true"]').innerText();
          return text.toLowerCase().includes(orgSlug.toLowerCase());
        },
        15_000,
      );
    };

    const session: DockyardUserSession = {
      label,
      user,
      context,
      page,
      apiJson,
      switchToOrg,
      close: async () => {
        await context.close();
      },
    };
    this.sessions.push(session);
    return session;
  }

  async startLocalLaptop(label: string): Promise<LocalLaptopInstance> {
    assert(this.browser, "Harness must be started before launching local laptops");
    const port = await getFreePort();
    const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `d7-laptop-${label}-`));
    const workspaceDir = NodePath.join(homeDir, "demo-app");
    NodeFS.mkdirSync(workspaceDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(workspaceDir, "README.md"),
      "# Acme Demo App\n\nCheckout service & Stripe webhooks.\n",
    );
    NodeChildProcess.execFileSync("git", ["init", "-b", "main"], {
      cwd: workspaceDir,
      stdio: "ignore",
    });
    NodeChildProcess.execFileSync("git", ["config", "user.name", "Alice Chen"], {
      cwd: workspaceDir,
      stdio: "ignore",
    });
    NodeChildProcess.execFileSync("git", ["config", "user.email", "alice@acme.local"], {
      cwd: workspaceDir,
      stdio: "ignore",
    });
    NodeChildProcess.execFileSync("git", ["add", "."], { cwd: workspaceDir, stdio: "ignore" });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "init"], {
      cwd: workspaceDir,
      stdio: "ignore",
    });
    const userdataDir = NodePath.join(homeDir, "userdata");
    NodeFS.mkdirSync(userdataDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(userdataDir, "settings.json"),
      JSON.stringify(
        {
          defaultModelSelection: {
            instanceId: "devReplay",
            model: "multi-turn",
          },
          providerInstances: {
            devReplay: {
              displayName: "Replay (dev)",
              driver: "acpRegistry",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [NodePath.join(REPO_ROOT, "apps/server/scripts/dev-replay-agent.ts")],
              },
            },
          },
        },
        null,
        2,
      ),
    );
    const url = `http://127.0.0.1:${port}`;
    console.log(
      `[laptop:${label}] Starting isolated local server at ${url} -> ${this.cloudOrigin}`,
    );

    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        NodePath.join(REPO_ROOT, "apps/server/src/bin.ts"),
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--base-dir",
        homeDir,
      ],
      {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          T3_DOCKYARD_ORIGIN: this.cloudOrigin,
          T3_NO_AUTO_UPDATE: "1",
          T3CODE_ENVIRONMENT_LABEL: label === "alice" ? "Alice's MacBook" : `${label}'s Laptop`,
          T3CODE_ENVIRONMENT_MACHINE_KIND: "laptop",
        },
      },
    );

    let output = "";
    let pairingUrl = "";
    const capture = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      const match = /http:\/\/127\.0\.0\.1:\d+\/pair#token=[A-Za-z0-9_-]+/.exec(output);
      if (match) pairingUrl = match[0];
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    await waitUntil(
      `local laptop ${label} ready at ${url}`,
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`local server exited early (${child.exitCode}):\n${output.slice(-2000)}`);
        }
        if (!(await isHttpUp(`${url}/.well-known/t3/environment`))) return false;
        return Boolean(pairingUrl);
      },
      30_000,
      250,
    );

    const envDescriptorRes = await fetch(`${url}/.well-known/t3/environment`);
    assert(
      envDescriptorRes.ok,
      `Failed to read laptop environment descriptor (${envDescriptorRes.status})`,
    );
    const envDescriptor = (await envDescriptorRes.json()) as { environmentId: string };
    const environmentId = envDescriptor.environmentId;

    const context = await this.browser.newContext({
      viewport: { width: 1280, height: 840 },
    });
    const page = await context.newPage();
    await page.goto(pairingUrl, { waitUntil: "domcontentloaded" });

    const instance: LocalLaptopInstance = {
      label,
      url,
      pairingUrl,
      homeDir,
      workspaceDir,
      environmentId,
      context,
      page,
      stop: async () => {
        await context.close().catch(() => {});
        await stopChild(child);
        NodeFS.rmSync(homeDir, { recursive: true, force: true });
      },
    };
    this.laptops.push(instance);
    return instance;
  }

  /** Runs the app's own CLI against a laptop's server. */
  runCli(laptop: LocalLaptopInstance, args: ReadonlyArray<string>): Promise<string> {
    return new Promise((resolve, reject) => {
      NodeChildProcess.execFile(
        process.execPath,
        [NodePath.join(REPO_ROOT, "apps/server/src/bin.ts"), ...args, "--base-dir", laptop.homeDir],
        { cwd: laptop.workspaceDir, timeout: 60_000 },
        (error, stdout, stderr) =>
          error
            ? reject(new Error(`t3 ${args.join(" ")} failed:\n${stderr || stdout}`))
            : resolve(stdout),
      );
    });
  }

  git(cwd: string, args: ReadonlyArray<string>): void {
    NodeChildProcess.execFileSync("git", [...args], { cwd, stdio: "pipe" });
  }

  /** Makes every laptop's checkout a clone of the first one's repository, named as on a forge. */
  shareRepository(laptops: ReadonlyArray<LocalLaptopInstance>): void {
    const [first, ...others] = laptops;
    assert(first, "Sharing a repository needs a laptop");
    const bare = NodePath.join(first.homeDir, "origin.git");
    // Only a known forge's address identifies a repository whose traffic Git redirects to a folder.
    const url = "https://github.com/acme/demo-app.git";
    this.git(first.workspaceDir, ["init", "--bare", "-b", "main", bare]);
    for (const laptop of laptops) {
      this.git(laptop.workspaceDir, ["remote", "add", "origin", url]);
      this.git(laptop.workspaceDir, ["config", `url.${bare}.insteadOf`, url]);
    }
    this.git(first.workspaceDir, ["push", "origin", "main"]);
    for (const laptop of others) {
      this.git(laptop.workspaceDir, ["fetch", "origin"]);
      this.git(laptop.workspaceDir, ["reset", "--hard", "origin/main"]);
    }
  }

  /** Runs `callback` when the harness stops, also after a failed suite. */
  onStop(callback: () => void): void {
    this.stopCallbacks.push(callback);
  }

  async stop(): Promise<void> {
    if (this.options.keepRunning) {
      console.log("[harness] --keep-running set; leaving servers and browsers alive.");
      return;
    }
    for (const callback of this.stopCallbacks) callback();
    for (const laptop of this.laptops) {
      await laptop.stop().catch(() => {});
    }
    for (const session of this.sessions) {
      await session.close().catch(() => {});
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
    if (this.cloudChild) {
      await stopChild(this.cloudChild);
      this.cloudChild = null;
    }
  }
}
