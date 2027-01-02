/**
 * HTTP & WebSocket routing for the Host Runner (`HostDO`) + per-thread (`ThreadDO`) + sidebar
 * index (`ShellDO`) + `statev2.sqlite` migration APIs.
 */
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_RUNNER_WS_PATH,
  HostRpcMethod,
  MigrationShellBatchRequest,
  MigrationThreadBundle,
  type HostId,
  type PtyId,
} from "@t3tools/contracts/hostRunner";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AppEnv } from "../env.ts";
import { decryptJson, encryptJson, randomToken } from "../lib/crypto.ts";
import type { CloudSession } from "../lib/session.ts";

const HOST_TOKEN_PURPOSE = "d7-host-runner-v1";
const HOST_WS_PREFIX = `${HOST_RUNNER_WS_PATH}/`;
const V2_API_PREFIX = "/api/dockyard/v2/";

const decodeRpcMethod = Schema.decodeUnknownOption(HostRpcMethod);
const decodeMigrationShellBatch = Schema.decodeUnknownOption(MigrationShellBatchRequest);
const decodeMigrationThreadBundle = Schema.decodeUnknownOption(MigrationThreadBundle);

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
  expectedHostId?: string,
): Promise<HostRunnerTokenPayload | null> {
  const payload = await decryptJson<HostRunnerTokenPayload>(
    env.SESSION_SECRET,
    HOST_TOKEN_PURPOSE,
    token,
  );
  if (!payload || !payload.owner || !payload.hostId) return null;
  if (expectedHostId !== undefined && payload.hostId !== expectedHostId) return null;
  return payload;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    const encoding = request.headers.get("Content-Encoding")?.toLowerCase().trim();
    if (encoding === "gzip" && request.body) {
      const decompressed = request.body.pipeThrough(new DecompressionStream("gzip"));
      const text = await new Response(decompressed).text();
      return JSON.parse(text);
    }
    return await request.json();
  } catch {
    return null;
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const parsed = await readJsonBody(request);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

async function resolveOwnerFromRequest(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): Promise<{ readonly owner: string; readonly hostId?: string } | null> {
  if (session) return { owner: session.userId };
  const authHeader = request.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("D7-Host ")) return null;
  const verified = await verifyHostRunnerToken(env, authHeader.slice("D7-Host ".length).trim());
  if (!verified || !env.HOST_DO) return null;
  const desc = await env.HOST_DO.getByName(verified.hostId).describe(verified.owner);
  if (!desc) return null;
  return { owner: verified.owner, hostId: verified.hostId };
}

/** Handles the Host Runner outbound WebSocket transport (`/_d7/host/:hostId/ws`). */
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

/** Handles authenticated browser/desktop-shell and `D7-Host` migration routes under `/api/dockyard/v2/*`. */
export async function handleHostRunnerApiRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(V2_API_PREFIX)) return null;
  if (!env.HOST_DO || !env.SHELL_DO || !env.THREAD_DO) {
    return json({ error: "Cloud v2 Durable Object bindings unavailable" }, 503);
  }

  const subPath = url.pathname.slice(V2_API_PREFIX.length);

  // Migration routes accept either a browser session cookie OR an enrolled `D7-Host` token.
  if (subPath.startsWith("migrate/")) {
    const auth = await resolveOwnerFromRequest(request, env, session);
    if (!auth) return json({ error: "Authentication required" }, 401);

    if (subPath === "migrate/shell" && request.method === "POST") {
      const raw = await readJsonBody(request);
      const batch = Option.getOrNull(decodeMigrationShellBatch(raw));
      if (!batch) return json({ error: "Invalid migration shell batch" }, 400);
      if (auth.hostId && batch.hostId !== auth.hostId) {
        return json({ error: "Host token does not match batch hostId" }, 403);
      }
      const res = await env.SHELL_DO.getByName(auth.owner).importShellBatch(batch);
      return json(res);
    }

    const threadMigrateMatch = /^migrate\/thread\/([^/]+)$/.exec(subPath);
    if (threadMigrateMatch && request.method === "POST") {
      const pathThreadId = decodeURIComponent(threadMigrateMatch[1]!);
      const raw = await readJsonBody(request);
      const bundle = Option.getOrNull(decodeMigrationThreadBundle(raw));
      if (!bundle || bundle.threadId !== pathThreadId) {
        return json({ error: "Invalid migration thread bundle" }, 400);
      }
      if (auth.hostId && bundle.hostId !== auth.hostId) {
        return json({ error: "Host token does not match bundle hostId" }, 403);
      }
      try {
        const res = await env.THREAD_DO.getByName(bundle.threadId).importMigratedThread(
          bundle,
          auth.owner,
          auth.owner,
        );
        return json(res);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = message.includes("another account") ? 403 : 500;
        return json({ error: message }, status);
      }
    }

    const verifyMatch = /^migrate\/verify\/([^/]+)$/.exec(subPath);
    if (verifyMatch && request.method === "GET") {
      const threadId = decodeURIComponent(verifyMatch[1]!) as ThreadId;
      const stub = env.THREAD_DO.getByName(threadId);
      const owned = await stub.isOwnedBy(auth.owner);
      if (!owned) {
        return json({
          threadId,
          present: false,
          digest: null,
          messageCount: 0,
          turnItemCount: 0,
          runCount: 0,
        });
      }
      const summary = await stub.getMigrationVerifySummary(threadId);
      return json(summary);
    }

    if (subPath === "migrate/status" && request.method === "GET") {
      const counts = await env.SHELL_DO.getByName(auth.owner).getMigrationCounts();
      return json(counts);
    }

    return json({ error: "Not Found" }, 404);
  }

  if (!session) return json({ error: "Authentication required" }, 401);

  // POST /api/dockyard/v2/hosts/enroll
  if (subPath === "hosts/enroll" && request.method === "POST") {
    const body = await readJsonObject(request);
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
    const body = await readJsonObject(request);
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

  // Shell endpoints
  const shellStub = env.SHELL_DO.getByName(session.userId);
  if (subPath === "shell/projects" && request.method === "GET") {
    return await shellStub.fetch(new Request(new URL(`/projects${url.search}`, url.origin)));
  }
  if (subPath === "shell/threads" && request.method === "GET") {
    return await shellStub.fetch(new Request(new URL(`/threads${url.search}`, url.origin)));
  }
  if (subPath === "shell/ws") {
    return await shellStub.fetch(
      new Request(new URL("/ws", url.origin), {
        method: request.method,
        headers: request.headers,
      }),
    );
  }

  // POST /api/dockyard/v2/threads
  if (subPath === "threads" && request.method === "POST") {
    const body = await readJsonObject(request);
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

  // Thread PTY subroutes: /api/dockyard/v2/threads/:threadId/pty[/:ptyId[/write|/resize]]
  const threadPtyMatch = /^threads\/([^/]+)\/pty(?:\/([^/]+)(?:\/(write|resize))?)?$/.exec(subPath);
  if (threadPtyMatch) {
    const threadId = decodeURIComponent(threadPtyMatch[1]!);
    const ptyId = threadPtyMatch[2] ? (decodeURIComponent(threadPtyMatch[2]) as PtyId) : null;
    const ptyAction = threadPtyMatch[3];
    const threadStub = env.THREAD_DO.getByName(threadId);
    if (!(await threadStub.isOwnedBy(session.userId))) {
      return json({ error: "Thread not found" }, 404);
    }
    if (!ptyId && request.method === "POST") {
      const body = (await readJsonObject(request)) ?? {};
      const started = await threadStub.startPty({
        ...(typeof body.shell === "string" ? { shell: body.shell } : {}),
        ...(typeof body.cols === "number" ? { cols: body.cols } : {}),
        ...(typeof body.rows === "number" ? { rows: body.rows } : {}),
      });
      return json(started, 201);
    }
    if (ptyId && ptyAction === "write" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body || typeof body.data !== "string") return json({ error: "data is required" }, 400);
      return json(await threadStub.writePty(ptyId, body.data));
    }
    if (ptyId && ptyAction === "resize" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body || typeof body.cols !== "number" || typeof body.rows !== "number") {
        return json({ error: "cols and rows are required" }, 400);
      }
      return json(await threadStub.resizePty(ptyId, body.cols, body.rows));
    }
    if (ptyId && !ptyAction && request.method === "DELETE") {
      return json(await threadStub.killPty(ptyId));
    }
    return json({ error: "Not Found" }, 404);
  }

  // /api/dockyard/v2/threads/:threadId[/ws|/turns|/messages]
  const threadMatch = /^threads\/([^/]+)(?:\/(ws|turns|messages))?$/.exec(subPath);
  if (threadMatch) {
    const threadId = decodeURIComponent(threadMatch[1]!) as ThreadId;
    const action = threadMatch[2];
    const threadStub = env.THREAD_DO.getByName(threadId);
    let owned = await threadStub.isOwnedBy(session.userId);
    if (!owned) {
      // Transparent on-demand migration: if this thread is still `pending` in ShellDO, ask its
      // local Host Runner to jump-migrate it right now before opening.
      const shellHeader = await Promise.resolve(shellStub.getThreadHeader(threadId));
      if (shellHeader && shellHeader.migrationState === "pending") {
        await env.HOST_DO.getByName(shellHeader.hostId)
          .prioritizeMigration(threadId)
          .catch(() => undefined);
        owned = await threadStub.isOwnedBy(session.userId);
      }
    }
    if (!owned) {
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
    if (action === "messages" && request.method === "GET") {
      const limitParam = Number(url.searchParams.get("limit") ?? 200);
      const messages = await threadStub.getMigratedMessages(
        Number.isFinite(limitParam) ? limitParam : 200,
      );
      return json({ messages });
    }
    if (action === "ws") {
      return await threadStub.fetch(
        new Request(new URL("/ws", url.origin), {
          method: request.method,
          headers: request.headers,
        }),
      );
    }
    if (action === "turns" && request.method === "POST") {
      const body = await readJsonObject(request);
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
