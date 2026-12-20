import {
  AuthSessionState,
  IssueListResult,
  ORCHESTRATION_V2_WS_METHODS,
  PullRequestListResult,
  ScheduledTask,
  ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildHubAssetResponseHeaders,
  createHubPendingAttachmentId,
  decodeDataUrl,
  extractAttachmentIdsFromRpcPayload,
  inferAttachmentExtension,
  parseAttachmentUuidFromId,
  signHubAssetToken,
  signHubUploadToken,
  verifyHubAssetToken,
  verifyHubUploadToken,
} from "./hub-attachments.ts";
import { renderForgeLoginPage } from "./auth-pages.ts";
import {
  buildCloudSourceControlDiscovery,
  fetchGitHubIssuesForProjects,
  fetchGitHubPullRequestsForProjects,
} from "./hub-github.ts";
import {
  buildOrgOrigin,
  normalizePersonalOrgSlug,
  parseRequestOrgHost,
  validateOrgDnsName,
} from "./org-host.ts";
import { buildScheduledTaskFromUpsert, computeNextRunAtMs } from "./hub-scheduled-tasks.ts";
import {
  extractThreadIdFromWorkspacePath,
  getRpcRoutePolicy,
  RPC_ROUTE_POLICY,
  threadWorkspacePath,
} from "./rpc-router.ts";
import { hubIdForOrg, vmIdForThread } from "./sandbox-ids.ts";
import {
  publicCloudEnvironmentId,
  REMOTE_ACCESS_TOKEN_PREFIX,
  sealRemoteAccessToken,
  sealWebSocketTicket,
  unsealRemoteAccessToken,
  WS_TICKET_PREFIX,
  type CloudSession,
} from "./session.ts";
import { buildAuthSessionState, buildEdgeFallbackServerConfig } from "./t3-builders.ts";
import type { AppEnv } from "../env.ts";

const decodeScheduledTask = Schema.decodeUnknownSync(Schema.toCodecJson(ScheduledTask));
const decodePrListResult = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestListResult));
const decodeIssueListResult = Schema.decodeUnknownSync(Schema.toCodecJson(IssueListResult));

describe("Dockyard 7 per-user control plane", () => {
  it("classifies every upstream WS_METHODS and ORCHESTRATION_V2_WS_METHODS entry", () => {
    const allMethods = [
      ...Object.values(WS_METHODS),
      ...Object.values(ORCHESTRATION_V2_WS_METHODS),
    ];
    for (const method of allMethods) {
      expect(getRpcRoutePolicy(method)).not.toBeNull();
    }
    expect(Object.keys(RPC_ROUTE_POLICY).length).toBe(new Set(allMethods).size);
  });

  it("extracts threadId deterministically from /workspace/threads/<id> paths", () => {
    const p = threadWorkspacePath("thread-abc-123");
    expect(p).toBe("/workspace/threads/thread-abc-123");
    expect(extractThreadIdFromWorkspacePath(p)).toBe("thread-abc-123");
    expect(extractThreadIdFromWorkspacePath(`${p}/src/index.ts`)).toBe("thread-abc-123");
    expect(extractThreadIdFromWorkspacePath("/workspace/owner--repo")).toBeNull();
    expect(extractThreadIdFromWorkspacePath("/workspace/threads/..")).toBeNull();
  });

  it("signs and verifies R2 upload/asset tokens and preserves attachment UUID across pending->thread promotion", async () => {
    const secret = "test-secret-key-32-bytes-minimum!!";
    const ext = inferAttachmentExtension({
      type: "image",
      name: "shot.png",
      mimeType: "image/png",
    });
    expect(ext).toBe(".png");
    const pendingId = createHubPendingAttachmentId({ type: "image", ext });
    const uuid = parseAttachmentUuidFromId(pendingId);
    expect(uuid).not.toBeNull();
    // Promoted thread attachment IDs preserve the exact UUID
    expect(parseAttachmentUuidFromId(`thread-42-${uuid}`)).toBe(uuid);

    const upload = await signHubUploadToken(secret, {
      orgId: "org_1",
      userId: "usr_1",
      attachmentId: pendingId,
      type: "image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 68,
      ext,
    });
    expect(upload.relativeUrl).toMatch(/^\/api\/attachments\/upload\/d7u1\./);
    const verifiedUpload = await verifyHubUploadToken(secret, upload.token);
    expect(verifiedUpload?.attachmentId).toBe(pendingId);
    expect(await verifyHubUploadToken("wrong-secret", upload.token)).toBeNull();

    const asset = await signHubAssetToken(secret, {
      orgId: "org_1",
      userId: "usr_1",
      attachmentId: pendingId,
      r2Key: `attachments/org_1/usr_1/${pendingId}`,
      fileName: "shot.png",
      mimeType: "image/png",
      disposition: "inline",
    });
    expect(asset.relativeUrl).toMatch(/^\/api\/assets\/d7a1\..+\/shot\.png$/);
    const verifiedAsset = await verifyHubAssetToken(secret, asset.token);
    expect(verifiedAsset?.r2Key).toBe(`attachments/org_1/usr_1/${pendingId}`);

    const svgHeaders = buildHubAssetResponseHeaders({
      fileName: "icon.svg",
      mimeType: "image/svg+xml",
      disposition: "inline",
    });
    expect(svgHeaders.get("Content-Security-Policy")).toContain("sandbox");

    expect(
      extractAttachmentIdsFromRpcPayload({
        message: { attachments: [{ id: pendingId, type: "image" }] },
      }),
    ).toEqual([pendingId]);
    expect(
      extractAttachmentIdsFromRpcPayload({
        initialMessage: { attachments: [{ id: pendingId, type: "image" }] },
      }),
    ).toEqual([pendingId]);
    const decoded = decodeDataUrl("data:text/plain;base64,aGVsbG8=");
    expect(decoded?.mimeType).toBe("text/plain");
    expect(new TextDecoder().decode(decoded?.bytes)).toBe("hello");
  });

  it("computes nextRunAt for interval, fixed_time, once, and webhook scheduled tasks", () => {
    const now = Date.parse("2026-11-28T10:00:00.000Z");
    expect(computeNextRunAtMs({ type: "interval", everyMs: 300_000 }, now)).toBe(now + 300_000);
    expect(computeNextRunAtMs({ type: "once", runAt: "2026-11-28T12:00:00.000Z" }, now)).toBe(
      Date.parse("2026-11-28T12:00:00.000Z"),
    );
    expect(computeNextRunAtMs({ type: "once", runAt: "2026-11-28T09:00:00.000Z" }, now)).toBeNull();
    expect(computeNextRunAtMs({ type: "fixed_time", timeOfDay: "14:30" }, now)).toBe(
      Date.parse("2026-11-28T14:30:00.000Z"),
    );
    expect(computeNextRunAtMs({ type: "webhook" }, now)).toBeNull();

    const task = buildScheduledTaskFromUpsert({
      payload: {
        title: "Nightly check",
        prompt: "Run tests",
        enabled: true,
        projectId: "prj_1",
        schedule: { type: "interval", everyMs: 3_600_000 },
        modelSelection: {
          provider: "opencode",
          providerInstanceId: "opencode",
          model: "workers-ai/@cf/zai-org/glm-4.7-flash",
        },
      },
      existing: null,
      nowMs: now,
    });
    expect(task.id).toMatch(/^task_/);
    expect(task.nextRunAt).toBe(new Date(now + 3_600_000).toISOString());
    expect(task.lastRunStatus).toBe("never");
    const decoded = decodeScheduledTask(task);
    expect(decoded.createdBy).toBe("user");
    expect(decoded.creationSource).toBe("web");
  });

  it("builds valid cloud SourceControlDiscoveryResult without waking any sandbox", () => {
    const result = buildCloudSourceControlDiscovery({
      githubLogin: "octocat",
      hasToken: true,
    }) as {
      versionControlSystems: ReadonlyArray<{ kind: string; status: string }>;
      sourceControlProviders: ReadonlyArray<{ kind: string; auth: { status: string } }>;
    };
    expect(result.versionControlSystems[0]?.kind).toBe("git");
    expect(result.sourceControlProviders[0]?.kind).toBe("github");
    expect(result.sourceControlProviders[0]?.auth.status).toBe("authenticated");
  });

  it("scopes per-thread VM IDs and shared org hub IDs by org and resists prefix collisions", () => {
    const orgAVm = vmIdForThread("org_alpha", "thread-123");
    const orgBVm = vmIdForThread("org_beta", "thread-123");
    expect(orgAVm).not.toBe(orgBVm);
    const longA = vmIdForThread("org_same", "thread-aaaaaaaaaaaaaaaaaaaaaaaa-suffix-1");
    const longB = vmIdForThread("org_same", "thread-aaaaaaaaaaaaaaaaaaaaaaaa-suffix-2");
    expect(longA).not.toBe(longB);
    expect(hubIdForOrg("org_alpha")).toMatch(/^dy7-hub-org-/);
    expect(hubIdForOrg("org_alpha")).not.toBe(hubIdForOrg("org_beta"));
    expect(hubIdForOrg("org_prefix_1_same_suffix_0123456789abcdef")).not.toBe(
      hubIdForOrg("org_prefix_2_same_suffix_0123456789abcdef"),
    );
  });

  it("rejects webhook-triggered scheduled tasks in Dockyard Cloud", () => {
    expect(() =>
      buildScheduledTaskFromUpsert({
        payload: {
          title: "Webhook job",
          prompt: "Run",
          enabled: true,
          projectId: "prj_1",
          schedule: { type: "webhook" },
        },
        existing: null,
        nowMs: Date.parse("2026-11-28T10:00:00.000Z"),
      }),
    ).toThrow(/webhook/i);
  });

  it("escapes returnTo in Forge login page without raw script tag interpolation", async () => {
    const html = await renderForgeLoginPage({
      providerName: "GitHub",
      providerKind: "github",
      providerHost: "github.com",
      returnTo: "/chat?x=</script><script>alert(1)</script>",
      startHref: "/api/auth/login?start=1&returnTo=%2Fchat",
      devLocalLoginEnabled: false,
      error: null,
    }).text();
    expect(html).not.toContain("</script><script>alert(1)</script>");
    expect(html).toContain(
      'data-return-to="/chat?x=&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    );
    expect(html).toContain("Sign in with GitHub");
  });

  it("produces schema-valid PullRequestListResult and IssueListResult entries from GitHub API responses", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/pulls?")) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: "Add mergeability to PR list entries",
              html_url: "https://github.com/octo/demo/pull/42",
              state: "open",
              draft: false,
              created_at: "2026-11-28T10:00:00Z",
              updated_at: "2026-11-29T10:00:00Z",
              user: { login: "octocat", avatar_url: "https://example.com/octocat.png" },
              requested_reviewers: [{ login: "semistrict" }],
              head: { ref: "feat/fix-pr-schema", sha: "abc123" },
              base: { ref: "main" },
              labels: [{ name: "bug", color: "d73a4a", description: "Something isn't working" }],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify([
          {
            number: 7,
            title: "Verify issues list schema",
            html_url: "https://github.com/octo/demo/issues/7",
            state: "open",
            created_at: "2026-11-28T09:00:00Z",
            updated_at: "2026-11-29T09:00:00Z",
            comments: 3,
            user: { login: "octocat", avatar_url: null },
            assignees: [{ login: "semistrict", avatar_url: null }],
            labels: [{ name: "enhancement", color: "a2eeef" }],
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    try {
      const projects = [
        {
          id: "prj_demo",
          orgId: "org_demo",
          title: "demo",
          workspaceRoot: "/workspace/octo--demo",
          repoFullName: "octo/demo",
          defaultBranch: "main",
          scriptsJson: "[]",
          baseSnapshotId: null,
          baseSnapshotImage: null,
          baseSnapshotDaemonToken: null,
          baseSnapshotAt: null,
          createdAt: Date.parse("2026-11-28T00:00:00Z"),
          updatedAt: Date.parse("2026-11-28T00:00:00Z"),
          deletedAt: null,
        },
      ];
      const rawPrs = await fetchGitHubPullRequestsForProjects({
        token: "gho_test",
        viewerLogin: "semistrict",
        projects,
        state: "open",
      });
      const decodedPrs = decodePrListResult(rawPrs);
      expect(decodedPrs.entries).toHaveLength(1);
      expect(decodedPrs.entries[0]?.mergeability).toBe("unknown");
      expect(decodedPrs.entries[0]?.viewerReviewRequested).toBe(true);
      expect(decodedPrs.entries[0]?.additions).toBe(0);
      expect(decodedPrs.entries[0]?.deletions).toBe(0);

      const rawIssues = await fetchGitHubIssuesForProjects({
        token: "gho_test",
        viewerLogin: "semistrict",
        projects,
        state: "open",
      });
      const decodedIssues = decodeIssueListResult(rawIssues);
      expect(decodedIssues.entries).toHaveLength(1);
      expect(decodedIssues.entries[0]?.displayKey).toBe("#7");
      expect(decodedIssues.entries[0]?.commentCount).toBe(3);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("seals and unseals remote Bearer/DPoP access tokens, WS tickets, and public environment IDs", async () => {
    const fixedNow = Date.parse("2026-11-29T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const fakeEnv = { SESSION_SECRET: "test-mobile-pairing-secret-32-bytes!" } as AppEnv;
      expect(publicCloudEnvironmentId("https://d7.semistrict.com")).toBe("dy7_d7.semistrict.com");
      expect(publicCloudEnvironmentId("http://localhost:8794")).toBe("dy7_localhost_8794");
      expect(getRpcRoutePolicy(WS_METHODS.subscribeAuthAccess)).toBe("hub");

      const remoteSession: CloudSession = {
        sessionId: "ses_mobile_test",
        userId: "usr_1",
        orgId: "org_1",
        orgSlug: "personal",
        orgName: "Personal",
        role: "admin",
        roles: ["admin"],
        permissions: ["org:manage", "org:members:manage", "projects:manage"],
        isAdmin: true,
        githubLogin: "ramon",
        displayName: "Ramon",
        avatarUrl: null,
        email: null,
        authProvider: "github",
        issuedAt: fixedNow,
        expiresAt: fixedNow + 60_000,
        sessionMethod: "bearer-access-token",
        scopes: ["orchestration:read", "orchestration:operate"],
        overrideEnvironmentId: "dy7_d7.semistrict.com",
      };

      const token = await sealRemoteAccessToken(fakeEnv, remoteSession);
      expect(token.startsWith(REMOTE_ACCESS_TOKEN_PREFIX)).toBe(true);
      const decoded = await unsealRemoteAccessToken(fakeEnv, token);
      expect(decoded?.sessionId).toBe("ses_mobile_test");
      expect(decoded?.overrideEnvironmentId).toBe("dy7_d7.semistrict.com");
      expect(
        await unsealRemoteAccessToken({ SESSION_SECRET: "wrong-secret" } as AppEnv, token),
      ).toBeNull();

      const expiredToken = await sealRemoteAccessToken(fakeEnv, {
        ...remoteSession,
        expiresAt: fixedNow - 1000,
      });
      expect(await unsealRemoteAccessToken(fakeEnv, expiredToken)).toBeNull();

      const ticket = await sealWebSocketTicket(fakeEnv, { session: remoteSession, use: "rpc" });
      expect(ticket.ticket.startsWith(WS_TICKET_PREFIX)).toBe(true);
      expect(ticket.expiresAt).toBeGreaterThan(fixedNow);

      const encodeSession = Schema.encodeSync(Schema.toCodecJson(AuthSessionState));
      const decodeSession = Schema.decodeUnknownSync(Schema.toCodecJson(AuthSessionState));
      const sessionState = decodeSession(encodeSession(buildAuthSessionState(remoteSession)));
      expect(sessionState.authenticated).toBe(true);
      expect(sessionState.sessionMethod).toBe("bearer-access-token");
      expect(sessionState.auth.sessionMethods).toContain("bearer-access-token");
      expect(sessionState.auth.sessionMethods).toContain("dpop-access-token");
      expect(sessionState.permissions).toEqual(["orchestration:read", "orchestration:operate"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces lowercase DNS-safe org names and resolves per-org subdomains", () => {
    expect(validateOrgDnsName("semistrict")).toEqual({ ok: true, slug: "semistrict" });
    expect(validateOrgDnsName("acme-labs-2")).toEqual({ ok: true, slug: "acme-labs-2" });
    expect(validateOrgDnsName("Semistrict").ok).toBe(false);
    expect(validateOrgDnsName("acme labs").ok).toBe(false);
    expect(validateOrgDnsName("acme_labs").ok).toBe(false);
    expect(validateOrgDnsName("-acme").ok).toBe(false);
    expect(validateOrgDnsName("acme--labs").ok).toBe(false);
    expect(validateOrgDnsName("xn--test").ok).toBe(false);
    expect(validateOrgDnsName("preview").ok).toBe(false);
    expect(validateOrgDnsName("api").ok).toBe(false);
    expect(normalizePersonalOrgSlug("Ramon_Dev!")).toBe("ramon-dev");
    expect(normalizePersonalOrgSlug("Preview")).toBe("preview-org");

    const prodEnv = { BASE_DOMAIN: "d7.semistrict.com" };
    expect(parseRequestOrgHost(new URL("https://d7.semistrict.com/"), prodEnv)).toMatchObject({
      kind: "apex",
      orgSlug: null,
      cookieDomain: ".d7.semistrict.com",
    });
    expect(
      parseRequestOrgHost(new URL("https://semistrict.d7.semistrict.com/ws"), prodEnv),
    ).toMatchObject({
      kind: "org",
      orgSlug: "semistrict",
      cookieDomain: ".d7.semistrict.com",
    });
    expect(buildOrgOrigin(new URL("https://d7.semistrict.com/"), prodEnv, "acme-labs")).toBe(
      "https://acme-labs.d7.semistrict.com",
    );
    expect(parseRequestOrgHost(new URL("http://acme-labs.localhost:8795/"), prodEnv)).toMatchObject(
      {
        kind: "org",
        orgSlug: "acme-labs",
        cookieDomain: null,
      },
    );
    expect(buildOrgOrigin(new URL("http://localhost:8795/"), prodEnv, "acme-labs")).toBe(
      "http://acme-labs.localhost:8795",
    );
  });

  it("builds a schema-valid edge fallback ServerConfig when sandbox config is unavailable", () => {
    const decodeServerConfig = Schema.decodeUnknownSync(Schema.toCodecJson(ServerConfig));
    const raw = buildEdgeFallbackServerConfig({
      environmentId: "dy7_semistrict.d7.semistrict.com",
      label: "semistrict",
      cachedSettingsJson: JSON.stringify({ idleCompaction: "beforeCacheExpires" }),
      keybindingsJson: null,
      nowIso: "2026-12-03T12:00:00.000Z",
    });
    const decoded = decodeServerConfig(raw);
    expect(decoded.environment.environmentId).toBe("dy7_semistrict.d7.semistrict.com");
    expect(decoded.environment.label).toBe("semistrict");
    expect(decoded.providers).toEqual([]);
    expect(decoded.settings.idleCompaction).toBe("beforeCacheExpires");
    expect(decoded.keybindings.length).toBeGreaterThan(0);
    expect(decoded.serverTime).toBe("2026-12-03T12:00:00.000Z");
  });
});
