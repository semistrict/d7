// oxlint-disable effecttsgo/node-builtin-import -- Integration test exercises real local git repos and child processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostId } from "@t3tools/contracts/hostRunner";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { HostRunner, startHostRunnerTunnel } from "../../../server/src/hostRunner/HostRunner.ts";
import { StateMigrator } from "../../../server/src/hostRunner/StateMigrator.ts";
import { BUILD_MIGRATION_HEAD } from "../../../server/src/persistence/Migrations.ts";
import type { AppEnv } from "../env.ts";
import {
  handleHostRunnerApiRoutes,
  handleHostRunnerTransport,
} from "../http/host-runner-routes.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  createDurableObjectState,
  upgradeSocket,
  type FakeSocket,
} from "../testing/durableObject.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- cloudflare:workers is a Workers runtime virtual module unavailable in Node tests
vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { HostDO } = await import("./host-do.ts");
const { ShellDO } = await import("./shell-do.ts");
const { ThreadDO } = await import("./thread-do.ts");

const HARNESS_FIXTURE = NodePath.resolve(import.meta.dirname, "__fixtures__/echoMcpHarness.mjs");

async function waitForCondition(predicate: () => boolean, timeout = 10_000): Promise<void> {
  await expect.poll(predicate, { timeout, interval: 20 }).toBe(true);
}

function makeFakeSession(userId = "gh:ramon"): CloudSession {
  return {
    sessionId: "sess-1",
    userId,
    githubLogin: "ramon",
    displayName: "Ramon",
    avatarUrl: "",
    email: "ramon@example.com",
    authProvider: "github",
    orgId: "org-1",
    orgSlug: "semistrict",
    orgName: "Semistrict",
    role: "owner",
    roles: ["owner"],
    permissions: [],
    sessionMethod: "browser-session-cookie",
  } as unknown as CloudSession;
}

/**
 * Wires a real `HostRunner` to a `HostDO`'s hibernatable `FakeSocket` so frames flow
 * bidirectionally without mocking either protocol layer.
 */
function bridgeRunnerToHostSocket(
  runner: HostRunner,
  hostDo: InstanceType<typeof HostDO>,
  serverSocket: FakeSocket,
): { readonly disconnect: () => void } {
  let connected = true;
  const origSend = serverSocket.send.bind(serverSocket);
  serverSocket.send = (data: string | ArrayBuffer) => {
    origSend(data);
    if (!connected) return;
    const raw = typeof data === "string" ? data : new TextDecoder().decode(data);
    void runner.handleRawCloudFrame(raw);
  };

  let inboundQueue = Promise.resolve();
  runner.attachTransport({
    send(encodedFrame: string) {
      if (!connected) throw new Error("Disconnected");
      inboundQueue = inboundQueue
        .catch(() => undefined)
        .then(() => hostDo.webSocketMessage(serverSocket as unknown as WebSocket, encodedFrame));
    },
  });

  return {
    disconnect() {
      connected = false;
      runner.detachTransport("Simulated Cloudflare deploy restart");
      serverSocket.close(1012, "Cloudflare deploy");
      void hostDo.webSocketClose(serverSocket as unknown as WebSocket);
    },
  };
}

describe("ThreadDO + ShellDO + HostDO + local HostRunner", () => {
  const tempDirs: Array<string> = [];
  const runners: Array<HostRunner> = [];

  afterEach(async () => {
    for (const runner of runners.splice(0)) {
      await runner.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("runs local FS/Git RPCs, tunneled Cloud MCP tools, ShellDO FTS sync, and survives a simulated Cloudflare deploy mid-turn with zero lost output", async () => {
    // 1. Prepare a real local git repository as the registered workspace.
    const workspaceDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-host-runner-"));
    tempDirs.push(workspaceDir);
    await NodeFSP.writeFile(NodePath.join(workspaceDir, "README.md"), "# Demo Repo\n", "utf8");
    NodeChildProcess.execFileSync("git", ["init", "-b", "main"], { cwd: workspaceDir });
    NodeChildProcess.execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: workspaceDir,
    });
    NodeChildProcess.execFileSync("git", ["config", "user.name", "Test"], { cwd: workspaceDir });
    NodeChildProcess.execFileSync("git", ["add", "README.md"], { cwd: workspaceDir });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "init"], { cwd: workspaceDir });

    // 2. Wire real SQLite-backed DO states + namespaces that support live DO restart simulation.
    const hostStates = new Map<string, ReturnType<typeof createDurableObjectState>>();
    const hostInstances = new Map<string, InstanceType<typeof HostDO>>();
    const shellStates = new Map<string, ReturnType<typeof createDurableObjectState>>();
    const shellInstances = new Map<string, InstanceType<typeof ShellDO>>();
    const threadStates = new Map<string, ReturnType<typeof createDurableObjectState>>();
    const threadInstances = new Map<string, InstanceType<typeof ThreadDO>>();

    const env = {
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      HOST_DO: {
        getByName(name: string) {
          let instance = hostInstances.get(name);
          if (!instance) {
            let state = hostStates.get(name);
            if (!state) {
              state = createDurableObjectState();
              hostStates.set(name, state);
            }
            instance = new HostDO(state, env);
            hostInstances.set(name, instance);
          }
          return instance;
        },
      },
      SHELL_DO: {
        getByName(name: string) {
          let instance = shellInstances.get(name);
          if (!instance) {
            let state = shellStates.get(name);
            if (!state) {
              state = createDurableObjectState();
              shellStates.set(name, state);
            }
            instance = new ShellDO(state, env);
            shellInstances.set(name, instance);
          }
          return instance;
        },
      },
      THREAD_DO: {
        getByName(name: string) {
          let instance = threadInstances.get(name);
          if (!instance) {
            let state = threadStates.get(name);
            if (!state) {
              state = createDurableObjectState();
              threadStates.set(name, state);
            }
            instance = new ThreadDO(state, env);
            threadInstances.set(name, instance);
          }
          return instance;
        },
      },
    } as unknown as AppEnv;

    const session = makeFakeSession("gh:ramon");
    const hostId = "macbook-pro" as HostId;

    // 3. Enroll host via Cloud v2 HTTP route and connect real local HostRunner over WS.
    const enrollRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/hosts/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId, label: "Ramon MacBook Pro" }),
      }),
      env,
      session,
    );
    expect(enrollRes?.status).toBe(200);
    const enrolled = (await enrollRes!.json()) as {
      hostId: string;
      token: string;
      wsPath: string;
    };
    expect(enrolled.hostId).toBe(hostId);

    const runner = new HostRunner({
      hostId,
      label: "Ramon MacBook Pro",
      workspaces: [{ id: "ws-demo", label: "Demo Repo", path: workspaceDir }],
    });
    runners.push(runner);
    await runner.start();

    const hostWsUrl = new URL(`https://semistrict.d7.example${enrolled.wsPath}`);
    const firstHostSocket = await upgradeSocket(async () => {
      const res = await handleHostRunnerTransport(
        new Request(hostWsUrl, {
          headers: {
            Upgrade: "websocket",
            Authorization: `D7-Host ${enrolled.token}`,
          },
        }),
        env,
        hostWsUrl,
      );
      if (!res) throw new Error("Expected WebSocket response");
      return res;
    });
    const hostDo1 = env.HOST_DO!.getByName(hostId) as unknown as InstanceType<typeof HostDO>;
    const link1 = bridgeRunnerToHostSocket(runner, hostDo1, firstHostSocket);

    await waitForCondition(() => hostDo1.describe("gh:ramon")?.capabilities !== null);
    expect(hostDo1.describe("gh:ramon")?.online).toBe(true);
    expect(hostDo1.describe("gh:ramon")?.capabilities?.workspaces[0]?.path).toBe(workspaceDir);

    // 4. Exercise workspace-scoped FS & Git RPCs through HostDO, plus path-traversal rejection.
    const writeRes = await hostDo1.fsWrite({
      workspacePath: workspaceDir,
      relativePath: "README.md",
      content: "# Demo Repo\nUpdated via HostDO\n",
    });
    expect(writeRes.byteLength).toBeGreaterThan(0);

    const readRes = await hostDo1.fsRead({
      workspacePath: workspaceDir,
      relativePath: "README.md",
    });
    expect(readRes.content).toContain("Updated via HostDO");

    const listRes = await hostDo1.fsList({ workspacePath: workspaceDir });
    expect(listRes.entries.some((entry) => entry.name === "README.md")).toBe(true);

    const statusRes = await hostDo1.gitStatus({ workspacePath: workspaceDir });
    expect(statusRes.branch).toBe("main");
    expect(statusRes.clean).toBe(false);
    expect(statusRes.files).toEqual([{ path: "README.md", status: "M" }]);

    const diffRes = await hostDo1.gitDiff({ workspacePath: workspaceDir });
    expect(diffRes.diff).toContain("+Updated via HostDO");

    await expect(
      hostDo1.fsRead({ workspacePath: workspaceDir, relativePath: "../outside-secret.txt" }),
    ).rejects.toThrow(/escapes workspace root/i);

    // 5. Subscribe a live client WS to ShellDO, create a ThreadDO, and verify the real
    //    Orchestration V2 SQLite core boots cleanly inside this isolated thread DO.
    const shellDo = env.SHELL_DO!.getByName("gh:ramon") as unknown as InstanceType<typeof ShellDO>;
    const shellClientSocket = await upgradeSocket(() =>
      shellDo.fetch(
        new Request("https://semistrict.d7.example/ws", { headers: { Upgrade: "websocket" } }),
      ),
    );

    const threadId = "thr_deploy_resume_1" as ThreadId;
    const threadDo1 = env.THREAD_DO!.getByName(threadId) as unknown as InstanceType<
      typeof ThreadDO
    >;
    const coreInfo = await threadDo1.ensureOrchestrationCore();
    expect(coreInfo.latestMigration).toBe(BUILD_MIGRATION_HEAD);
    expect(coreInfo.pageCount).toBeLessThan(1_000); // Well under 4 MB for a fresh thread DO.

    await threadDo1.create({
      owner: "gh:ramon",
      shellId: "gh:ramon",
      threadId,
      projectId: "proj-demo" as ProjectId,
      hostId,
      workspacePath: workspaceDir,
      title: "Initial thread title",
    });

    // 6. Start a real local harness process that calls Cloud MCP (`d7_set_title`) over the
    //    Host Runner's localhost proxy, then waits for a trigger file.
    const triggerFile = NodePath.join(workspaceDir, ".continue-after-deploy");
    const started = await threadDo1.startHarnessTurn({
      command: process.execPath,
      args: [HARNESS_FIXTURE],
      env: { D7_TEST_TRIGGER_FILE: triggerFile },
    });
    expect(started.pid).toBeGreaterThan(0);

    // Wait until chunk-1 AND the Cloud MCP round-trip have landed in ThreadDO + ShellDO.
    await waitForCondition(() => {
      const snap = threadDo1.getSnapshot();
      return Boolean(
        snap &&
        snap.header.title === "Renamed from Cloud MCP" &&
        snap.chunks.some((c) => c.data.includes("mcp-reply:")),
      );
    });
    const preDeploySnap = threadDo1.getSnapshot()!;
    expect(preDeploySnap.header.status).toBe("working");
    expect(preDeploySnap.mcpCalls).toHaveLength(1);
    expect(preDeploySnap.mcpCalls[0]?.method).toBe("d7_set_title");
    expect(shellDo.searchThreads("Renamed")).toHaveLength(1);

    // 7. SIMULATE CLOUDFLARE WORKER DEPLOY MID-TURN:
    //    Drop the tunnel and destroy the in-memory HostDO + ThreadDO instances (retaining only
    //    their SQLite storage). Meanwhile, the local child process stays alive, emits chunk-2 +
    //    chunk-3, and exits cleanly while Cloud is disconnected!
    link1.disconnect();
    hostInstances.delete(hostId);
    threadInstances.delete(threadId);

    // Trigger the local child process to finish while Cloud is completely offline.
    await NodeFSP.writeFile(triggerFile, "go\n", "utf8");
    await waitForCondition(() => {
      const active = runner.capabilities().activeHarnesses;
      return active.length === 1 && active[0]!.exited === true;
    });

    // 8. Reconnect HostRunner to the freshly-instantiated post-deploy HostDO.
    //    `host.hello` carries `activeHarnesses` -> HostDO wakes the freshly-instantiated
    //    ThreadDO -> ThreadDO calls `resumeHarness(harnessId, lastAckedSeq)` -> zero bytes lost!
    const hostDo2 = env.HOST_DO!.getByName(hostId) as unknown as InstanceType<typeof HostDO>;
    const secondHostSocket = await upgradeSocket(() =>
      hostDo2.fetch(
        new Request("https://semistrict.d7.example/ws", { headers: { Upgrade: "websocket" } }),
      ),
    );
    const link2 = bridgeRunnerToHostSocket(runner, hostDo2, secondHostSocket);

    const threadDo2 = env.THREAD_DO!.getByName(threadId) as unknown as InstanceType<
      typeof ThreadDO
    >;
    await waitForCondition(() => threadDo2.getSnapshot()?.runs[0]?.status === "completed");
    await hostStates.get(hostId)!.background();
    await threadStates.get(threadId)!.background();

    const finalSnap = threadDo2.getSnapshot()!;
    const combinedOutput = finalSnap.chunks.map((c) => c.data).join("");
    expect(combinedOutput).toContain("chunk-1: booted");
    expect(combinedOutput).toContain("mcp-reply:");
    expect(combinedOutput).toContain("chunk-2: emitted-during-cloud-deploy");
    expect(combinedOutput).toContain("chunk-3: finished-cleanly");

    // Verify strictly unique, monotonic sequence numbers (zero duplicates after replay).
    const seqs = finalSnap.chunks.map((c) => c.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(finalSnap.runs[0]?.exitCode).toBe(0);
    expect(finalSnap.header.status).toBe("idle");

    // Once exit seq is acked, HostRunner reclaims its local ring buffer cleanly.
    await waitForCondition(() => runner.capabilities().activeHarnesses.length === 0);

    // ShellDO broadcast live updates to the connected client socket.
    expect(shellClientSocket.sent.some((msg) => msg.includes("Renamed from Cloud MCP"))).toBe(true);

    // 9. Deleting the thread removes it from ShellDO cleanly.
    await threadDo2.deleteThread();
    expect(shellDo.listShell()).toHaveLength(0);
    link2.disconnect();
  });

  it("reconnects HostRunnerTunnel with auth header and re-announces host.hello after a socket drop", async () => {
    const workspaceDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-tunnel-"));
    tempDirs.push(workspaceDir);
    const runner = new HostRunner({
      hostId: "host-reconnect" as HostId,
      label: "Reconnect Test",
      workspaces: [{ id: "ws-1", label: "WS", path: workspaceDir }],
    });
    runners.push(runner);
    await runner.start();

    const connections: Array<{
      readonly url: string;
      readonly auth: string | undefined;
      readonly sent: Array<string>;
      readonly emitClose: () => void;
    }> = [];

    const tunnel = startHostRunnerTunnel({
      cloudOrigin: "https://semistrict.d7.example",
      hostId: "host-reconnect",
      token: "secret-host-token",
      runner,
      initialBackoffMs: 10,
      maxBackoffMs: 50,
      createWebSocket(url, init) {
        const sent: Array<string> = [];
        const listeners: Record<string, Array<(event: { readonly data: unknown }) => void>> = {
          open: [],
          close: [],
          error: [],
          message: [],
        };
        let readyState = 1;
        const record = {
          url,
          auth: init.headers.Authorization,
          sent,
          emitClose() {
            readyState = 3;
            for (const fn of listeners.close!) fn({ data: undefined });
          },
        };
        connections.push(record);
        queueMicrotask(() => {
          for (const fn of listeners.open!) fn({ data: undefined });
        });
        return {
          get readyState() {
            return readyState;
          },
          send(data: string) {
            sent.push(data);
          },
          close() {
            readyState = 3;
          },
          addEventListener(type: string, listener: (event: { readonly data: unknown }) => void) {
            listeners[type]?.push(listener);
          },
        };
      },
    });

    try {
      await waitForCondition(() => connections.length === 1 && connections[0]!.sent.length === 1);
      expect(connections[0]!.url).toBe("wss://semistrict.d7.example/_d7/host/host-reconnect/ws");
      expect(connections[0]!.auth).toBe("D7-Host secret-host-token");
      expect(connections[0]!.sent[0]).toContain('"type":"host.hello"');

      connections[0]!.emitClose();
      await waitForCondition(() => connections.length === 2 && connections[1]!.sent.length === 1);
      expect(connections[1]!.sent[0]).toContain('"type":"host.hello"');
    } finally {
      await tunnel.stop();
    }
  });

  it("imports shell batches, gzip-compressed thread bundles into isolated ThreadDOs idempotently, and verifies digests", async () => {
    const hostStates = new Map<string, ReturnType<typeof createDurableObjectState>>();
    const shellStates = new Map<string, ReturnType<typeof createDurableObjectState>>();
    const threadStates = new Map<string, ReturnType<typeof createDurableObjectState>>();
    const hostInstances = new Map<string, InstanceType<typeof HostDO>>();
    const shellInstances = new Map<string, InstanceType<typeof ShellDO>>();
    const threadInstances = new Map<string, InstanceType<typeof ThreadDO>>();

    const env = {
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      HOST_DO: {
        getByName(name: string) {
          let instance = hostInstances.get(name);
          if (!instance) {
            const state = createDurableObjectState();
            hostStates.set(name, state);
            instance = new HostDO(state, env);
            hostInstances.set(name, instance);
          }
          return instance;
        },
      },
      SHELL_DO: {
        getByName(name: string) {
          let instance = shellInstances.get(name);
          if (!instance) {
            const state = createDurableObjectState();
            shellStates.set(name, state);
            instance = new ShellDO(state, env);
            shellInstances.set(name, instance);
          }
          return instance;
        },
      },
      THREAD_DO: {
        getByName(name: string) {
          let instance = threadInstances.get(name);
          if (!instance) {
            const state = createDurableObjectState();
            threadStates.set(name, state);
            instance = new ThreadDO(state, env);
            threadInstances.set(name, instance);
          }
          return instance;
        },
      },
    } as unknown as AppEnv;

    const session = makeFakeSession("gh:ramon");
    const hostId = "macbook-migrate" as HostId;

    const enrollRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/hosts/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId, label: "Migration Mac" }),
      }),
      env,
      session,
    );
    const enrolled = (await enrollRes!.json()) as { readonly token: string };
    const authHeaders = {
      Authorization: `D7-Host ${enrolled.token}`,
      "Content-Type": "application/json",
    };

    const now = "2027-01-01T10:00:00.000Z";
    // Phase A: Shell batch import using D7-Host token (no browser session needed for headless CLI).
    const shellRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/migrate/shell", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          hostId,
          projects: [
            {
              projectId: "proj_d7",
              hostId,
              title: "d7",
              workspaceRoot: "/Users/ramon/d7",
              scriptsJson: "[]",
              defaultModelSelectionJson: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
            },
          ],
          threads: [
            {
              threadId: "thr_legacy_1",
              projectId: "proj_d7",
              hostId,
              workspacePath: "/Users/ramon/d7",
              title: "Legacy SQLite Thread",
              status: "idle",
              unreadCount: 0,
              lastMessagePreview: "Migrated cleanly",
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
              migrationState: "pending",
            },
          ],
        }),
      }),
      env,
      null,
    );
    expect(shellRes?.status).toBe(200);
    expect(await shellRes!.json()).toEqual({ importedProjects: 1, importedThreads: 1 });

    // Status shows 1 pending thread before Phase B.
    const statusBefore = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/migrate/status", {
        headers: { Authorization: `D7-Host ${enrolled.token}` },
      }),
      env,
      null,
    );
    expect(await statusBefore!.json()).toEqual({
      projects: 1,
      totalThreads: 1,
      nativeThreads: 0,
      pendingThreads: 1,
      migratedThreads: 0,
    });

    // Phase B: Gzip-compressed thread bundle import into its isolated ThreadDO.
    const bundle = {
      version: 1,
      hostId,
      threadId: "thr_legacy_1",
      projectId: "proj_d7",
      workspacePath: "/Users/ramon/d7",
      title: "Legacy SQLite Thread",
      status: "idle",
      lastMessagePreview: "Migrated cleanly",
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      digest: "sha256-test-digest-1",
      compactedOldSteps: false,
      threadRow: {
        thread_id: "thr_legacy_1",
        project_id: "proj_d7",
        title: "Legacy SQLite Thread",
        default_provider: "claudeAgent",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: now,
        updated_at: now,
        payload_json: JSON.stringify({ id: "thr_legacy_1", title: "Legacy SQLite Thread" }),
      },
      runs: [
        {
          run_id: "run_legacy_1",
          thread_id: "thr_legacy_1",
          ordinal: 1,
          provider: "claudeAgent",
          status: "completed",
          requested_at: now,
          created_at: now,
          updated_at: now,
          payload_json: JSON.stringify({ id: "run_legacy_1", status: "completed" }),
        },
      ],
      nodes: [],
      messages: [
        {
          message_id: "msg_legacy_1",
          thread_id: "thr_legacy_1",
          run_id: "run_legacy_1",
          role: "user",
          streaming: 0,
          text: "Hello from 16GB local SQLite",
          created_at: now,
          updated_at: now,
          payload_json: JSON.stringify({
            id: "msg_legacy_1",
            text: "Hello from 16GB local SQLite",
          }),
        },
      ],
      turnItems: [],
      checkpoints: [],
      plans: [],
      providerSessions: [],
    };
    const gzipped = NodeZlib.gzipSync(Buffer.from(JSON.stringify(bundle), "utf8"));

    const importRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/migrate/thread/thr_legacy_1", {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Encoding": "gzip",
        },
        body: gzipped,
      }),
      env,
      null,
    );
    expect(importRes?.status).toBe(200);
    expect(await importRes!.json()).toEqual({
      threadId: "thr_legacy_1",
      status: "imported",
      digest: "sha256-test-digest-1",
      counts: {
        runs: 1,
        nodes: 0,
        messages: 1,
        turnItems: 0,
        checkpoints: 0,
        plans: 0,
      },
    });

    // Re-uploading the exact same digest is idempotent (`already_current`).
    const repeatRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/migrate/thread/thr_legacy_1", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(bundle),
      }),
      env,
      null,
    );
    expect(repeatRes?.status).toBe(200);
    expect(((await repeatRes!.json()) as { readonly status: string }).status).toBe(
      "already_current",
    );

    // Phase C: Verify digest & row counts + confirm ShellDO flipped pending -> migrated.
    const verifyRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/migrate/verify/thr_legacy_1", {
        headers: { Authorization: `D7-Host ${enrolled.token}` },
      }),
      env,
      null,
    );
    expect(await verifyRes!.json()).toEqual({
      threadId: "thr_legacy_1",
      present: true,
      digest: "sha256-test-digest-1",
      messageCount: 1,
      turnItemCount: 0,
      runCount: 1,
    });

    const statusAfter = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/migrate/status", {
        headers: { Authorization: `D7-Host ${enrolled.token}` },
      }),
      env,
      null,
    );
    expect(await statusAfter!.json()).toEqual({
      projects: 1,
      totalThreads: 1,
      nativeThreads: 0,
      pendingThreads: 0,
      migratedThreads: 1,
    });
  });

  it("drives the real StateMigrator end-to-end from a local SQLite database into ShellDO and per-thread ThreadDOs and passes verify", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-e2e-migrate-"));
    tempDirs.push(tmpDir);
    const dbPath = NodePath.join(tmpDir, "statev2.sqlite");
    const progressFilePath = NodePath.join(tmpDir, "migration-progress.json");

    // Seed a real local SQLite DB with projects, threads, runs, messages, and turn items.
    const db = new NodeSqlite.DatabaseSync(dbPath);
    const now = "2027-01-01T11:00:00.000Z";
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        scripts_json TEXT NOT NULL,
        default_model_selection_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        default_provider TEXT NOT NULL,
        runtime_mode TEXT NOT NULL,
        interaction_mode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_nodes (
        node_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        started_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        role TEXT NOT NULL,
        streaming INTEGER NOT NULL,
        text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        ordinal INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        captured_at TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_plans (
        plan_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_provider_sessions (
        provider_session_id TEXT PRIMARY KEY,
        thread_id TEXT,
        payload_json TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO projection_projects VALUES (?, ?, ?, '[]', NULL, ?, ?, NULL, NULL)`,
    ).run("proj_main", "Dockyard 7", "/Users/ramon/d7", now, now);
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, 'claudeAgent', 'full-access', 'default', ?, ?, NULL, NULL, ?)`,
    ).run(
      "thr_migrated_a",
      "proj_main",
      "Thin Desktop Shell Migration",
      now,
      now,
      JSON.stringify({ id: "thr_migrated_a", title: "Thin Desktop Shell Migration" }),
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'claudeAgent', 'completed', ?, ?, ?, ?)`,
    ).run(
      "run_migrated_a",
      "thr_migrated_a",
      now,
      now,
      now,
      JSON.stringify({ id: "run_migrated_a", status: "completed" }),
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 'user', 0, ?, ?, ?, ?)`,
    ).run(
      "msg_migrated_a",
      "thr_migrated_a",
      "run_migrated_a",
      "Migrate my 16GB local DB cleanly!",
      now,
      now,
      JSON.stringify({ id: "msg_migrated_a", text: "Migrate my 16GB local DB cleanly!" }),
    );
    db.close();

    const hostInstances = new Map<string, InstanceType<typeof HostDO>>();
    const shellInstances = new Map<string, InstanceType<typeof ShellDO>>();
    const threadInstances = new Map<string, InstanceType<typeof ThreadDO>>();
    const env = {
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      HOST_DO: {
        getByName(name: string) {
          let instance = hostInstances.get(name);
          if (!instance) {
            instance = new HostDO(createDurableObjectState(), env);
            hostInstances.set(name, instance);
          }
          return instance;
        },
      },
      SHELL_DO: {
        getByName(name: string) {
          let instance = shellInstances.get(name);
          if (!instance) {
            instance = new ShellDO(createDurableObjectState(), env);
            shellInstances.set(name, instance);
          }
          return instance;
        },
      },
      THREAD_DO: {
        getByName(name: string) {
          let instance = threadInstances.get(name);
          if (!instance) {
            instance = new ThreadDO(createDurableObjectState(), env);
            threadInstances.set(name, instance);
          }
          return instance;
        },
      },
    } as unknown as AppEnv;

    const hostId = "macbook-e2e" as HostId;
    const enrollRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/hosts/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId, label: "E2E MacBook" }),
      }),
      env,
      makeFakeSession("gh:ramon"),
    );
    const { token } = (await enrollRes!.json()) as { readonly token: string };

    const cloudFetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const res = await handleHostRunnerApiRoutes(req, env, null);
      return res ?? new Response("Not Found", { status: 404 });
    };

    const migrator = new StateMigrator();
    const shellResult = await migrator.migrateShell({
      dbPath,
      cloudOrigin: "https://semistrict.d7.example",
      hostId,
      token,
      fetchImpl: cloudFetch,
    });
    expect(shellResult.importedProjects).toBe(1);
    expect(shellResult.importedThreads).toBe(1);

    const threadsResult = await migrator.migrateThreads({
      dbPath,
      cloudOrigin: "https://semistrict.d7.example",
      hostId,
      token,
      progressFilePath,
      fetchImpl: cloudFetch,
    });
    expect(threadsResult.failed).toEqual([]);
    expect(threadsResult.uploaded).toBe(1);

    // Re-running with the same checkpoint skips already-migrated threads cleanly.
    const secondRun = await migrator.migrateThreads({
      dbPath,
      cloudOrigin: "https://semistrict.d7.example",
      hostId,
      token,
      progressFilePath,
      fetchImpl: cloudFetch,
    });
    expect(secondRun.skipped).toBe(1);
    expect(secondRun.uploaded).toBe(0);

    // Verify confirms 100% digest + message count parity against the real ThreadDO.
    const verified = await migrator.verify({
      dbPath,
      cloudOrigin: "https://semistrict.d7.example",
      hostId,
      token,
      fetchImpl: cloudFetch,
    });
    expect(verified).toMatchObject({
      total: 1,
      matched: 1,
      mismatched: 0,
      missing: 0,
    });

    // And the ShellDO FTS index finds the migrated thread immediately.
    const shellDo = env.SHELL_DO!.getByName("gh:ramon") as unknown as InstanceType<typeof ShellDO>;
    expect(shellDo.searchThreads("Migration")).toHaveLength(1);
    expect(shellDo.getMigrationCounts()).toEqual({
      projects: 1,
      totalThreads: 1,
      nativeThreads: 0,
      pendingThreads: 0,
      migratedThreads: 1,
    });
  });

  it("auto-migrates on HostRunner connect with zero CLI, transparently jump-migrates clicked pending threads, and skips on subsequent launches", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "d7-auto-migrate-"));
    tempDirs.push(tmpDir);
    const dbPath = NodePath.join(tmpDir, "statev2.sqlite");

    const db = new NodeSqlite.DatabaseSync(dbPath);
    const recentIso = "2027-01-01T11:00:00.000Z";
    const oldIso = "2026-06-01T11:00:00.000Z";
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        scripts_json TEXT NOT NULL,
        default_model_selection_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        default_provider TEXT NOT NULL,
        runtime_mode TEXT NOT NULL,
        interaction_mode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_nodes (
        node_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        started_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        role TEXT NOT NULL,
        streaming INTEGER NOT NULL,
        text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        ordinal INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        captured_at TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_plans (
        plan_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_provider_sessions (
        provider_session_id TEXT PRIMARY KEY,
        thread_id TEXT,
        payload_json TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO projection_projects VALUES (?, ?, ?, '[]', NULL, ?, ?, NULL, NULL)`,
    ).run("proj_auto", "Dockyard 7", tmpDir, recentIso, recentIso);
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, 'claudeAgent', 'full-access', 'default', ?, ?, NULL, NULL, ?)`,
    ).run(
      "thr_auto_recent",
      "proj_auto",
      "Recent Auto Thread",
      recentIso,
      recentIso,
      JSON.stringify({ id: "thr_auto_recent", title: "Recent Auto Thread" }),
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, 'claudeAgent', 'full-access', 'default', ?, ?, NULL, NULL, ?)`,
    ).run(
      "thr_auto_clicked",
      "proj_auto",
      "Clicked On-Demand Thread",
      oldIso,
      oldIso,
      JSON.stringify({ id: "thr_auto_clicked", title: "Clicked On-Demand Thread" }),
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, NULL, 'user', 0, ?, ?, ?, ?)`,
    ).run(
      "msg_clicked",
      "thr_auto_clicked",
      "Opened seamlessly without CLI!",
      oldIso,
      oldIso,
      JSON.stringify({ id: "msg_clicked", text: "Opened seamlessly without CLI!" }),
    );
    db.close();

    const hostInstances = new Map<string, InstanceType<typeof HostDO>>();
    const shellInstances = new Map<string, InstanceType<typeof ShellDO>>();
    const threadInstances = new Map<string, InstanceType<typeof ThreadDO>>();
    const env = {
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      HOST_DO: {
        getByName(name: string) {
          let instance = hostInstances.get(name);
          if (!instance) {
            instance = new HostDO(createDurableObjectState(), env);
            hostInstances.set(name, instance);
          }
          return instance;
        },
      },
      SHELL_DO: {
        getByName(name: string) {
          let instance = shellInstances.get(name);
          if (!instance) {
            instance = new ShellDO(createDurableObjectState(), env);
            shellInstances.set(name, instance);
          }
          return instance;
        },
      },
      THREAD_DO: {
        getByName(name: string) {
          let instance = threadInstances.get(name);
          if (!instance) {
            instance = new ThreadDO(createDurableObjectState(), env);
            threadInstances.set(name, instance);
          }
          return instance;
        },
      },
    } as unknown as AppEnv;

    const session = makeFakeSession("gh:ramon");
    const hostId = "macbook-zero-cli" as HostId;

    const enrollRes = await handleHostRunnerApiRoutes(
      new Request("https://semistrict.d7.example/api/dockyard/v2/hosts/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostId, label: "Zero-CLI MacBook" }),
      }),
      env,
      session,
    );
    const enrolled = (await enrollRes!.json()) as {
      readonly token: string;
      readonly wsPath: string;
    };

    // Gate background thread uploads behind a deferred promise so we can click `thr_auto_clicked`
    // while it is still `pending` in ShellDO and prove transparent on-demand jump-migration works!
    let releaseBackgroundThreads: (() => void) | null = null;
    const backgroundGate = new Promise<void>((resolve) => {
      releaseBackgroundThreads = resolve;
    });
    const uploadedPaths: Array<string> = [];
    const cloudFetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path.endsWith("/migrate/thread/thr_auto_recent")) {
        await backgroundGate;
      }
      uploadedPaths.push(path);
      const res = await handleHostRunnerApiRoutes(req, env, null);
      return res ?? new Response("Not Found", { status: 404 });
    };

    // Start HostRunner with `autoMigration` configured — zero CLI calls!
    const runner = new HostRunner({
      hostId,
      label: "Zero-CLI MacBook",
      workspaces: [{ id: "ws-auto", label: "Auto", path: tmpDir }],
      autoMigration: {
        dbPath,
        cloudOrigin: "https://semistrict.d7.example",
        token: enrolled.token,
        concurrency: 1,
        fetchImpl: cloudFetch,
      },
    });
    runners.push(runner);
    await runner.start();

    const hostWsUrl = new URL(`https://semistrict.d7.example${enrolled.wsPath}`);
    const hostSocket = await upgradeSocket(async () => {
      const res = await handleHostRunnerTransport(
        new Request(hostWsUrl, {
          headers: { Upgrade: "websocket", Authorization: `D7-Host ${enrolled.token}` },
        }),
        env,
        hostWsUrl,
      );
      if (!res) throw new Error("Expected WS upgrade");
      return res;
    });
    const hostDo = env.HOST_DO!.getByName(hostId) as unknown as InstanceType<typeof HostDO>;
    const link = bridgeRunnerToHostSocket(runner, hostDo, hostSocket);

    // Wait for Phase A sidebar upload to populate ShellDO automatically.
    const shellDo = env.SHELL_DO!.getByName("gh:ramon") as unknown as InstanceType<typeof ShellDO>;
    await waitForCondition(() => shellDo.getMigrationCounts().totalThreads === 2);
    expect(shellDo.getThreadHeader("thr_auto_clicked" as ThreadId)?.migrationState).toBe("pending");

    // User clicks `thr_auto_clicked` while background migration is still busy on `thr_auto_recent`!
    // Cloud transparently calls `HostDO.prioritizeMigration` -> returns 200 with full messages!
    const openRes = await handleHostRunnerApiRoutes(
      new Request(
        "https://semistrict.d7.example/api/dockyard/v2/threads/thr_auto_clicked/messages",
        {
          method: "GET",
        },
      ),
      env,
      session,
    );
    expect(openRes?.status).toBe(200);
    const openBody = (await openRes!.json()) as {
      readonly messages: ReadonlyArray<{ readonly payload_json?: string }>;
    };
    expect(openBody.messages).toHaveLength(1);
    expect(openBody.messages[0]?.payload_json).toContain("Opened seamlessly without CLI!");
    expect(shellDo.getThreadHeader("thr_auto_clicked" as ThreadId)?.migrationState).toBe(
      "migrated",
    );

    // Unblock background migration and verify it finishes cleanly + writes completion marker.
    releaseBackgroundThreads!();
    await waitForCondition(() => runner.capabilities().migration?.phase === "done");
    expect(shellDo.getMigrationCounts()).toEqual({
      projects: 1,
      totalThreads: 2,
      nativeThreads: 0,
      pendingThreads: 0,
      migratedThreads: 2,
    });
    link.disconnect();

    // Restarting HostRunner on a subsequent launch detects the completion marker and does 0 uploads.
    const uploadsBeforeRestart = uploadedPaths.length;
    const runner2 = new HostRunner({
      hostId,
      label: "Zero-CLI MacBook",
      workspaces: [{ id: "ws-auto", label: "Auto", path: tmpDir }],
      autoMigration: {
        dbPath,
        cloudOrigin: "https://semistrict.d7.example",
        token: enrolled.token,
        fetchImpl: cloudFetch,
      },
    });
    runners.push(runner2);
    await runner2.start();
    const hostSocket2 = await upgradeSocket(async () => {
      const res = await handleHostRunnerTransport(
        new Request(hostWsUrl, {
          headers: { Upgrade: "websocket", Authorization: `D7-Host ${enrolled.token}` },
        }),
        env,
        hostWsUrl,
      );
      if (!res) throw new Error("Expected WS upgrade");
      return res;
    });
    const link2 = bridgeRunnerToHostSocket(runner2, hostDo, hostSocket2);
    await waitForCondition(() => runner2.capabilities().migration?.phase === "done");
    expect(uploadedPaths.length).toBe(uploadsBeforeRestart);
    link2.disconnect();
  });
});
