import {
  orgMemberStub,
  orgRegistryStub,
  orgStub,
  resolveSandboxBackendKind,
  sandboxVmStub,
  userRegistryStub,
  workspaceHubStub,
  type AppEnv,
} from "../env.ts";
import { listGitHubUserRepos, normalizeRepoFullName } from "../lib/github.ts";
import { syncHotbedProjectsForOrg, syncSingleRepoToHotbed } from "../lib/hotbed-project-sync.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import {
  clearSandboxSnapshotOnly,
  completeAntigravityOAuthInSandbox,
  forceDestroySandboxOnly,
  forceSnapshotAndDestroySandbox,
  getSandboxPersistenceStatus,
  hubIdForUserOrg,
  persistSandboxState,
  runSandboxExec,
  startAntigravityOAuthInSandbox,
  vmIdForUserOrg,
} from "../lib/sandbox-runner.ts";
import {
  buildOrgOrigin,
  parseRequestOrgHost,
  primeOrgSlugCache,
  validateOrgDnsName,
} from "../lib/org-host.ts";
import { isSecureRequest, sealSessionCookie, type CloudSession } from "../lib/session.ts";

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

async function syncVmCredentials(
  env: AppEnv,
  session: CloudSession,
  requestOrigin: string,
): Promise<void> {
  const brokerOrigin = resolveContainerBrokerOrigin(requestOrigin);
  const hubId = hubIdForUserOrg(session.orgId, session.userId);
  await workspaceHubStub(env, hubId)
    .broadcastCredentialsChanged({
      orgId: session.orgId,
      userId: session.userId,
      brokerOrigin,
    })
    .catch(() => {});
}

/**
 * Dockyard 7 multi-org, GitHub repo-picker, and provider-credential control plane
 * (`/api/dockyard/*`), backed by SQLite Durable Objects and synced into each user's headless `t3` VM.
 */
export async function handleDockyardRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (!pathname.startsWith("/api/dockyard/")) return null;

  if (!session) {
    return json({ error: "Authentication required" }, 401);
  }

  const method = request.method.toUpperCase();
  const secure = isSecureRequest(request);

  if (pathname === "/api/dockyard/context" && method === "GET") {
    await syncHotbedProjectsForOrg(env, session.orgId);
    const userRegistry = userRegistryStub(env);
    const orgRegistry = orgRegistryStub(env);
    const memberships = await userRegistry.listUserMemberships(session.userId);
    const orgs = await orgRegistry.listOrgsByIds(memberships.map((m) => m.orgId));
    const roleByOrg = new Map(memberships.map((m) => [m.orgId, m.role]));

    const [members, projects, gitCredentials, providers] = await Promise.all([
      orgStub(env, session.orgId).listMembers(),
      orgStub(env, session.orgId).listProjects(false),
      orgStub(env, session.orgId).listGitCredentials(),
      orgMemberStub(env, session.orgId, session.userId).listProviderStatuses(session.userId),
    ]);

    return json({
      user: {
        userId: session.userId,
        githubLogin: session.githubLogin,
        displayName: session.displayName,
        avatarUrl: session.avatarUrl,
        email: session.email,
      },
      activeOrg: {
        orgId: session.orgId,
        slug: session.orgSlug,
        name: session.orgName,
        role: session.role,
      },
      orgs: orgs.map((o) => ({
        ...o,
        role: roleByOrg.get(o.orgId) ?? "member",
      })),
      members,
      projects: projects.map((p) => ({
        id: p.id,
        orgId: p.orgId,
        title: p.title,
        repoFullName: p.repoFullName,
        defaultBranch: p.defaultBranch,
        workspaceRoot: p.workspaceRoot,
        scriptsJson: p.scriptsJson,
        baseSnapshotId: p.baseSnapshotId,
        baseSnapshotAt: p.baseSnapshotAt,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        deletedAt: p.deletedAt,
      })),
      gitCredentials,
      providers,
    });
  }

  if (pathname === "/api/dockyard/orgs" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { name?: string; slug?: string };
    const validated = validateOrgDnsName(body.slug ?? body.name ?? "");
    if (!validated.ok) return json({ error: validated.error }, 400);

    let org;
    try {
      org = await orgRegistryStub(env).createOrg({
        name: validated.slug,
        slug: validated.slug,
        isPersonal: false,
        ownerUserId: session.userId,
      });
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : "Could not create organization" },
        400,
      );
    }
    primeOrgSlugCache(org);
    await orgStub(env, org.orgId).ensureOrg({
      orgId: org.orgId,
      slug: org.slug,
      name: org.name,
      isPersonal: false,
    });
    await orgStub(env, org.orgId).upsertMember({
      userId: session.userId,
      githubLogin: session.githubLogin,
      displayName: session.displayName,
      avatarUrl: session.avatarUrl,
      email: session.email,
      role: "admin",
    });
    await userRegistryStub(env).recordMembership({
      userId: session.userId,
      orgId: org.orgId,
      role: "admin",
    });
    await orgMemberStub(env, org.orgId, session.userId).markInitialized();
    await userRegistryStub(env).setActiveOrg(session.userId, org.orgId);

    const hostInfo = parseRequestOrgHost(url, env);
    const { cookie } = await sealSessionCookie(
      env,
      {
        ...session,
        orgId: org.orgId,
        orgSlug: org.slug,
        orgName: org.name,
        role: "admin",
      },
      secure,
      hostInfo.cookieDomain,
    );
    const redirectUrl = hostInfo.cookieDomain ? buildOrgOrigin(url, env, org.slug) : null;
    return json({ org, ...(redirectUrl ? { redirectUrl } : {}) }, 201, { "Set-Cookie": cookie });
  }

  if (pathname === "/api/dockyard/orgs/switch" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { orgId?: string };
    const orgId = body.orgId?.trim();
    if (!orgId) return json({ error: "orgId is required" }, 400);

    const memberships = await userRegistryStub(env).listUserMemberships(session.userId);
    const membership = memberships.find((m) => m.orgId === orgId);
    if (!membership) return json({ error: "Not a member of that organization" }, 403);

    const org = await orgRegistryStub(env).getOrg(orgId);
    if (!org) return json({ error: "Organization not found" }, 404);
    primeOrgSlugCache(org);

    await userRegistryStub(env).setActiveOrg(session.userId, org.orgId);
    const hostInfo = parseRequestOrgHost(url, env);
    const { cookie } = await sealSessionCookie(
      env,
      {
        ...session,
        orgId: org.orgId,
        orgSlug: org.slug,
        orgName: org.name,
        role: membership.role,
      },
      secure,
      hostInfo.cookieDomain,
    );
    const redirectUrl = hostInfo.cookieDomain ? buildOrgOrigin(url, env, org.slug) : null;
    return json({ org, ...(redirectUrl ? { redirectUrl } : {}) }, 200, { "Set-Cookie": cookie });
  }

  if (pathname === "/api/dockyard/orgs/invites" && method === "POST") {
    if (session.role !== "admin") {
      return json({ error: "Only organization admins can create invite codes" }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      role?: "admin" | "member";
      maxUses?: number;
    };
    const invite = await orgRegistryStub(env).createInviteCode({
      orgId: session.orgId,
      createdByUserId: session.userId,
      role: body.role === "admin" ? "admin" : "member",
      ...(body.maxUses ? { maxUses: body.maxUses } : {}),
    });
    return json(invite, 201);
  }

  if (pathname === "/api/dockyard/orgs/join" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { code?: string };
    const code = body.code?.trim();
    if (!code) return json({ error: "Invite code is required" }, 400);

    const redeemed = await orgRegistryStub(env).redeemInviteCode(code);
    if (!redeemed) return json({ error: "Invalid or expired invite code" }, 404);

    await orgStub(env, redeemed.org.orgId).upsertMember({
      userId: session.userId,
      githubLogin: session.githubLogin,
      displayName: session.displayName,
      avatarUrl: session.avatarUrl,
      email: session.email,
      role: redeemed.role,
    });
    await userRegistryStub(env).recordMembership({
      userId: session.userId,
      orgId: redeemed.org.orgId,
      role: redeemed.role,
    });
    await orgMemberStub(env, redeemed.org.orgId, session.userId).markInitialized();
    await userRegistryStub(env).setActiveOrg(session.userId, redeemed.org.orgId);
    primeOrgSlugCache(redeemed.org);

    const hostInfo = parseRequestOrgHost(url, env);
    const { cookie } = await sealSessionCookie(
      env,
      {
        ...session,
        orgId: redeemed.org.orgId,
        orgSlug: redeemed.org.slug,
        orgName: redeemed.org.name,
        role: redeemed.role,
      },
      secure,
      hostInfo.cookieDomain,
    );
    const redirectUrl = hostInfo.cookieDomain ? buildOrgOrigin(url, env, redeemed.org.slug) : null;
    return json(
      { org: redeemed.org, role: redeemed.role, ...(redirectUrl ? { redirectUrl } : {}) },
      200,
      { "Set-Cookie": cookie },
    );
  }

  if (pathname === "/api/dockyard/github/repos" && method === "GET") {
    const token = await orgMemberStub(env, session.orgId, session.userId).getFreshGitHubToken(
      session.userId,
    );
    if (!token) {
      return json({ repos: [], connected: false });
    }
    const repos = await listGitHubUserRepos(token.token);
    return json({ repos, connected: true, githubLogin: token.githubLogin });
  }

  // POST /api/dockyard/projects — register GitHub repo in OrgDO, notify sidebar, and build reusable base snapshot
  if (pathname === "/api/dockyard/projects" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as {
      repoFullName?: string;
      title?: string;
      defaultBranch?: string;
    };
    const normalized = body.repoFullName ? normalizeRepoFullName(body.repoFullName) : null;
    if (!normalized) {
      return json({ error: "Valid GitHub repository (owner/repo) is required" }, 400);
    }
    const project = await orgStub(env, session.orgId).createProject({
      title: body.title?.trim() || normalized.split("/")[1] || normalized,
      repoFullName: normalized,
      ...(body.defaultBranch ? { defaultBranch: body.defaultBranch } : {}),
    });

    await syncSingleRepoToHotbed(env, {
      repoFullName: normalized,
      defaultBranch: project.defaultBranch,
      title: project.title,
    }).catch((err) => {
      console.warn(
        `[dockyard/projects] Hotbed project sync warning for ${normalized}:`,
        err instanceof Error ? err.message : String(err),
      );
    });

    const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    await hub.notifyProjectAdded(project);
    // Build the reusable per-repo base container snapshot in the background so project add returns immediately.
    await hub.scheduleRepoBaseSnapshot({
      orgId: session.orgId,
      userId: session.userId,
      project,
      brokerOrigin,
    });

    return json({ project, baseSnapshot: null }, 201);
  }

  // POST /api/dockyard/threads/prewarm — eagerly fork a per-thread container while user types in new message box
  if (pathname === "/api/dockyard/threads/prewarm" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as {
      threadId?: string;
      projectId?: string;
    };
    const threadId = body.threadId?.trim();
    const projectId = body.projectId?.trim();
    if (!threadId || !projectId) {
      return json({ error: "threadId and projectId are required" }, 400);
    }
    const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const result = await hub.prewarmDraftThread({
      orgId: session.orgId,
      userId: session.userId,
      threadId,
      projectId,
      brokerOrigin,
    });
    return json({ ok: true, threadId, projectId, ...result }, 202);
  }

  // Provider credentials (Claude Code, OpenAI Codex, Google Antigravity) — encrypted per (org, user) in OrgMemberDO & synced to VM
  const providerMatch =
    /^\/api\/dockyard\/providers\/(claudeAgent|codex|antigravity)(?:\/(oauth\/start|oauth\/complete|device\/start|device\/poll|token))?$/.exec(
      pathname,
    );
  if (providerMatch) {
    const driver = providerMatch[1] as "claudeAgent" | "codex" | "antigravity";
    const action = providerMatch[2] ?? "";
    const member = orgMemberStub(env, session.orgId, session.userId);

    if (driver === "codex" && action === "device/start" && method === "POST") {
      try {
        const started = await member.startCodexDeviceLogin();
        return json(started, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to start ChatGPT device sign-in" },
          500,
        );
      }
    }

    if (driver === "codex" && action === "device/poll" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { stateId?: string };
      if (!body.stateId) return json({ error: "stateId is required" }, 400);
      try {
        const result = await member.pollCodexDeviceLogin(body.stateId, session.userId);
        if (result.status === "connected") {
          await syncVmCredentials(env, session, url.origin);
        }
        return json(result, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to poll ChatGPT device sign-in" },
          400,
        );
      }
    }

    if (driver === "antigravity" && action === "oauth/start" && method === "POST") {
      try {
        const started = await startAntigravityOAuthInSandbox({
          env,
          orgId: session.orgId,
          userId: session.userId,
        });
        return json(started, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to start Google sign-in" },
          500,
        );
      }
    }

    if (driver === "antigravity" && action === "oauth/complete" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { stateId?: string; code?: string };
      if (!body.stateId || !body.code?.trim()) {
        return json({ error: "Both stateId and code are required" }, 400);
      }
      try {
        const completed = await completeAntigravityOAuthInSandbox({
          env,
          orgId: session.orgId,
          userId: session.userId,
          stateId: body.stateId,
          code: body.code.trim(),
        });
        const status = await member.storeProviderCredential({
          instanceId: "antigravity",
          driver: "antigravity",
          authType: "oauth",
          accountLabel: completed.accountLabel,
          secret: { accessToken: completed.tokenJson },
          legacyUserId: session.userId,
        });
        await syncVmCredentials(env, session, url.origin);
        return json({ provider: status }, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "Failed to complete Google sign-in" },
          400,
        );
      }
    }

    if (driver === "claudeAgent" && action === "oauth/start" && method === "POST") {
      const started = await member.startProviderOAuth(driver);
      return json(started, 200);
    }

    if (driver === "claudeAgent" && action === "oauth/complete" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { stateId?: string; code?: string };
      if (!body.stateId || !body.code?.trim()) {
        return json({ error: "Both stateId and code are required" }, 400);
      }
      try {
        const status = await member.completeProviderOAuth({
          stateId: body.stateId,
          code: body.code.trim(),
          legacyUserId: session.userId,
        });
        await syncVmCredentials(env, session, url.origin);
        return json({ provider: status }, 200);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : "OAuth token exchange failed" },
          400,
        );
      }
    }

    if (action === "token" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        token?: string;
        authType?: "oauth" | "api-key";
        accountLabel?: string;
        idToken?: string;
        accountId?: string;
      };
      const rawToken = body.token?.trim();
      if (!rawToken) return json({ error: "Token or API key is required" }, 400);
      const authType: "oauth" | "api-key" =
        body.authType === "oauth" || rawToken.startsWith("sk-ant-oat") ? "oauth" : "api-key";
      const defaultLabel =
        authType === "oauth"
          ? driver === "codex"
            ? "ChatGPT OAuth Token"
            : driver === "antigravity"
              ? "Google OAuth Token"
              : "Claude OAuth Token"
          : driver === "codex"
            ? "OpenAI API Key"
            : driver === "antigravity"
              ? "Gemini API Key"
              : "Anthropic API Key";
      const status = await member.storeProviderCredential({
        instanceId: driver,
        driver,
        authType,
        accountLabel: body.accountLabel?.trim() || defaultLabel,
        secret: {
          accessToken: rawToken,
          ...(body.idToken ? { idToken: body.idToken } : {}),
          ...(body.accountId ? { accountId: body.accountId } : {}),
        },
        legacyUserId: session.userId,
      });
      await syncVmCredentials(env, session, url.origin);
      return json({ provider: status }, 200);
    }

    if (action === "" && method === "DELETE") {
      await member.removeProviderCredential(driver, session.userId);
      await syncVmCredentials(env, session, url.origin);
      return json({ removed: true, driver }, 200);
    }
  }

  // Authenticated VM recycle/upgrade for a specific thread sandbox (`POST /api/dockyard/diagnostics/recycle?threadId=...`)
  if (pathname === "/api/dockyard/diagnostics/recycle") {
    if (method !== "POST") {
      return json({ error: "Method Not Allowed" }, 405);
    }
    const originHeader = request.headers.get("Origin");
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    if (
      (originHeader && originHeader !== url.origin) ||
      (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")
    ) {
      return json({ error: "Cross-origin recycle request denied." }, 403);
    }
    const threadId = url.searchParams.get("threadId")?.trim();
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const sandboxId = threadId
      ? await hub.getThreadSandboxId(session.orgId, threadId)
      : vmIdForUserOrg(session.orgId, session.userId);
    if (!sandboxId) {
      return json({ error: "Thread sandbox not found." }, 404);
    }
    const stub = sandboxVmStub(env, sandboxId);
    try {
      const upgradeInstance = url.searchParams.get("upgrade") === "1";
      const persisted = await stub.persistState({ takeSnapshot: !upgradeInstance });
      if (upgradeInstance) {
        await stub.clearSnapshotOnly();
      }
      await stub.forceDestroyOnly();
      const status = await stub.getPersistenceStatus();
      return json(
        {
          sandboxId,
          threadId: threadId ?? null,
          recycled: true,
          upgradeInstance,
          persisted,
          status,
        },
        200,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return json({ sandboxId, error: message }, 500);
    }
  }

  // Cleanly snapshot and release one idle thread VM (`?threadId=...`) or all idle thread VMs.
  if (pathname === "/api/dockyard/diagnostics/sleep" && method === "POST") {
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const requestedThreadId = url.searchParams.get("threadId")?.trim();
    const registered = await hub.listRegisteredThreads();
    const targets = requestedThreadId
      ? registered.filter((t) => t.threadId === requestedThreadId)
      : registered;
    const seen = new Set<string>();
    const results: Array<{
      readonly threadId: string;
      readonly sandboxId: string;
      readonly slept: boolean;
      readonly reason: string;
      readonly snapshotId: string | null;
    }> = [];
    for (const item of targets) {
      if (seen.has(item.sandboxId)) continue;
      seen.add(item.sandboxId);
      const outcome = await sandboxVmStub(env, item.sandboxId)
        .sleepIfIdle()
        .catch((err) => ({
          slept: false,
          reason: err instanceof Error ? err.message : String(err),
          snapshotId: null,
        }));
      results.push({
        threadId: item.threadId,
        sandboxId: item.sandboxId,
        ...outcome,
      });
    }
    const purgedDeletedSandboxes: Array<string> = [];
    if (!requestedThreadId) {
      const deletedSandboxes = await hub.listDeletedOnlySandboxIds();
      for (const sid of deletedSandboxes) {
        if (seen.has(sid)) continue;
        seen.add(sid);
        const vm = sandboxVmStub(env, sid);
        const running = await vm.isContainerRunning().catch(() => false);
        if (running) {
          await vm.destroyAndPurge().catch(() => {});
          purgedDeletedSandboxes.push(sid);
        }
      }
    }
    return json({ results, purgedDeletedSandboxes }, 200);
  }

  // Authenticated chronological user activity & error timeline (`GET /api/dockyard/diagnostics/activity`)
  if (pathname === "/api/dockyard/diagnostics/activity" && method === "GET") {
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(500, limitParam)) : 100;
    const errorsOnly =
      url.searchParams.get("errorsOnly") === "1" || url.searchParams.get("errorsOnly") === "true";
    const threadId = url.searchParams.get("threadId")?.trim() || null;
    const [environmentId, rawEntries] = await Promise.all([
      hub.getEnvironmentId(),
      hub.listActivityLog({ limit, errorsOnly, threadId }),
    ]);
    const entries = rawEntries.map((row) => {
      let detail: Record<string, unknown> | null = null;
      if (row.detailJson) {
        try {
          detail = JSON.parse(row.detailJson) as Record<string, unknown>;
        } catch {
          detail = { raw: row.detailJson };
        }
      }
      return {
        id: row.id,
        ts: row.ts,
        level: row.level,
        event: row.event,
        ok: row.ok,
        threadId: row.threadId,
        projectId: row.projectId,
        sandboxId: row.sandboxId,
        rpcMethod: row.rpcMethod,
        commandType: row.commandType,
        durationMs: row.durationMs,
        error: row.error,
        detail,
      };
    });
    const errorCount = entries.filter((e) => !e.ok || e.level === "error").length;
    return json(
      {
        orgId: session.orgId,
        orgSlug: session.orgSlug,
        userId: session.userId,
        environmentId,
        count: entries.length,
        errorCount,
        entries,
      },
      200,
    );
  }

  // Authenticated perf & trace diagnostics across per-thread sandboxes (`?threadId=...` inspects a thread VM)
  if (pathname === "/api/dockyard/diagnostics/perf" && method === "GET") {
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const [environmentId, registeredThreads] = await Promise.all([
      hub.getEnvironmentId(),
      hub.listRegisteredThreads(),
    ]);
    const requestedThreadId = url.searchParams.get("threadId")?.trim();
    const targetThreadId =
      requestedThreadId ??
      registeredThreads.find((t) => !t.prewarmedOnly)?.threadId ??
      registeredThreads[0]?.threadId ??
      null;
    const sandboxId = targetThreadId
      ? await hub.getThreadSandboxId(session.orgId, targetThreadId)
      : null;
    if (!sandboxId) {
      return json(
        {
          mode: "per-thread-distributed",
          sandboxBackend: resolveSandboxBackendKind(env),
          environmentId,
          registeredThreads,
          sandboxId: null,
          status: null,
          perfEvents: [],
          container: null,
        },
        200,
      );
    }
    const stub = sandboxVmStub(env, sandboxId);
    try {
      const diagnostics = await stub.getPerfDiagnostics();
      return json(
        {
          mode: "per-thread-distributed",
          sandboxBackend: resolveSandboxBackendKind(env),
          environmentId,
          threadId: targetThreadId,
          registeredThreads,
          sandboxId,
          ...diagnostics,
        },
        200,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      console.error("[dockyard/diagnostics/perf] failed:", message, stack);
      return json(
        {
          mode: "per-thread-distributed",
          environmentId,
          threadId: targetThreadId,
          registeredThreads,
          sandboxId,
          error: message,
          ...(stack ? { stack } : {}),
        },
        500,
      );
    }
  }

  // Thread sharing settings (`GET/PUT /api/dockyard/threads/:threadId/sharing`)
  const threadSharingMatch = /^\/api\/dockyard\/threads\/([^/]+)\/sharing$/.exec(pathname);
  if (threadSharingMatch?.[1]) {
    const threadId = decodeURIComponent(threadSharingMatch[1]);
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const org = orgStub(env, session.orgId);

    if (method === "GET") {
      const existing = await org.getSharedThread(threadId);
      if (existing) {
        if (existing.ownerUserId !== session.userId) {
          const canRead = await org.hasReadAccessToSharedThread(threadId, session.userId);
          if (!canRead) {
            return json({ error: "Forbidden" }, 403);
          }
          return json({ ...existing, granteeUserIds: [] }, 200);
        }
        return json(existing, 200);
      }
      const owned = await hub.ownsThread(threadId);
      if (!owned) {
        return json({ error: "Thread not found" }, 404);
      }
      return json(
        {
          threadId,
          ownerUserId: session.userId,
          ownerGithubLogin: session.githubLogin,
          visibility: "private",
          granteeUserIds: [],
        },
        200,
      );
    }

    if (method === "PUT") {
      const existing = await org.getSharedThread(threadId);
      if (existing && existing.ownerUserId !== session.userId) {
        return json({ error: "Only the thread owner can modify sharing settings." }, 403);
      }
      const owned = await hub.ownsThread(threadId);
      if (!owned) {
        return json({ error: "Only the thread owner can modify sharing settings." }, 403);
      }
      const body = (await request.json().catch(() => ({}))) as {
        visibility?: string;
        granteeUserIds?: ReadonlyArray<string>;
      };
      const visibility =
        body.visibility === "org" || body.visibility === "members" ? body.visibility : "private";
      if (visibility === "private") {
        const ok = await org.unshareThread(threadId, session.userId);
        if (!ok) {
          return json({ error: "Only the thread owner can modify sharing settings." }, 403);
        }
        return json(
          {
            threadId,
            ownerUserId: session.userId,
            ownerGithubLogin: session.githubLogin,
            visibility: "private",
            granteeUserIds: [],
          },
          200,
        );
      }
      const summary = await hub.buildSharedThreadSummary({
        orgId: session.orgId,
        userId: session.userId,
        githubLogin: session.githubLogin,
        threadId,
        visibility,
      });
      await org.publishSharedThread({
        summary,
        visibility,
        ...(body.granteeUserIds ? { granteeUserIds: body.granteeUserIds } : {}),
      });
      return json(
        {
          threadId,
          ownerUserId: session.userId,
          ownerGithubLogin: session.githubLogin,
          visibility,
          granteeUserIds: body.granteeUserIds ?? [],
        },
        200,
      );
    }

    return json({ error: "Method Not Allowed" }, 405);
  }

  // Fork an owned or org-shared thread into a new isolated per-thread sandbox (`POST /api/dockyard/threads/:threadId/fork`)
  const threadForkMatch = /^\/api\/dockyard\/threads\/([^/]+)\/fork$/.exec(pathname);
  if (threadForkMatch?.[1]) {
    if (method !== "POST") {
      return json({ error: "Method Not Allowed" }, 405);
    }
    const sourceThreadId = decodeURIComponent(threadForkMatch[1]);
    const hub = workspaceHubStub(env, hubIdForUserOrg(session.orgId, session.userId));
    const org = orgStub(env, session.orgId);
    const ownedByCaller = await hub.ownsThread(sourceThreadId);
    let sourceOwnerUserId = session.userId;
    if (!ownedByCaller) {
      const shared = await org.getSharedThread(sourceThreadId);
      if (!shared) {
        return json({ error: "You do not have access to fork this thread." }, 403);
      }
      if (shared.ownerUserId !== session.userId) {
        const allowed = await org.hasReadAccessToSharedThread(sourceThreadId, session.userId);
        if (!allowed) {
          return json({ error: "You do not have access to fork this thread." }, 403);
        }
      }
      sourceOwnerUserId = shared.ownerUserId;
    }
    const forked = await hub.forkThreadIntoNewSandbox({
      orgId: session.orgId,
      userId: session.userId,
      sourceThreadId,
      sourceOwnerUserId,
      brokerOrigin: resolveContainerBrokerOrigin(url.origin),
    });
    return json({ threadId: forked.threadId }, 200);
  }

  // Local dev only: verify headless T3 Code daemon + CLIs + Hotbed broker
  if (
    pathname === "/api/dockyard/dev/sandbox-smoke" &&
    method === "POST" &&
    env.DEV_ALLOW_LOCAL_LOGIN === "true"
  ) {
    const body = (await request.json().catch(() => ({}))) as { repoFullName?: string };
    const repo = body.repoFullName?.trim() || "semistrict/t3code";
    const sandboxId = vmIdForUserOrg(session.orgId, session.userId);
    const brokerOrigin = resolveContainerBrokerOrigin(url.origin);
    const brokerToken = await mintSandboxBrokerToken(env, {
      orgId: session.orgId,
      userId: session.userId,
      threadId: "smoke",
      repoFullName: repo,
    });
    const probe = await runSandboxExec(
      env,
      sandboxId,
      [
        "/bin/bash",
        "-lc",
        `echo T3=$(t3 --version 2>&1 | head -n1); echo CLAUDE=$(claude --version 2>&1 | head -n1); echo CODEX=$(codex --version 2>&1 | head -n1); echo OPENCODE=$(opencode --version 2>&1 | head -n1); echo ANTIGRAVITY=$(antigravity --version 2>&1 | head -n1); echo GIT=$(git --version); echo GH=$(gh --version); gh auth status && curl -fsS -H "Authorization: Bearer $DOCKYARD_BROKER_TOKEN" "$DOCKYARD_BROKER_URL/_sandbox-broker/workers-ai/v1/models" | jq -r '.data | length'`,
      ],
      {
        env: {
          DOCKYARD_BROKER_URL: brokerOrigin,
          DOCKYARD_BROKER_TOKEN: brokerToken,
          DOCKYARD_REPO: repo,
        },
        timeout: 60_000,
      },
    );
    return json({ sandboxId, brokerOrigin, repo, ...probe }, probe.exitCode === 0 ? 200 : 500);
  }

  // Local dev only: inspect or exercise VM persistence (snapshot + R2 DirectoryBackup across destroy/wake)
  if (
    pathname === "/api/dockyard/dev/sandbox-persistence" &&
    (method === "GET" || method === "POST") &&
    env.DEV_ALLOW_LOCAL_LOGIN === "true"
  ) {
    type PersistenceBody = {
      action?:
        | "status"
        | "persist"
        | "snapshot-destroy"
        | "destroy-only"
        | "clear-snapshot"
        | "exec";
      workspaceDir?: string;
      cmd?: string;
    };
    const body: PersistenceBody =
      method === "POST"
        ? ((await request.json().catch(() => ({}))) as PersistenceBody)
        : { action: "status" };
    const sandboxId = vmIdForUserOrg(session.orgId, session.userId);
    const action = body.action ?? "status";

    if (action === "persist") {
      const res = await persistSandboxState(env, sandboxId, body.workspaceDir);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, result: res, status });
    }
    if (action === "snapshot-destroy") {
      const res = await forceSnapshotAndDestroySandbox(env, sandboxId, body.workspaceDir);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, result: res, status });
    }
    if (action === "destroy-only") {
      await forceDestroySandboxOnly(env, sandboxId);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, status });
    }
    if (action === "clear-snapshot") {
      await clearSandboxSnapshotOnly(env, sandboxId);
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, status });
    }
    if (action === "exec" && body.cmd) {
      const out = await runSandboxExec(env, sandboxId, ["/bin/bash", "-lc", body.cmd], {
        ...(body.workspaceDir ? { cwd: body.workspaceDir } : {}),
        timeout: 60_000,
      });
      const status = await getSandboxPersistenceStatus(env, sandboxId);
      return json({ sandboxId, ...out, status });
    }
    const status = await getSandboxPersistenceStatus(env, sandboxId);
    return json({ sandboxId, status });
  }

  return null;
}
