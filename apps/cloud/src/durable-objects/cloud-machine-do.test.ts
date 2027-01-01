import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createPiTurn } from "../lib/cloud-pi-turn.ts";
import { AuthAccessTokenType } from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadProjectionJson,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { SourceControlDiscoveryResult } from "@t3tools/contracts/sourceControl";
import type { WorkstreamThreadFacts } from "@t3tools/contracts/workstreams";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PiTurn } from "@t3tools/contracts/cloudPiProcess";
import type { AppEnv, LinuxVmDoExecOptions } from "../env.ts";
import {
  buildCloudPiServerProvider,
  createCloudPiModels,
  parseCloudPiModelSlug,
} from "../lib/cloud-pi-models.ts";
import { createCloudPiBrowserExtension } from "../lib/cloud-pi-browser-tools.ts";
import { createCloudPiForgeExtension } from "../lib/cloud-pi-forge-tools.ts";
import {
  buildGithubWorkspaceContext,
  createCloudPiGithubWorkspaceExtension,
} from "../lib/cloud-pi-github-workspace-tools.ts";
import {
  CLOUD_THREAD_TOOLS_MIGRATIONS,
  computeNextCronRunAt,
  createCloudPiThreadExtension,
  listCloudScheduledTasks,
  runDueCloudScheduledTasks,
  toContractScheduledTask,
} from "../lib/cloud-pi-thread-tools.ts";
import { createCloudPiLinuxExtension } from "../lib/cloud-pi-tools.ts";
import { createCloudPiWorkstreamExtension } from "../lib/cloud-pi-workstream-tools.ts";
import { runSqlMigrations } from "../db/migrate.ts";
import {
  ensureDefaultCloudMachine,
  isCloudMachineId,
  machineAccount,
  machineTransport,
} from "../http/machines.ts";
import { createDurableObjectState, upgradeSocket } from "../testing/durableObject.ts";

const decodeThreadProjection = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjectionJson),
);
const decodeScheduledTask = Schema.decodeUnknownSync(Schema.toCodecJson(ScheduledTask));
const decodeSourceControlDiscovery = Schema.decodeUnknownSync(
  Schema.toCodecJson(SourceControlDiscoveryResult),
);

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

const { CloudMachineDO, registerCloudMachineVmFactory } = await import("./cloud-machine-do.ts");

async function makeDpopKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as DpopPublicJwk;
  const thumbprint = computeDpopJwkThumbprint(publicJwk);
  let seq = 0;

  const sign = async (input: {
    readonly method: string;
    readonly url: string;
    readonly accessToken?: string;
    readonly jti?: string;
  }) => {
    seq += 1;
    const header = Buffer.from(
      JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        htm: input.method.toUpperCase(),
        htu: input.url,
        jti: input.jti ?? `jti-${seq}-${Math.random().toString(36).slice(2)}`,
        iat: Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1_000),
        ...(input.accessToken ? { ath: computeDpopAccessTokenHash(input.accessToken) } : {}),
      }),
    ).toString("base64url");
    const rawSig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    const sig = Buffer.from(rawSig).toString("base64url");
    return `${header}.${payload}.${sig}`;
  };

  return { thumbprint, sign };
}

function makeTestEnv(overrides?: Partial<AppEnv>): AppEnv {
  return {
    SESSION_SECRET: "test-session-secret-0123456789abcdef",
    OPENAI_API_KEY: "sk-test",
    ...overrides,
  } as unknown as AppEnv;
}

describe("CloudMachineDO", () => {
  afterEach(() => {
    registerCloudMachineVmFactory(null);
    vi.restoreAllMocks();
  });

  it("enforces DPoP relay auth, single-use bootstrap exchange, JTI replay defense, and runs all 192 statev2.sqlite migrations", async () => {
    const ctx = createDurableObjectState();
    const env = makeTestEnv();
    const machine = new CloudMachineDO(ctx, env);
    const baseUrl = "https://m-c0d000000000000000000000000000000000000000000001.d7.example";

    // Unenrolled rejects everything with 404.
    const unenrolled = await machine.fetch(new Request(`${baseUrl}/.well-known/t3/environment`));
    expect(unenrolled.status).toBe(404);

    expect(machine.enroll("gh:alice", "Alice Cloud DO", "env-cloud-1")).toBe(true);
    expect(machine.enroll("gh:bob", "Should fail")).toBe(false);
    expect(machine.describe("gh:alice")).toMatchObject({
      environmentId: "env-cloud-1",
      label: "Alice Cloud DO",
      online: true,
    });
    expect(machine.describe("gh:bob")).toBeNull();
    expect(machine.linkedOwner("env-cloud-1")).toBe("gh:alice");

    // Discovery descriptor works without auth.
    const descRes = await machine.fetch(new Request(`${baseUrl}/.well-known/t3/environment`));
    expect(descRes.status).toBe(200);
    const desc = (await descRes.json()) as {
      environmentId: string;
      label: string;
      platform: { os: string; machine: string };
      alwaysOn: boolean;
    };
    expect(desc.environmentId).toBe("env-cloud-1");
    expect(desc.label).toBe("Alice Cloud DO");
    expect(desc.platform.os).toBe("linux");
    expect(desc.platform.machine).toBe("cloud");
    expect(desc.alwaysOn).toBe(true);

    // Unauthenticated /api/* fails closed with 401.
    const unauth = await machine.fetch(new Request(`${baseUrl}/api/do/status`));
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toBe("DPoP");

    const ownerKey = await makeDpopKeyPair();
    const attackerKey = await makeDpopKeyPair();

    // Non-owner cannot mint bootstrap credential.
    expect(await machine.issueCredential("gh:bob", attackerKey.thumbprint)).toBeNull();

    // Owner mints bootstrap credential bound to ownerKey.thumbprint.
    const issued = await machine.issueCredential("gh:alice", ownerKey.thumbprint);
    expect(issued?.credential).toBeTruthy();

    // Attacker key cannot exchange owner's bootstrap credential.
    const attackerExchange = await machine.fetch(
      new Request(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          DPoP: await attackerKey.sign({ method: "POST", url: `${baseUrl}/oauth/token` }),
        },
        body: new URLSearchParams({ subject_token: issued!.credential }),
      }),
    );
    expect(attackerExchange.status).toBe(401);

    // Owner exchanges bootstrap credential for DPoP access token.
    const exchangeRes = await machine.fetch(
      new Request(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          DPoP: await ownerKey.sign({ method: "POST", url: `${baseUrl}/oauth/token` }),
        },
        body: new URLSearchParams({ subject_token: issued!.credential }),
      }),
    );
    expect(exchangeRes.status).toBe(200);
    const tokenJson = (await exchangeRes.json()) as {
      access_token: string;
      token_type: string;
      issued_token_type: string;
      expires_in: number;
    };
    expect(tokenJson.token_type).toBe("DPoP");
    expect(tokenJson.issued_token_type).toBe(AuthAccessTokenType);
    expect(tokenJson.expires_in).toBeGreaterThan(0);

    // Single-use bootstrap credential cannot be exchanged a second time.
    const secondExchange = await machine.fetch(
      new Request(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          DPoP: await ownerKey.sign({ method: "POST", url: `${baseUrl}/oauth/token` }),
        },
        body: new URLSearchParams({ subject_token: issued!.credential }),
      }),
    );
    expect(secondExchange.status).toBe(401);

    // Authenticated GET /api/do/status runs all 192 statev2.sqlite migrations.
    const statusUrl = `${baseUrl}/api/do/status`;
    const fixedJti = "fixed-replay-jti";
    const statusProof = await ownerKey.sign({
      method: "GET",
      url: statusUrl,
      accessToken: tokenJson.access_token,
      jti: fixedJti,
    });
    const statusRes = await machine.fetch(
      new Request(statusUrl, {
        headers: {
          Authorization: `DPoP ${tokenJson.access_token}`,
          DPoP: statusProof,
        },
      }),
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      environmentId: string;
      migrationHead: number;
      latestSequence: number;
      projectCount: number;
      threadCount: number;
    };
    expect(statusJson.environmentId).toBe("env-cloud-1");
    expect(statusJson.migrationHead).toBeGreaterThanOrEqual(190);
    expect(statusJson.latestSequence).toBe(0);

    // Replaying the exact same DPoP JTI fails closed with 401.
    const replayRes = await machine.fetch(
      new Request(statusUrl, {
        headers: {
          Authorization: `DPoP ${tokenJson.access_token}`,
          DPoP: statusProof,
        },
      }),
    );
    expect(replayRes.status).toBe(401);

    // Access token renewal works with matching DPoP proof.
    const renewRes = await machine.fetch(
      new Request(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          DPoP: await ownerKey.sign({ method: "POST", url: `${baseUrl}/oauth/token` }),
        },
        body: new URLSearchParams({
          subject_token: tokenJson.access_token,
          subject_token_type: AuthAccessTokenType,
        }),
      }),
    );
    expect(renewRes.status).toBe(200);

    // Revoking deletes machine state and invalidates all tokens.
    await machine.revoke("gh:alice");
    expect(machine.describe("gh:alice")).toBeNull();
    const afterRevoke = await machine.fetch(
      new Request(statusUrl, {
        headers: {
          Authorization: `DPoP ${tokenJson.access_token}`,
          DPoP: await ownerKey.sign({
            method: "GET",
            url: statusUrl,
            accessToken: tokenJson.access_token,
          }),
        },
      }),
    );
    expect(afterRevoke.status).toBe(404);
  });

  it("executes commands via registered VM and completes a durable alarm-driven agent run", async () => {
    const ctx = createDurableObjectState();
    const env = makeTestEnv();
    const machine = new CloudMachineDO(ctx, env);
    const baseUrl = "https://m-c0d000000000000000000000000000000000000000000002.d7.example";
    machine.enroll("gh:alice", "Agent DO", "env-cloud-2");

    const executed: string[] = [];
    registerCloudMachineVmFactory(async () => ({
      exec: async (cmd, args) => {
        executed.push([cmd, ...args].join(" "));
        return { exitCode: 0, stdout: "fork-ok\n", stderr: "" };
      },
    }));

    const key = await makeDpopKeyPair();
    const issued = await machine.issueCredential("gh:alice", key.thumbprint);
    const tokenRes = await machine.fetch(
      new Request(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          DPoP: await key.sign({ method: "POST", url: `${baseUrl}/oauth/token` }),
        },
        body: new URLSearchParams({ subject_token: issued!.credential }),
      }),
    );
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };

    // 1. Direct /api/do/exec
    const execUrl = `${baseUrl}/api/do/exec`;
    const execRes = await machine.fetch(
      new Request(execUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `DPoP ${accessToken}`,
          DPoP: await key.sign({ method: "POST", url: execUrl, accessToken }),
        },
        body: JSON.stringify({ cmd: "/bin/bash", args: ["-c", "echo hi | tr a-z A-Z"] }),
      }),
    );
    expect(execRes.status).toBe(200);
    expect(await execRes.json()).toEqual({ exitCode: 0, stdout: "fork-ok\n", stderr: "" });
    expect(executed).toEqual(["/bin/bash -c echo hi | tr a-z A-Z"]);

    // 2. Durable multi-step agent loop via POST /api/do/runs + alarm()
    let llmStep = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      llmStep += 1;
      if (llmStep === 1) {
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "bash",
                      arguments: JSON.stringify({ command: "hotbed ps" }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Verified hotbed ps inside Linux DO.",
            },
          },
        ],
      });
    });

    const runsUrl = `${baseUrl}/api/do/runs`;
    const enqueueRes = await machine.fetch(
      new Request(runsUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `DPoP ${accessToken}`,
          DPoP: await key.sign({ method: "POST", url: runsUrl, accessToken }),
        },
        body: JSON.stringify({ id: "run-1", threadId: "thr-1", prompt: "Check hotbed" }),
      }),
    );
    expect(enqueueRes.status).toBe(201);
    expect(ctx.alarmAt()).not.toBeNull();

    // Drive alarm step 1 (tool call) and step 2 (final answer).
    await machine.alarm();
    await machine.alarm();

    const listRes = await machine.fetch(
      new Request(`${runsUrl}?threadId=thr-1`, {
        headers: {
          Authorization: `DPoP ${accessToken}`,
          DPoP: await key.sign({ method: "GET", url: runsUrl, accessToken }),
        },
      }),
    );
    expect(listRes.status).toBe(200);
    const { runs } = (await listRes.json()) as {
      runs: Array<{ id: string; status: string; messages_json: string }>;
    };
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("completed");
    expect(runs[0]?.messages_json).toContain("Verified hotbed ps inside Linux DO.");
    expect(executed).toContain("/bin/bash -c hotbed ps");
  });

  it("creates, routes, and unlinks disjoint cloud- machines without overlapping 48-hex desktop IDs", async () => {
    expect(isCloudMachineId(`c0d0${"1".repeat(44)}`)).toBe(false);
    expect(isCloudMachineId(`cloud-${"1".repeat(42)}`)).toBe(true);

    const cloudDos = new Map<string, InstanceType<typeof CloudMachineDO>>();
    const machineRows: Array<{ id: string; linked_at: number }> = [];
    const prefs: Record<string, unknown> = {};
    const env = makeTestEnv({
      BASE_DOMAIN: "d7.semistrict.com",
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [...machineRows],
          addMachine: async (id: string) => {
            machineRows.push({ id, linked_at: 1_700_000_000_000 });
            return true;
          },
          removeMachine: async (id: string) => {
            const idx = machineRows.findIndex((r) => r.id === id);
            if (idx >= 0) machineRows.splice(idx, 1);
          },
          clientPreferences: async (patch?: Record<string, unknown>) => {
            if (patch) Object.assign(prefs, patch);
            return { ...prefs };
          },
        }),
      } as unknown as AppEnv["USER_PROFILE_DO"],
      CLOUD_MACHINE_DO: {
        getByName: (id: string) => {
          let stub = cloudDos.get(id);
          if (!stub) {
            stub = new CloudMachineDO(createDurableObjectState(), env);
            cloudDos.set(id, stub);
          }
          return stub;
        },
      } as unknown as AppEnv["CLOUD_MACHINE_DO"],
    });

    const createRes = await machineAccount(
      new Request("https://d7.semistrict.com/api/dockyard/machines?action=create-cloud", {
        method: "POST",
        headers: {
          Origin: "https://d7.semistrict.com",
          "X-D7-Account": "gh:alice",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "My Cloud Linux" }),
      }),
      env,
      "gh:alice",
    );
    expect(createRes?.status).toBe(200);
    const created = (await createRes!.json()) as {
      id: string;
      label: string;
      machines: Array<{ id: string; online: boolean; label: string }>;
    };
    expect(isCloudMachineId(created.id)).toBe(true);
    expect(created.id.startsWith("cloud-")).toBe(true);
    expect(created.machines).toHaveLength(1);
    expect(created.machines[0]?.online).toBe(true);
    expect(created.machines[0]?.label).toBe("My Cloud Linux");

    // machineTransport routes m-cloud-... directly to CLOUD_MACHINE_DO.
    const transportUrl = new URL(
      `https://m-${created.id}.d7.semistrict.com/.well-known/t3/environment`,
    );
    const routed = await machineTransport(new Request(transportUrl), env, transportUrl);
    expect(routed?.status).toBe(200);
    const routedDesc = (await routed!.json()) as { label: string };
    expect(routedDesc.label).toBe("My Cloud Linux");

    // Unlinking the last cloud machine persists opt-out and does not immediately re-enroll it.
    const unlinkRes = await machineAccount(
      new Request(
        `https://d7.semistrict.com/api/dockyard/machines?action=unlink&id=${encodeURIComponent(created.id)}`,
        {
          method: "POST",
          headers: {
            Origin: "https://d7.semistrict.com",
            "X-D7-Account": "gh:alice",
          },
        },
      ),
      env,
      "gh:alice",
    );
    expect(unlinkRes?.status).toBe(200);
    const afterUnlink = (await unlinkRes!.json()) as Array<{ id: string }>;
    expect(afterUnlink).toHaveLength(0);
    expect(prefs.cloud_machine_opt_out).toBe(true);
  });

  it("serves /api/auth/session, single-use /api/auth/websocket-ticket/rpc, and /ws Effect RPC (probe, getConfig, subscribeShell)", async () => {
    const ctx = createDurableObjectState();
    const env = makeTestEnv();
    const machine = new CloudMachineDO(ctx, env);
    const baseUrl = `https://m-cloud-${"3".repeat(42)}.d7.example`;
    machine.enroll("gh:alice", "WS Cloud DO", "env-cloud-3");

    const key = await makeDpopKeyPair();
    const issued = await machine.issueCredential("gh:alice", key.thumbprint);
    const tokenRes = await machine.fetch(
      new Request(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          DPoP: await key.sign({ method: "POST", url: `${baseUrl}/oauth/token` }),
        },
        body: new URLSearchParams({ subject_token: issued!.credential }),
      }),
    );
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };

    // 1. GET /api/auth/session
    const sessionUrl = `${baseUrl}/api/auth/session`;
    const sessionRes = await machine.fetch(
      new Request(sessionUrl, {
        headers: {
          Authorization: `DPoP ${accessToken}`,
          DPoP: await key.sign({ method: "GET", url: sessionUrl, accessToken }),
        },
      }),
    );
    expect(sessionRes.status).toBe(200);
    const sessionJson = (await sessionRes.json()) as {
      authenticated: boolean;
      sessionMethod: string;
    };
    expect(sessionJson.authenticated).toBe(true);
    expect(sessionJson.sessionMethod).toBe("dpop-access-token");

    // 2. Mint single-use /api/auth/websocket-ticket/rpc
    const ticketUrl = `${baseUrl}/api/auth/websocket-ticket/rpc`;
    const ticketRes = await machine.fetch(
      new Request(ticketUrl, {
        method: "POST",
        headers: {
          Authorization: `DPoP ${accessToken}`,
          DPoP: await key.sign({ method: "POST", url: ticketUrl, accessToken }),
        },
      }),
    );
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    expect(ticket).toBeTruthy();

    // 3. Upgrade /ws?wsTicket=...&dpop=...
    const wsUrl = `${baseUrl}/ws`;
    const wsProof = await key.sign({ method: "GET", url: wsUrl, accessToken: ticket });
    const serverWs = await upgradeSocket(() =>
      machine.fetch(
        new Request(
          `${wsUrl}?wsTicket=${encodeURIComponent(ticket)}&dpop=${encodeURIComponent(wsProof)}`,
          { headers: { Upgrade: "websocket" } },
        ),
      ),
    );

    // Reusing the same single-use wsTicket fails closed with 401.
    const replayWs = await machine.fetch(
      new Request(
        `${wsUrl}?wsTicket=${encodeURIComponent(ticket)}&dpop=${encodeURIComponent(await key.sign({ method: "GET", url: wsUrl, accessToken: ticket }))}`,
        { headers: { Upgrade: "websocket" } },
      ),
    );
    expect(replayWs.status).toBe(401);

    // 4. Exercise Effect RPC JSON frames on the upgraded socket
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({ _tag: "Ping" }),
    );
    expect(JSON.parse(serverWs.sent.at(-1)!)).toEqual({ _tag: "Pong" });

    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({ _tag: "Request", id: "1", tag: "server.probe", payload: {}, headers: [] }),
    );
    const probeReply = JSON.parse(serverWs.sent.at(-1)!) as {
      _tag: string;
      requestId: string;
      exit: { _tag: string; value: { serverTime: string } };
    };
    expect(probeReply._tag).toBe("Exit");
    expect(probeReply.exit._tag).toBe("Success");
    expect(probeReply.exit.value.serverTime).toBeTruthy();

    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "2",
        tag: "server.getConfig",
        payload: {},
        headers: [],
      }),
    );
    const configReply = JSON.parse(serverWs.sent.at(-1)!) as {
      _tag: string;
      exit: {
        _tag: string;
        value: {
          environment: {
            environmentId: string;
            capabilities: { worktreeLaunchWithoutBaseRef?: boolean };
          };
          settings: { defaultThreadEnvMode?: string | null };
          cwd: string;
        };
      };
    };
    expect(configReply.exit._tag).toBe("Success");
    expect(configReply.exit.value.environment.environmentId).toBe("env-cloud-3");
    expect(configReply.exit.value.environment.capabilities.worktreeLaunchWithoutBaseRef).toBe(true);
    expect(configReply.exit.value.settings.defaultThreadEnvMode).toBe("local");
    expect(configReply.exit.value.cwd).toBe("/home/agent/workspace");

    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "3",
        tag: "orchestration.subscribeShell",
        payload: {},
        headers: [],
      }),
    );
    const shellReply = JSON.parse(serverWs.sent.at(-1)!) as {
      _tag: string;
      requestId: string;
      values: Array<{ kind: string; throughSequence?: number }>;
    };
    expect(shellReply).toMatchObject({ _tag: "Chunk", requestId: "3" });
    expect(shellReply.values.map((v) => v.kind)).toEqual(["snapshot", "synchronized"]);
    expect(shellReply.values[1]?.throughSequence).toBe(0);

    // 5. Launch a thread without a worktree base ref, update branch metadata, and reuseExistingThread.
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "4",
        tag: "orchestration.launchThread",
        payload: {
          commandId: "cmd-cloud-launch-1",
          threadId: "thr-cloud-launch-1",
          projectId: "cloud-do-workspace",
          title: "Cloud thread",
          modelSelection: { instanceId: "pi", model: "workers-ai/deepseek-v4.1-flash" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        headers: [],
      }),
    );
    const launchReply = JSON.parse(serverWs.sent.at(-1)!) as {
      exit: {
        _tag: string;
        value: { threadId: string; projection: { thread: { branch: string | null } } };
      };
    };
    expect(launchReply.exit._tag).toBe("Success");
    expect(launchReply.exit.value.threadId).toBe("thr-cloud-launch-1");
    expect(launchReply.exit.value.projection.thread.branch).toBe("main");

    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "5",
        tag: "orchestration.dispatchCommand",
        payload: {
          type: "thread.metadata.update",
          commandId: "cmd-cloud-branch-1",
          threadId: "thr-cloud-launch-1",
          branch: "feat/cloud",
        },
        headers: [],
      }),
    );
    expect(JSON.parse(serverWs.sent.at(-1)!).exit._tag).toBe("Success");

    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "6",
        tag: "orchestration.launchThread",
        payload: {
          commandId: "cmd-cloud-reuse-1",
          threadId: "thr-cloud-launch-1",
          reuseExistingThread: true,
          projectId: "cloud-do-workspace",
          title: "Cloud thread",
          modelSelection: { instanceId: "pi", model: "workers-ai/deepseek-v4.1-flash" },
          runtimeMode: "full-access",
          interactionMode: "plan",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: "msg-cloud-reuse-1",
            text: "Plan this change",
          },
        },
        headers: [],
      }),
    );
    const reuseReply = JSON.parse(serverWs.sent.at(-1)!) as {
      exit: {
        _tag: string;
        value: {
          threadId: string;
          resumed: boolean;
          projection: {
            thread: { branch: string | null; interactionMode: string };
            messages: ReadonlyArray<{ text: string }>;
          };
        };
      };
    };
    expect(reuseReply.exit._tag).toBe("Success");
    expect(reuseReply.exit.value.resumed).toBe(false);
    expect(reuseReply.exit.value.projection.thread.branch).toBe("feat/cloud");
    expect(reuseReply.exit.value.projection.thread.interactionMode).toBe("plan");
    expect(
      reuseReply.exit.value.projection.messages.some((m) => m.text === "Plan this change"),
    ).toBe(true);

    // Replaying the same reuse commandId succeeds even after the thread is populated.
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "7",
        tag: "orchestration.launchThread",
        payload: {
          commandId: "cmd-cloud-reuse-1",
          threadId: "thr-cloud-launch-1",
          reuseExistingThread: true,
          projectId: "cloud-do-workspace",
          title: "Cloud thread",
          modelSelection: { instanceId: "pi", model: "workers-ai/deepseek-v4.1-flash" },
          runtimeMode: "full-access",
          interactionMode: "plan",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: "msg-cloud-reuse-1",
            text: "Plan this change",
          },
        },
        headers: [],
      }),
    );
    const replayReply = JSON.parse(serverWs.sent.at(-1)!) as {
      exit: { _tag: string; value: { resumed: boolean } };
    };
    expect(replayReply.exit._tag).toBe("Success");
    expect(replayReply.exit.value.resumed).toBe(true);

    // A fresh reuse commandId against a populated thread, wrong project, or missing thread is rejected.
    for (const [id, payload] of [
      [
        "8",
        {
          commandId: "cmd-cloud-reuse-populated",
          threadId: "thr-cloud-launch-1",
          reuseExistingThread: true,
          projectId: "cloud-do-workspace",
          title: "Cloud thread",
          modelSelection: { instanceId: "pi", model: "workers-ai/deepseek-v4.1-flash" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        },
      ],
      [
        "9",
        {
          commandId: "cmd-cloud-reuse-missing",
          threadId: "thr-cloud-missing",
          reuseExistingThread: true,
          projectId: "cloud-do-workspace",
          title: "Cloud thread",
          modelSelection: { instanceId: "pi", model: "workers-ai/deepseek-v4.1-flash" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        },
      ],
    ] as const) {
      await machine.webSocketMessage(
        serverWs as unknown as WebSocket,
        JSON.stringify({
          _tag: "Request",
          id,
          tag: "orchestration.launchThread",
          payload,
          headers: [],
        }),
      );
      expect(JSON.parse(serverWs.sent.at(-1)!).exit._tag).toBe("Failure");
    }
  });

  it("supports OpenAI Codex OAuth sign-in, encrypted storage, live config push, and sign-out", async () => {
    const ctx = createDurableObjectState();
    const env = {
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      CREDENTIAL_ENCRYPTION_KEY: "test-cred-enc-key-0123456789abcdef",
    } as unknown as AppEnv;
    const machine = new CloudMachineDO(ctx, env);
    expect(machine.enroll("gh:alice", "Alice Cloud DO", "env-cloud-oauth")).toBe(true);

    const serverWs = {
      sent: [] as string[],
      send(msg: string) {
        this.sent.push(msg);
      },
    };

    // Subscribe to server config + provider auth.
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "cfg-sub",
        tag: "server.subscribeConfig",
        payload: {},
      }),
    );
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "auth-sub",
        tag: "provider.auth.subscribe",
        payload: { instanceId: "pi" },
      }),
    );
    const initialAuth = JSON.parse(serverWs.sent.at(-1)!) as {
      _tag: string;
      values: Array<{ phase: string; methods?: Array<{ id: string }> }>;
    };
    expect(initialAuth._tag).toBe("Chunk");
    expect(initialAuth.values[0]?.phase).toBe("idle");
    expect(initialAuth.values[0]?.methods?.map((m) => m.id)).toEqual([
      "openai-codex-device",
      "openai-codex-browser",
    ]);

    // Start browser PKCE flow.
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "auth-start",
        tag: "provider.auth.start",
        payload: { instanceId: "pi", methodId: "openai-codex-browser" },
      }),
    );
    const startExit = JSON.parse(serverWs.sent.at(-1)!) as {
      _tag: string;
      exit: {
        _tag: string;
        value: {
          phase: string;
          flowId: string;
          authorizationUrl: string;
          interaction: { type: string; acceptsCallback: boolean };
        };
      };
    };
    expect(startExit.exit._tag).toBe("Success");
    expect(startExit.exit.value.phase).toBe("waiting");
    expect(startExit.exit.value.interaction.type).toBe("browser");
    expect(startExit.exit.value.interaction.acceptsCallback).toBe(true);
    const authUrl = new URL(startExit.exit.value.authorizationUrl);
    expect(authUrl.origin).toBe("https://auth.openai.com");
    const state = authUrl.searchParams.get("state")!;
    expect(state).toBeTruthy();

    // Mock OpenAI token exchange returning a JWT with chatgpt_account_id and email.
    const jwtPayload = Buffer.from(
      JSON.stringify({
        email: "alice@example.com",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_codex_123" },
      }),
    ).toString("base64url");
    const fakeAccessJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.sig`;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        access_token: fakeAccessJwt,
        refresh_token: "rt_codex_456",
        expires_in: 3600,
      }),
    );

    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "auth-complete",
        tag: "provider.auth.complete",
        payload: {
          instanceId: "pi",
          flowId: startExit.exit.value.flowId,
          callbackUrl: `http://localhost:1455/auth/callback?code=authcode_xyz&state=${state}`,
        },
      }),
    );
    const completeExit = JSON.parse(serverWs.sent.at(-1)!) as {
      _tag: string;
      exit: { _tag: string; value: { phase: string; message: string } };
    };
    expect(completeExit.exit._tag).toBe("Success");
    expect(completeExit.exit.value.phase).toBe("succeeded");
    expect(completeExit.exit.value.message).toContain("alice@example.com");

    // Verify server.getConfig now reports authenticated Codex OAuth.
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({ _tag: "Request", id: "cfg-after", tag: "server.getConfig", payload: {} }),
    );
    const cfgAfter = JSON.parse(serverWs.sent.at(-1)!) as {
      exit: { value: { providers: Array<{ auth: { status: string; label: string } }> } };
    };
    expect(cfgAfter.exit.value.providers[0]?.auth.status).toBe("authenticated");
    expect(cfgAfter.exit.value.providers[0]?.auth.label).toContain("alice@example.com");

    // Verify logout clears credential and resets status to unauthenticated.
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "auth-logout",
        tag: "provider.auth.logout",
        payload: { instanceId: "pi" },
      }),
    );
    await machine.webSocketMessage(
      serverWs as unknown as WebSocket,
      JSON.stringify({
        _tag: "Request",
        id: "cfg-logged-out",
        tag: "server.getConfig",
        payload: {},
      }),
    );
    const cfgLoggedOut = JSON.parse(serverWs.sent.at(-1)!) as {
      exit: { value: { providers: Array<{ auth: { status: string } }> } };
    };
    expect(cfgLoggedOut.exit.value.providers[0]?.auth.status).toBe("unauthenticated");
  });

  it("exposes latest native Workers AI (@cf/*) models only and blocks third-party gateway routing", () => {
    const fakeAiEnv = {
      SESSION_SECRET: "test-secret-0123456789abcdef0123456789",
      AI: { run: vi.fn() },
    } as unknown as AppEnv;

    const models = createCloudPiModels(fakeAiEnv);
    const cfModels = models.getProvider("cloudflare")?.getAllModels?.() ?? [];
    expect(cfModels.length).toBeGreaterThan(0);
    expect(cfModels.every((m) => m.id.startsWith("@cf/"))).toBe(true);
    expect(cfModels.some((m) => m.id.startsWith("anthropic/"))).toBe(false);
    expect(cfModels.some((m) => m.id.startsWith("openai/"))).toBe(false);
    expect(cfModels.some((m) => m.id.startsWith("google/"))).toBe(false);

    const provider = buildCloudPiServerProvider(fakeAiEnv);
    const slugs = provider.models.map((m) => m.slug);
    expect(slugs).toContain("cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    expect(slugs).toContain("cloudflare/@cf/thinkingmachines/inkling-2-small");
    expect(slugs).toContain("cloudflare/@cf/zai-org/glm-5.3");
    expect(slugs).toContain("cloudflare/@cf/qwen/qwen3.8-27b");
    expect(slugs).toContain("cloudflare/@cf/google/gemma-4-26b-a4b-it");
    expect(slugs).toContain("cloudflare/@cf/openai/gpt-oss-120b");
    expect(slugs).toContain("cloudflare/@cf/meta/llama-4-scout-17b-16e-instruct");
    expect(slugs).toContain("cloudflare/@cf/mistralai/mistral-small-3.1-24b-instruct");
    expect(provider.models.every((m) => m.slug.startsWith("cloudflare/@cf/"))).toBe(true);

    // Third-party gateway slugs on the cloudflare provider must never route through env.AI.
    const blocked = parseCloudPiModelSlug("cloudflare/anthropic/claude-opus-5.5", {
      env: fakeAiEnv,
    });
    expect(blocked.provider).toBe("cloudflare");
    expect(blocked.id.startsWith("@cf/")).toBe(true);
  });

  it("auto-enrolls Dockyard Cloud for desktop apps via desktop-relay-session and serves CORS on /v1/environments", async () => {
    const machineRows: Array<{ id: string; linked_at: string }> = [];
    const cloudMachines = new Map<string, InstanceType<typeof CloudMachineDO>>();
    const env = {
      SESSION_SECRET: "test-secret-0123456789abcdef0123456789",
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [...machineRows],
          addMachine: async (id: string) => {
            if (!machineRows.some((r) => r.id === id)) {
              machineRows.push({ id, linked_at: "2026-12-28T00:00:00Z" });
            }
            return true;
          },
          removeMachine: async () => {},
          useRelayProof: async () => true,
        }),
      },
      MACHINE_DO: {
        getByName: () => ({
          linkedOwner: async () => "usr_alice",
          describe: async () => ({
            environmentId: "env_desktop_mac",
            label: "MacBook Pro",
            online: true,
          }),
        }),
      },
      CLOUD_MACHINE_DO: {
        getByName: (id: string) => {
          let instance = cloudMachines.get(id);
          if (!instance) {
            instance = new CloudMachineDO(
              createDurableObjectState() as unknown as DurableObjectState,
              env,
            );
            cloudMachines.set(id, instance);
          }
          return instance;
        },
      },
    } as unknown as AppEnv;

    const ensuredId = await ensureDefaultCloudMachine(env, "usr_alice");
    expect(ensuredId && isCloudMachineId(ensuredId)).toBe(true);

    const desktopKey = "a".repeat(43);
    const sessionReq = new Request("https://d7.semistrict.com/api/dockyard/desktop-relay-session", {
      method: "POST",
      headers: {
        Authorization: `D7-Machine ${desktopKey}`,
        "X-D7-Environment-Id": "env_desktop_mac",
      },
    });
    const sessionRes = await machineTransport(sessionReq, env, new URL(sessionReq.url));
    expect(sessionRes?.status).toBe(200);
    const sessionData = (await sessionRes?.json()) as {
      relayUrl: string;
      accountId: string;
      token: string;
    };
    expect(sessionData.relayUrl).toBe("https://d7.semistrict.com");
    expect(sessionData.accountId).toBe("usr_alice");
    expect(sessionData.token.length).toBeGreaterThan(20);

    // Preflight OPTIONS and GET /v1/environments must include CORS headers and list Dockyard Cloud.
    const preflightReq = new Request("https://d7.semistrict.com/v1/environments", {
      method: "OPTIONS",
    });
    const preflightRes = await machineTransport(preflightReq, env, new URL(preflightReq.url));
    expect(preflightRes?.status).toBe(204);
    expect(preflightRes?.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const listReq = new Request("https://d7.semistrict.com/v1/environments", {
      method: "GET",
      headers: { Authorization: `Bearer ${sessionData.token}` },
    });
    const listRes = await machineTransport(listReq, env, new URL(listReq.url));
    expect(listRes?.status).toBe(200);
    expect(listRes?.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const listed = (await listRes?.json()) as {
      environments: Array<{ id: string; label?: string; online: boolean; environmentId?: string }>;
    };
    const cloudEnv = listed.environments.find((e) => isCloudMachineId(e.id));
    expect(cloudEnv).toBeDefined();
    expect(cloudEnv?.label).toBe("Dockyard Cloud");
    expect(cloudEnv?.online).toBe(true);
  });

  it("supports full workstream coordinator lifecycle RPCs on CloudMachineDO", async () => {
    const state = createDurableObjectState();
    const recordedReports: Array<{ threadId: string; status: string }> = [];
    const ackedSeqs: Array<{ wsId: string; threadId: string; seq: number }> = [];
    const acceptedStarts: Array<{ wsId: string; threadId: string }> = [];

    const env = {
      SESSION_SECRET: "test-secret-0123456789abcdef0123456789",
      USER_PROFILE_DO: {
        getByName: () => ({
          listCachedOrgs: async () => [{ orgId: "org_1", isPersonal: false }],
        }),
      },
      ORG_DO: {
        getByName: () => ({
          workstreamThreadsOf: async () => [
            {
              threadId: "thr_coord_1",
              environmentId: "env_cloud_ws",
              recap: null,
              reported: false,
            },
          ],
          recordWorkstreamThread: async (
            _owner: string,
            threadId: string,
            news: { status: string },
          ) => {
            recordedReports.push({ threadId, status: news.status });
          },
          acknowledgeCoordinatorEvents: async (wsId: string, threadId: string, seq: number) => {
            ackedSeqs.push({ wsId, threadId, seq });
          },
          handleCoordinatorStartAccepted: async (wsId: string, threadId: string) => {
            acceptedStarts.push({ wsId, threadId });
          },
        }),
      },
    } as unknown as AppEnv;

    registerCloudMachineVmFactory(async () => ({
      exec: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }),
    }));

    const machine = new CloudMachineDO(state as unknown as DurableObjectState, env);
    machine.enroll("usr_alice", "Dockyard Cloud", "env_cloud_ws", `cloud-${"1".repeat(42)}`);

    const desc = machine.describe("usr_alice");
    expect(desc).toMatchObject({
      environmentId: "env_cloud_ws",
      label: "Dockyard Cloud",
      online: true,
    });
    expect(typeof desc?.protocol).toBe("number");

    const started = await machine.startWorkstreamCoordinator("usr_alice", {
      threadId: "thr_coord_1",
      workstreamId: "ws_123",
      title: "Launch Coordinator",
      goal: "Keep tasks on track",
      projectRepos: [],
      avatarSeed: "seed-ws-123",
      prompt: "! echo ready",
    });
    expect(started).toEqual({ started: true, environmentId: "env_cloud_ws" });
    expect(acceptedStarts).toEqual([{ wsId: "ws_123", threadId: "thr_coord_1" }]);
    expect(await machine.locate("usr_alice", "thr_coord_1")).toBe("env_cloud_ws");

    const delivered = await machine.queueWorkstreamNotice("usr_alice", "ws_123", {
      id: "workstream:ws_123:update:seq:7",
      threadId: "thr_coord_1" as never,
      mode: "queue",
      text: "! echo wake",
    });
    expect(delivered).toBe(true);
    expect(ackedSeqs).toEqual([{ wsId: "ws_123", threadId: "thr_coord_1", seq: 7 }]);

    // Retrying the same workstream delivery does not dispatch a duplicate user message.
    await machine.queueWorkstreamNotice("usr_alice", "ws_123", {
      id: "workstream:ws_123:update:seq:7",
      threadId: "thr_coord_1" as never,
      mode: "queue",
      text: "! echo wake",
    });

    const histBuf = await machine.history("usr_alice", "thread:thr_coord_1");
    expect(histBuf).not.toBeNull();
    const histEnvelope = JSON.parse(new TextDecoder().decode(histBuf!)) as {
      snapshotSequence: number;
      projection: unknown;
    };
    expect(Number.isInteger(histEnvelope.snapshotSequence)).toBe(true);
    const decodedHist = decodeThreadProjection(histEnvelope.projection);
    expect(decodedHist.thread.id).toBe("thr_coord_1");
    expect(decodedHist.thread.persistentIdentity?.name).toBe("Launch Coordinator");
    expect(decodedHist.messages.filter((m) => m.text === "! echo wake")).toHaveLength(1);

    await machine.retireWorkstreamCoordinator("usr_alice", "thr_coord_1", "ws_123");
    const retiredBuf = await machine.history("usr_alice", "thread:thr_coord_1");
    const retiredEnvelope = JSON.parse(new TextDecoder().decode(retiredBuf!)) as {
      snapshotSequence: number;
      projection: unknown;
    };
    const decodedRetired = decodeThreadProjection(retiredEnvelope.projection);
    expect(decodedRetired.thread.settledAt).not.toBeNull();
    expect(decodedRetired.thread.persistentIdentity ?? null).toBeNull();
    expect(recordedReports.some((r) => r.threadId === "thr_coord_1")).toBe(true);
  });

  it("supports multiplayer collab live view, collaborator prompts, and access revocation on CloudMachineDO", async () => {
    const state = createDurableObjectState();
    const env = makeTestEnv();
    registerCloudMachineVmFactory(async () => ({
      exec: async () => ({ exitCode: 0, stdout: "collab-ok\n", stderr: "" }),
    }));
    const machine = new CloudMachineDO(state as unknown as DurableObjectState, env);
    machine.enroll("usr_alice", "Dockyard Cloud", "env_cloud_mp", `cloud-${"2".repeat(42)}`);

    await machine.startWorkstreamCoordinator("usr_alice", {
      threadId: "thr_mp_1",
      workstreamId: "ws_mp",
      title: "Shared Cloud Thread",
      goal: "Test multiplayer",
      projectRepos: [],
      avatarSeed: "seed-mp",
      prompt: "! echo hello",
    });

    // Non-owner cannot send collaborator prompts.
    const denied = await machine.dispatchCollaboratorPrompt({
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice",
      threadId: "thr_mp_1",
      actingUserId: "usr_bob",
      actingDisplayName: "Bob",
      actingLogin: "bob",
      actingAvatarUrl: null,
      text: "! echo nope",
    });
    expect(denied).toMatchObject({ ok: false, status: 403 });

    // Owner prompt dispatches immediately without waiting.
    const sent = await machine.dispatchCollaboratorPrompt({
      ownerUserId: "usr_alice",
      ownerDisplayName: "Alice",
      threadId: "thr_mp_1",
      actingUserId: "usr_alice",
      actingDisplayName: "Alice",
      actingLogin: "alice",
      actingAvatarUrl: null,
      text: "! echo live",
    });
    expect(sent).toEqual({ ok: true, waiting: false });
    expect(machine.cancelPrompt("usr_alice", "thr_mp_1", "p-1")).toBe(false);

    // Collaborator connects to collab.internal/ws and receives meta + valid SyncedThreadSnapshot + ping/pong + revocation.
    const collabWs = await upgradeSocket(() =>
      machine.fetch(
        new Request("https://collab.internal/ws", {
          headers: {
            Upgrade: "websocket",
            "X-D7-Thread-Id": "thr_mp_1",
            "X-D7-Owner-User-Id": "usr_alice",
            "X-D7-Owner-Display-Name": encodeURIComponent("Alice"),
            "X-D7-Role": "view",
            "X-D7-User-Id": "usr_bob",
            "X-D7-Org-Id": "org_1",
          },
        }),
      ),
    );
    const frames = collabWs.sent.map(
      (raw) => JSON.parse(raw) as { type: string; live?: boolean; snapshot?: unknown },
    );
    expect(frames.some((f) => f.type === "meta" && f.live === true)).toBe(true);
    const snapFrame = frames.find((f) => f.type === "cached-snapshot");
    expect(snapFrame).toBeDefined();
    const synced = snapFrame!.snapshot as { snapshotSequence: number; projection: unknown };
    expect(Number.isInteger(synced.snapshotSequence)).toBe(true);
    expect(decodeThreadProjection(synced.projection).thread.id).toBe("thr_mp_1");

    // Ping/pong works on collab socket.
    const serverSockets = state.getWebSockets("collab-thread:thr_mp_1");
    expect(serverSockets).toHaveLength(1);
    await machine.webSocketMessage(serverSockets[0]!, '{"type":"ping"}');
    expect(collabWs.sent).toContain('{"type":"pong"}');

    // Revoking access notifies and closes Bob's socket.
    machine.revokeCollabThreadAccess({
      ownerUserId: "usr_alice",
      threadId: "thr_mp_1",
      allowedUserIds: ["usr_charlie"],
    });
    expect(collabWs.sent.some((raw) => raw.includes('"type":"revoked"'))).toBe(true);
  });

  it("wires full d7_*, t3_*, forge, cron alarm, and env.BROWSER preview extensions", async () => {
    const state = createDurableObjectState();
    runSqlMigrations(state.storage.sql, [...CLOUD_THREAD_TOOLS_MIGRATIONS]);

    // 1. Workstream extension registers all d7_* tools (including coordinator & events) with role enforcement.
    const createdItems: Array<string> = [];
    const suggestedTitles: Array<string> = [];
    const unlinkedWorkstreams: Array<string> = [];
    const orgMock = {
      getActiveMemberAccess: async () => ({
        role: "admin",
        roles: ["admin"],
        permissions: ["org:manage", "threads:read", "threads:write"],
        isAdmin: true,
      }),
      listWorkstreams: async () => [{ id: "ws_1", title: "Alpha" }],
      listWorkstreamsWithThreads: async () => [{ id: "ws_1", title: "Alpha", threads: [] }],
      createWorkstream: async (input: { title: string }) => ({ id: "ws_new", title: input.title }),
      deleteWorkstream: async () => true,
      addWorkstreamItem: async (_wsId: string, input: { title: string }) => {
        createdItems.push(input.title);
        return {
          item: { id: `item_${createdItems.length}`, title: input.title },
          workstream: { id: "ws_1" },
        };
      },
      deleteWorkstreamItem: async () => ({ itemId: "item_1", workstream: { id: "ws_1" } }),
      moveWorkstreamItems: async (
        _sourceWsId: string,
        input: { destinationWorkstreamId: string; itemIds: ReadonlyArray<string> },
      ) => ({
        ok: true,
        movedItems: input.itemIds.map((id) => ({
          id,
          workstreamId: input.destinationWorkstreamId,
        })),
        clearedDependencyItemIds: [],
        sourceWorkstream: { id: "ws_1" },
        destinationWorkstream: { id: input.destinationWorkstreamId },
      }),
      reorderWorkstreamTasks: async (wsId: string, input: { taskIds: ReadonlyArray<string> }) => ({
        ok: true,
        workstream: { id: wsId },
        taskIds: input.taskIds,
        itemOrders: input.taskIds.map((id, sortOrder) => ({ id, sortOrder })),
        updatedAt: 1,
      }),
      linkWorkstreamThread: async (wsId: string) =>
        wsId === "ws_missing" ? null : { threads: [], workstream: { id: wsId } },
      listThreadWorkstreamLinks: async () => [
        { workstreamId: "ws_old_1", title: "Old 1", status: "active" },
        { workstreamId: "ws_old_2", title: "Old 2", status: "active" },
      ],
      unlinkWorkstreamThread: async (wsId: string) => {
        unlinkedWorkstreams.push(wsId);
        return { threads: [], workstream: { id: wsId } };
      },
      suggestTask: async (input: { title: string }) => {
        suggestedTitles.push(input.title);
        return {
          item: { id: "item_sug", title: input.title },
          workstream: { id: "ws_1" },
          task: { id: "item_sug" },
        };
      },
      listOrgTasks: async () => ({ tasks: [], pendingSuggestions: [] }),
      listMembers: async () => [{ userId: "usr_alice", githubLogin: "alice" }],
      listTeams: async () => [{ teamId: "team_1", slug: "core" }],
      catchUp: async () => [{ workstreamId: "ws_1", title: "Alpha", summary: "All green" }],
      mergeWorkstreams: async () => ({ workstream: { id: "ws_target" } }),
      updateWorkstreamParticipants: async () => ({ id: "ws_1" }),
      claimWorkstreamTask: async () => ({
        ok: true,
        item: { id: "item_1" },
        workstream: { id: "ws_1" },
        task: {},
      }),
      listWorkstreamEvents: async () => ({ events: [], latestSeq: 0 }),
      getThreadAccess: async (threadId: string) =>
        threadId === "thr_bob" ? { myRole: "view", ownerUserId: "usr_bob" } : null,
    };
    const bobThread = {
      projection: {
        thread: { title: "Release Coordinator" },
        messages: Array.from({ length: 12 }, (_, index) => ({
          id: `m${index}`,
          role: "assistant",
          text: `Step ${index}. ${"Checked the build. ".repeat(160)}`,
          createdAt: "2026-12-31T09:59:00Z",
        })),
        updatedAt: "2026-12-31T10:00:00.000Z",
      },
      hasMoreHistory: true,
    };
    const env = makeTestEnv({
      MACHINE_DO: {
        getByName: () => ({
          describe: async () => ({ environmentId: "env_bob", label: "Bob's Mac", online: false }),
          history: async (owner: string, name: string) =>
            owner === "usr_bob" && name === "thread:thr_bob"
              ? new TextEncoder().encode(JSON.stringify(bobThread)).buffer
              : null,
        }),
      } as unknown as AppEnv["MACHINE_DO"],
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({ login: "alice", displayName: "Alice", avatarUrl: null }),
          listCachedOrgs: async () => [{ orgId: "org_1", isPersonal: false }],
          getActiveOrgId: async () => "org_1",
          getFreshForgeToken: async () => ({
            provider: "github",
            login: "alice",
            accessToken: "gho_test_token",
            expiresAt: 1_900_000_000_000,
            scope: "repo",
          }),
          machineList: async () => [{ id: "m_bob", linked_at: "2026-01-01T00:00:00Z" }],
        }),
      } as unknown as AppEnv["USER_PROFILE_DO"],
      ORG_DO: {
        getByName: () => orgMock,
      } as unknown as AppEnv["ORG_DO"],
    });

    const wsExt = createCloudPiWorkstreamExtension({
      env,
      getMachineInfo: () => ({
        owner: "usr_alice",
        environmentId: "env_cloud_1",
        machineId: `cloud-${"3".repeat(42)}`,
      }),
      getActiveThreadId: () => "thr_active",
    });
    expect(wsExt.sections?.length).toBe(1);
    const wsToolNames = new Set((wsExt.tools ?? []).map((t) => t.name));
    for (const required of [
      "d7_create_workstream",
      "d7_delete_workstream",
      "d7_move_workstream_items",
      "d7_reorder_workstream_tasks",
      "d7_delete_workstream_item",
      "d7_unlink_workstream_thread",
      "d7_suggest_task",
      "d7_suggest_close_workstream",
      "d7_task_action",
      "d7_list_tasks",
      "d7_list_members",
      "d7_catch_up",
      "d7_merge_workstreams",
      "d7_update_workstream_participants",
      "d7_schedule_rollout",
      "d7_set_workstream_coordinator",
      "d7_list_workstream_events",
      "d7_list_projects",
      "d7_get_project",
      "d7_create_project",
      "d7_update_project",
    ]) {
      expect(wsToolNames.has(required)).toBe(true);
    }

    const firstOutputText = (res: {
      readonly output?: ReadonlyArray<{ readonly text?: string }>;
    }) => res.output?.[0]?.text ?? "";

    const suggestTool = wsExt.tools!.find((t) => t.name === "d7_suggest_task")!;
    const blankSuggestRes = await suggestTool.execute(
      { workstreamId: "   ", title: "Should fail", prompt: "Do not call OrgDO" },
      { conversationId: "test", callId: "test" },
    );
    expect(blankSuggestRes.isError).toBe(true);
    expect(firstOutputText(blankSuggestRes as never)).toContain("workstreamId is required");
    expect(suggestedTitles).toEqual([]);

    const rolloutTool = wsExt.tools!.find((t) => t.name === "d7_schedule_rollout")!;
    const rolloutRes = await rolloutTool.execute(
      {
        workstreamId: "ws_1",
        stages: [
          { title: "Stage 10%", prompt: "Roll out 10%" },
          { title: "Stage 100%", prompt: "Roll out 100%", delayHoursAfterPrevious: 24 },
        ],
      },
      { conversationId: "test", callId: "test" },
    );
    expect(rolloutRes.isError).toBeUndefined();
    expect(createdItems).toEqual(["Stage 10%", "Stage 100%"]);

    const moveTool = wsExt.tools!.find((t) => t.name === "d7_move_workstream_items")!;
    const moveRes = await moveTool.execute(
      {
        sourceWorkstreamId: "ws_1",
        destinationWorkstreamId: "ws_2",
        itemIds: ["item_1", "item_2"],
      },
      { conversationId: "test", callId: "test" },
    );
    expect(moveRes.isError).toBeUndefined();
    expect(JSON.parse(firstOutputText(moveRes as never))).toMatchObject({
      movedItems: [
        { id: "item_1", workstreamId: "ws_2" },
        { id: "item_2", workstreamId: "ws_2" },
      ],
    });

    const reorderTool = wsExt.tools!.find((t) => t.name === "d7_reorder_workstream_tasks")!;
    const reorderRes = await reorderTool.execute(
      {
        workstreamId: "ws_1",
        taskIds: ["item_2", "item_1"],
      },
      { conversationId: "test", callId: "test" },
    );
    expect(reorderRes.isError).toBeUndefined();
    expect(JSON.parse(firstOutputText(reorderRes as never))).toMatchObject({
      taskIds: ["item_2", "item_1"],
    });

    const linkTool = wsExt.tools!.find((t) => t.name === "d7_link_workstream_thread")!;
    const missingLinkRes = await linkTool.execute(
      { workstreamId: "ws_missing", threadIds: ["thr_active"], move: true },
      { conversationId: "test", callId: "test" },
    );
    expect(missingLinkRes.isError).toBe(true);
    expect(unlinkedWorkstreams).toEqual([]);

    const moveThreadRes = await linkTool.execute(
      { workstreamId: "ws_2", threadIds: ["thr_active"], move: true },
      { conversationId: "test", callId: "test" },
    );
    expect(moveThreadRes.isError).toBeUndefined();
    expect(unlinkedWorkstreams).toEqual(["ws_old_1", "ws_old_2"]);

    // 2. Cron helper computes exact next UTC minute.
    const nextCron = computeNextCronRunAt("30 9 * * *", Date.UTC(2026, 0, 1, 9, 0, 0));
    expect(nextCron).toBe(Date.UTC(2026, 0, 1, 9, 30, 0));

    // 3. Thread extension registers cross-thread, questions, delegation, and cron tools.
    const alarms: Array<number | null> = [];
    let scheduledBroadcasts = 0;
    const threadExt = createCloudPiThreadExtension({
      env,
      sql: state.storage.sql as never,
      getMachineInfo: () => ({
        owner: "usr_alice",
        environmentId: "env_cloud_1",
        label: "Dockyard Cloud",
        machineId: `cloud-${"3".repeat(42)}`,
      }),
      getActiveThreadId: () => "thr_active",
      getServerRuntime: () => {
        throw new Error("not needed for this call");
      },
      getRpcContext: () => null,
      scheduleAlarm: async (atMs) => {
        alarms.push(atMs);
      },
      onScheduledTasksChanged: () => {
        scheduledBroadcasts += 1;
      },
    });
    const threadToolNames = new Set((threadExt.tools ?? []).map((t) => t.name));
    for (const required of [
      "t3_environment_links",
      "t3_thread_list",
      "t3_thread_read",
      "t3_thread_send",
      "t3_thread_launch",
      "t3_thread_ask",
      "t3_thread_answer",
      "t3_thread_organize",
      "t3_thread_identity",
      "ask_user_question",
      "record_question_assumption",
      "keep_question_open",
      "delegate_task",
      "task_status",
      "task_cancel",
      "schedule_task",
      "list_scheduled_tasks",
      "delete_scheduled_task",
      "run_scheduled_task_now",
    ]) {
      expect(threadToolNames.has(required)).toBe(true);
    }

    // A teammate's shared thread on an offline machine comes from the saved copy, marked as one.
    const readTool = threadExt.tools!.find((t) => t.name === "t3_thread_read")!;
    const readPage = async (beforePosition?: number) => {
      const page = JSON.parse(
        firstOutputText(
          (await readTool.execute(
            {
              threadId: "thr_bob",
              environmentId: "env_bob",
              ...(beforePosition === undefined ? {} : { beforePosition }),
            },
            { conversationId: "test", callId: "test" },
          )) as never,
        ),
      ) as { messages: Array<{ id: string }>; earlierPosition?: number };
      expect(page).toMatchObject({
        title: "Release Coordinator",
        savedCopy: { partial: true, asOf: "2026-12-31T10:00:00.000Z" },
      });
      return page;
    };
    // The newest messages come first, and paging back reaches every older one.
    let page = await readPage();
    const read = page.messages.map(({ id }) => id);
    expect(read.at(-1)).toBe("m11");
    expect(read.length).toBeLessThan(12);
    while (page.earlierPosition !== undefined) {
      page = await readPage(page.earlierPosition);
      read.unshift(...page.messages.map(({ id }) => id));
    }
    expect(read).toEqual(bobThread.projection.messages.map(({ id }) => id));
    const unsharedRes = await readTool.execute(
      { threadId: "thr_private", environmentId: "env_bob" },
      { conversationId: "test", callId: "test" },
    );
    expect(unsharedRes.isError).toBe(true);

    const schedTool = threadExt.tools!.find((t) => t.name === "schedule_task")!;
    const badCronRes = await schedTool.execute(
      { title: "Monthly check", prompt: "Run monthly", cronExpression: "0 0 1 * *" },
      { conversationId: "test", callId: "test" },
    );
    expect(badCronRes.isError).toBe(true);

    const schedRes = await schedTool.execute(
      { title: "Five min check", prompt: "Run check", cronExpression: "*/5 * * * *" },
      { conversationId: "test", callId: "test" },
    );
    expect(schedRes.isError).toBeUndefined();
    expect(alarms.length).toBe(1);
    expect(scheduledBroadcasts).toBe(1);

    // Pause then re-enable scheduled task recomputes nextRunAt and produces a contract-valid ScheduledTask.
    const schedCreated = JSON.parse(firstOutputText(schedRes as never)) as {
      scheduledTaskId: string;
    };
    await schedTool.execute(
      { scheduledTaskId: schedCreated.scheduledTaskId, enabled: false },
      { conversationId: "test", callId: "test" },
    );
    const reEnabledRes = await schedTool.execute(
      { scheduledTaskId: schedCreated.scheduledTaskId, enabled: true },
      { conversationId: "test", callId: "test" },
    );
    const reEnabled = JSON.parse(firstOutputText(reEnabledRes as never)) as {
      nextRunAt: string | null;
    };
    expect(reEnabled.nextRunAt).not.toBeNull();
    const contractTasks = listCloudScheduledTasks(state.storage.sql as never).map((row) =>
      decodeScheduledTask(
        toContractScheduledTask(row, {
          defaultProjectId: "cloud-do-workspace",
          defaultModelSelection: {
            instanceId: "pi",
            model: "cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
          },
        }),
      ),
    );
    expect(contractTasks).toHaveLength(1);
    expect(contractTasks[0]?.schedule).toEqual({ type: "interval", everyMs: 300_000 });

    // Failed due task advances nextRunAt rather than repeating immediately in the past.
    const pastTs = Date.UTC(2026, 0, 1, 10, 0, 0);
    state.storage.sql.exec(
      "UPDATE d7_cloud_do_scheduled_tasks SET next_run_at = ? WHERE id = ?",
      pastTs - 1_000,
      schedCreated.scheduledTaskId,
    );
    const nextAfterFailure = await runDueCloudScheduledTasks({
      sql: state.storage.sql as never,
      runtime: {
        runPromise: async () => {
          throw new Error("simulated dispatch failure");
        },
      } as never,
      rpcCtx: {} as never,
      nowMs: pastTs,
    });
    expect(nextAfterFailure).not.toBeNull();
    expect(nextAfterFailure!).toBeGreaterThan(pastTs);

    const askTool = threadExt.tools!.find((t) => t.name === "ask_user_question")!;
    const askRes = await askTool.execute(
      {
        questions: [
          {
            header: "Deploy",
            question: "Deploy now?",
            options: [
              { label: "Yes", description: "Deploy" },
              { label: "No", description: "Wait" },
            ],
          },
        ],
      },
      { conversationId: "test", callId: "test" },
    );
    const askPayload = JSON.parse(firstOutputText(askRes as never)) as {
      questionId: string;
      status: string;
    };
    expect(askPayload.status).toBe("user_inactive");
    const assumeTool = threadExt.tools!.find((t) => t.name === "record_question_assumption")!;
    const assumeRes = await assumeTool.execute(
      {
        questionId: askPayload.questionId,
        selections: { Deploy: "Yes" },
        reasoning: "Proceeding with default.",
      },
      { conversationId: "test", callId: "test" },
    );
    expect(assumeRes.isError).toBeUndefined();

    // 4. Forge extension calls GitHub REST API with getFreshForgeToken(), and refuses non-GitHub tokens.
    const forgeCalls: string[] = [];
    const forgeExt = createCloudPiForgeExtension({
      env,
      getOwner: () => "usr_alice",
      fetch: async (input) => {
        forgeCalls.push(String(input));
        return Response.json([
          {
            number: 42,
            title: "Ship Cloud DO",
            state: "open",
            html_url: "https://github.com/semistrict/d7/pull/42",
            user: { login: "alice" },
            head: { ref: "t3/d7-cloud-do", sha: "abc123" },
            base: { ref: "main" },
          },
        ]);
      },
    });
    const prListTool = forgeExt.tools!.find((t) => t.name === "pull_request_list")!;
    const prRes = await prListTool.execute(
      { repository: "semistrict/d7" },
      {
        conversationId: "test",
        callId: "test",
      },
    );
    expect(prRes.isError).toBeUndefined();
    expect(forgeCalls[0]).toContain("/repos/semistrict/d7/pulls");
    expect(firstOutputText(prRes as never)).toContain("Ship Cloud DO");

    const giteaEnv = makeTestEnv({
      USER_PROFILE_DO: {
        getByName: () => ({
          getFreshForgeToken: async () => ({
            provider: "gitea",
            login: "alice",
            accessToken: "gitea_secret",
            expiresAt: 1_900_000_000_000,
            scope: "repo",
          }),
        }),
      } as unknown as AppEnv["USER_PROFILE_DO"],
    });
    const giteaForgeExt = createCloudPiForgeExtension({
      env: giteaEnv,
      getOwner: () => "usr_alice",
    });
    const giteaRes = await giteaForgeExt
      .tools!.find((t) => t.name === "pull_request_list")!
      .execute(
        { repository: "semistrict/d7" },
        {
          conversationId: "test",
          callId: "test",
        },
      );
    expect(giteaRes.isError).toBe(true);
    expect(firstOutputText(giteaRes as never)).toContain("only support GitHub credentials");

    // 5. Linux edit tool preserves literal `$&` replacement patterns without JS expansion.
    let writtenFile = "";
    const linuxExt = createCloudPiLinuxExtension({
      getVm: async () => ({
        exec: async (_cmd, args) => {
          const script = args[1] ?? "";
          if (script.startsWith("base64 ")) {
            return {
              exitCode: 0,
              stdout: Buffer.from("const x = FOO;\n", "utf8").toString("base64"),
              stderr: "",
            };
          }
          const b64Match = /printf '%s' '([^']+)'/.exec(script);
          if (b64Match?.[1]) {
            writtenFile = Buffer.from(b64Match[1], "base64").toString("utf8");
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    });
    const editTool = linuxExt.tools!.find((t) => t.name === "edit")!;
    const editRes = await editTool.execute(
      { path: "a.ts", oldText: "FOO", newText: "$&_BAR" },
      { conversationId: "test", callId: "test" },
    );
    expect(editRes.isError).toBeUndefined();
    expect(writtenFile).toBe("const x = $&_BAR;\n");

    // 6. Browser Rendering extension attaches a page target session and returns image content blocks.
    const listeners = new Map<string, Array<(ev: { data?: string }) => void>>();
    const cdpCalls: Array<{ method: string; sessionId?: string }> = [];
    const mockWs = {
      accept: () => {},
      close: () => {},
      addEventListener: (type: string, fn: (ev: { data?: string }) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      send: (raw: string) => {
        const msg = JSON.parse(raw) as { id: number; method: string; sessionId?: string };
        cdpCalls.push({
          method: msg.method,
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        });
        let result: Record<string, unknown> = {};
        if (msg.method === "Target.createTarget") {
          result = { targetId: "tgt_1" };
        } else if (msg.method === "Target.attachToTarget") {
          result = { sessionId: "page_sess_1" };
        } else if (msg.method === "Runtime.evaluate") {
          result = {
            result: {
              value: {
                url: "https://example.com",
                title: "Example",
                elements: [{ ref: "e1", role: "link", name: "More info" }],
                text: "Example Domain",
              },
            },
          };
        } else if (msg.method === "Page.captureScreenshot") {
          result = { data: "iVBORw0KGgo=" };
        }
        queueMicrotask(() => {
          for (const fn of listeners.get("message") ?? []) {
            fn({ data: JSON.stringify({ id: msg.id, result }) });
          }
        });
      },
    };
    const browserBinding = {
      fetch: async (input: string) => {
        if (input.includes("/v1/acquire")) {
          return Response.json({ sessionId: "sess_browser_1" });
        }
        return { status: 101, webSocket: mockWs } as unknown as Response;
      },
    } as unknown as Fetcher;

    const browserExt = createCloudPiBrowserExtension({
      getBrowserBinding: () => browserBinding,
    });
    const openTool = browserExt.tools!.find((t) => t.name === "preview_open")!;
    const openRes = await openTool.execute(
      { url: "https://example.com" },
      {
        conversationId: "test",
        callId: "test",
      },
    );
    expect(openRes.isError).toBeUndefined();
    expect(cdpCalls.some((c) => c.method === "Target.createTarget")).toBe(true);
    expect(cdpCalls.some((c) => c.method === "Target.attachToTarget")).toBe(true);
    expect(
      cdpCalls.some((c) => c.method === "Page.navigate" && c.sessionId === "page_sess_1"),
    ).toBe(true);

    const snapTool = browserExt.tools!.find((t) => t.name === "preview_snapshot")!;
    const snapRes = await snapTool.execute({}, { conversationId: "test", callId: "test" });
    expect(firstOutputText(snapRes as never)).toContain("Example Domain");

    const shotTool = browserExt.tools!.find((t) => t.name === "preview_screenshot")!;
    const shotRes = (await shotTool.execute(
      {},
      {
        conversationId: "test",
        callId: "test",
      },
    )) as {
      output: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    expect(shotRes.output[0]?.text).toContain("image/png");
    expect(shotRes.output[1]).toEqual({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    });

    const closeTool = browserExt.tools!.find((t) => t.name === "preview_close")!;
    const closeRes = await closeTool.execute(
      {},
      {
        conversationId: "test",
        callId: "test",
      },
    );
    expect(firstOutputText(closeRes as never)).toContain('"closed": true');

    // Concurrent conversations keep isolated browser tabs.
    const tabARes = await openTool.execute(
      { url: "https://a.example" },
      {
        conversationId: "conv-a",
        callId: "test",
      },
    );
    const tabBRes = await openTool.execute(
      { url: "https://b.example" },
      {
        conversationId: "conv-b",
        callId: "test",
      },
    );
    const tabA = JSON.parse(firstOutputText(tabARes as never)) as { tabId: string };
    const tabB = JSON.parse(firstOutputText(tabBRes as never)) as { tabId: string };
    expect(tabA.tabId).not.toBe(tabB.tabId);
    const statusTool = browserExt.tools!.find((t) => t.name === "preview_status")!;
    const statusA = JSON.parse(
      firstOutputText(
        (await statusTool.execute(
          {},
          {
            conversationId: "conv-a",
            callId: "test",
          },
        )) as never,
      ),
    ) as { tabId: string; tabs: Array<{ tabId: string }> };
    expect(statusA.tabId).toBe(tabA.tabId);
    expect(statusA.tabs.map((t) => t.tabId)).toEqual([tabA.tabId]);
  });

  it("enforces RPC scope parity, thread/project commands, scheduled task RPCs, and full revoke cleanup", async () => {
    const state = createDurableObjectState();
    const connectivityEvents: Array<{ owner: string; machineId: string; online: boolean }> = [];
    const env = makeTestEnv({
      USER_PROFILE_DO: {
        getByName: () => ({
          listCachedOrgs: async () => [{ orgId: "org_1", isPersonal: false }],
        }),
      } as unknown as AppEnv["USER_PROFILE_DO"],
      ORG_DO: {
        getByName: () => ({
          workstreamThreadsOf: async () => [],
          handleMachineConnectivityChanged: async (
            owner: string,
            machineId: string,
            online: boolean,
          ) => {
            connectivityEvents.push({ owner, machineId, online });
          },
        }),
      } as unknown as AppEnv["ORG_DO"],
    });

    registerCloudMachineVmFactory(null);
    const machine = new CloudMachineDO(state as unknown as DurableObjectState, env);
    const machineId = `cloud-${"9".repeat(42)}`;
    machine.enroll("usr_alice", "Dockyard Cloud", "env_cloud_parity", machineId);

    // Without a registered VM, provider badge reflects Workers AI and /api/do/exec returns 503.
    const noVmProvider = buildCloudPiServerProvider(env, { hasVm: false });
    expect(noVmProvider.badgeLabel).toBe("Cloudflare Workers AI");
    expect(noVmProvider.models.every((m) => m.capabilities === null)).toBe(true);

    // Narrow read-only token matches shared RpcAuthorization (allows server.refreshProviders, denies providerAuth.subscribe).
    const keyPair = await makeDpopKeyPair();
    const readBootstrap = await machine.issueCredential("usr_alice", keyPair.thumbprint);
    const tokenUrl = "https://d7.semistrict.com/oauth/token";
    const readTokenRes = await machine.fetch(
      new Request(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          DPoP: await keyPair.sign({ method: "POST", url: tokenUrl }),
        },
        body: JSON.stringify({
          subject_token: readBootstrap!.credential,
          scope: "orchestration:read",
        }),
      }),
    );
    expect(readTokenRes.status).toBe(200);
    const readToken = ((await readTokenRes.json()) as { access_token: string }).access_token;

    const ticketUrl = "https://d7.semistrict.com/api/auth/websocket-ticket/rpc";
    const readTicketRes = await machine.fetch(
      new Request(ticketUrl, {
        method: "POST",
        headers: {
          Authorization: `DPoP ${readToken}`,
          DPoP: await keyPair.sign({ method: "POST", url: ticketUrl, accessToken: readToken }),
        },
      }),
    );
    const readTicket = ((await readTicketRes.json()) as { ticket: string }).ticket;
    const wsBaseUrl = "https://d7.semistrict.com/ws";
    const readWsUrl = `${wsBaseUrl}?wsTicket=${encodeURIComponent(readTicket)}`;
    const readWsDpop = await keyPair.sign({
      method: "GET",
      url: wsBaseUrl,
      accessToken: readTicket,
    });
    const readWs = await upgradeSocket(() =>
      machine.fetch(
        new Request(readWsUrl, {
          headers: { Upgrade: "websocket", DPoP: readWsDpop },
        }),
      ),
    );
    const readServerWs = state.getWebSockets("rpc")[0]!;
    await machine.webSocketMessage(
      readServerWs,
      JSON.stringify({ _tag: "Request", id: "r1", tag: "server.refreshProviders", payload: {} }),
    );
    await machine.webSocketMessage(
      readServerWs,
      JSON.stringify({
        _tag: "Request",
        id: "r2",
        tag: "providerAuth.subscribe",
        payload: { instanceId: "pi" },
      }),
    );
    const readFrames = readWs.sent.map(
      (raw) => JSON.parse(raw) as { requestId?: string; exit?: { _tag: string } },
    );
    expect(readFrames.find((f) => f.requestId === "r1")?.exit?._tag).toBe("Success");
    expect(readFrames.find((f) => f.requestId === "r2")?.exit?._tag).toBe("Failure");

    // Full-scope client exercises launchThread retry, project.create retry, mode updates, onlyIfUnused, and scheduledTasks RPCs.
    const fullBootstrap = await machine.issueCredential("usr_alice", keyPair.thumbprint);
    const fullTokenRes = await machine.fetch(
      new Request(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          DPoP: await keyPair.sign({ method: "POST", url: tokenUrl }),
        },
        body: JSON.stringify({ subject_token: fullBootstrap!.credential }),
      }),
    );
    const fullToken = ((await fullTokenRes.json()) as { access_token: string }).access_token;

    // /api/do/exec returns 503 when no VM factory is registered.
    const execUrl = "https://d7.semistrict.com/api/do/exec";
    const execRes = await machine.fetch(
      new Request(execUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `DPoP ${fullToken}`,
          DPoP: await keyPair.sign({ method: "POST", url: execUrl, accessToken: fullToken }),
        },
        body: JSON.stringify({ cmd: "/bin/echo", args: ["hi"] }),
      }),
    );
    expect(execRes.status).toBe(503);

    const fullTicketRes = await machine.fetch(
      new Request(ticketUrl, {
        method: "POST",
        headers: {
          Authorization: `DPoP ${fullToken}`,
          DPoP: await keyPair.sign({ method: "POST", url: ticketUrl, accessToken: fullToken }),
        },
      }),
    );
    const fullTicket = ((await fullTicketRes.json()) as { ticket: string }).ticket;
    const fullWsUrl = `${wsBaseUrl}?wsTicket=${encodeURIComponent(fullTicket)}`;
    const fullDpop = await keyPair.sign({
      method: "GET",
      url: wsBaseUrl,
      accessToken: fullTicket,
    });
    const fullWs = await upgradeSocket(() =>
      machine.fetch(
        new Request(fullWsUrl, {
          headers: { Upgrade: "websocket", DPoP: fullDpop },
        }),
      ),
    );
    const fullServerWs = state.getWebSockets("rpc").at(-1)!;
    const rpcCall = async (id: string, tag: string, payload: Record<string, unknown>) => {
      const before = fullWs.sent.length;
      await machine.webSocketMessage(
        fullServerWs,
        JSON.stringify({ _tag: "Request", id, tag, payload }),
      );
      const added = fullWs.sent
        .slice(before)
        .map(
          (raw) =>
            JSON.parse(raw) as { requestId?: string; exit?: { _tag: string; value?: unknown } },
        );
      return added.find((f) => f.requestId === id)?.exit;
    };

    // Duplicate project.create with same commandId returns receipt instead of already-exists error.
    const proj1 = await rpcCall("p1", ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-proj-idemp",
      projectId: "proj-idemp",
      title: "Idempotent",
      workspaceRoot: "/home/agent/idemp",
    });
    const proj2 = await rpcCall("p2", ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
      type: "project.create",
      commandId: "cmd-proj-idemp",
      projectId: "proj-idemp",
      title: "Idempotent",
      workspaceRoot: "/home/agent/idemp",
    });
    expect(proj1?._tag).toBe("Success");
    expect(proj2?._tag).toBe("Success");

    // launchThread retry without threadId resumes the original thread ID.
    const launch1 = await rpcCall("l1", ORCHESTRATION_V2_WS_METHODS.launchThread, {
      commandId: "cmd-launch-retry",
      projectId: "proj-idemp",
      title: "Retry Thread",
    });
    const launch2 = await rpcCall("l2", ORCHESTRATION_V2_WS_METHODS.launchThread, {
      commandId: "cmd-launch-retry",
      projectId: "proj-idemp",
      title: "Retry Thread",
    });
    expect(launch1).toMatchObject({ _tag: "Success" });
    expect(launch2).toMatchObject({ _tag: "Success" });
    const l1Val = launch1?.value as { threadId: string; resumed: boolean };
    const l2Val = launch2?.value as { threadId: string; resumed: boolean };
    expect(l1Val.resumed).toBe(false);
    expect(l2Val.resumed).toBe(true);
    expect(l2Val.threadId).toBe(l1Val.threadId);

    // thread.interaction-mode.set and thread.model-selection.set succeed.
    const modeRes = await rpcCall("m1", ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
      type: "thread.interaction-mode.set",
      commandId: "cmd-mode-plan",
      threadId: l1Val.threadId,
      interactionMode: "plan",
    });
    expect(modeRes?._tag).toBe("Success");

    // getThreadTitles and searchThreads return schema-matching shapes.
    const titlesRes = await rpcCall("t1", ORCHESTRATION_V2_WS_METHODS.getThreadTitles, {
      threadIds: [l1Val.threadId],
    });
    expect(titlesRes?.value).toEqual({ [l1Val.threadId]: "Retry Thread" });
    const searchRes = await rpcCall("s1", ORCHESTRATION_V2_WS_METHODS.searchThreads, {
      query: "Retry",
    });
    expect(searchRes?.value).toMatchObject({ matches: [] });

    // scheduledTasks.upsert rejects unsupported runtimeMode and gateScript without VM, and persists interactionMode/project/model.
    const badRuntime = await rpcCall("st0a", WS_METHODS.scheduledTasksUpsert, {
      title: "Bad runtime",
      prompt: "Check",
      enabled: true,
      schedule: { type: "interval", everyMs: 300_000 },
      projectId: "proj-idemp",
      workspaceStrategy: { type: "root" },
      modelSelection: {
        instanceId: "pi",
        model: "cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    expect(badRuntime?._tag).toBe("Failure");
    const badGate = await rpcCall("st0b", WS_METHODS.scheduledTasksUpsert, {
      title: "Bad gate",
      prompt: "Check",
      enabled: true,
      schedule: { type: "interval", everyMs: 300_000 },
      projectId: "proj-idemp",
      workspaceStrategy: { type: "root" },
      modelSelection: {
        instanceId: "pi",
        model: "cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      gateScript: "test -f /tmp/go",
    });
    expect(badGate?._tag).toBe("Failure");

    // scheduledTasks.upsert -> setEnabled -> delete all work over RPC and preserve interactionMode: "plan".
    const upserted = await rpcCall("st1", WS_METHODS.scheduledTasksUpsert, {
      title: "Cloud Cron",
      prompt: "Check health",
      enabled: true,
      schedule: { type: "interval", everyMs: 300_000 },
      projectId: "proj-idemp",
      workspaceStrategy: { type: "root" },
      modelSelection: {
        instanceId: "pi",
        model: "cloudflare/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
      },
      runtimeMode: "full-access",
      interactionMode: "plan",
    });
    expect(upserted?._tag).toBe("Success");
    const upsertedTask = (
      upserted!.value as { task: { id: string; interactionMode: string; projectId: string } }
    ).task;
    expect(upsertedTask.interactionMode).toBe("plan");
    expect(upsertedTask.projectId).toBe("proj-idemp");
    const taskId = upsertedTask.id;
    const paused = await rpcCall("st2", WS_METHODS.scheduledTasksSetEnabled, {
      id: taskId,
      enabled: false,
    });
    expect(paused?._tag).toBe("Success");
    expect((paused!.value as { task: { enabled: boolean } }).task.enabled).toBe(false);
    const deleted = await rpcCall("st3", WS_METHODS.scheduledTasksDelete, { id: taskId });
    expect(deleted?.value).toEqual({ id: taskId });

    // Undelivered user answer persists with delivered=0 and alarm() recovers & delivers it once.
    state.storage.sql.exec(
      `INSERT INTO d7_cloud_do_user_questions
       (question_id, thread_id, questions_json, status, answers_json, reasoning, delivered, created_at, updated_at)
       VALUES ('uq-recover-1', ?, '[]', 'answered', '{"Deploy":"Yes"}', NULL, 0, 1, 1)`,
      l1Val.threadId,
    );
    await machine.alarm();
    const deliveredRow = state.storage.sql
      .exec<{ delivered: number }>(
        "SELECT delivered FROM d7_cloud_do_user_questions WHERE question_id = 'uq-recover-1'",
      )
      .toArray()[0];
    expect(deliveredRow?.delivered).toBe(1);

    // Revoke signals offline to orgs and wipes persisted threads & tasks so re-enroll starts clean.
    await machine.revoke("usr_alice");
    expect(connectivityEvents).toEqual([{ owner: "usr_alice", machineId, online: false }]);
    expect(machine.describe("usr_alice")).toBeNull();
    expect(machine.enroll("usr_alice", "Dockyard Cloud", "env_cloud_fresh", machineId)).toBe(true);
    const shellAfterRevoke = await machine.history("usr_alice", "shell");
    const parsedShell = JSON.parse(new TextDecoder().decode(shellAfterRevoke!)) as {
      threads: unknown[];
    };
    expect(parsedShell.threads).toHaveLength(0);
  });

  it("supports direct GitHub HTTPS clone, repository identity grouping, and VCS refs on CloudMachineDO", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const authHeader = new Headers(init?.headers).get("Authorization");
      if (url === "https://api.github.com/repos/semistrict/d7") {
        expect(authHeader).toBe("Bearer gho_cloud_secret_token");
        return Response.json({
          full_name: "semistrict/d7",
          default_branch: "main",
          html_url: "https://github.com/semistrict/d7",
          private: true,
        });
      }
      if (url === "https://api.github.com/repos/semistrict/d7/branches?per_page=100") {
        return Response.json([{ name: "main" }, { name: "feat/cloud-clone" }]);
      }
      return new Response("not found", { status: 404 });
    });

    try {
      const state = createDurableObjectState();
      const env = makeTestEnv({
        USER_PROFILE_DO: {
          getByName: () => ({
            getFreshForgeToken: async () => ({ accessToken: "gho_cloud_secret_token" }),
            getProfile: async () => ({ login: "ramon" }),
            listCachedOrgs: async () => [],
          }),
        } as unknown as AppEnv["USER_PROFILE_DO"],
      });
      const machine = new CloudMachineDO(state as unknown as DurableObjectState, env);
      expect(machine.enroll("usr_alice", "Dockyard Cloud", "env_cloud_clone")).toBe(true);

      const messages: Array<string> = [];
      let attachment: unknown = {};
      const socket = {
        send: (raw: string) => {
          messages.push(raw);
        },
        close: () => {},
        serializeAttachment: (next: unknown) => {
          attachment = next;
        },
        deserializeAttachment: () => attachment,
      } as unknown as WebSocket;

      const rpcCall = async (id: string, tag: string, payload: Record<string, unknown> = {}) => {
        const startIdx = messages.length;
        await machine.webSocketMessage(
          socket,
          JSON.stringify({ _tag: "Request", id, tag, payload }),
        );
        return messages
          .slice(startIdx)
          .map((raw) => JSON.parse(raw) as Record<string, unknown>)
          .find((m) => m._tag === "Exit" && m.requestId === id)?.exit as
          | { _tag: string; value?: unknown; cause?: unknown }
          | undefined;
      };

      const discoveryExit = await rpcCall("disc1", WS_METHODS.serverDiscoverSourceControl);
      expect(discoveryExit?._tag).toBe("Success");
      const discovery = decodeSourceControlDiscovery(discoveryExit!.value);
      expect(discovery.sourceControlProviders[0]?.kind).toBe("github");
      expect(discovery.sourceControlProviders[0]?.auth.status).toBe("authenticated");

      const lookupExit = await rpcCall("look1", WS_METHODS.sourceControlLookupRepository, {
        provider: "github",
        repository: "semistrict/d7",
      });
      expect(lookupExit?._tag).toBe("Success");
      expect(lookupExit?.value).toEqual({
        provider: "github",
        nameWithOwner: "semistrict/d7",
        url: "https://github.com/semistrict/d7.git",
        sshUrl: "git@github.com:semistrict/d7.git",
      });

      const subStart = messages.length;
      await machine.webSocketMessage(
        socket,
        JSON.stringify({
          _tag: "Request",
          id: "sub-clones",
          tag: WS_METHODS.subscribeProjectClones,
          payload: {},
        }),
      );
      expect(
        messages
          .slice(subStart)
          .map((raw) => JSON.parse(raw) as { _tag: string; values?: unknown[] })
          .some((m) => m._tag === "Chunk" && Array.isArray(m.values?.[0])),
      ).toBe(true);

      const cloneStart = await rpcCall("clone1", WS_METHODS.projectCloneStart, {
        projectId: "proj-d7-cloud",
        title: "d7",
        createdAt: "2026-12-29T00:00:00.000Z",
        remoteUrl: "git@github.com:semistrict/d7.git",
        destinationPath: "~/d7",
      });
      expect(cloneStart?._tag).toBe("Success");
      expect(cloneStart?.value).toEqual({
        projectId: "proj-d7-cloud",
        cwd: "/home/agent/workspace/d7",
        remoteUrl: "https://github.com/semistrict/d7.git",
        repository: {
          provider: "github",
          nameWithOwner: "semistrict/d7",
          url: "https://github.com/semistrict/d7.git",
          sshUrl: "git@github.com:semistrict/d7.git",
        },
      });

      const cloneChunks = messages
        .map((raw) => JSON.parse(raw) as { _tag: string; requestId?: string; values?: unknown[] })
        .filter((m) => m._tag === "Chunk" && m.requestId === "sub-clones");
      const latestCloneList = cloneChunks.at(-1)?.values?.[0] as Array<{
        projectId: string;
        phase: string;
        remoteUrl: string;
      }>;
      expect(latestCloneList).toMatchObject([
        {
          projectId: "proj-d7-cloud",
          phase: "done",
          remoteUrl: "https://github.com/semistrict/d7.git",
        },
      ]);

      const shellBuf = await machine.history("usr_alice", "shell");
      const shellJson = JSON.parse(new TextDecoder().decode(shellBuf!)) as {
        projects: Array<{
          id: string;
          workspaceRoot: string;
          repositoryIdentity?: { canonicalKey: string; displayName: string } | null;
        }>;
      };
      const clonedProject = shellJson.projects.find((p) => p.id === "proj-d7-cloud");
      expect(clonedProject?.workspaceRoot).toBe("/home/agent/workspace/d7");
      expect(clonedProject?.repositoryIdentity).toMatchObject({
        canonicalKey: "github.com/semistrict/d7",
        displayName: "semistrict/d7",
      });

      const refsExit = await rpcCall("refs1", WS_METHODS.vcsListRefs, {
        cwd: "/home/agent/workspace/d7",
      });
      expect(refsExit?._tag).toBe("Success");
      expect(refsExit?.value).toMatchObject({
        isRepo: true,
        hasPrimaryRemote: true,
        refs: [
          { name: "main", current: true, isDefault: true, worktreePath: null },
          { name: "feat/cloud-clone", current: false, isDefault: false, worktreePath: null },
        ],
      });

      const execCalls: Array<{ cmd: string; args: ReadonlyArray<string> }> = [];
      const cloneTokens: Array<string | null | undefined> = [];
      const writeChunks: Array<string> = [];
      registerCloudMachineVmFactory(async () => ({
        exec: async (cmd, args, opts) => {
          execCalls.push({ cmd, args });
          if (cmd === "git") {
            cloneTokens.push(
              await opts?.githubToken?.("semistrict/d7"),
              await opts?.githubToken?.("semistrict/other"),
            );
            return {
              stdout: "",
              stderr: "fatal: github.com answered 404 for /semistrict/d7.git",
              exitCode: 128,
            };
          }
          if (args[1]?.includes("base64 -d")) {
            writeChunks.push(args[4] ?? "");
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      }));
      const directCloneFail = await rpcCall(
        "clone-vm-fail",
        WS_METHODS.sourceControlCloneRepository,
        {
          remoteUrl: "git@github.com:semistrict/d7.git",
          destinationPath: "/home/agent/workspace/d7-vm",
        },
      );
      expect(directCloneFail?._tag).toBe("Failure");
      expect(JSON.stringify(directCloneFail)).toContain("github.com answered 404");
      const gitCall = execCalls.find((c) => c.cmd === "git");
      expect(gitCall?.args).toEqual([
        "clone",
        "--depth=1",
        "--branch=main",
        "--",
        "https://github.com/semistrict/d7.git",
        "/home/agent/workspace/.d7-vm.cloning",
      ]);
      expect(cloneTokens).toEqual(["gho_cloud_secret_token", null]);

      // Out-of-workspace absolute destination paths are rejected rather than silently remapped.
      const outOfWorkspace = await rpcCall("clone-bad-path", WS_METHODS.projectCloneStart, {
        projectId: "proj-bad-path",
        title: "d7",
        createdAt: "2026-12-29T00:00:00.000Z",
        remoteUrl: "https://github.com/semistrict/d7.git",
        destinationPath: "/etc/d7",
      });
      expect(outOfWorkspace?._tag).toBe("Failure");

      // Large projects.writeFile payloads are chunked below Linux MAX_ARG_STRLEN.
      const largeContent = "A".repeat(120_000);
      const writeRes = await rpcCall("write-large", WS_METHODS.projectsWriteFile, {
        cwd: "/home/agent/workspace/d7",
        relativePath: ".env.local",
        contents: largeContent,
      });
      expect(writeRes?._tag).toBe("Success");
      expect(writeChunks.length).toBeGreaterThan(1);
      expect(writeChunks.every((chunk) => chunk.length <= 48_000)).toBe(true);
    } finally {
      registerCloudMachineVmFactory(null);
      fetchMock.mockRestore();
    }
  });

  it("provides GitHub-backed ls/read/find/grep tools and project entry/file RPCs for cloned cloud repos", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.github.com/repos/semistrict/d7") {
        return Response.json({
          full_name: "semistrict/d7",
          default_branch: "main",
          html_url: "https://github.com/semistrict/d7",
          private: true,
        });
      }
      if (url === "https://api.github.com/repos/semistrict/d7/contents?ref=main") {
        return Response.json([
          { path: "README.md", name: "README.md", type: "file", size: 42 },
          { path: "apps", name: "apps", type: "dir" },
        ]);
      }
      if (url === "https://api.github.com/repos/semistrict/d7/contents/README.md?ref=main") {
        return new Response("# Dockyard 7\nCloud workspace\n", { status: 200 });
      }
      if (url === "https://api.github.com/repos/semistrict/d7/git/trees/main?recursive=1") {
        return Response.json({
          truncated: false,
          tree: [
            { path: "README.md", type: "blob" },
            { path: "apps", type: "tree" },
            { path: "apps/cloud/src/server.ts", type: "blob" },
          ],
        });
      }
      if (url.startsWith("https://api.github.com/search/code?")) {
        return Response.json({
          total_count: 1,
          items: [
            {
              path: "apps/cloud/src/server.ts",
              text_matches: [{ fragment: "export { CloudMachineDO }" }],
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    try {
      const state = createDurableObjectState();
      const env = makeTestEnv({
        USER_PROFILE_DO: {
          getByName: () => ({
            getFreshForgeToken: async () => ({
              provider: "github",
              accessToken: "gho_workspace_token",
            }),
            getProfile: async () => ({ login: "ramon" }),
            listCachedOrgs: async () => [],
          }),
        } as unknown as AppEnv["USER_PROFILE_DO"],
      });
      const machine = new CloudMachineDO(state as unknown as DurableObjectState, env);
      expect(machine.enroll("usr_alice", "Dockyard Cloud", "env_cloud_ws")).toBe(true);

      const messages: Array<string> = [];
      let attachment: unknown = {};
      const socket = {
        send: (raw: string) => messages.push(raw),
        close: () => {},
        serializeAttachment: (next: unknown) => {
          attachment = next;
        },
        deserializeAttachment: () => attachment,
      } as unknown as WebSocket;

      const rpcCall = async (id: string, tag: string, payload: Record<string, unknown> = {}) => {
        const startIdx = messages.length;
        await machine.webSocketMessage(
          socket,
          JSON.stringify({ _tag: "Request", id, tag, payload }),
        );
        return messages
          .slice(startIdx)
          .map((raw) => JSON.parse(raw) as Record<string, unknown>)
          .find((m) => m._tag === "Exit" && m.requestId === id)?.exit as
          | { _tag: string; value?: unknown }
          | undefined;
      };

      const started = await rpcCall("clone-ws", WS_METHODS.projectCloneStart, {
        projectId: "proj-d7-ws",
        title: "d7",
        createdAt: "2026-12-29T00:00:00.000Z",
        remoteUrl: "https://github.com/semistrict/d7.git",
        destinationPath: "/home/agent/workspace/d7",
      });
      expect(started?._tag).toBe("Success");

      // projects.listEntries, projects.searchEntries, and projects.readFile serve GitHub files.
      const listed = await rpcCall("list-1", WS_METHODS.projectsListEntries, {
        cwd: "/home/agent/workspace/d7",
      });
      expect(listed?.value).toEqual({
        entries: [
          { path: "apps", kind: "directory" },
          { path: "README.md", kind: "file" },
        ],
        truncated: false,
      });

      const searched = await rpcCall("search-1", WS_METHODS.projectsSearchEntries, {
        cwd: "/home/agent/workspace/d7",
        query: "server.ts",
        limit: 10,
      });
      expect(searched?.value).toEqual({
        entries: [{ path: "apps/cloud/src/server.ts", kind: "file" }],
        truncated: false,
      });

      const readRpc = await rpcCall("read-1", WS_METHODS.projectsReadFile, {
        cwd: "/home/agent/workspace/d7",
        relativePath: "README.md",
      });
      expect(readRpc?.value).toMatchObject({
        relativePath: "README.md",
        contents: "# Dockyard 7\nCloud workspace\n",
        exists: true,
        readOnly: true,
      });

      // Pi extension tools (ls, read, find, grep) default to the thread's cloned repo without needing repository arg.
      const repoCtx = buildGithubWorkspaceContext({
        project_id: "proj-d7-ws",
        workspace_root: "/home/agent/workspace/d7",
        repo_root: "/home/agent/workspace/d7",
        canonical_key: "github.com/semistrict/d7",
        provider: "github",
        owner: "semistrict",
        name: "d7",
        remote_url: "https://github.com/semistrict/d7.git",
        web_url: "https://github.com/semistrict/d7",
        default_branch: "main",
        created_at: 1,
      });
      const ext = createCloudPiGithubWorkspaceExtension({
        env,
        getOwner: () => "usr_alice",
        getWorkspaceContext: () => repoCtx,
        fetch: fetchMock as unknown as typeof globalThis.fetch,
      });
      const runExtTool = async (name: string, args: Record<string, unknown>) => {
        const tool = ext.tools!.find((t) => t.name === name)!;
        const out = (await tool.execute(args, {
          conversationId: "test",
          callId: "test",
        })) as {
          output: Array<{ text?: string }>;
          isError?: boolean;
        };
        expect(out.isError).toBeUndefined();
        return out.output[0]?.text ?? "";
      };

      expect(await runExtTool("ls", {})).toContain("apps/\nREADME.md (42 bytes)");
      expect(await runExtTool("read", { path: "README.md" })).toContain("1\t# Dockyard 7");
      expect(await runExtTool("read", { path: "/home/agent/workspace/d7/README.md" })).toContain(
        "1\t# Dockyard 7",
      );
      expect(await runExtTool("find", { pattern: "*.ts" })).toBe("apps/cloud/src/server.ts");
      expect(await runExtTool("grep", { pattern: "CloudMachineDO" })).toContain(
        "apps/cloud/src/server.ts",
      );

      // Missing files fail unless allowMissing: true, and encoding: "base64" returns exact base64.
      const missingErr = await rpcCall("read-missing", WS_METHODS.projectsReadFile, {
        cwd: "/home/agent/workspace/d7",
        relativePath: "does-not-exist.txt",
      });
      expect(missingErr?._tag).toBe("Failure");
      const missingOk = await rpcCall("read-missing-ok", WS_METHODS.projectsReadFile, {
        cwd: "/home/agent/workspace/d7",
        relativePath: "does-not-exist.txt",
        allowMissing: true,
      });
      expect(missingOk?.value).toMatchObject({ exists: false, readOnly: true });
      const b64Read = await rpcCall("read-b64", WS_METHODS.projectsReadFile, {
        cwd: "/home/agent/workspace/d7",
        relativePath: "README.md",
        encoding: "base64",
      });
      expect(b64Read?.value).toMatchObject({
        contents: btoa("# Dockyard 7\nCloud workspace\n"),
        readOnly: true,
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("restores pre-tool text on replay and keeps one provider cache key per thread", async () => {
    const state = createDurableObjectState();
    let step = 0;
    const ai = {
      run: vi.fn(async () => {
        const delta = {
          role: "assistant",
          content: ++step === 1 ? "Checking." : "Found it.",
          tool_calls: [
            {
              index: 0,
              id: "pwd",
              type: "function",
              function: { name: "bash", arguments: '{"command":"pwd"}' },
            },
          ],
        };
        const chunk = { id: "test", choices: [{ index: 0, delta, finish_reason: "tool_calls" }] };
        return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      }),
    };
    const env = makeTestEnv({ AI: ai as unknown as Ai });
    const machine = new CloudMachineDO(state, env);
    machine.enroll("usr_test", "Cloud", "env-test");
    const models = createCloudPiModels(env);
    const model = models.getModel("cloudflare", "@cf/deepseek-ai/deepseek-v4.1-flash-1214")!;
    const keys: Array<string | undefined> = [];
    const updates: string[] = [];
    const launch = (thread: string, run: string) =>
      createPiTurn({
        input: {
          threadId: ThreadId.make(thread),
          runId: RunId.make(run),
          text: "Use bash",
          onAssistantDelta: async (text) => {
            updates.push(text);
          },
        },
        model,
        models: {
          streamSimple: (target, context, options) => {
            keys.push(options?.sessionId);
            return models.streamSimple(target, context, options);
          },
        },
        sql: state.storage.sql,
        extensions: [],
        messages: [],
        userId: null,
        signal: new AbortController().signal,
        assertActive: () => {},
      });
    const request = JSON.stringify({
      messages: [{ role: "user", content: "Use bash", timestamp: 1 }],
    });
    const first = await launch("one", "run1").generate(request);
    const resumed = launch("one", "run1");
    expect(await resumed.generate(request)).toBe(first);
    expect(ai.run).toHaveBeenCalledTimes(1);
    await resumed.generate(request);
    expect(updates.at(-1)).toBe("Checking.\n\nFound it.");
    await launch("one", "run2").generate(request);
    await launch("two", "run3").generate(request);
    expect(keys[0]).toBeTruthy();
    expect(keys.slice(0, 3)).toEqual([keys[0], keys[0], keys[0]]);
    expect(keys[3]).not.toBe(keys[0]);
  });

  it("routes regular chat, tool replay, workspace files and revoke through the bound Linux VM", async () => {
    registerCloudMachineVmFactory(null);
    const ctx = createDurableObjectState();
    const writtenFiles = new Map<string, string>();
    const gitTokens: Array<string | null | undefined> = [];
    let destroyedCount = 0;

    const turns: PiTurn[] = [];
    const shellCalls: string[] = [];
    const fakeStub = {
      async runPi(_cwd: string, turn: PiTurn) {
        turns.push(turn);
        if (turn.prompt === "second") {
          await turn.execute("same-call", "bash", { command: "pwd" });
          await turn.execute("same-call", "bash", { command: "pwd" });
        }
        return { stdout: "Linux Pi reply", stderr: "", exitCode: 0, signal: null };
      },
      async exec(cmd: string, args: ReadonlyArray<string> = [], opts?: LinuxVmDoExecOptions) {
        if (cmd === "/bin/bash" && args[1] === "pwd") shellCalls.push(args[1]);
        if (cmd === "git" || args[1] === "git fetch") {
          gitTokens.push(
            await opts?.githubToken?.("Semistrict/d7"),
            await opts?.githubToken?.("semistrict/other"),
          );
        }
        return {
          stdout: `linux-vm-do:${cmd} ${args.join(" ")}`,
          stderr: "",
          exitCode: 0,
          signal: null,
        };
      },
      async writeFile(path: string, contentBase64: string) {
        writtenFiles.set(path, contentBase64);
      },
      async readFile(path: string) {
        const b64 = writtenFiles.get(path);
        if (!b64) return { exists: false };
        return {
          exists: true,
          isDirectory: false,
          contentBase64: b64,
          sizeBytes: Buffer.from(b64, "base64").byteLength,
          truncated: false,
        };
      },
      async flush() {},
      async status() {
        return {
          booted: true,
          cellId: "0000000000001/0000000000001",
          cladefsBacked: true,
          diskSizeBytes: 32 * 1024 ** 3,
          memoryMiB: 48,
        };
      },
      async destroy() {
        destroyedCount += 1;
      },
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.github.com/repos/semistrict/d7") {
        return new Response(
          JSON.stringify({
            full_name: "semistrict/d7",
            default_branch: "main",
            private: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    try {
      const env = makeTestEnv({
        AI: { run: vi.fn() } as unknown as Ai,
        LINUX_VM_DO: {
          idFromName: (name: string) => ({ toString: () => `vm:${name}` }) as DurableObjectId,
          get: () => fakeStub,
        },
        USER_PROFILE_DO: {
          getByName: () => ({
            getFreshForgeToken: async () => ({
              provider: "github",
              accessToken: "gho_vm_token",
            }),
            getProfile: async () => ({ login: "alice" }),
            listCachedOrgs: async () => [],
          }),
        } as unknown as AppEnv["USER_PROFILE_DO"],
      });

      const machineDo = new CloudMachineDO(ctx, env);
      expect(machineDo.enroll("usr_alice", "Dockyard Cloud VM", "env-cloud-vm-bound")).toBe(true);
      const baseUrl = "https://m-c0d000000000000000000000000000000000000000000099.d7.example";
      const key = await makeDpopKeyPair();
      const issued = await machineDo.issueCredential("usr_alice", key.thumbprint);
      const tokenRes = await machineDo.fetch(
        new Request(`${baseUrl}/oauth/token`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            DPoP: await key.sign({ method: "POST", url: `${baseUrl}/oauth/token` }),
          },
          body: new URLSearchParams({ subject_token: issued!.credential }),
        }),
      );
      const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };

      // Direct /api/do/exec runs against LINUX_VM_DO without needing registerCloudMachineVmFactory.
      const execUrl = `${baseUrl}/api/do/exec`;
      const execRes = await machineDo.fetch(
        new Request(execUrl, {
          method: "POST",
          headers: {
            Authorization: `DPoP ${accessToken}`,
            DPoP: await key.sign({ method: "POST", url: execUrl, accessToken }),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ cmd: "uname", args: ["-a"] }),
        }),
      );
      expect(execRes.status).toBe(200);
      expect(await execRes.json()).toMatchObject({
        exitCode: 0,
        stdout: "linux-vm-do:uname -a",
      });

      // RPC writeFile + readFile use LINUX_VM_DO directly and return readOnly: false for VM files.
      const messages: Array<string> = [];
      let attachment: unknown = {};
      const socket = {
        send: (raw: string) => messages.push(raw),
        close: () => {},
        serializeAttachment: (next: unknown) => {
          attachment = next;
        },
        deserializeAttachment: () => attachment,
      } as unknown as WebSocket;

      const rpcCall = async (id: string, tag: string, payload: Record<string, unknown>) => {
        const startIdx = messages.length;
        await machineDo.webSocketMessage(
          socket,
          JSON.stringify({ _tag: "Request", id, tag, payload }),
        );
        return messages
          .slice(startIdx)
          .map((raw) => JSON.parse(raw) as Record<string, unknown>)
          .find((m) => m._tag === "Exit" && m.requestId === id)?.exit as
          | { _tag: string; value?: unknown }
          | undefined;
      };

      const dispatch = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
      await rpcCall("project", dispatch, {
        type: "project.create",
        commandId: "project",
        projectId: "proj-linux",
        title: "Cloud",
        workspaceRoot: "/home/agent/workspace/d7",
      });
      const launched = await rpcCall("launch", ORCHESTRATION_V2_WS_METHODS.launchThread, {
        commandId: "launch",
        projectId: "proj-linux",
        title: "Linux chat",
      });
      if (!launched) throw new Error("Thread launch returned no receipt");
      const { threadId } = launched.value as { threadId: string };
      for (const text of ["first", "second"]) {
        expect(
          await rpcCall(text, dispatch, {
            type: "message.dispatch",
            threadId,
            commandId: text,
            text,
          }),
        ).toMatchObject({ _tag: "Success" });
        await ctx.background();
      }
      expect(shellCalls).toEqual(["pwd"]);
      expect(turns.map((t) => t.prompt)).toEqual(["first", "second"]);
      expect(turns[0]?.tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(["bash", "d7_list_tasks", "t3_thread_read", "preview_open"]),
      );
      expect(JSON.parse(turns[1]!.history)).toMatchObject([
        { role: "user", content: "first" },
        { role: "assistant", content: [{ text: "Linux Pi reply" }] },
      ]);
      await expect(turns[0]!.execute("late", "bash", { command: "pwd" })).rejects.toThrow(
        "interrupted",
      );

      const writeRes = await rpcCall("w1", WS_METHODS.projectsWriteFile, {
        cwd: "/home/agent/workspace/d7",
        relativePath: "notes.txt",
        contents: "hello cladefs",
      });
      expect(writeRes?._tag).toBe("Success");
      expect(writtenFiles.get("/home/agent/workspace/d7/notes.txt")).toBe(btoa("hello cladefs"));

      const readRes = await rpcCall("r1", WS_METHODS.projectsReadFile, {
        cwd: "/home/agent/workspace/d7",
        relativePath: "notes.txt",
      });
      expect(readRes?._tag).toBe("Success");
      expect(readRes?.value).toMatchObject({
        relativePath: "notes.txt",
        exists: true,
        contents: "hello cladefs",
        readOnly: false,
      });

      // git in the guest gets the owner's token for the repository it clones, and then for projects only.
      const projectId = "proj-cloned";
      const cloneRes = await rpcCall("c1", WS_METHODS.projectCloneStart, {
        projectId,
        title: "d7",
        createdAt: "2026-12-29T00:00:00.000Z",
        remoteUrl: "https://github.com/semistrict/d7.git",
        destinationPath: "/home/agent/workspace/cloned",
      });
      expect(cloneRes?._tag).toBe("Success");
      await ctx.background();
      expect(gitTokens).toEqual(["gho_vm_token", null]);
      const fetchInGuest = async () =>
        machineDo.fetch(
          new Request(execUrl, {
            method: "POST",
            headers: {
              Authorization: `DPoP ${accessToken}`,
              DPoP: await key.sign({ method: "POST", url: execUrl, accessToken }),
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ cmd: "/bin/bash", args: ["-c", "git fetch"] }),
          }),
        );
      await fetchInGuest();
      expect(gitTokens).toEqual(["gho_vm_token", null, "gho_vm_token", null]);
      const deleted = await rpcCall("delete", dispatch, {
        type: "project.delete",
        commandId: "delete",
        projectId,
      });
      expect(deleted?._tag).toBe("Success");
      await fetchInGuest();
      expect(gitTokens.slice(4)).toEqual([null, null]);

      // Prefixed GitHub workspace tools coexist cleanly with Linux tools.
      const ghExt = createCloudPiGithubWorkspaceExtension({
        env,
        getOwner: () => "usr_alice",
        getWorkspaceContext: () => null,
        toolPrefix: "github_",
      });
      expect(ghExt.tools!.map((t) => t.name)).toEqual([
        "github_ls",
        "github_read",
        "github_find",
        "github_grep",
      ]);
      expect(ghExt.sections).toEqual([]);

      // Unlinking the cloud machine destroys the companion LINUX_VM_DO.
      await machineDo.revoke("usr_alice");
      expect(destroyedCount).toBe(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("tells workstreams when a cloud thread has an open question, and reads each thread once for all of them", async () => {
    registerCloudMachineVmFactory(null);
    const ctx = createDurableObjectState();
    const links: Array<{ threadId: string; environmentId: string }> = [];
    const statuses: string[] = [];
    const told: Array<{ orgId: string; facts: WorkstreamThreadFacts }> = [];
    let questionId = "";
    const vm = {
      async runPi(_cwd: string, turn: PiTurn) {
        if (turn.prompt !== "Start the server") return { ...exit, stdout: "It runs." };
        const asked = await turn.execute("ask", "ask_user_question", {
          questions: [
            {
              header: "Port",
              question: "Which port?",
              options: [
                { label: "4000", description: "The usual one" },
                { label: "5000", description: "The free one" },
              ],
            },
          ],
        });
        questionId = /"questionId":\s*"([^"]+)"/.exec(
          JSON.stringify(asked).replaceAll("\\", ""),
        )![1]!;
        await turn.execute("keep", "keep_question_open", { questionId });
        return { ...exit, stdout: "Tell me the port." };
      },
      async flush() {},
      async destroy() {},
    };
    const exit = { stderr: "", exitCode: 0, signal: null };
    const env = makeTestEnv({
      AI: { run: vi.fn() } as unknown as Ai,
      LINUX_VM_DO: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () => vm,
      } as unknown as NonNullable<AppEnv["LINUX_VM_DO"]>,
      USER_PROFILE_DO: {
        getByName: () => ({
          getFreshForgeToken: async () => null,
          getProfile: async () => ({ login: "alice" }),
          listCachedOrgs: async () => [{ orgId: "org_1" }, { orgId: "org_2" }],
        }),
      } as unknown as AppEnv["USER_PROFILE_DO"],
      ORG_DO: {
        getByName: (orgId: string) => ({
          workstreamThreadsOf: async () => links,
          recordWorkstreamThread: async (_owner: string, _id: string, news: { status: string }) => {
            if (orgId === "org_1") statuses.push(news.status);
          },
          recordWorkstreamThreadFacts: async (
            _owner: string,
            [entry]: ReadonlyArray<{ facts: WorkstreamThreadFacts }>,
          ) => {
            told.push({ orgId, facts: entry!.facts });
          },
        }),
      } as unknown as AppEnv["ORG_DO"],
    });
    const machine = new CloudMachineDO(ctx, env);
    machine.enroll("usr_alice", "Dockyard Cloud", "env_cloud", `cloud-${"7".repeat(42)}`);
    const sent: string[] = [];
    const socket = {
      send: (raw: string) => sent.push(raw),
      close() {},
      serializeAttachment() {},
      deserializeAttachment: () => ({}),
    } as unknown as WebSocket;
    const call = async (tag: string, payload: Record<string, unknown>) => {
      const id = `request-${sent.length}`;
      await machine.webSocketMessage(socket, JSON.stringify({ _tag: "Request", id, tag, payload }));
      const reply = sent
        .map((raw) => JSON.parse(raw) as { requestId?: string; exit?: { value?: unknown } })
        .find(({ requestId, exit: result }) => requestId === id && result);
      await ctx.background();
      return reply?.exit?.value as { threadId: string };
    };
    const dispatch = (command: Record<string, unknown>) =>
      call(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, { commandId: command.type, ...command });

    await dispatch({
      type: "project.create",
      projectId: "proj",
      title: "Cloud",
      workspaceRoot: "/home/agent/workspace/d7",
    });
    const { threadId } = await call(ORCHESTRATION_V2_WS_METHODS.launchThread, {
      commandId: "launch",
      projectId: "proj",
      title: "Server",
    });

    links.push({ threadId, environmentId: "env_cloud" });
    await machine.workstreamsChanged("usr_alice");
    await machine.workstreamsChanged("usr_alice");
    await ctx.background();
    expect(statuses).toEqual(["idle", "idle"]);
    expect(told.map(({ orgId }) => orgId)).toEqual(["org_1", "org_2"]);
    expect(told[0]!.facts).toBe(told[1]!.facts);

    await dispatch({ type: "message.dispatch", threadId, text: "Start the server" });
    expect(statuses.at(-1)).toBe("needs-user");
    expect(told.at(-1)!.facts).toMatchObject({
      state: "question",
      request: { text: "Which port?", options: ["4000", "5000"] },
      asked: { text: "Start the server" },
      lastMessage: { text: "Tell me the port." },
    });

    // The thread rests with its question open, also for whoever asks again.
    await machine.workstreamsChanged("usr_alice");
    expect(statuses.at(-1)).toBe("needs-user");

    statuses.length = 0;
    await dispatch({
      type: "runtime-request.respond",
      threadId,
      requestId: questionId,
      answers: { Port: "4000" },
    });
    expect(statuses[0]).toBe("working");
    expect(statuses.at(-1)).toBe("idle");
    expect(told.at(-1)!.facts).toMatchObject({
      state: "idle",
      request: null,
      lastMessage: { text: "It runs." },
    });
  });
});
