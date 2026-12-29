import { describe, expect, it, vi } from "vite-plus/test";
import type { AppEnv } from "../../env.ts";
import { handleAuthRoutes } from "../../http/auth-routes.ts";
import { hasDockyardPermission, isDockyardOrgAdmin, permissionsForRole } from "../permissions.ts";
import {
  OAUTH_STATE_COOKIE_NAME,
  clearOAuthStateCookie,
  readOAuthStateCookie,
  sealOAuthStateCookie,
} from "../session.ts";
import {
  GITEA_OAUTH_SCOPE,
  GITHUB_OAUTH_SCOPE,
  GITLAB_OAUTH_SCOPE,
  GiteaForgeProvider,
  GitHubForgeProvider,
  GitLabForgeProvider,
  createForgeProvider,
  isForgeAuthProvider,
  resolveForgeKind,
} from "./index.ts";

describe("Forge abstraction", () => {
  it("resolves forge provider kind and factory cleanly", () => {
    expect(resolveForgeKind({})).toBe("github");
    expect(resolveForgeKind({ FORGE_PROVIDER: "github" })).toBe("github");
    expect(resolveForgeKind({ FORGE_PROVIDER: "gitlab" })).toBe("gitlab");
    expect(resolveForgeKind({ FORGE_PROVIDER: "GITLAB" })).toBe("gitlab");
    expect(resolveForgeKind({ FORGE_PROVIDER: "gitea" })).toBe("gitea");
    expect(resolveForgeKind({ FORGE_PROVIDER: "GITEA" })).toBe("gitea");
    expect(resolveForgeKind({ FORGE_PROVIDER: "forgejo" })).toBe("gitea");

    expect(isForgeAuthProvider("github")).toBe(true);
    expect(isForgeAuthProvider("gitlab")).toBe(true);
    expect(isForgeAuthProvider("gitea")).toBe(true);
    expect(isForgeAuthProvider("dev")).toBe(false);
    expect(isForgeAuthProvider(undefined)).toBe(false);

    const gh = createForgeProvider({});
    expect(gh.kind).toBe("github");
    expect(gh.host).toBe("github.com");
    expect(gh.gitHttpUsername).toBe("x-access-token");

    const gl = createForgeProvider({ FORGE_PROVIDER: "gitlab", GITLAB_HOST: "git.acme.internal" });
    expect(gl.kind).toBe("gitlab");
    expect(gl.host).toBe("git.acme.internal");
    expect(gl.gitHttpUsername).toBe("oauth2");

    const gt = createForgeProvider({
      FORGE_PROVIDER: "gitea",
      GITEA_HOST: "http://127.0.0.1:3000",
      GITEA_CLIENT_ID: "gt_cid",
      GITEA_CLIENT_SECRET: "gt_csec",
    });
    expect(gt.kind).toBe("gitea");
    expect(gt.displayName).toBe("Gitea");
    expect(gt.host).toBe("127.0.0.1:3000");
    expect(gt.gitHttpUsername).toBe("oauth2");
  });

  it("maps role permissions cleanly", () => {
    expect(permissionsForRole("admin")).toContain("org:manage");
    expect(permissionsForRole("admin")).toContain("org:members:manage");
    expect(permissionsForRole("member")).toContain("projects:manage");
    expect(permissionsForRole("member")).not.toContain("org:manage");
    expect(permissionsForRole("viewer")).toEqual(["threads:read"]);

    expect(isDockyardOrgAdmin({ role: "admin" })).toBe(true);
    expect(isDockyardOrgAdmin({ role: "member", permissions: ["threads:write"] })).toBe(false);
    expect(
      hasDockyardPermission(
        { role: "member", permissions: permissionsForRole("member") },
        "threads:write",
      ),
    ).toBe(true);
    expect(
      hasDockyardPermission(
        { role: "viewer", permissions: permissionsForRole("viewer") },
        "threads:write",
      ),
    ).toBe(false);
  });

  it("seals, reads, expires, and clears OAuth state cookies", async () => {
    const fixedNow = Date.parse("2026-12-20T08:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const env = { SESSION_SECRET: "test-oauth-state-secret-32-bytes!!" } as AppEnv;
      const cookie = await sealOAuthStateCookie(
        env,
        {
          state: "st_abc123",
          codeVerifier: "verifier_xyz",
          returnTo: "/settings/connections",
          requestedOrgSlug: "semistrict",
        },
        true,
        ".d7.semistrict.com",
      );
      expect(cookie).toContain(`${OAUTH_STATE_COOKIE_NAME}=`);
      expect(cookie).toContain("Domain=.d7.semistrict.com");
      expect(cookie).toContain("Secure");

      const cookiePair = cookie.split(";")[0]!;
      const req = new Request("https://d7.semistrict.com/api/auth/callback", {
        headers: { Cookie: cookiePair },
      });
      const decoded = await readOAuthStateCookie(req, env);
      expect(decoded).toMatchObject({
        state: "st_abc123",
        codeVerifier: "verifier_xyz",
        returnTo: "/settings/connections",
        requestedOrgSlug: "semistrict",
      });

      // Expired state cookie is rejected
      vi.setSystemTime(fixedNow + 15 * 60 * 1000);
      expect(await readOAuthStateCookie(req, env)).toBeNull();

      const cleared = clearOAuthStateCookie(true, ".d7.semistrict.com");
      expect(cleared).toHaveLength(2);
      expect(cleared[0]).toContain("Max-Age=0");
      expect(cleared[1]).toContain("Domain=.d7.semistrict.com");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("GitHubForgeProvider", () => {
  it("fails fast when clientSecret is missing and builds PKCE S256 authorize URL when configured", async () => {
    const providerNoSecret = new GitHubForgeProvider({ clientId: "gh_cid_1" });
    expect(() =>
      providerNoSecret.buildAuthorizeUrl({
        redirectUri: "https://d7.semistrict.com/api/auth/callback",
        state: "st_1",
        codeChallenge: "cc_1",
      }),
    ).toThrow(/GITHUB_CLIENT_SECRET/i);

    await expect(
      providerNoSecret.exchangeCode({
        code: "abc",
        redirectUri: "https://d7.semistrict.com/api/auth/callback",
        codeVerifier: "cv_1",
      }),
    ).rejects.toThrow(/GITHUB_CLIENT_SECRET/i);

    const provider = new GitHubForgeProvider({ clientId: "gh_cid_1", clientSecret: "gh_csec_1" });
    const authUrl = new URL(
      provider.buildAuthorizeUrl({
        redirectUri: "https://d7.semistrict.com/api/auth/callback",
        state: "st_1",
        codeChallenge: "cc_1",
      }),
    );
    expect(authUrl.origin).toBe("https://github.com");
    expect(authUrl.pathname).toBe("/login/oauth/authorize");
    expect(authUrl.searchParams.get("client_id")).toBe("gh_cid_1");
    expect(authUrl.searchParams.get("scope")).toBe(GITHUB_OAUTH_SCOPE);
    expect(authUrl.searchParams.get("code_challenge")).toBe("cc_1");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("exchanges code, fetches user (with email fallback), orgs (personal last), members, teams, and repos", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        const body = String(init?.body ?? "");
        expect(body).toContain("code_verifier=cv_123");
        return Response.json({
          access_token: "gho_access_1",
          refresh_token: "ghr_refresh_1",
          expires_in: 28800,
          refresh_token_expires_in: 15897600,
          scope: GITHUB_OAUTH_SCOPE,
        });
      }
      if (url === "https://api.github.com/user") {
        return Response.json({
          id: 42,
          login: "RamonDev",
          name: "Ramon",
          email: null,
          avatar_url: "https://avatars.githubusercontent.com/u/42",
          html_url: "https://github.com/RamonDev",
        });
      }
      if (url === "https://api.github.com/user/emails") {
        return Response.json([
          { email: "secondary@example.com", primary: false, verified: true },
          { email: "ramon@semistrict.com", primary: true, verified: true },
        ]);
      }
      if (url.includes("/user/memberships/orgs")) {
        return Response.json([
          {
            state: "active",
            role: "admin",
            organization: {
              id: 700,
              login: "Semistrict",
              name: "Semistrict Labs",
              description: "Building Dockyard",
              avatar_url: "https://avatars.githubusercontent.com/u/700",
            },
          },
          {
            state: "pending",
            role: "member",
            organization: { id: 701, login: "PendingOrg" },
          },
        ]);
      }
      if (url.includes("/orgs/Semistrict/members?role=admin")) {
        return Response.json([{ id: 42, login: "RamonDev", avatar_url: null }]);
      }
      if (url.includes("/orgs/Semistrict/members?per_page=100")) {
        return Response.json([
          { id: 42, login: "RamonDev", avatar_url: null },
          { id: 99, login: "teammate", avatar_url: null },
        ]);
      }
      if (url.includes("/orgs/Semistrict/teams?per_page=100")) {
        return Response.json([
          {
            id: 501,
            slug: "core",
            name: "Core",
            description: "Core engineering",
            privacy: "closed",
            permission: "push",
            members_count: 4,
            repos_count: 3,
          },
          {
            id: 502,
            slug: "infra",
            name: "Infra",
            privacy: "closed",
            members_count: 2,
            repos_count: 1,
          },
        ]);
      }
      if (url.includes("/user/teams?per_page=100")) {
        return Response.json([
          {
            id: 501,
            slug: "core",
            name: "Core",
            organization: { id: 700, login: "Semistrict" },
          },
          {
            id: 999,
            slug: "other",
            name: "Other",
            organization: { id: 888, login: "OtherOrg" },
          },
        ]);
      }
      if (url.includes("/orgs/Semistrict/teams/core/members")) {
        return Response.json([{ id: 42, login: "RamonDev" }]);
      }
      if (url.includes("/orgs/Semistrict/teams/core/repos")) {
        return Response.json([
          {
            id: 1001,
            full_name: "Semistrict/d7",
            name: "d7",
            owner: { login: "Semistrict" },
            default_branch: "main",
            private: true,
          },
        ]);
      }
      if (url.includes("/orgs/Semistrict/repos")) {
        return Response.json([
          {
            id: 1001,
            full_name: "Semistrict/d7",
            name: "d7",
            owner: { login: "Semistrict" },
            default_branch: "main",
            private: true,
          },
        ]);
      }
      if (url.includes("/user/repos?affiliation=owner")) {
        return Response.json([
          {
            id: 2001,
            full_name: "RamonDev/dotfiles",
            name: "dotfiles",
            owner: { login: "RamonDev" },
            default_branch: "main",
            private: false,
          },
        ]);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const gh = new GitHubForgeProvider({
      clientId: "gh_cid",
      clientSecret: "gh_csec",
      fetch: fetchMock,
    });

    const tokens = await gh.exchangeCode({
      code: "code_1",
      redirectUri: "https://d7.semistrict.com/api/auth/callback",
      codeVerifier: "cv_123",
    });
    expect(tokens.accessToken).toBe("gho_access_1");
    expect(tokens.refreshToken).toBe("ghr_refresh_1");

    const user = await gh.getCurrentUser(tokens.accessToken);
    expect(user).toMatchObject({
      provider: "github",
      externalId: "42",
      userId: "gh:42",
      login: "RamonDev",
      displayName: "Ramon",
      email: "ramon@semistrict.com",
      verifiedEmails: ["secondary@example.com", "ramon@semistrict.com"],
    });

    const orgs = await gh.listUserOrgs(tokens.accessToken, user);
    expect(orgs).toHaveLength(2);
    expect(orgs[0]).toMatchObject({
      orgId: "gh_org_700",
      slug: "semistrict",
      login: "Semistrict",
      isPersonal: false,
      role: "admin",
    });
    expect(orgs[1]).toMatchObject({
      orgId: "gh_user_42",
      slug: "ramondev",
      login: "RamonDev",
      isPersonal: true,
      role: "admin",
    });

    const members = await gh.listOrgMembers(tokens.accessToken, orgs[0]!);
    expect(members).toHaveLength(2);
    expect(members.find((m) => m.userId === "gh:42")?.role).toBe("admin");
    expect(members.find((m) => m.userId === "gh:99")?.role).toBe("member");
    expect(await gh.listOrgMembers(tokens.accessToken, orgs[1]!)).toEqual([]);

    const teams = await gh.listOrgTeams(tokens.accessToken, orgs[0]!);
    expect(teams).toHaveLength(2);
    expect(teams.find((t) => t.slug === "core")).toMatchObject({
      teamId: "gh_team_501",
      isMember: true,
      memberCount: 4,
      repoCount: 3,
    });
    expect(teams.find((t) => t.slug === "infra")).toMatchObject({
      teamId: "gh_team_502",
      isMember: false,
    });

    const teamMembers = await gh.listTeamMembers(tokens.accessToken, "Semistrict", "core");
    expect(teamMembers.map((m) => m.userId)).toEqual(["gh:42"]);

    const teamRepos = await gh.listTeamRepos(tokens.accessToken, "Semistrict", "core");
    expect(teamRepos.map((r) => r.fullName)).toEqual(["Semistrict/d7"]);

    const personalRepos = await gh.listOrgRepos(tokens.accessToken, orgs[1]!);
    expect(personalRepos.map((r) => r.fullName)).toEqual(["RamonDev/dotfiles"]);

    const orgUrls = gh.buildOrgUrls("Semistrict", false);
    expect(orgUrls).toEqual({
      kind: "github",
      displayName: "GitHub",
      host: "github.com",
      orgUrl: "https://github.com/Semistrict",
      membersUrl: "https://github.com/orgs/Semistrict/people",
      teamsUrl: "https://github.com/orgs/Semistrict/teams",
    });
  });

  it("supports custom GitHub Enterprise Server host", () => {
    const ghes = new GitHubForgeProvider({
      clientId: "ghes_cid",
      clientSecret: "ghes_csec",
      host: "https://github.corp.example/",
    });
    expect(ghes.host).toBe("github.corp.example");
    const url = ghes.buildAuthorizeUrl({
      redirectUri: "https://d7.corp.example/api/auth/callback",
      state: "st",
      codeChallenge: "cc",
    });
    expect(url).toContain("https://github.corp.example/login/oauth/authorize");
  });

  it("handles GitHub org admin query failures without silent demotion", async () => {
    const fetch500 = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("role=admin")) {
        return new Response("Internal Server Error", { status: 500 });
      }
      return Response.json([{ id: 42, login: "RamonDev" }]);
    }) as unknown as typeof fetch;

    const gh500 = new GitHubForgeProvider({
      clientId: "cid",
      clientSecret: "csec",
      fetch: fetch500,
    });
    await expect(
      gh500.listOrgMembers("tok", { login: "Semistrict", isPersonal: false }),
    ).rejects.toThrow(/HTTP 500/);

    const fetch403 = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("role=admin")) {
        return new Response("Forbidden", { status: 403 });
      }
      return Response.json([{ id: 42, login: "RamonDev" }]);
    }) as unknown as typeof fetch;

    const gh403 = new GitHubForgeProvider({
      clientId: "cid",
      clientSecret: "csec",
      fetch: fetch403,
    });
    const members = await gh403.listOrgMembers("tok", { login: "Semistrict", isPersonal: false });
    expect(members).toHaveLength(1);
    expect(members[0]?.roleUnknown).toBe(true);
  });

  it("always fetches verified emails, excludes unverified entries, fails closed on error, and looks up orgs by login", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.github.com/user") {
        return Response.json({
          id: 101,
          login: "alice",
          name: "Alice",
          email: "unverified@acme.example",
          avatar_url: null,
          html_url: "https://github.com/alice",
        });
      }
      if (url === "https://api.github.com/user/emails") {
        return Response.json([
          { email: "unverified@acme.example", primary: true, verified: false },
          { email: "Alice@Acme.Example ", primary: false, verified: true },
          { email: "alice@acme.example", primary: false, verified: true },
          { email: "alice@personal.example", primary: false, verified: true },
        ]);
      }
      if (url === "https://api.github.com/orgs/acme-org") {
        return Response.json({
          id: 5001,
          login: "acme-org",
          name: "Acme Org",
          description: "Fictional org",
          avatar_url: "https://avatars.githubusercontent.com/u/5001",
          html_url: "https://github.com/acme-org",
        });
      }
      if (url === "https://api.github.com/orgs/restricted-org") {
        const headers = new Headers(init?.headers);
        if (headers.has("Authorization")) {
          return new Response("Forbidden", { status: 403 });
        }
        return Response.json({
          id: 5002,
          login: "restricted-org",
          name: "Restricted Org",
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const gh = new GitHubForgeProvider({
      clientId: "cid",
      clientSecret: "csec",
      fetch: fetchMock,
    });

    const user = await gh.getCurrentUser("tok");
    expect(user.verifiedEmails).toEqual(["alice@acme.example", "alice@personal.example"]);
    expect(user.verifiedEmails).not.toContain("unverified@acme.example");
    expect(user.email).toBe("Alice@Acme.Example");

    const org = await gh.getOrgByLogin("acme-org", "tok");
    expect(org).toEqual({
      provider: "github",
      externalId: "5001",
      orgId: "gh_org_5001",
      slug: "acme-org",
      login: "acme-org",
      name: "Acme Org",
      description: "Fictional org",
      avatarUrl: "https://avatars.githubusercontent.com/u/5001",
      htmlUrl: "https://github.com/acme-org",
      isPersonal: false,
      role: "member",
    });

    const restricted = await gh.getOrgByLogin("restricted-org", "tok");
    expect(restricted).toMatchObject({
      orgId: "gh_org_5002",
      login: "restricted-org",
      htmlUrl: "https://github.com/restricted-org",
    });

    expect(await gh.getOrgByLogin("missing-org", "tok")).toBeNull();

    // Fail closed if /user/emails errors transiently
    const ghEmailError = new GitHubForgeProvider({
      clientId: "cid",
      clientSecret: "csec",
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://api.github.com/user") {
          return Response.json({ id: 102, login: "bob", email: "bob@acme.example" });
        }
        return new Response("Service Unavailable", { status: 503 });
      }) as unknown as typeof fetch,
    });
    const failedEmailUser = await ghEmailError.getCurrentUser("tok");
    expect(failedEmailUser.verifiedEmails).toEqual([]);
    expect(failedEmailUser.email).toBe("bob@acme.example");
  });
});

describe("GitLabForgeProvider", () => {
  it("fails fast when GITLAB_CLIENT_SECRET is missing", () => {
    const glNoSecret = new GitLabForgeProvider({ clientId: "gl_cid" });
    expect(() =>
      glNoSecret.buildAuthorizeUrl({
        redirectUri: "https://d7.semistrict.com/api/auth/callback",
        state: "st_gl",
        codeChallenge: "cc_gl",
      }),
    ).toThrow(/GITLAB_CLIENT_SECRET/i);
    expect(GITLAB_OAUTH_SCOPE).toBe("read_user api");
  });

  it("implements GitLab OAuth PKCE, min_access_level=40 admin detection, subgroup isMember, and projects -> repos", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://gitlab.com/oauth/token") {
        return Response.json({
          access_token: "glpat_1",
          refresh_token: "glref_1",
          expires_in: 7200,
          scope: GITLAB_OAUTH_SCOPE,
        });
      }
      if (url === "https://gitlab.com/api/v4/user") {
        return Response.json({
          id: 88,
          username: "alice-gl",
          name: "Alice GL",
          email: "alice@gitlab.example",
          avatar_url: "https://gitlab.com/uploads/alice.png",
          web_url: "https://gitlab.com/alice-gl",
        });
      }
      if (url.includes("/api/v4/groups?top_level_only=true&min_access_level=40")) {
        return Response.json([
          {
            id: 300,
            path: "acme",
            full_path: "acme",
            name: "Acme Corp",
            web_url: "https://gitlab.com/acme",
          },
        ]);
      }
      if (url.includes("/api/v4/groups?top_level_only=true&min_access_level=10")) {
        return Response.json([
          {
            id: 300,
            path: "acme",
            full_path: "acme",
            name: "Acme Corp",
            web_url: "https://gitlab.com/acme",
          },
          {
            id: 302,
            path: "partner",
            full_path: "partner",
            name: "Partner Org",
            web_url: "https://gitlab.com/partner",
          },
        ]);
      }
      if (url.includes("/api/v4/groups/acme/subgroups?min_access_level=40")) {
        return Response.json([
          {
            id: 301,
            path: "platform",
            full_path: "acme/platform",
            name: "Platform",
            visibility: "internal",
            web_url: "https://gitlab.com/acme/platform",
          },
        ]);
      }
      if (url.includes("/api/v4/groups/acme/subgroups?min_access_level=10")) {
        return Response.json([
          {
            id: 301,
            path: "platform",
            full_path: "acme/platform",
            name: "Platform",
            visibility: "internal",
            web_url: "https://gitlab.com/acme/platform",
          },
          {
            id: 303,
            path: "frontend",
            full_path: "acme/frontend",
            name: "Frontend",
            visibility: "private",
            web_url: "https://gitlab.com/acme/frontend",
          },
        ]);
      }
      if (url.includes("/api/v4/groups/acme/subgroups?per_page=100")) {
        return Response.json([
          {
            id: 301,
            path: "platform",
            full_path: "acme/platform",
            name: "Platform",
            visibility: "internal",
            web_url: "https://gitlab.com/acme/platform",
          },
          {
            id: 303,
            path: "frontend",
            full_path: "acme/frontend",
            name: "Frontend",
            visibility: "private",
            web_url: "https://gitlab.com/acme/frontend",
          },
          {
            id: 304,
            path: "security",
            full_path: "acme/security",
            name: "Security",
            visibility: "public",
            web_url: "https://gitlab.com/acme/security",
          },
        ]);
      }
      if (url.includes("/api/v4/groups/acme/members/all")) {
        return Response.json([
          { id: 88, username: "alice-gl", name: "Alice GL", access_level: 50 },
          { id: 89, username: "bob-gl", name: "Bob GL", access_level: 30 },
        ]);
      }
      if (url.includes("/api/v4/groups/acme%2Fplatform/projects")) {
        return Response.json([
          {
            id: 901,
            path_with_namespace: "acme/platform/gateway",
            path: "gateway",
            name: "Gateway",
            default_branch: "main",
            visibility: "private",
          },
        ]);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const gl = new GitLabForgeProvider({
      clientId: "gl_cid",
      clientSecret: "gl_csec",
      fetch: fetchMock,
    });

    const authUrl = new URL(
      gl.buildAuthorizeUrl({
        redirectUri: "https://d7.semistrict.com/api/auth/callback",
        state: "st_gl",
        codeChallenge: "cc_gl",
      }),
    );
    expect(authUrl.pathname).toBe("/oauth/authorize");
    expect(authUrl.searchParams.get("scope")).toBe(GITLAB_OAUTH_SCOPE);

    const tokens = await gl.exchangeCode({
      code: "gl_code",
      redirectUri: "https://d7.semistrict.com/api/auth/callback",
      codeVerifier: "cv_gl",
    });
    expect(tokens.accessToken).toBe("glpat_1");

    const user = await gl.getCurrentUser(tokens.accessToken);
    expect(user.userId).toBe("gl:88");

    const orgs = await gl.listUserOrgs(tokens.accessToken, user);
    expect(orgs).toHaveLength(3);
    expect(orgs[0]).toMatchObject({ orgId: "gl_group_300", role: "admin", isPersonal: false });
    expect(orgs[1]).toMatchObject({ orgId: "gl_group_302", role: "member", isPersonal: false });
    expect(orgs[2]).toMatchObject({ orgId: "gl_user_88", role: "admin", isPersonal: true });

    const members = await gl.listOrgMembers(tokens.accessToken, orgs[0]!);
    expect(members.find((m) => m.userId === "gl:88")?.role).toBe("admin");
    expect(members.find((m) => m.userId === "gl:89")?.role).toBe("member");

    const teams = await gl.listOrgTeams(tokens.accessToken, orgs[0]!);
    expect(teams).toHaveLength(3);
    expect(teams.find((t) => t.slug === "platform")).toMatchObject({
      teamId: "gl_team_301",
      isMember: true,
      permission: "maintain",
    });
    expect(teams.find((t) => t.slug === "frontend")).toMatchObject({
      teamId: "gl_team_303",
      isMember: true,
      permission: "push",
      privacy: "secret",
    });
    expect(teams.find((t) => t.slug === "security")).toMatchObject({
      teamId: "gl_team_304",
      isMember: false,
      permission: "pull",
      privacy: "visible",
    });

    const teamRepos = await gl.listTeamRepos(tokens.accessToken, "acme", "platform");
    expect(teamRepos[0]?.fullName).toBe("acme/platform/gateway");
  });

  it("extracts confirmed GitLab emails only and looks up groups by login", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://gitlab.com/api/v4/user") {
        return Response.json({
          id: 91,
          username: "bob-gl",
          name: "Bob GL",
          email: "Bob@Acme.Example",
          confirmed_at: "2026-01-01T00:00:00Z",
        });
      }
      if (url === "https://gitlab.com/api/v4/user/emails") {
        return Response.json([
          { id: 1, email: "secondary@acme.example", confirmed_at: "2026-01-02T00:00:00Z" },
          { id: 2, email: "pending@acme.example", confirmed_at: null },
          { id: 3, email: "bob@acme.example", confirmed_at: "2026-01-01T00:00:00Z" },
        ]);
      }
      if (url === "https://gitlab.com/api/v4/groups/acme-org") {
        return Response.json({
          id: 800,
          path: "acme-org",
          full_path: "acme-org",
          name: "Acme Org",
          description: "Fictional group",
          avatar_url: null,
          web_url: "https://gitlab.com/acme-org",
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const gl = new GitLabForgeProvider({
      clientId: "gl_cid",
      clientSecret: "gl_csec",
      fetch: fetchMock,
    });

    const user = await gl.getCurrentUser("glpat_1");
    expect(user.verifiedEmails).toEqual(["bob@acme.example", "secondary@acme.example"]);
    expect(user.verifiedEmails).not.toContain("pending@acme.example");

    const group = await gl.getOrgByLogin("acme-org", "glpat_1");
    expect(group).toEqual({
      provider: "gitlab",
      externalId: "800",
      orgId: "gl_group_800",
      slug: "acme-org",
      login: "acme-org",
      name: "Acme Org",
      description: "Fictional group",
      avatarUrl: null,
      htmlUrl: "https://gitlab.com/acme-org",
      isPersonal: false,
      role: "member",
    });

    expect(await gl.getOrgByLogin("missing-group", "glpat_1")).toBeNull();
  });
});

describe("GiteaForgeProvider", () => {
  it("supports http:// local hosts and https:// default hosts, validates credentials, and builds PKCE S256 authorize URLs", async () => {
    const noId = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000",
      clientSecret: "gt_csec",
    });
    expect(() =>
      noId.buildAuthorizeUrl({
        redirectUri: "http://localhost:8787/api/auth/callback",
        state: "st_1",
        codeChallenge: "cc_1",
      }),
    ).toThrow(/GITEA_CLIENT_ID/i);

    const noSecret = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000",
      clientId: "gt_cid",
    });
    expect(() =>
      noSecret.buildAuthorizeUrl({
        redirectUri: "http://localhost:8787/api/auth/callback",
        state: "st_1",
        codeChallenge: "cc_1",
      }),
    ).toThrow(/GITEA_CLIENT_SECRET/i);
    await expect(
      noSecret.exchangeCode({
        code: "abc",
        redirectUri: "http://localhost:8787/api/auth/callback",
        codeVerifier: "cv_1",
      }),
    ).rejects.toThrow(/GITEA_CLIENT_SECRET/i);

    const local = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000/",
      clientId: "gt_cid_local",
      clientSecret: "gt_csec_local",
    });
    expect(local.host).toBe("127.0.0.1:3000");
    const localAuthUrl = new URL(
      local.buildAuthorizeUrl({
        redirectUri: "http://localhost:8787/api/auth/callback",
        state: "st_local",
        codeChallenge: "cc_local",
      }),
    );
    expect(localAuthUrl.origin).toBe("http://127.0.0.1:3000");
    expect(localAuthUrl.pathname).toBe("/login/oauth/authorize");
    expect(localAuthUrl.searchParams.get("client_id")).toBe("gt_cid_local");
    expect(localAuthUrl.searchParams.get("response_type")).toBe("code");
    expect(localAuthUrl.searchParams.get("scope")).toBe(GITEA_OAUTH_SCOPE);
    expect(localAuthUrl.searchParams.get("state")).toBe("st_local");
    expect(localAuthUrl.searchParams.get("code_challenge")).toBe("cc_local");
    expect(localAuthUrl.searchParams.get("code_challenge_method")).toBe("S256");

    expect(local.buildOrgUrls("acme", false)).toEqual({
      kind: "gitea",
      displayName: "Gitea",
      host: "127.0.0.1:3000",
      orgUrl: "http://127.0.0.1:3000/acme",
      membersUrl: "http://127.0.0.1:3000/org/acme/members",
      teamsUrl: "http://127.0.0.1:3000/org/acme/teams",
    });
    expect(local.buildOrgUrls("alice", true)).toEqual({
      kind: "gitea",
      displayName: "Gitea",
      host: "127.0.0.1:3000",
      orgUrl: "http://127.0.0.1:3000/alice",
      membersUrl: "http://127.0.0.1:3000/alice",
      teamsUrl: "http://127.0.0.1:3000/alice",
    });

    const hosted = new GiteaForgeProvider({
      host: "gitea.example.com",
      clientId: "gt_cid_hosted",
      clientSecret: "gt_csec_hosted",
    });
    expect(hosted.host).toBe("gitea.example.com");
    const hostedAuthUrl = new URL(
      hosted.buildAuthorizeUrl({
        redirectUri: "https://d7.example.com/api/auth/callback",
        state: "st_hosted",
        codeChallenge: "cc_hosted",
      }),
    );
    expect(hostedAuthUrl.origin).toBe("https://gitea.example.com");
    expect(hostedAuthUrl.pathname).toBe("/login/oauth/authorize");
    expect(hosted.buildOrgUrls("acme", false).orgUrl).toBe("https://gitea.example.com/acme");
  });

  it("exchanges and refreshes OAuth tokens, fetches user/orgs/members/teams/repos, and handles slug collisions", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://127.0.0.1:3000/login/oauth/access_token") {
        const body = String(init?.body ?? "");
        if (body.includes("grant_type=authorization_code")) {
          expect(body).toContain("code_verifier=cv_gt_1");
          expect(body).toContain("client_id=gt_cid");
          expect(body).toContain("client_secret=gt_csec");
          return Response.json({
            access_token: "gta_access_1",
            refresh_token: "gtr_refresh_1",
            expires_in: 3600,
            scope: GITEA_OAUTH_SCOPE,
          });
        }
        if (body.includes("grant_type=refresh_token")) {
          expect(body).toContain("refresh_token=gtr_refresh_1");
          return Response.json({
            access_token: "gta_access_2",
            expires_in: 3600,
            scope: GITEA_OAUTH_SCOPE,
          });
        }
      }

      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer gta_access_1");

      if (url === "http://127.0.0.1:3000/api/v1/user") {
        return Response.json({
          id: 1,
          login: "alice",
          full_name: "Alice Chen",
          email: "unverified@acme.local",
          avatar_url: "http://127.0.0.1:3000/avatars/1",
          html_url: "http://127.0.0.1:3000/alice",
        });
      }
      if (url === "http://127.0.0.1:3000/api/v1/user/emails") {
        return Response.json([
          { email: "unverified@acme.local", primary: false, verified: false },
          { email: "Alice@Acme.Local", primary: true, verified: true },
          { email: "alice+dev@acme.local", primary: false, verified: true },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/orgs/acme") {
        return Response.json({
          id: 10,
          username: "acme",
          full_name: "Acme Labs",
          description: "Local multiplayer org",
          avatar_url: "http://127.0.0.1:3000/avatars/10",
        });
      }
      if (url === "http://127.0.0.1:3000/api/v1/user/orgs?limit=50") {
        return Response.json([
          { id: 10, username: "acme", full_name: "Acme Labs", description: "Shared org" },
          { id: 11, name: "partner", full_name: "Partner Co" },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/user/teams?limit=50") {
        return Response.json([
          {
            id: 100,
            name: "Owners",
            permission: "owner",
            organization: { id: 10, username: "acme" },
          },
          {
            id: 101,
            name: "Core Eng",
            permission: "write",
            description: "Core engineering",
            organization: { id: 10, username: "acme" },
          },
          {
            id: 201,
            name: "Readers",
            permission: "read",
            organization: { id: 11, username: "partner" },
          },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/orgs/acme/members?limit=50") {
        return Response.json([
          { id: 1, login: "alice", full_name: "Alice Chen" },
          { id: 2, login: "bob", full_name: "Bob Rivera" },
          { id: 3, username: "carol", full_name: "Carol Patel" },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/orgs/acme/teams?limit=50") {
        return Response.json([
          { id: 100, name: "Owners", permission: "owner" },
          { id: 101, name: "Core Eng", permission: "write", description: "Core engineering" },
          { id: 102, name: "Design", permission: "write", description: "Product design" },
          { id: 103, name: "Core_Eng!", permission: "read" },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/teams/100/members?limit=50") {
        return Response.json([{ id: 1, login: "alice", full_name: "Alice Chen" }]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/teams/101/members?limit=50") {
        return Response.json([
          { id: 1, login: "alice", full_name: "Alice Chen" },
          { id: 2, login: "bob", full_name: "Bob Rivera" },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/teams/102/members?limit=50") {
        return Response.json([{ id: 3, login: "carol", full_name: "Carol Patel" }]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/teams/101/repos?limit=50") {
        return Response.json([
          {
            id: 500,
            full_name: "acme/demo-app",
            name: "demo-app",
            owner: { login: "acme" },
            default_branch: "main",
            private: false,
            html_url: "http://127.0.0.1:3000/acme/demo-app",
            clone_url: "http://127.0.0.1:3000/acme/demo-app.git",
            description: "Demo app",
          },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/orgs/acme/repos?limit=50") {
        return Response.json([
          {
            id: 500,
            full_name: "acme/demo-app",
            name: "demo-app",
            owner: { login: "acme" },
            default_branch: "main",
            private: false,
          },
        ]);
      }
      if (url === "http://127.0.0.1:3000/api/v1/user/repos?limit=50") {
        return Response.json([
          {
            id: 500,
            full_name: "acme/demo-app",
            name: "demo-app",
            owner: { login: "acme" },
            default_branch: "main",
            private: false,
          },
          {
            id: 501,
            full_name: "alice/sandbox",
            name: "sandbox",
            owner: { username: "alice" },
            default_branch: "main",
            private: true,
          },
        ]);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const gt = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000",
      clientId: "gt_cid",
      clientSecret: "gt_csec",
      fetch: fetchMock,
    });

    const fixedNow = Date.parse("2026-12-20T09:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    let tokens;
    let refreshed;
    try {
      tokens = await gt.exchangeCode({
        code: "gt_code",
        redirectUri: "http://localhost:8787/api/auth/callback",
        codeVerifier: "cv_gt_1",
      });
      expect(tokens.accessToken).toBe("gta_access_1");
      expect(tokens.refreshToken).toBe("gtr_refresh_1");
      expect(tokens.expiresAt).toBe(fixedNow + 3600 * 1000);

      refreshed = await gt.refreshToken("gtr_refresh_1");
      expect(refreshed.accessToken).toBe("gta_access_2");
      expect(refreshed.refreshToken).toBe("gtr_refresh_1");
      expect(refreshed.expiresAt).toBe(fixedNow + 3600 * 1000);
    } finally {
      vi.useRealTimers();
    }

    const user = await gt.getCurrentUser(tokens.accessToken);
    expect(user).toEqual({
      provider: "gitea",
      externalId: "1",
      userId: "gt:1",
      login: "alice",
      displayName: "Alice Chen",
      email: "Alice@Acme.Local",
      verifiedEmails: ["alice@acme.local", "alice+dev@acme.local"],
      avatarUrl: "http://127.0.0.1:3000/avatars/1",
      profileUrl: "http://127.0.0.1:3000/alice",
    });

    const lookedUpOrg = await gt.getOrgByLogin("acme", tokens.accessToken);
    expect(lookedUpOrg).toEqual({
      provider: "gitea",
      externalId: "10",
      orgId: "gt_org_10",
      slug: "acme",
      login: "acme",
      name: "Acme Labs",
      description: "Local multiplayer org",
      avatarUrl: "http://127.0.0.1:3000/avatars/10",
      htmlUrl: "http://127.0.0.1:3000/acme",
      isPersonal: false,
      role: "member",
    });
    expect(await gt.getOrgByLogin("missing-org", tokens.accessToken)).toBeNull();

    const orgs = await gt.listUserOrgs(tokens.accessToken, user);
    expect(orgs).toHaveLength(3);
    expect(orgs[0]).toMatchObject({
      orgId: "gt_org_10",
      login: "acme",
      name: "Acme Labs",
      isPersonal: false,
      role: "admin",
    });
    expect(orgs[1]).toMatchObject({
      orgId: "gt_org_11",
      login: "partner",
      isPersonal: false,
      role: "member",
    });
    expect(orgs[2]).toMatchObject({
      orgId: "gt_user_1",
      login: "alice",
      isPersonal: true,
      role: "admin",
    });

    const members = await gt.listOrgMembers(tokens.accessToken, orgs[0]!);
    expect(members).toHaveLength(3);
    expect(members.find((m) => m.userId === "gt:1")?.role).toBe("admin");
    expect(members.find((m) => m.userId === "gt:2")?.role).toBe("member");
    expect(members.find((m) => m.userId === "gt:3")).toMatchObject({
      login: "carol",
      role: "member",
    });
    expect(await gt.listOrgMembers(tokens.accessToken, orgs[2]!)).toEqual([]);

    const teams = await gt.listOrgTeams(tokens.accessToken, orgs[0]!);
    expect(teams).toHaveLength(4);
    expect(teams.find((t) => t.teamId === "gt_team_101")).toMatchObject({
      slug: "core-eng-101",
      isMember: true,
    });
    expect(teams.find((t) => t.teamId === "gt_team_103")).toMatchObject({
      slug: "core-eng-103",
      isMember: false,
    });
    expect(teams.find((t) => t.teamId === "gt_team_102")).toMatchObject({
      slug: "design",
      isMember: false,
    });
    expect(await gt.listOrgTeams(tokens.accessToken, orgs[2]!)).toEqual([]);

    const coreMembers = await gt.listTeamMembers(tokens.accessToken, "acme", "core-eng-101");
    expect(coreMembers.map((m) => m.userId)).toEqual(["gt:1", "gt:2"]);

    const designById = await gt.listTeamMembers(tokens.accessToken, "acme", "102");
    expect(designById.map((m) => m.userId)).toEqual(["gt:3"]);

    const teamRepos = await gt.listTeamRepos(tokens.accessToken, "acme", "core-eng-101");
    expect(teamRepos).toHaveLength(1);
    expect(teamRepos[0]).toMatchObject({
      fullName: "acme/demo-app",
      cloneUrl: "http://127.0.0.1:3000/acme/demo-app.git",
      defaultBranch: "main",
    });

    const orgRepos = await gt.listOrgRepos(tokens.accessToken, orgs[0]!);
    expect(orgRepos.map((r) => r.fullName)).toEqual(["acme/demo-app"]);

    const personalRepos = await gt.listOrgRepos(tokens.accessToken, orgs[2]!);
    expect(personalRepos.map((r) => r.fullName)).toEqual(["alice/sandbox"]);
  });

  it("fails closed on /user/emails errors and marks roleUnknown on 403 team listing without silent 500 swallowing", async () => {
    const gtEmailErr = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000",
      clientId: "gt_cid",
      clientSecret: "gt_csec",
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/v1/user")) {
          return Response.json({ id: 2, login: "bob", email: "bob@acme.local" });
        }
        return new Response("Unavailable", { status: 503 });
      }) as unknown as typeof fetch,
    });
    const user = await gtEmailErr.getCurrentUser("tok");
    expect(user.verifiedEmails).toEqual([]);
    expect(user.email).toBe("bob@acme.local");

    const gt403 = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000",
      clientId: "gt_cid",
      clientSecret: "gt_csec",
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/teams")) {
          return new Response("Forbidden", { status: 403 });
        }
        return Response.json([{ id: 2, login: "bob", full_name: "Bob Rivera" }]);
      }) as unknown as typeof fetch,
    });
    const members = await gt403.listOrgMembers("tok", { login: "acme", isPersonal: false });
    expect(members).toHaveLength(1);
    expect(members[0]?.roleUnknown).toBe(true);

    const gt500 = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000",
      clientId: "gt_cid",
      clientSecret: "gt_csec",
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/teams")) {
          return new Response("Server Error", { status: 500 });
        }
        return Response.json([{ id: 2, login: "bob" }]);
      }) as unknown as typeof fetch,
    });
    await expect(gt500.listOrgMembers("tok", { login: "acme", isPersonal: false })).rejects.toThrow(
      /HTTP 500/,
    );
  });

  it("renders 'Sign in with Gitea' on localhost /api/auth/login and redirects with PKCE on start=1", async () => {
    const env = {
      FORGE_PROVIDER: "gitea",
      GITEA_HOST: "http://127.0.0.1:3000",
      GITEA_CLIENT_ID: "gt_cid_local",
      GITEA_CLIENT_SECRET: "gt_csec_local",
      SESSION_SECRET: "test-session-secret-at-least-32-bytes!!",
      CREDENTIAL_ENCRYPTION_KEY: "test-cred-key-at-least-32-bytes-long!!",
    } as AppEnv;

    const pageRes = await handleAuthRoutes(
      new Request("http://localhost:8787/api/auth/login"),
      env,
    );
    expect(pageRes).not.toBeNull();
    expect(pageRes!.status).toBe(200);
    const html = await pageRes!.text();
    expect(html).toContain("Sign in with Gitea");
    expect(html).toContain("127.0.0.1:3000");
    expect(html).toContain("/api/auth/login?start=1");

    const startRes = await handleAuthRoutes(
      new Request("http://localhost:8787/api/auth/login?start=1"),
      env,
    );
    expect(startRes).not.toBeNull();
    expect(startRes!.status).toBe(302);
    const location = new URL(startRes!.headers.get("Location")!);
    expect(location.origin).toBe("http://127.0.0.1:3000");
    expect(location.pathname).toBe("/login/oauth/authorize");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost:8787/api/auth/callback",
    );
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(startRes!.headers.get("Set-Cookie")).toContain(OAUTH_STATE_COOKIE_NAME);
  });

  it("paginates Gitea list endpoints across multiple pages", async () => {
    const page1 = Array.from({ length: 50 }, (_, idx) => ({
      id: idx + 1,
      username: `org-${idx + 1}`,
      full_name: `Org ${idx + 1}`,
    }));
    const page2 = [
      { id: 51, username: "org-51", full_name: "Org 51" },
      { id: 52, username: "org-52", full_name: "Org 52" },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://127.0.0.1:3000/api/v1/user/orgs?limit=50") {
        return Response.json(page1, { headers: { "X-Total-Count": "52" } });
      }
      if (url === "http://127.0.0.1:3000/api/v1/user/orgs?limit=50&page=2") {
        return Response.json(page2, { headers: { "X-Total-Count": "52" } });
      }
      if (url === "http://127.0.0.1:3000/api/v1/user/teams?limit=50") {
        return Response.json([]);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const gt = new GiteaForgeProvider({
      host: "http://127.0.0.1:3000",
      clientId: "gt_cid",
      clientSecret: "gt_csec",
      fetch: fetchMock,
    });
    const orgs = await gt.listUserOrgs("tok", {
      provider: "gitea",
      externalId: "99",
      userId: "gt:99",
      login: "alice",
      displayName: "Alice",
      email: "alice@acme.local",
      verifiedEmails: ["alice@acme.local"],
      avatarUrl: null,
      profileUrl: "http://127.0.0.1:3000/alice",
    });
    expect(orgs).toHaveLength(53);
    expect(orgs[0]?.orgId).toBe("gt_org_1");
    expect(orgs[51]?.orgId).toBe("gt_org_52");
    expect(orgs[52]?.isPersonal).toBe(true);
  });

  it("paginates GitHub and GitLab listOrgMembers past 100 members", async () => {
    const ghPage1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      login: `gh_user_${i + 1}`,
      name: `GH User ${i + 1}`,
    }));
    const ghPage2 = [{ id: 101, login: "gh_user_101", name: "GH User 101" }];
    const gh = new GitHubForgeProvider({
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("role=admin")) {
          return Response.json([{ id: 1, login: "gh_user_1", name: "GH User 1" }]);
        }
        if (url.includes("page=2")) {
          return Response.json(ghPage2);
        }
        return Response.json(ghPage1, {
          headers: {
            Link: '<https://api.github.com/orgs/acme/members?per_page=100&page=2>; rel="next"',
          },
        });
      }) as unknown as typeof fetch,
    });
    const ghMembers = await gh.listOrgMembers("tok", { login: "acme", isPersonal: false });
    expect(ghMembers).toHaveLength(101);
    expect(ghMembers.find((m) => m.userId === "gh:101")?.login).toBe("gh_user_101");

    const glPage1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      username: `gl_user_${i + 1}`,
      name: `GL User ${i + 1}`,
      access_level: 30,
    }));
    const glPage2 = [{ id: 101, username: "gl_user_101", name: "GL User 101", access_level: 40 }];
    const gl = new GitLabForgeProvider({
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("page=2")) {
          return Response.json(glPage2, { headers: { "X-Next-Page": "" } });
        }
        return Response.json(glPage1, { headers: { "X-Next-Page": "2" } });
      }) as unknown as typeof fetch,
    });
    const glMembers = await gl.listOrgMembers("tok", { login: "acme", isPersonal: false });
    expect(glMembers).toHaveLength(101);
    expect(glMembers.find((m) => m.userId === "gl:101")?.role).toBe("admin");
  });
});
