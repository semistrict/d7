import { describe, expect, it } from "vite-plus/test";
import { resolveSandboxBackendKind } from "../env.ts";
import {
  canReleaseSandbox,
  formatHotbedSessionId,
  HotbedApiError,
  HotbedClient,
  isHotbedProxyUnavailableStatus,
  isHotbedWorkspaceLive,
  isHotbedWorkspaceUnavailableError,
  isTransientHotbedRpcError,
  parseGitHubRepoFromHotbed,
  parseHotbedSessionProjectMismatch,
  parseHotbedSnapshotKey,
  resolveHotbedConfig,
  type FetchLike,
} from "./hotbed-client.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Sandbox backend config and Hotbed client", () => {
  it("defaults SANDBOX_BACKEND to cloudflare and accepts hotbed", () => {
    expect(resolveSandboxBackendKind({})).toBe("cloudflare");
    expect(resolveSandboxBackendKind({ SANDBOX_BACKEND: "cloudflare" })).toBe("cloudflare");
    expect(resolveSandboxBackendKind({ SANDBOX_BACKEND: "HOTBED" })).toBe("hotbed");
    expect(() => resolveSandboxBackendKind({ SANDBOX_BACKEND: "unknown" })).toThrow(
      /Unsupported SANDBOX_BACKEND/,
    );
  });

  it("validates Hotbed config and parses VM sizing", () => {
    expect(() => resolveHotbedConfig({ HOTBED_TOKEN: "hbu_123" })).toThrow(/HOTBED_URL/);
    expect(() => resolveHotbedConfig({ HOTBED_URL: "https://hotbed.example.com" })).toThrow(
      /HOTBED_TOKEN/,
    );
    expect(
      resolveHotbedConfig({
        HOTBED_URL: "https://hotbed.example.com///",
        HOTBED_TOKEN: "hbu_secret",
        HOTBED_PROJECT: "d7-prod",
        HOTBED_ARCH: "amd64",
        HOTBED_VM_CPUS: "8",
        HOTBED_VM_MEM_MB: "16384",
      }),
    ).toEqual({
      baseUrl: "https://hotbed.example.com",
      token: "hbu_secret",
      project: "d7-prod",
      arch: "amd64",
      vmCpus: 8,
      vmMemoryBytes: 16384 * 1024 * 1024,
    });
  });

  it("formats deterministic Hotbed session IDs matching Hotbed's strict regex", () => {
    const re = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
    for (const raw of [
      "dy7-t-org1-abcdef1234567890-thread_99",
      "A".repeat(100),
      "___",
      "00112233445566778899aabbccddeeff",
    ]) {
      const id = formatHotbedSessionId(raw);
      expect(id).toMatch(re);
      expect(id.length).toBeLessThanOrEqual(48);
      expect(formatHotbedSessionId(raw)).toBe(id);
    }
    expect(formatHotbedSessionId("thread-a")).not.toBe(formatHotbedSessionId("thread-b"));
  });

  it("keeps a shared VM until every thread settles and all work drains", () => {
    const settled = {
      status: "completed",
      settledOverride: "settled",
      archivedAt: null,
      pendingRuntimeRequest: null,
      activeRunId: null,
      pendingBackgroundTasks: [],
    } as const;
    const open = { ...settled, settledOverride: null };
    expect(canReleaseSandbox([settled, open], true)).toBe(false);
    expect(canReleaseSandbox([settled, open], false)).toBe(true);
    expect(canReleaseSandbox([settled, { ...settled, runningSubagentCount: 1 }], true)).toBe(false);
    expect(canReleaseSandbox([settled, { ...open, status: "waiting" }], false)).toBe(false);
    expect(canReleaseSandbox([settled], true)).toBe(true);
  });

  it("creates workspaces from snapshots, polls PREPARING -> IDLE, and runs snapshot lifecycle", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    let getWsCount = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      calls.push({ url: url.pathname, body, auth: req.headers.get("Authorization") });

      switch (url.pathname) {
        case "/hotbed.v1.ClusterService/AddProject":
          return jsonResponse({ name: body.name, repos: [] });
        case "/hotbed.v1.SessionService/StartSession":
          return jsonResponse({ id: body.id, project: body.project });
        case "/hotbed.v1.WorkspaceService/CreateWorkspace":
          return jsonResponse({
            id: "ws-1",
            node: "vultr-ams",
            state: "WORKSPACE_STATE_PREPARING",
            runtime: "vm",
          });
        case "/hotbed.v1.WorkspaceService/GetWorkspace":
          getWsCount++;
          return jsonResponse({
            id: "ws-1",
            node: "vultr-ams",
            state: getWsCount >= 1 ? "WORKSPACE_STATE_IDLE" : "WORKSPACE_STATE_PREPARING",
            runtime: "vm",
          });
        case "/hotbed.v1.WorkspaceService/PrepareSnapshot":
          return jsonResponse({ workspaceId: "ws-1", tenant: "1", cell: "2" });
        case "/hotbed.v1.WorkspaceService/SnapshotWorkspace":
          return jsonResponse({ id: "snap-abc", arch: "amd64", runtime: "vm" });
        case "/hotbed.v1.WorkspaceService/DeleteWorkspaceSnapshot":
          return jsonResponse({ id: body.id, deleted: true });
        default:
          return jsonResponse({ code: "not_found", message: "unknown" }, 404);
      }
    };

    const client = new HotbedClient(
      {
        baseUrl: "https://hotbed.test",
        token: "hbu_tok",
        project: "dockyard7",
        arch: "amd64",
      },
      mockFetch,
    );

    const session = await client.startSession({
      id: "dy7-thread-1",
      t3codeThreadId: "thread-1",
    });
    expect(session).toEqual({ id: "dy7-thread-1", project: "dockyard7" });
    expect(calls.find((c) => c.url.endsWith("/StartSession"))?.body).toMatchObject({
      t3codeThreadId: "thread-1",
      resume: true,
      omitSkills: true,
      omitMemories: true,
      omitAgents: true,
    });

    const ws = await client.createWorkspace({
      sessionId: session.id,
      fromSnapshot: "snap-base",
    });
    expect(ws.id).toBe("ws-1");
    expect(ws.state).toBe("WORKSPACE_STATE_IDLE");
    expect(isHotbedWorkspaceLive(ws)).toBe(true);

    const createCall = calls.find((c) => c.url === "/hotbed.v1.WorkspaceService/CreateWorkspace");
    expect(createCall?.auth).toBe("Bearer hbu_tok");
    expect(createCall?.body).toMatchObject({
      sessionId: "dy7-thread-1",
      runtime: "vm",
      noCapture: true,
      fromSnapshot: "snap-base",
      placement: { runtime: "vm", arch: "amd64" },
    });

    await client.prepareSnapshot("ws-1");
    const snap = await client.snapshotWorkspace({
      workspaceId: "ws-1",
      name: "auto",
      stopCommands: true,
      release: true,
    });
    expect(snap.id).toBe("snap-abc");

    await client.deleteWorkspaceSnapshot("snap-abc");
  });

  it("executes commands with cwd wrapper, TTY_MODE_OFF, QueryOutput wait, and untruncated GetLogLines", async () => {
    const seen: Array<{ path: string; body: Record<string, unknown> }> = [];
    const longJsonLine = JSON.stringify({ ok: true, payload: "x".repeat(3000) });

    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      seen.push({ path, body });

      if (path === "/hotbed.v1.WorkspaceService/RunCommand") {
        return jsonResponse({ id: "cmd-42", state: "COMMAND_STATE_QUEUED" });
      }
      if (path === "/hotbed.v1.WorkspaceService/QueryOutput") {
        return jsonResponse({
          commandId: "cmd-42",
          state: "COMMAND_STATE_SUCCEEDED",
          exitCode: 0,
          waited: "ended",
        });
      }
      if (path === "/hotbed.v1.WorkspaceService/GetLogLines") {
        return jsonResponse({
          commandId: "cmd-42",
          lines: [longJsonLine],
          cut: false,
        });
      }
      return jsonResponse({ code: "not_found", message: "unexpected" }, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    const out = await client.execCommand({
      workspaceId: "ws-1",
      args: ["node", "-e", "console.log(1)"],
      cwd: "/workspace/my-repo",
      env: { FOO: "bar" },
      timeoutMs: 10_000,
    });

    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe(longJsonLine);
    expect(out.stderr).toBe("");

    const runCall = seen.find((s) => s.path === "/hotbed.v1.WorkspaceService/RunCommand");
    expect(runCall?.body).toMatchObject({
      workspaceId: "ws-1",
      args: [
        "/bin/bash",
        "-c",
        'cd "$1" && shift && exec "$@"',
        "_",
        "/workspace/my-repo",
        "node",
        "-e",
        "console.log(1)",
      ],
      env: ["FOO=bar"],
      tty: "TTY_MODE_OFF",
      noCapture: true,
    });
  });

  it("uploads binary files via PutFile with base64 encoding and proxies HTTP/WS with X-Hotbed-Authorization", async () => {
    const putPayloads: Array<Record<string, unknown>> = [];
    let proxiedRequest: Request | null = null;

    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/hotbed.v1.WorkspaceService/PutFile") {
        putPayloads.push(JSON.parse(await req.text()) as Record<string, unknown>);
        return jsonResponse({ path: "/var/lib/dockyard/t3/userdata/a.bin", sizeBytes: 4 });
      }
      if (url.pathname.startsWith("/proxy/")) {
        proxiedRequest = req;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ code: "not_found", message: "missing" }, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_secret", project: "dockyard7" },
      mockFetch,
    );

    await client.putFile({
      workspaceId: "ws-9",
      path: "/var/lib/dockyard/t3/userdata/a.bin",
      data: new Uint8Array([0x00, 0x01, 0x02, 0xff]),
    });
    expect(putPayloads).toHaveLength(1);
    expect(putPayloads[0]).toMatchObject({
      workspaceId: "ws-9",
      path: "/var/lib/dockyard/t3/userdata/a.bin",
      data: "AAEC/w==",
      mkdirParents: true,
    });

    const res = await client.fetchProxy(
      "ws-9",
      3773,
      new Request("http://container/ws?orchestrationProtocol=2", {
        headers: {
          Upgrade: "websocket",
          Authorization: "Bearer t3-daemon-token",
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(proxiedRequest).not.toBeNull();
    expect(proxiedRequest!.url).toBe(
      "https://hotbed.test/proxy/ws-9/3773/ws?orchestrationProtocol=2",
    );
    expect(proxiedRequest!.headers.get("X-Hotbed-Authorization")).toBe("Bearer hbu_secret");
    expect(proxiedRequest!.headers.get("Authorization")).toBe("Bearer t3-daemon-token");
    expect(proxiedRequest!.headers.get("Upgrade")).toBe("websocket");
  });

  it("ignores not_found on idempotent teardown calls and surfaces other HotbedApiErrors", async () => {
    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      if (
        path.endsWith("/GetWorkspace") ||
        path.endsWith("/ReleaseWorkspace") ||
        path.endsWith("/EndSession")
      ) {
        return jsonResponse({ code: "not_found", message: "gone" }, 404);
      }
      return jsonResponse({ code: "permission_denied", message: "bad token" }, 403);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    expect(await client.getWorkspace("ws-gone")).toBeNull();
    await expect(client.releaseWorkspace("ws-gone")).resolves.toBeUndefined();
    await expect(client.endSession("dy7-gone")).resolves.toBeUndefined();
    await expect(client.ensureProject()).rejects.toBeInstanceOf(HotbedApiError);
  });

  it("maps GitHub repos 1:1 to Hotbed projects and registers missing repo entries", async () => {
    expect(parseGitHubRepoFromHotbed("github.com/semistrict/d7")).toBe("semistrict/d7");
    expect(parseGitHubRepoFromHotbed("https://github.com/semistrict/hotbed.git")).toBe(
      "semistrict/hotbed",
    );
    expect(parseGitHubRepoFromHotbed("git@github.com:fzakaria/rewindvm.git")).toBe(
      "fzakaria/rewindvm",
    );
    expect(parseGitHubRepoFromHotbed("not-a-repo")).toBeNull();

    const putRepoCalls: Array<Record<string, unknown>> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      if (path === "/hotbed.v1.ClusterService/ListProjects") {
        return jsonResponse({
          projects: [
            { name: "hotbed", repos: ["github.com/semistrict/hotbed"] },
            { name: "d7", repos: ["github.com/semistrict/d7"] },
          ],
        });
      }
      if (path === "/hotbed.v1.ClusterService/ListRepos") {
        return jsonResponse({
          repos: [{ id: "hotbed", url: "https://github.com/semistrict/hotbed.git", branch: "" }],
        });
      }
      if (path === "/hotbed.v1.ClusterService/PutRepo") {
        putRepoCalls.push(body);
        const repo = body.repo as { id: string; url: string; branch?: string };
        return jsonResponse(repo);
      }
      return jsonResponse({ code: "not_found", message: path }, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    // Existing project + repo reused without PutRepo
    const existing = await client.ensureRepoProject({ repoFullName: "semistrict/hotbed" });
    expect(existing).toEqual({
      projectName: "hotbed",
      repoId: "hotbed",
      repoDir: "/work/hotbed",
    });
    expect(putRepoCalls).toHaveLength(0);

    // Existing project missing repo registration -> registers repo in project `d7`
    const missingRepo = await client.ensureRepoProject({
      repoFullName: "semistrict/d7",
      defaultBranch: "main",
    });
    expect(missingRepo).toEqual({
      projectName: "d7",
      repoId: "d7",
      repoDir: "/work/d7",
    });
    expect(putRepoCalls).toEqual([
      {
        repo: { id: "d7", url: "https://github.com/semistrict/d7.git", branch: "main" },
        project: "d7",
      },
    ]);
  });

  it("scopes Hotbed session IDs by project and classifies project-mismatch / offline-worker errors", () => {
    const re = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
    const legacy = formatHotbedSessionId("9e95b5866a112284137c71de");
    const d7Scoped = formatHotbedSessionId("9e95b5866a112284137c71de", "d7");
    const hotbedScoped = formatHotbedSessionId("9e95b5866a112284137c71de", "hotbed");
    expect(legacy).toMatch(re);
    expect(d7Scoped).toMatch(re);
    expect(hotbedScoped).toMatch(re);
    expect(d7Scoped).not.toBe(legacy);
    expect(d7Scoped).not.toBe(hotbedScoped);
    expect(d7Scoped.length).toBeLessThanOrEqual(48);

    expect(parseHotbedSnapshotKey("hotbed:dockyard7:amd64")).toEqual({
      project: "dockyard7",
      arch: "amd64",
    });
    expect(parseHotbedSnapshotKey("hotbed:d7:any")).toEqual({ project: "d7", arch: "any" });
    expect(parseHotbedSnapshotKey("registry.cf/img#standard-4")).toBeNull();
    expect(parseHotbedSnapshotKey(null)).toBeNull();

    const mismatchErr = new HotbedApiError({
      procedure: "/hotbed.v1.SessionService/StartSession",
      status: 409,
      code: "already_exists",
      detail:
        "session dy7-9e95b5866a112284137c71de-9c82db6429198e50 works on project dockyard7, not d7",
    });
    expect(parseHotbedSessionProjectMismatch(mismatchErr)).toEqual({
      existingProject: "dockyard7",
      requestedProject: "d7",
    });
    expect(
      parseHotbedSessionProjectMismatch(
        new HotbedApiError({
          procedure: "/hotbed.v1.SessionService/StartSession",
          status: 500,
          code: "internal",
          detail: "boom",
        }),
      ),
    ).toBeNull();

    const offlineErr = new HotbedApiError({
      procedure: "/hotbed.v1.WorkspaceService/RunCommand",
      status: 503,
      code: "unavailable",
      detail: "vultr-ams-9926 is offline",
    });
    expect(isHotbedWorkspaceUnavailableError(offlineErr)).toBe(true);
    expect(
      isHotbedWorkspaceUnavailableError(
        new HotbedApiError({
          procedure: "/hotbed.v1.WorkspaceService/RunCommand",
          status: 404,
          code: "not_found",
          detail: "gone",
        }),
      ),
    ).toBe(true);
    expect(
      isHotbedWorkspaceUnavailableError(
        new HotbedApiError({
          procedure: "/hotbed.v1.SessionService/StartSession",
          status: 403,
          code: "permission_denied",
          detail: "no",
        }),
      ),
    ).toBe(false);

    expect(isHotbedProxyUnavailableStatus(502)).toBe(true);
    expect(isHotbedProxyUnavailableStatus(503)).toBe(true);
    expect(isHotbedProxyUnavailableStatus(504)).toBe(true);
    expect(isHotbedProxyUnavailableStatus(404)).toBe(false);
    expect(isHotbedProxyUnavailableStatus(200)).toBe(false);
  });

  it("stops orphaned commands when QueryOutput errors or times out", async () => {
    const stopped: Array<string> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      if (path === "/hotbed.v1.WorkspaceService/RunCommand") {
        return jsonResponse({ id: "cmd-orphan", state: "COMMAND_STATE_QUEUED" });
      }
      if (path === "/hotbed.v1.WorkspaceService/QueryOutput") {
        return jsonResponse({ code: "unavailable", message: "node blip" }, 503);
      }
      if (path === "/hotbed.v1.WorkspaceService/StopCommand") {
        stopped.push(String(body.id));
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    await expect(
      client.execCommand({ workspaceId: "ws-1", args: ["echo", "hi"], timeoutMs: 5_000 }),
    ).rejects.toThrow(/node blip/);
    expect(stopped).toEqual(["cmd-orphan"]);
  });

  it("only calls AddProject lazily if StartSession reports project not_found", async () => {
    const calls: Array<string> = [];
    let startAttempts = 0;
    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      calls.push(path);
      if (path === "/hotbed.v1.SessionService/StartSession") {
        startAttempts++;
        if (startAttempts === 1) {
          return jsonResponse({ code: "not_found", message: "project not found" }, 404);
        }
        return jsonResponse({ id: "dy7-1", project: "dockyard7" });
      }
      if (path === "/hotbed.v1.ClusterService/AddProject") {
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    await client.startSession({ id: "dy7-1" });
    expect(calls).toEqual([
      "/hotbed.v1.SessionService/StartSession",
      "/hotbed.v1.ClusterService/AddProject",
      "/hotbed.v1.SessionService/StartSession",
    ]);

    calls.length = 0;
    await client.startSession({ id: "dy7-2" });
    expect(calls).toEqual(["/hotbed.v1.SessionService/StartSession"]);
  });

  it("reads command state and queue reason from GetCommand", async () => {
    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path === "/hotbed.v1.WorkspaceService/GetCommand") {
        return jsonResponse({
          id: "t3-serve-abc",
          state: "COMMAND_STATE_QUEUED",
          reason: "waiting for memory: needs 2.0 GiB",
        });
      }
      return jsonResponse({}, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    await expect(client.queryCommandState("t3-serve-abc")).resolves.toEqual({
      state: "COMMAND_STATE_QUEUED",
      exitCode: null,
      reason: "waiting for memory: needs 2.0 GiB",
    });
  });

  it("releases preparing workspace if createWorkspace times out", async () => {
    const released: Array<string> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      if (path === "/hotbed.v1.WorkspaceService/CreateWorkspace") {
        return jsonResponse({
          id: "ws-stuck",
          state: "WORKSPACE_STATE_PREPARING",
          reason: "base parked",
        });
      }
      if (path === "/hotbed.v1.WorkspaceService/GetWorkspace") {
        return jsonResponse({
          id: "ws-stuck",
          state: "WORKSPACE_STATE_PREPARING",
          reason: "base parked",
        });
      }
      if (path === "/hotbed.v1.WorkspaceService/ReleaseWorkspace") {
        released.push(String(body.id));
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    await expect(
      client.createWorkspace({ sessionId: "dy7-stuck", waitReadyTimeoutMs: 1 }),
    ).rejects.toThrow(/base parked/);
    expect(released).toEqual(["ws-stuck"]);
  });

  it("retries transient Hotbed controller resets and forwards AbortSignal in fetchProxy", async () => {
    let attempts = 0;
    let proxySignal: AbortSignal | undefined;
    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path === "/hotbed.v1.WorkspaceService/GetWorkspace") {
        attempts++;
        if (attempts < 3) {
          return jsonResponse(
            { code: "unavailable", message: "controller restarted: Durable Object reset" },
            503,
          );
        }
        return jsonResponse({ id: "ws-retry", state: "WORKSPACE_STATE_IDLE" });
      }
      if (path === "/hotbed.v1.ClusterService/ListProjects") {
        return jsonResponse({ code: "permission_denied", message: "forbidden" }, 403);
      }
      if (path.startsWith("/proxy/")) {
        proxySignal = init?.signal ?? undefined;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    };

    const client = new HotbedClient(
      { baseUrl: "https://hotbed.test", token: "hbu_tok", project: "dockyard7" },
      mockFetch,
    );

    const ws = await client.getWorkspace("ws-retry");
    expect(ws?.id).toBe("ws-retry");
    expect(attempts).toBe(3);

    await expect(client.listProjects()).rejects.toThrow(/forbidden/);
    expect(
      isTransientHotbedRpcError(
        new HotbedApiError({ procedure: "/p", status: 503, code: "unavailable", detail: "reset" }),
      ),
    ).toBe(true);
    expect(
      isTransientHotbedRpcError(
        new HotbedApiError({
          procedure: "/p",
          status: 403,
          code: "permission_denied",
          detail: "no",
        }),
      ),
    ).toBe(false);

    const controller = new AbortController();
    await client.fetchProxy(
      "ws-retry",
      3773,
      new Request("http://container/.well-known/t3/environment"),
      controller.signal,
    );
    expect(proxySignal).toBe(controller.signal);
  });
});
