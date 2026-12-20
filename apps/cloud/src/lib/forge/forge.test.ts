import { describe, expect, it, vi } from "vite-plus/test";
import type { AppEnv } from "../../env.ts";
import { normalizeRepoFullName } from "../github.ts";
import { hasDockyardPermission, isDockyardOrgAdmin, permissionsForRole } from "../permissions.ts";
import {
  OAUTH_STATE_COOKIE_NAME,
  clearOAuthStateCookie,
  readOAuthStateCookie,
  sealOAuthStateCookie,
} from "../session.ts";
import {
  GITHUB_OAUTH_SCOPE,
  GITLAB_OAUTH_SCOPE,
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

    expect(isForgeAuthProvider("github")).toBe(true);
    expect(isForgeAuthProvider("gitlab")).toBe(true);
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
          returnTo: "/workstreams",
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
        returnTo: "/workstreams",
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

  it("normalizes repository names for GitHub and multi-segment GitLab subgroups", () => {
    expect(normalizeRepoFullName("semistrict/d7")).toBe("semistrict/d7");
    expect(normalizeRepoFullName("https://github.com/semistrict/d7.git")).toBe("semistrict/d7");
    expect(normalizeRepoFullName("git@github.com:semistrict/d7.git")).toBe("semistrict/d7");
    expect(normalizeRepoFullName("github.com/semistrict/d7")).toBe("semistrict/d7");
    expect(normalizeRepoFullName("semistrict/sub/d7")).toBeNull();
    expect(normalizeRepoFullName("semistrict/..")).toBeNull();
    expect(normalizeRepoFullName("semistrict//d7")).toBeNull();

    expect(normalizeRepoFullName("acme/platform/gateway", "gitlab.com")).toBe(
      "acme/platform/gateway",
    );
    expect(
      normalizeRepoFullName("https://gitlab.com/acme/platform/gateway.git", "gitlab.com"),
    ).toBe("acme/platform/gateway");
    expect(
      normalizeRepoFullName("git@git.acme.internal:acme/eng/core/api.git", "git.acme.internal"),
    ).toBe("acme/eng/core/api");
    expect(normalizeRepoFullName("acme/../gateway", "gitlab.com")).toBeNull();
    expect(normalizeRepoFullName("acme//gateway", "gitlab.com")).toBeNull();
    expect(normalizeRepoFullName("only-one-segment", "gitlab.com")).toBeNull();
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
