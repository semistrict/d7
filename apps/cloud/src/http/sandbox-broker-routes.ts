import { orgStub, workspaceHubStub, type AppEnv } from "../env.ts";
import { loadCloudflareAiModels } from "../lib/cloudflare-models.ts";
import { createForgeProvider } from "../lib/forge/index.ts";
import { normalizeRepoFullName } from "../lib/github.ts";
import { resolveContainerBrokerOrigin, verifySandboxBrokerToken } from "../lib/sandbox-broker.ts";
import { hubIdForOrg } from "../lib/sandbox-runner.ts";
import { WORKERS_AI_OPENCODE_MODELS } from "../lib/t3-builders.ts";
import type { WorkstreamInitialItemInput, WorkstreamSplitSpec } from "../lib/workstream-types.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

const WORKSTREAM_ERROR_STATUS = {
  not_found: 404,
  forbidden: 403,
  conflict: 409,
  invalid: 400,
} as const;

function workstreamBrokerResponse<T extends object>(
  result: T | { readonly error: string; readonly code?: keyof typeof WORKSTREAM_ERROR_STATUS },
  successStatus = 200,
): Response {
  if ("error" in result && typeof result.error === "string") {
    const status = result.code ? WORKSTREAM_ERROR_STATUS[result.code] : 400;
    return json({ error: result.error }, status);
  }
  return json(result, successStatus);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const body = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function pickStrings<const K extends string>(
  body: Record<string, unknown>,
  keys: ReadonlyArray<K>,
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

function pickNullableStrings<const K extends string>(
  body: Record<string, unknown>,
  keys: ReadonlyArray<K>,
): Partial<Record<K, string | null>> {
  const out: Partial<Record<K, string | null>> = {};
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" || value === null) {
      out[key] = value;
    }
  }
  return out;
}

function parseGitCredentialInput(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      attrs[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  }
  return attrs;
}

function normalizeWorkersAiModelId(rawModel: string): string {
  let model = rawModel.trim();
  if (model.startsWith("workers-ai/")) {
    model = model.slice("workers-ai/".length);
  }
  if (!model.startsWith("@cf/")) {
    const match = WORKERS_AI_OPENCODE_MODELS.find(
      (m) => m.slug === model || m.slug.endsWith(`/${model}`),
    );
    if (match) return match.slug;
  }
  return model || WORKERS_AI_OPENCODE_MODELS[0]!.slug;
}

function wrapNonStreamingOpenAiResponse(model: string, raw: unknown): Record<string, unknown> {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const id = typeof obj.id === "string" ? obj.id : `chatcmpl-${crypto.randomUUID().slice(0, 16)}`;
  const created = typeof obj.created === "number" ? obj.created : Math.floor(Date.now() / 1000);
  if (Array.isArray(obj.choices)) {
    return {
      id,
      object: "chat.completion",
      created,
      model,
      ...obj,
    };
  }
  const content = typeof obj.response === "string" ? obj.response : "";
  const rawToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
  const toolCalls = rawToolCalls.map((tc, idx) => {
    const t = (tc ?? {}) as Record<string, unknown>;
    const fnObj = (t.function ?? null) as Record<string, unknown> | null;
    const name =
      typeof fnObj?.name === "string" ? fnObj.name : typeof t.name === "string" ? t.name : "tool";
    const argsRaw = fnObj?.arguments ?? t.arguments ?? {};
    const argsStr = typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw);
    return {
      id: typeof t.id === "string" ? t.id : `call_${crypto.randomUUID().slice(0, 12)}_${idx}`,
      type: "function",
      function: { name, arguments: argsStr },
    };
  });
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length > 0 && !content ? null : content,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    ...(obj.usage && typeof obj.usage === "object" ? { usage: obj.usage } : {}),
  };
}

function normalizeWorkersAiSseStream(
  source: ReadableStream<Uint8Array>,
  model: string,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const chunkId = `chatcmpl-${crypto.randomUUID().slice(0, 16)}`;
  const created = Math.floor(Date.now() / 1000);
  let buffer = "";
  let sawDone = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader();
      const emitLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (!trimmed.startsWith("data:")) return;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") {
          sawDone = true;
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          return;
        }
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          if (Array.isArray(parsed.choices)) {
            const normalized = {
              id: typeof parsed.id === "string" ? parsed.id : chunkId,
              object: "chat.completion.chunk",
              created: typeof parsed.created === "number" ? parsed.created : created,
              model: typeof parsed.model === "string" ? parsed.model : model,
              ...parsed,
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(normalized)}\n\n`));
            return;
          }
          // Legacy Workers AI SSE shape: { response: "...", tool_calls?: [...] }
          const delta: Record<string, unknown> = {};
          if (typeof parsed.response === "string" && parsed.response.length > 0) {
            delta.content = parsed.response;
          }
          if (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) {
            delta.tool_calls = parsed.tool_calls.map((tc, idx) => {
              const t = (tc ?? {}) as Record<string, unknown>;
              const fnObj = (t.function ?? null) as Record<string, unknown> | null;
              const name =
                typeof fnObj?.name === "string"
                  ? fnObj.name
                  : typeof t.name === "string"
                    ? t.name
                    : "tool";
              const argsRaw = fnObj?.arguments ?? t.arguments ?? {};
              const argsStr = typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw);
              return {
                index: idx,
                id:
                  typeof t.id === "string"
                    ? t.id
                    : `call_${crypto.randomUUID().slice(0, 8)}_${idx}`,
                type: "function",
                function: { name, arguments: argsStr },
              };
            });
          }
          if (Object.keys(delta).length > 0) {
            const chunk = {
              id: chunkId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta, finish_reason: null }],
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          }
        } catch {
          // Pass through unparseable SSE data lines as-is
          controller.enqueue(encoder.encode(`${trimmed}\n\n`));
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            emitLine(line);
          }
        }
        if (buffer.trim()) {
          emitLine(buffer);
        }
        if (!sawDone) {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      } finally {
        reader.releaseLock();
      }
    },
  });
}

function nonStreamingToSseResponse(model: string, wrapped: Record<string, unknown>): Response {
  const encoder = new TextEncoder();
  const choices = Array.isArray(wrapped.choices)
    ? (wrapped.choices as Array<Record<string, unknown>>)
    : [];
  const first = choices[0] ?? {};
  const msg = (first.message ?? {}) as Record<string, unknown>;
  const finishReason = typeof first.finish_reason === "string" ? first.finish_reason : "stop";
  const id =
    typeof wrapped.id === "string" ? wrapped.id : `chatcmpl-${crypto.randomUUID().slice(0, 16)}`;
  const created =
    typeof wrapped.created === "number" ? wrapped.created : Math.floor(Date.now() / 1000);

  const delta: Record<string, unknown> = { role: "assistant" };
  if (typeof msg.content === "string" && msg.content.length > 0) {
    delta.content = msg.content;
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    delta.tool_calls = msg.tool_calls.map((tc, index) => ({
      index,
      ...(tc as Record<string, unknown>),
    }));
  }

  const chunk1 = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  };
  const chunk2 = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    ...(wrapped.usage ? { usage: wrapped.usage } : {}),
  };

  const payload =
    `data: ${JSON.stringify(chunk1)}\n\n` +
    `data: ${JSON.stringify(chunk2)}\n\n` +
    `data: [DONE]\n\n`;
  return new Response(encoder.encode(payload), {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Hotbed-style zero-disk-secret Sandbox Broker (`/_sandbox-broker/*`).
 * Authenticated exclusively via short-lived encrypted bearer tokens minted per turn.
 */
export async function handleSandboxBrokerRoutes(
  request: Request,
  env: AppEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/_sandbox-broker/")) return null;

  const authHeader = request.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return json({ error: "Missing sandbox broker bearer token" }, 401);
  }
  const claims = await verifySandboxBrokerToken(env, token);
  if (!claims) {
    return json({ error: "Invalid or expired sandbox broker token" }, 401);
  }

  const method = request.method.toUpperCase();

  // GET /_sandbox-broker/runtime-assets/<name> — serves staged Dockyard runtime bundle from R2
  // so any Hotbed project VM can bootstrap /opt/t3-server + CLIs on first boot if not baked in.
  if (url.pathname.startsWith("/_sandbox-broker/runtime-assets/") && method === "GET") {
    const assetName = url.pathname.slice("/_sandbox-broker/runtime-assets/".length);
    const allowedAssets = new Set([
      "t3-server.tar.gz",
      "provision.sh",
      "git-credential-dockyard.sh",
      "gh-shim.mjs",
    ]);
    if (!allowedAssets.has(assetName)) {
      return json({ error: "Unknown runtime asset" }, 404);
    }
    const obj = await env.BACKUPS.get(`system/hotbed-runtime/${assetName}`);
    if (!obj) {
      return json({ error: `Runtime asset ${assetName} is not uploaded to R2 yet.` }, 404);
    }
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set("Cache-Control", "no-store");
    if (!headers.has("Content-Type")) {
      headers.set(
        "Content-Type",
        assetName.endsWith(".tar.gz") ? "application/gzip" : "text/plain; charset=utf-8",
      );
    }
    return new Response(obj.body, { status: 200, headers });
  }

  // POST /_sandbox-broker/git-credential — serves git-credential(1) protocol
  if (url.pathname === "/_sandbox-broker/git-credential" && method === "POST") {
    const forge = createForgeProvider(env);
    const body = await request.text();
    const attrs = parseGitCredentialInput(body);
    const host = (attrs.host ?? forge.host).toLowerCase();
    if (host !== forge.host) {
      return new Response(null, { status: 204 });
    }
    const rawPath = attrs.path?.trim() ?? "";
    const repoFromPath =
      rawPath && rawPath.toLowerCase() !== "github/token"
        ? normalizeRepoFullName(rawPath, forge.host)
        : null;
    let repoFullName = claims.repoFullName ?? repoFromPath ?? "";
    if (claims.repoFullName) {
      if (repoFromPath && repoFromPath.toLowerCase() !== claims.repoFullName.toLowerCase()) {
        return json({ error: "Repository access denied by sandbox grant." }, 403);
      }
    } else {
      const orgProjects = await orgStub(env, claims.orgId).listProjects(false);
      if (repoFromPath) {
        const allowed = orgProjects.some(
          (p) => p.repoFullName?.toLowerCase() === repoFromPath.toLowerCase(),
        );
        if (!allowed) {
          return json({ error: "Repository is not registered in this organization." }, 403);
        }
      } else {
        repoFullName = orgProjects.find((p) => p.repoFullName)?.repoFullName ?? "";
      }
    }
    if (!repoFullName) {
      return new Response(null, { status: 204 });
    }

    try {
      const leased = await orgStub(env, claims.orgId).mintGitToken({
        repoFullName,
        fallbackUserId: claims.userId,
      });
      const responseText = `username=${leased.username}\npassword=${leased.token}\n`;
      return new Response(responseText, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return new Response(null, { status: 204 });
    }
  }

  // POST /_sandbox-broker/gh-api — Hotbed-style proxied GitHub API for in-sandbox `gh` shim
  if (url.pathname === "/_sandbox-broker/gh-api" && method === "POST") {
    const payload = (await request.json().catch(() => ({}))) as {
      method?: string;
      path?: string;
      repo?: string;
      headers?: ReadonlyArray<string>;
      body?: string;
    };
    const path = payload.path?.trim();
    if (!path) {
      return json({ error: "API path is required" }, 400);
    }
    const repoPathMatch = /^\/?repos\/([^/]+\/[^/]+)/i.exec(path);
    const pathRepo = repoPathMatch?.[1] ? normalizeRepoFullName(repoPathMatch[1]) : null;
    const requestedRepo = payload.repo ? normalizeRepoFullName(payload.repo) : null;
    if (claims.repoFullName) {
      const granted = claims.repoFullName.toLowerCase();
      if (
        (requestedRepo && requestedRepo.toLowerCase() !== granted) ||
        (pathRepo && pathRepo.toLowerCase() !== granted)
      ) {
        return json(
          { error: "GitHub API request targets a repository outside sandbox grant." },
          403,
        );
      }
    } else if (pathRepo || requestedRepo) {
      const targetRepo = (pathRepo ?? requestedRepo)!.toLowerCase();
      const orgProjects = await orgStub(env, claims.orgId).listProjects(false);
      if (!orgProjects.some((p) => p.repoFullName?.toLowerCase() === targetRepo)) {
        return json({ error: "Repository is not registered in this organization." }, 403);
      }
    }
    try {
      const result = await orgStub(env, claims.orgId).proxyGitHubAPI({
        method: payload.method || "GET",
        path,
        repoFullName: claims.repoFullName ?? requestedRepo ?? pathRepo ?? "",
        fallbackUserId: claims.userId,
        ...(payload.headers ? { headers: payload.headers } : {}),
        ...(payload.body !== undefined ? { body: payload.body } : {}),
      });
      return json(result, 200);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "GitHub API proxy failed" }, 502);
    }
  }

  // GET /_sandbox-broker/gh-auth-status — credential metadata without ever exposing tokens
  if (url.pathname === "/_sandbox-broker/gh-auth-status" && method === "GET") {
    const creds = await orgStub(env, claims.orgId).listGitCredentials();
    return json({
      authenticated: true,
      repo: claims.repoFullName,
      orgCredentials: creds,
      source: creds.length > 0 ? `org:${creds[0]!.name}` : "user:github-oauth",
    });
  }

  // GET /_sandbox-broker/workers-ai/v1/models — OpenAI-compatible catalog for OpenCode
  if (url.pathname === "/_sandbox-broker/workers-ai/v1/models" && method === "GET") {
    const now = Math.floor(Date.now() / 1000);
    const models = await loadCloudflareAiModels();
    return json({
      object: "list",
      data: models.map((m) => ({
        id: m.slug,
        object: "model",
        created: now,
        owned_by: m.source,
      })),
    });
  }

  // POST /_sandbox-broker/workers-ai/v1/chat/completions — OpenAI-compatible Cloudflare Workers AI proxy
  if (url.pathname === "/_sandbox-broker/workers-ai/v1/chat/completions" && method === "POST") {
    if (!env.AI) {
      return json({ error: { message: "Cloudflare Workers AI binding is not configured." } }, 503);
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !Array.isArray(body.messages)) {
      return json(
        { error: { message: "Invalid chat completions request: missing messages." } },
        400,
      );
    }

    const model = normalizeWorkersAiModelId(typeof body.model === "string" ? body.model : "");
    const wantStream = Boolean(body.stream);
    const aiInput: Record<string, unknown> = {
      messages: body.messages,
      stream: wantStream,
    };
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      aiInput.tools = body.tools;
    }
    if (body.tool_choice !== undefined) {
      aiInput.tool_choice = body.tool_choice;
    }
    if (typeof body.temperature === "number") {
      aiInput.temperature = body.temperature;
    }
    if (typeof body.top_p === "number") {
      aiInput.top_p = body.top_p;
    }
    const maxTokens =
      typeof body.max_tokens === "number"
        ? body.max_tokens
        : typeof body.max_completion_tokens === "number"
          ? body.max_completion_tokens
          : undefined;
    if (maxTokens !== undefined) {
      aiInput.max_tokens = maxTokens;
    }
    if (body.stop !== undefined) {
      aiInput.stop = body.stop;
    }

    try {
      const result = await env.AI.run(model, aiInput);
      if (result instanceof ReadableStream) {
        return new Response(normalizeWorkersAiSseStream(result, model), {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }
      const wrapped = wrapNonStreamingOpenAiResponse(model, result);
      if (wantStream) {
        return nonStreamingToSseResponse(model, wrapped);
      }
      return json(wrapped, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json(
        { error: { message: `Workers AI (${model}) failed: ${msg}`, type: "workers_ai_error" } },
        502,
      );
    }
  }

  // ── Distributed Per-Thread Orchestrator Broker (`/_sandbox-broker/orchestrator/*`) ──
  if (url.pathname.startsWith("/_sandbox-broker/orchestrator/")) {
    const hub = workspaceHubStub(env, hubIdForOrg(claims.orgId));
    const brokerOrigin = resolveContainerBrokerOrigin(url.origin);

    if (url.pathname === "/_sandbox-broker/orchestrator/delegate" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        parentThreadId?: string;
        parentRunId?: string | null;
        parentTitle?: string;
        projectId?: string;
        task?: string;
        title?: string;
        isolation?: "shared" | "worktree";
        modelSelection?: unknown;
        runtimeMode?: string;
        interactionMode?: string;
      } | null;
      if (!body?.parentThreadId || !body.projectId || !body.task || !body.modelSelection) {
        return json({ error: "Missing required delegation fields" }, 400);
      }
      const allowedParent = await hub.isThreadInCallerSandbox(claims.threadId, body.parentThreadId);
      if (!allowedParent) {
        return json({ error: "Forbidden: parentThreadId is outside caller sandbox." }, 403);
      }
      try {
        const res = await hub.handleDistributedDelegate({
          orgId: claims.orgId,
          userId: claims.userId,
          brokerOrigin,
          callerThreadId: claims.threadId,
          parentThreadId: body.parentThreadId,
          parentRunId: body.parentRunId ?? null,
          ...(body.parentTitle ? { parentTitle: body.parentTitle } : {}),
          projectId: body.projectId,
          task: body.task,
          ...(body.title ? { title: body.title } : {}),
          isolation: body.isolation === "worktree" ? "worktree" : "shared",
          modelSelection: body.modelSelection,
          ...(body.runtimeMode ? { runtimeMode: body.runtimeMode } : {}),
          ...(body.interactionMode ? { interactionMode: body.interactionMode } : {}),
          ...(typeof (body as { clientRequestId?: unknown }).clientRequestId === "string"
            ? { clientRequestId: (body as { clientRequestId: string }).clientRequestId }
            : {}),
        });
        return json(res, 200);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/bind-task" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        parentThreadId?: string;
        childThreadId?: string;
        taskId?: string;
        runId?: string | null;
      } | null;
      if (!body?.parentThreadId || !body.childThreadId || !body.taskId) {
        return json({ error: "Missing bind-task fields" }, 400);
      }
      const allowedBind = await hub.isThreadInCallerSandbox(claims.threadId, body.parentThreadId);
      if (!allowedBind) {
        return json({ error: "Forbidden: cannot bind task for another sandbox." }, 403);
      }
      await hub.bindDistributedTask({
        orgId: claims.orgId,
        userId: claims.userId,
        brokerOrigin,
        parentThreadId: body.parentThreadId,
        childThreadId: body.childThreadId,
        taskId: body.taskId,
        runId: body.runId ?? null,
      });
      return json({ ok: true }, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/shell-sync" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        threadId?: string;
        shell?: Record<string, unknown> | null;
        settledRun?: {
          readonly runId: string;
          readonly status: "completed" | "failed" | "cancelled" | "interrupted";
          readonly summary: string;
          readonly executedModel?: string;
        };
        searchText?: string;
        usageBuckets?: ReadonlyArray<Record<string, unknown>>;
      } | null;
      if (!body?.threadId) {
        return json({ error: "threadId is required" }, 400);
      }
      const allowedSync = await hub.isThreadInCallerSandbox(claims.threadId, body.threadId);
      if (!allowedSync) {
        return json({ error: "Forbidden: cannot sync shell for another sandbox." }, 403);
      }
      await hub.handleShellSync({
        orgId: claims.orgId,
        userId: claims.userId,
        brokerOrigin,
        threadId: body.threadId,
        shell: body.shell ?? null,
        ...(body.settledRun ? { settledRun: body.settledRun } : {}),
        ...(typeof body.searchText === "string" ? { searchText: body.searchText } : {}),
        ...(Array.isArray(body.usageBuckets) ? { usageBuckets: body.usageBuckets } : {}),
      });
      return json({ ok: true }, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/search-threads" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        query?: string;
        projectId?: string | null;
        limit?: number;
      } | null;
      const result = await hub.searchDistributedThreads({
        query: body?.query ?? "",
        projectId: body?.projectId ?? null,
        viewerUserId: claims.userId,
        ...(typeof body?.limit === "number" ? { limit: body.limit } : {}),
      });
      return json(result, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/organize-thread" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        threadId?: string;
        commandType?: string;
        payload?: Record<string, unknown>;
      } | null;
      if (!body?.threadId || !body.commandType) {
        return json({ ok: false, error: "threadId and commandType are required" }, 400);
      }
      const result = await hub.organizeDistributedThread({
        orgId: claims.orgId,
        userId: claims.userId,
        brokerOrigin,
        threadId: body.threadId,
        commandType: body.commandType,
        ...(body.payload ? { payload: body.payload } : {}),
      });
      return json(result, result.ok ? 200 : (result.status ?? 404));
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/launch-thread" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        projectId?: string;
        title?: string;
        prompt?: string | null;
        attachments?: ReadonlyArray<unknown>;
        outputSchema?: unknown;
        linkOrigin?: Record<string, unknown>;
        delegatedFrom?: Record<string, unknown>;
        workflowRun?: Record<string, unknown>;
        createdBy?: string;
        creationSource?: string;
        modelSelection?: Record<string, unknown>;
        runtimeMode?: string;
        interactionMode?: string;
        workspaceStrategy?: Record<string, unknown>;
      } | null;
      if (!body?.projectId || !body.title) {
        return json({ error: "projectId and title are required" }, 400);
      }
      const launched = await hub.launchDistributedThread({
        orgId: claims.orgId,
        userId: claims.userId,
        brokerOrigin,
        projectId: body.projectId,
        title: body.title,
        prompt: body.prompt ?? null,
        ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
        ...(body.outputSchema !== undefined ? { outputSchema: body.outputSchema } : {}),
        ...(body.linkOrigin ? { linkOrigin: body.linkOrigin } : {}),
        ...(body.delegatedFrom ? { delegatedFrom: body.delegatedFrom } : {}),
        ...(body.workflowRun ? { workflowRun: body.workflowRun } : {}),
        ...(body.createdBy ? { createdBy: body.createdBy } : {}),
        ...(body.creationSource ? { creationSource: body.creationSource } : {}),
        ...(body.modelSelection ? { modelSelection: body.modelSelection } : {}),
        ...(body.runtimeMode ? { runtimeMode: body.runtimeMode } : {}),
        ...(body.interactionMode ? { interactionMode: body.interactionMode } : {}),
        ...(body.workspaceStrategy ? { workspaceStrategy: body.workspaceStrategy } : {}),
      });
      return json(launched, 200);
    }

    const resolveWorkstreamCallerThreadId = async (
      requested: unknown,
    ): Promise<
      | { readonly ok: true; readonly threadId: string }
      | { readonly ok: false; readonly response: Response }
    > => {
      const candidate = typeof requested === "string" ? requested.trim() : "";
      if (!candidate || candidate === claims.threadId) {
        return { ok: true, threadId: claims.threadId };
      }
      const allowed = await hub.isThreadInCallerSandbox(claims.threadId, candidate);
      if (!allowed) {
        return {
          ok: false,
          response: json({ error: "Forbidden: callerThreadId is outside caller sandbox." }, 403),
        };
      }
      return { ok: true, threadId: candidate };
    };

    const readWorkstreamPost = async (): Promise<
      | {
          readonly ok: true;
          readonly body: Record<string, unknown>;
          readonly callerThreadId: string;
        }
      | { readonly ok: false; readonly response: Response }
    > => {
      const body = await readJsonObject(request);
      if (!body) return { ok: false, response: json({ error: "Invalid JSON body" }, 400) };
      const caller = await resolveWorkstreamCallerThreadId(body.callerThreadId);
      if (!caller.ok) return caller;
      return { ok: true, body, callerThreadId: caller.threadId };
    };

    if (url.pathname === "/_sandbox-broker/orchestrator/workstreams" && method === "GET") {
      const caller = await resolveWorkstreamCallerThreadId(url.searchParams.get("callerThreadId"));
      if (!caller.ok) return caller.response;
      const status = url.searchParams.get("status")?.trim() || undefined;
      const teamSlug =
        url.searchParams.get("teamSlug")?.trim() ||
        url.searchParams.get("team")?.trim() ||
        undefined;
      return workstreamBrokerResponse(
        await hub.agentWorkstreamList(caller.threadId, {
          ...(status ? { status } : {}),
          ...(teamSlug ? { teamSlug } : {}),
          actingUserId: claims.userId,
        }),
        200,
      );
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/workstream" && method === "GET") {
      const caller = await resolveWorkstreamCallerThreadId(url.searchParams.get("callerThreadId"));
      if (!caller.ok) return caller.response;
      const workstreamId = url.searchParams.get("workstreamId")?.trim() || undefined;
      return workstreamBrokerResponse(
        await hub.agentWorkstreamGet(caller.threadId, {
          ...(workstreamId ? { workstreamId } : {}),
          actingUserId: claims.userId,
        }),
        200,
      );
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/workstream/create" && method === "POST") {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      const result = await hub.agentWorkstreamCreate(callerThreadId, {
        title: typeof body.title === "string" ? body.title : "",
        ...pickStrings(body, ["goal", "brief", "template"]),
        ...pickNullableStrings(body, ["defaultBranch", "projectId", "teamId", "teamSlug"]),
        ...(Array.isArray(body.initialTasks)
          ? {
              initialTasks: body.initialTasks as ReadonlyArray<string | WorkstreamInitialItemInput>,
            }
          : {}),
        ...(Array.isArray(body.initialChecks)
          ? {
              initialChecks: body.initialChecks as ReadonlyArray<
                string | WorkstreamInitialItemInput
              >,
            }
          : {}),
        ...(typeof body.attachCurrentThread === "boolean"
          ? { attachCurrentThread: body.attachCurrentThread }
          : {}),
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, 201);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/workstream/update" && method === "POST") {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      const result = await hub.agentWorkstreamUpdate(callerThreadId, {
        ...pickStrings(body, ["workstreamId", "title", "goal", "brief", "status", "template"]),
        ...pickNullableStrings(body, ["defaultBranch", "projectId", "teamId", "teamSlug"]),
        ...(Array.isArray(body.deleteItemIds)
          ? {
              deleteItemIds: body.deleteItemIds.filter((v): v is string => typeof v === "string"),
            }
          : {}),
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, 200);
    }

    if (
      url.pathname === "/_sandbox-broker/orchestrator/workstream/attach-thread" &&
      method === "POST"
    ) {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      if (body.workstreamId !== null && typeof body.workstreamId !== "string") {
        return json(
          { error: "workstreamId is required (pass a workstream ID string or null to detach)." },
          400,
        );
      }
      const result = await hub.agentWorkstreamAttachThread(callerThreadId, {
        workstreamId: body.workstreamId,
        ...pickNullableStrings(body, ["threadId"]),
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/workstream/task" && method === "POST") {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      const stringFields = pickStrings(body, ["workstreamId", "id", "title", "body", "status"]);
      const result = await hub.agentWorkstreamUpsertTask(callerThreadId, {
        ...stringFields,
        ...pickNullableStrings(body, ["evidence", "threadId"]),
        ...(typeof body.linkCurrentThread === "boolean"
          ? { linkCurrentThread: body.linkCurrentThread }
          : {}),
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, stringFields.id?.trim() ? 200 : 201);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/workstream/check" && method === "POST") {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      const stringFields = pickStrings(body, ["workstreamId", "id", "title", "body", "status"]);
      const result = await hub.agentWorkstreamUpsertCheck(callerThreadId, {
        ...stringFields,
        ...pickNullableStrings(body, ["evidence"]),
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, stringFields.id?.trim() ? 200 : 201);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/workstream/note" && method === "POST") {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      const stringFields = pickStrings(body, ["workstreamId", "id", "title", "body"]);
      const result = await hub.agentWorkstreamAddNote(callerThreadId, {
        ...stringFields,
        ...pickNullableStrings(body, ["evidence"]),
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, stringFields.id?.trim() ? 200 : 201);
    }

    if (
      url.pathname === "/_sandbox-broker/orchestrator/workstream/spawn-track" &&
      method === "POST"
    ) {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      const result = await hub.agentWorkstreamSpawnTrack(callerThreadId, {
        title: typeof body.title === "string" ? body.title : "",
        prompt: typeof body.prompt === "string" ? body.prompt : "",
        ...pickStrings(body, ["workstreamId"]),
        ...pickNullableStrings(body, ["branch", "taskId"]),
        brokerOrigin,
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, 201);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/workstream/split" && method === "POST") {
      const parsed = await readWorkstreamPost();
      if (!parsed.ok) return parsed.response;
      const { body, callerThreadId } = parsed;
      if (!Array.isArray(body.splits)) {
        return json({ error: "splits must be a non-empty array of split specifications." }, 400);
      }
      const rawSourcePatch =
        body.sourcePatch && typeof body.sourcePatch === "object" && !Array.isArray(body.sourcePatch)
          ? (body.sourcePatch as Record<string, unknown>)
          : null;
      const sourcePatch = rawSourcePatch
        ? pickStrings(rawSourcePatch, ["title", "goal", "brief", "status"])
        : undefined;
      const result = await hub.agentWorkstreamSplit(callerThreadId, {
        ...pickStrings(body, ["sourceWorkstreamId", "workstreamId", "note"]),
        splits: body.splits as ReadonlyArray<WorkstreamSplitSpec>,
        ...(sourcePatch ? { sourcePatch } : {}),
        actingUserId: claims.userId,
      });
      return workstreamBrokerResponse(result, 201);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/create-project" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        projectId?: string;
        title?: string;
        workspaceRoot?: string;
        repoFullName?: string | null;
        defaultBranch?: string;
      } | null;
      if (!body?.title) {
        return json({ error: "title is required" }, 400);
      }
      const created = await orgStub(env, claims.orgId).createProject({
        ...(body.projectId ? { projectId: body.projectId } : {}),
        title: body.title,
        ...(body.workspaceRoot ? { workspaceRoot: body.workspaceRoot } : {}),
        ...(body.repoFullName !== undefined ? { repoFullName: body.repoFullName } : {}),
        ...(body.defaultBranch ? { defaultBranch: body.defaultBranch } : {}),
      });
      await hub.notifyProjectAdded(created);
      return json({ project: created }, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/task-status" && method === "GET") {
      const childThreadId = url.searchParams.get("childThreadId");
      if (!childThreadId) return json({ error: "childThreadId is required" }, 400);
      const status = await hub.handleDistributedTaskStatus({
        orgId: claims.orgId,
        userId: claims.userId,
        brokerOrigin,
        childThreadId,
      });
      return json(status, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/threads" && method === "GET") {
      const projectId = url.searchParams.get("projectId");
      const result = await hub.listDistributedThreads({
        orgId: claims.orgId,
        projectId: projectId || null,
        viewerUserId: claims.userId,
      });
      return json(result, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/projects" && method === "GET") {
      const result = await hub.listDistributedProjects({ orgId: claims.orgId });
      return json(result, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/thread-rpc" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        targetThreadId?: string;
        method?:
          | "readThread"
          | "sendToThread"
          | "interruptThread"
          | "waitForThread"
          | "updateThreadMetadata";
        input?: unknown;
        senderThread?: unknown;
        callerScope?: Record<string, unknown>;
      } | null;
      if (!body?.targetThreadId || !body.method || !body.input) {
        return json({ code: "invalid_request", error: "Missing thread-rpc fields" }, 400);
      }
      const result = await hub.handleDistributedThreadRpc({
        orgId: claims.orgId,
        userId: claims.userId,
        brokerOrigin,
        callerThreadId: claims.threadId,
        targetThreadId: body.targetThreadId,
        method: body.method,
        input: body.input,
        ...(body.senderThread ? { senderThread: body.senderThread } : {}),
        ...(body.callerScope ? { callerScope: body.callerScope } : {}),
      });
      return json(result, 200);
    }

    if (url.pathname === "/_sandbox-broker/orchestrator/task-cancel" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        childThreadId?: string;
        reason?: string;
      } | null;
      if (!body?.childThreadId) return json({ error: "childThreadId is required" }, 400);
      const cancelRes = await hub.handleDistributedTaskCancel({
        orgId: claims.orgId,
        userId: claims.userId,
        brokerOrigin,
        callerThreadId: claims.threadId,
        childThreadId: body.childThreadId,
        ...(body.reason ? { reason: body.reason } : {}),
      });
      if (!cancelRes.ok) {
        return json(
          { ok: false, error: cancelRes.error ?? "Cancel failed" },
          cancelRes.status ?? 403,
        );
      }
      return json({ ok: true }, 200);
    }
  }

  return json({ error: "Unknown sandbox broker endpoint" }, 404);
}
