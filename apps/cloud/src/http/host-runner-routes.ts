/**
 * HTTP & WebSocket routing for the Host Runner (`HostDO`) + per-thread (`ThreadDO`) + sidebar
 * index (`ShellDO`) architecture.
 */
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HOST_RUNNER_WS_PATH, HostRpcMethod, type HostId } from "@t3tools/contracts/hostRunner";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AppEnv } from "../env.ts";
import { decryptJson, encryptJson, randomToken } from "../lib/crypto.ts";
import type { CloudSession } from "../lib/session.ts";

const HOST_TOKEN_PURPOSE = "d7-host-runner-v1";
const HOST_WS_PREFIX = `${HOST_RUNNER_WS_PATH}/`;
const V2_API_PREFIX = "/api/dockyard/v2/";

const decodeRpcMethod = Schema.decodeUnknownOption(HostRpcMethod);

interface HostRunnerTokenPayload {
  readonly owner: string;
  readonly hostId: string;
  readonly issuedAt: number;
}

export async function mintHostRunnerToken(
  env: AppEnv,
  input: { readonly owner: string; readonly hostId: string },
): Promise<string> {
  return await encryptJson(env.SESSION_SECRET, HOST_TOKEN_PURPOSE, {
    owner: input.owner,
    hostId: input.hostId,
    issuedAt: Date.now(),
  } satisfies HostRunnerTokenPayload);
}

async function verifyHostRunnerToken(
  env: AppEnv,
  token: string,
  expectedHostId: string,
): Promise<HostRunnerTokenPayload | null> {
  const payload = await decryptJson<HostRunnerTokenPayload>(
    env.SESSION_SECRET,
    HOST_TOKEN_PURPOSE,
    token,
  );
  if (!payload || payload.hostId !== expectedHostId || !payload.owner) return null;
  return payload;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Handles the Host Runner outbound WebSocket transport (`/_d7/host/:hostId/ws`), authenticated by
 * `Authorization: D7-Host <token>`.
 */
export async function handleHostRunnerTransport(
  request: Request,
  env: AppEnv,
  url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith(HOST_WS_PREFIX)) return null;
  if (!env.HOST_DO) return json({ error: "HOST_DO unavailable" }, 503);

  const rest = url.pathname.slice(HOST_WS_PREFIX.length);
  const match = /^([^/]+)\/ws$/.exec(rest);
  if (!match) return new Response("Not Found", { status: 404 });

  const hostId = decodeURIComponent(match[1]!);
  const authHeader = request.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("D7-Host ")) {
    return new Response("Unauthorized", { status: 401 });
  }
  const token = authHeader.slice("D7-Host ".length).trim();
  const verified = await verifyHostRunnerToken(env, token, hostId);
  if (!verified) return new Response("Unauthorized", { status: 401 });

  const hostStub = env.HOST_DO.getByName(hostId);
  const desc = await hostStub.describe(verified.owner);
  if (!desc) return new Response("Host not enrolled", { status: 404 });

  const forwarded = new Request(new URL("/ws", url.origin), {
    method: request.method,
    headers: request.headers,
  });
  return await hostStub.fetch(forwarded);
}

/**
 * Handles authenticated browser/desktop-shell routes under `/api/dockyard/v2/*`.
 */
export async function handleHostRunnerApiRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(V2_API_PREFIX)) return null;
  if (!session) return json({ error: "Authentication required" }, 401);
  if (!env.HOST_DO || !env.SHELL_DO || !env.THREAD_DO) {
    return json({ error: "Cloud v2 Durable Object bindings unavailable" }, 503);
  }

  const subPath = url.pathname.slice(V2_API_PREFIX.length);

  // POST /api/dockyard/v2/hosts/enroll
  if (subPath === "hosts/enroll" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return json({ error: "Invalid JSON body" }, 400);
    const hostId =
      typeof body.hostId === "string" && body.hostId.trim().length > 0
        ? body.hostId.trim()
        : `host_${randomToken(8)}`;
    const label =
      typeof body.label === "string" && body.label.trim().length > 0 ? body.label.trim() : hostId;
    const enrolled = await env.HOST_DO.getByName(hostId).enroll(session.userId, hostId, label);
    if (!enrolled) return json({ error: "Host already enrolled to another account" }, 403);
    const token = await mintHostRunnerToken(env, { owner: session.userId, hostId });
    return json({
      hostId,
      label,
      token,
      wsPath: `${HOST_WS_PREFIX}${encodeURIComponent(hostId)}/ws`,
    });
  }

  // GET /api/dockyard/v2/hosts/:hostId
  const hostMatch = /^hosts\/([^/]+)$/.exec(subPath);
  if (hostMatch && request.method === "GET") {
    const hostId = decodeURIComponent(hostMatch[1]!);
    const desc = await env.HOST_DO.getByName(hostId).describe(session.userId);
    if (!desc) return json({ error: "Host not found" }, 404);
    return json(desc);
  }

  // POST /api/dockyard/v2/hosts/:hostId/rpc
  const hostRpcMatch = /^hosts\/([^/]+)\/rpc$/.exec(subPath);
  if (hostRpcMatch && request.method === "POST") {
    const hostId = decodeURIComponent(hostRpcMatch[1]!);
    const hostStub = env.HOST_DO.getByName(hostId);
    const desc = await hostStub.describe(session.userId);
    if (!desc) return json({ error: "Host not found" }, 404);
    const body = await readJsonBody(request);
    const method = body ? Option.getOrNull(decodeRpcMethod(body.method)) : null;
    if (!method) return json({ error: "Unsupported Host RPC method" }, 400);
    if (method.startsWith("harness.")) {
      return json({ error: "Harness lifecycle RPCs must be invoked via ThreadDO" }, 403);
    }
    try {
      const result = await hostStub.call(method, body?.params);
      return json({ ok: true, result });
    } catch (error) {
      return json(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        502,
      );
    }
  }

  // GET /api/dockyard/v2/shell/threads and /api/dockyard/v2/shell/ws
  const shellStub = env.SHELL_DO.getByName(session.userId);
  if (subPath === "shell/threads" && request.method === "GET") {
    const forwarded = new Request(new URL(`/threads${url.search}`, url.origin), {
      method: "GET",
    });
    return await shellStub.fetch(forwarded);
  }
  if (subPath === "shell/ws") {
    const forwarded = new Request(new URL("/ws", url.origin), {
      method: request.method,
      headers: request.headers,
    });
    return await shellStub.fetch(forwarded);
  }

  // POST /api/dockyard/v2/threads
  if (subPath === "threads" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return json({ error: "Invalid JSON body" }, 400);
    const hostId = typeof body.hostId === "string" ? body.hostId.trim() : "";
    const workspacePath = typeof body.workspacePath === "string" ? body.workspacePath.trim() : "";
    const projectId =
      typeof body.projectId === "string" && body.projectId.trim().length > 0
        ? body.projectId.trim()
        : "default";
    const title =
      typeof body.title === "string" && body.title.trim().length > 0
        ? body.title.trim()
        : "Untitled thread";
    if (!hostId || !workspacePath) {
      return json({ error: "hostId and workspacePath are required" }, 400);
    }
    const hostDesc = await env.HOST_DO.getByName(hostId).describe(session.userId);
    if (!hostDesc) return json({ error: "Host not found" }, 404);

    const threadId = (
      typeof body.threadId === "string" && body.threadId.trim().length > 0
        ? body.threadId.trim()
        : `thr_${randomToken(12)}`
    ) as ThreadId;
    const header = await env.THREAD_DO.getByName(threadId).create({
      owner: session.userId,
      shellId: session.userId,
      threadId,
      projectId: projectId as ProjectId,
      hostId: hostId as HostId,
      workspacePath,
      title,
    });
    return json({ thread: header }, 201);
  }

  // /api/dockyard/v2/threads/:threadId[/ws|/turns]
  const threadMatch = /^threads\/([^/]+)(?:\/(ws|turns))?$/.exec(subPath);
  if (threadMatch) {
    const threadId = decodeURIComponent(threadMatch[1]!);
    const action = threadMatch[2];
    const threadStub = env.THREAD_DO.getByName(threadId);
    if (!(await threadStub.isOwnedBy(session.userId))) {
      return json({ error: "Thread not found" }, 404);
    }

    if (!action && request.method === "GET") {
      const snapshot = await threadStub.getSnapshot();
      return snapshot ? json(snapshot) : json({ error: "Thread not found" }, 404);
    }
    if (!action && request.method === "DELETE") {
      await threadStub.deleteThread();
      return json({ deleted: true });
    }
    if (action === "ws") {
      const forwarded = new Request(new URL("/ws", url.origin), {
        method: request.method,
        headers: request.headers,
      });
      return await threadStub.fetch(forwarded);
    }
    if (action === "turns" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (!body || typeof body.command !== "string" || body.command.trim().length === 0) {
        return json({ error: "command is required" }, 400);
      }
      const args = Array.isArray(body.args)
        ? body.args.filter((value): value is string => typeof value === "string")
        : [];
      const envMap =
        typeof body.env === "object" && body.env !== null && !Array.isArray(body.env)
          ? Object.fromEntries(
              Object.entries(body.env).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : undefined;
      try {
        const started = await threadStub.startHarnessTurn({
          command: body.command.trim(),
          args,
          ...(envMap ? { env: envMap } : {}),
          ...(typeof body.initialStdin === "string" ? { initialStdin: body.initialStdin } : {}),
        });
        return json(started, 201);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502);
      }
    }
  }

  return json({ error: "Not Found" }, 404);
}
