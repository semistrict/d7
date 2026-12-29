import { normalizePersonalOrgSlug } from "../org-host.ts";
import { DEFAULT_GITHUB_CLIENT_ID } from "../github.ts";
import type {
  ForgeAuthorizeParams,
  ForgeExchangeCodeParams,
  ForgeInfo,
  ForgeOrg,
  ForgeOrgMember,
  ForgeProvider,
  ForgeRepo,
  ForgeTeam,
  ForgeTokenSet,
  ForgeUser,
} from "./types.ts";

export const GITHUB_OAUTH_SCOPE = "read:user user:email read:org repo";

function normalizeHost(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/g, "")
    .toLowerCase();
  return cleaned || fallback;
}

interface GitHubTokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly refresh_token_expires_in?: number;
  readonly scope?: string;
  readonly error?: string;
  readonly error_description?: string;
}

interface GitHubApiUser {
  readonly id: number;
  readonly login: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly avatar_url?: string | null;
  readonly html_url?: string | null;
}

interface GitHubApiEmail {
  readonly email: string;
  readonly primary?: boolean;
  readonly verified?: boolean;
}

interface GitHubApiOrg {
  readonly id: number;
  readonly login: string;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly avatar_url?: string | null;
  readonly html_url?: string | null;
}

interface GitHubApiOrgMembership {
  readonly state?: string;
  readonly role?: string;
  readonly organization: {
    readonly id: number;
    readonly login: string;
    readonly name?: string | null;
    readonly description?: string | null;
    readonly avatar_url?: string | null;
  };
}

interface GitHubApiTeam {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly description?: string | null;
  readonly privacy?: string | null;
  readonly permission?: string | null;
  readonly html_url?: string | null;
  readonly members_count?: number;
  readonly repos_count?: number;
  readonly organization?: {
    readonly id?: number;
    readonly login?: string;
  };
}

interface GitHubApiRepo {
  readonly id: number;
  readonly full_name: string;
  readonly name: string;
  readonly owner?: { readonly login?: string };
  readonly default_branch?: string;
  readonly private?: boolean;
  readonly html_url?: string;
  readonly clone_url?: string;
  readonly description?: string | null;
}

export interface GitHubForgeProviderOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly host?: string;
  readonly fetch?: typeof fetch;
}

export class GitHubForgeProvider implements ForgeProvider {
  readonly kind = "github" as const;
  readonly displayName = "GitHub";
  readonly host: string;
  readonly gitHttpUsername = "x-access-token";

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly webBase: string;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubForgeProviderOptions = {}) {
    this.host = normalizeHost(options.host, "github.com");
    this.webBase = `https://${this.host}`;
    this.apiBase = this.host === "github.com" ? "https://api.github.com" : `${this.webBase}/api/v3`;
    this.clientId = options.clientId?.trim() || DEFAULT_GITHUB_CLIENT_ID;
    this.clientSecret = options.clientSecret?.trim() || "";
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private apiHeaders(accessToken: string): HeadersInit {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "dockyard7",
    };
  }

  private async apiGet<T>(accessToken: string, path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      headers: this.apiHeaders(accessToken),
    });
    if (!res.ok) {
      const err = new Error(`GitHub API GET ${path} failed: HTTP ${res.status}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as T;
  }

  private async apiGetPaginated<T>(
    accessToken: string,
    path: string,
    maxPages = 50,
  ): Promise<ReadonlyArray<T>> {
    const results: T[] = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const pagePath = page === 1 ? path : `${path}${path.includes("?") ? "&" : "?"}page=${page}`;
      const res = await this.fetchImpl(`${this.apiBase}${pagePath}`, {
        headers: this.apiHeaders(accessToken),
      });
      if (!res.ok) {
        const err = new Error(`GitHub API GET ${pagePath} failed: HTTP ${res.status}`) as Error & {
          status?: number;
        };
        err.status = res.status;
        throw err;
      }
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data) || data.length === 0) break;
      results.push(...(data as ReadonlyArray<T>));
      const linkHeader = res.headers.get("Link");
      if (linkHeader !== null) {
        if (!/rel=["']?next["']?/i.test(linkHeader)) break;
      } else if (data.length < 100) {
        break;
      }
    }
    return results;
  }

  private mapRepo(item: GitHubApiRepo): ForgeRepo {
    const owner = item.owner?.login ?? item.full_name.split("/")[0] ?? "";
    return {
      id: item.id,
      fullName: item.full_name,
      name: item.name,
      owner,
      defaultBranch: item.default_branch ?? "main",
      isPrivate: Boolean(item.private),
      htmlUrl: item.html_url ?? `${this.webBase}/${item.full_name}`,
      cloneUrl: item.clone_url ?? `${this.webBase}/${item.full_name}.git`,
      description: item.description ?? null,
    };
  }

  private mapMember(item: GitHubApiUser, role: "admin" | "member"): ForgeOrgMember {
    const externalId = String(item.id);
    return {
      externalId,
      userId: `gh:${externalId}`,
      login: item.login,
      displayName: item.name?.trim() || item.login,
      avatarUrl: item.avatar_url ?? null,
      profileUrl: item.html_url ?? `${this.webBase}/${encodeURIComponent(item.login)}`,
      role,
    };
  }

  buildOrgUrls(orgLogin: string, isPersonal: boolean): ForgeInfo {
    const clean = orgLogin.trim();
    const encoded = encodeURIComponent(clean);
    const orgUrl = clean ? `${this.webBase}/${encoded}` : this.webBase;
    return {
      kind: this.kind,
      displayName: this.displayName,
      host: this.host,
      orgUrl,
      membersUrl: isPersonal || !clean ? orgUrl : `${this.webBase}/orgs/${encoded}/people`,
      teamsUrl: isPersonal || !clean ? orgUrl : `${this.webBase}/orgs/${encoded}/teams`,
    };
  }

  buildAuthorizeUrl(params: ForgeAuthorizeParams): string {
    if (!this.clientId) {
      throw new Error("GITHUB_CLIENT_ID is not configured.");
    }
    if (!this.clientSecret) {
      throw new Error("GITHUB_CLIENT_SECRET is not configured.");
    }
    const url = new URL(`${this.webBase}/login/oauth/authorize`);
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("scope", GITHUB_OAUTH_SCOPE);
    url.searchParams.set("state", params.state);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  async exchangeCode(params: ForgeExchangeCodeParams): Promise<ForgeTokenSet> {
    if (!this.clientId) {
      throw new Error("GITHUB_CLIENT_ID is not configured.");
    }
    if (!this.clientSecret) {
      throw new Error("GITHUB_CLIENT_SECRET is not configured.");
    }
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    const res = await this.fetchImpl(`${this.webBase}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "dockyard7",
      },
      body: form.toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GitHubTokenResponse;
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(
        `GitHub OAuth token exchange failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
      );
    }
    const now = Date.now();
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? now + data.expires_in * 1000 : 0,
      refreshExpiresAt: data.refresh_token_expires_in
        ? now + data.refresh_token_expires_in * 1000
        : 0,
      scope: data.scope ?? "",
    };
  }

  async refreshToken(refreshToken: string): Promise<ForgeTokenSet> {
    if (!this.clientId) {
      throw new Error("GITHUB_CLIENT_ID is not configured.");
    }
    const form = new URLSearchParams({
      client_id: this.clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (this.clientSecret) {
      form.set("client_secret", this.clientSecret);
    }
    const res = await this.fetchImpl(`${this.webBase}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "dockyard7",
      },
      body: form.toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GitHubTokenResponse;
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(
        `GitHub OAuth token refresh failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
      );
    }
    const now = Date.now();
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      expiresAt: data.expires_in ? now + data.expires_in * 1000 : 0,
      refreshExpiresAt: data.refresh_token_expires_in
        ? now + data.refresh_token_expires_in * 1000
        : 0,
      scope: data.scope ?? "",
    };
  }

  async getCurrentUser(accessToken: string): Promise<ForgeUser> {
    const [data, emails] = await Promise.all([
      this.apiGet<GitHubApiUser>(accessToken, "/user"),
      this.apiGet<ReadonlyArray<GitHubApiEmail>>(accessToken, "/user/emails").catch(
        () => [] as ReadonlyArray<GitHubApiEmail>,
      ),
    ]);
    const verifiedSet = new Set<string>();
    for (const entry of emails) {
      if (entry.verified !== true) continue;
      const normalized = entry.email?.trim().toLowerCase();
      if (normalized) verifiedSet.add(normalized);
    }
    const verifiedEmails = [...verifiedSet];
    const primaryVerified =
      emails.find((e) => e.primary && e.verified === true)?.email?.trim() || null;
    const rawProfileEmail = data.email?.trim() || null;
    const verifiedProfileEmail =
      rawProfileEmail && verifiedSet.has(rawProfileEmail.toLowerCase()) ? rawProfileEmail : null;
    const firstVerified = emails.find((e) => e.verified === true)?.email?.trim() || null;
    const email = primaryVerified ?? verifiedProfileEmail ?? firstVerified ?? rawProfileEmail;
    const externalId = String(data.id);
    return {
      provider: this.kind,
      externalId,
      userId: `gh:${externalId}`,
      login: data.login,
      displayName: data.name?.trim() || data.login,
      email,
      verifiedEmails,
      avatarUrl: data.avatar_url ?? null,
      profileUrl: data.html_url ?? `${this.webBase}/${encodeURIComponent(data.login)}`,
    };
  }

  async getOrgByLogin(orgLogin: string, accessToken: string): Promise<ForgeOrg | null> {
    const clean = orgLogin.trim();
    if (!clean) return null;
    const path = `/orgs/${encodeURIComponent(clean)}`;
    let res = await this.fetchImpl(`${this.apiBase}${path}`, {
      headers: this.apiHeaders(accessToken),
    });
    if (res.status === 403) {
      res = await this.fetchImpl(`${this.apiBase}${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "dockyard7",
        },
      });
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(`GitHub API GET ${path} failed: HTTP ${res.status}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    const data = (await res.json()) as GitHubApiOrg;
    if (!data?.id || !data.login) return null;
    const externalId = String(data.id);
    return {
      provider: this.kind,
      externalId,
      orgId: `gh_org_${externalId}`,
      slug: normalizePersonalOrgSlug(data.login),
      login: data.login,
      name: data.name?.trim() || data.login,
      description: data.description ?? null,
      avatarUrl: data.avatar_url ?? null,
      htmlUrl: data.html_url || `${this.webBase}/${encodeURIComponent(data.login)}`,
      isPersonal: false,
      role: "member",
    };
  }

  async listUserOrgs(accessToken: string, user: ForgeUser): Promise<ReadonlyArray<ForgeOrg>> {
    const memberships = await this.apiGet<ReadonlyArray<GitHubApiOrgMembership>>(
      accessToken,
      "/user/memberships/orgs?state=active&per_page=100",
    );

    const orgs: ForgeOrg[] = [];
    const seen = new Set<string>();
    for (const item of memberships) {
      if (!item.organization?.id || !item.organization.login) continue;
      if (item.state && item.state !== "active") continue;
      const externalId = String(item.organization.id);
      const orgId = `gh_org_${externalId}`;
      if (seen.has(orgId)) continue;
      seen.add(orgId);
      const login = item.organization.login;
      orgs.push({
        provider: this.kind,
        externalId,
        orgId,
        slug: normalizePersonalOrgSlug(login),
        login,
        name: item.organization.name?.trim() || login,
        description: item.organization.description ?? null,
        avatarUrl: item.organization.avatar_url ?? null,
        htmlUrl: `${this.webBase}/${encodeURIComponent(login)}`,
        isPersonal: false,
        role: item.role === "admin" ? "admin" : "member",
      });
    }

    // Personal workspace always comes last so real GitHub orgs take priority.
    orgs.push({
      provider: this.kind,
      externalId: user.externalId,
      orgId: `gh_user_${user.externalId}`,
      slug: normalizePersonalOrgSlug(user.login),
      login: user.login,
      name: user.displayName || user.login,
      description: "Personal workspace",
      avatarUrl: user.avatarUrl,
      htmlUrl: user.profileUrl,
      isPersonal: true,
      role: "admin",
    });

    return orgs;
  }

  async listOrgMembers(
    accessToken: string,
    org: Pick<ForgeOrg, "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeOrgMember>> {
    if (org.isPersonal) return [];
    const encOrg = encodeURIComponent(org.login);
    let adminQueryRestricted = false;
    const [admins, allMembers] = await Promise.all([
      this.apiGetPaginated<GitHubApiUser>(
        accessToken,
        `/orgs/${encOrg}/members?role=admin&per_page=100`,
      ).catch((err: unknown) => {
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : undefined;
        if (status === 403 || status === 404) {
          adminQueryRestricted = true;
          return [] as ReadonlyArray<GitHubApiUser>;
        }
        throw err;
      }),
      this.apiGetPaginated<GitHubApiUser>(accessToken, `/orgs/${encOrg}/members?per_page=100`),
    ]);

    const adminIds = new Set(admins.map((a) => String(a.id)));
    const byId = new Map<string, ForgeOrgMember>();
    for (const member of allMembers) {
      const externalId = String(member.id);
      const mapped = this.mapMember(member, adminIds.has(externalId) ? "admin" : "member");
      byId.set(externalId, adminQueryRestricted ? { ...mapped, roleUnknown: true } : mapped);
    }
    for (const admin of admins) {
      const externalId = String(admin.id);
      if (!byId.has(externalId)) {
        byId.set(externalId, this.mapMember(admin, "admin"));
      }
    }
    return [...byId.values()];
  }

  async listOrgTeams(
    accessToken: string,
    org: Pick<ForgeOrg, "orgId" | "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeTeam>> {
    if (org.isPersonal) return [];
    const encOrg = encodeURIComponent(org.login);
    const orgLoginLower = org.login.toLowerCase();

    const [orgTeams, userTeams] = await Promise.all([
      this.apiGet<ReadonlyArray<GitHubApiTeam>>(
        accessToken,
        `/orgs/${encOrg}/teams?per_page=100`,
      ).catch(() => []),
      this.apiGet<ReadonlyArray<GitHubApiTeam>>(accessToken, "/user/teams?per_page=100").catch(
        () => [],
      ),
    ]);

    const matchingUserTeams = userTeams.filter(
      (t) => t.organization?.login?.toLowerCase() === orgLoginLower,
    );
    const userTeamIds = new Set(matchingUserTeams.map((t) => String(t.id)));

    const merged = new Map<string, GitHubApiTeam>();
    for (const team of orgTeams) {
      merged.set(String(team.id), team);
    }
    for (const team of matchingUserTeams) {
      const key = String(team.id);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, team);
      } else {
        const membersCount = existing.members_count ?? team.members_count;
        const reposCount = existing.repos_count ?? team.repos_count;
        merged.set(key, {
          ...existing,
          ...(membersCount !== undefined ? { members_count: membersCount } : {}),
          ...(reposCount !== undefined ? { repos_count: reposCount } : {}),
        });
      }
    }

    const result: ForgeTeam[] = [];
    for (const team of merged.values()) {
      const externalId = String(team.id);
      const privacy =
        team.privacy === "secret" ? "secret" : team.privacy === "visible" ? "visible" : "closed";
      result.push({
        provider: this.kind,
        externalId,
        teamId: `gh_team_${externalId}`,
        orgId: org.orgId,
        slug: team.slug,
        name: team.name,
        description: team.description ?? null,
        privacy,
        permission: team.permission ?? null,
        htmlUrl:
          team.html_url ?? `${this.webBase}/orgs/${encOrg}/teams/${encodeURIComponent(team.slug)}`,
        memberCount: typeof team.members_count === "number" ? team.members_count : 0,
        repoCount: typeof team.repos_count === "number" ? team.repos_count : 0,
        isMember: userTeamIds.has(externalId),
      });
    }

    return result.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  async listTeamMembers(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeOrgMember>> {
    const encOrg = encodeURIComponent(orgLogin);
    const encSlug = encodeURIComponent(teamSlug);
    const members = await this.apiGet<ReadonlyArray<GitHubApiUser>>(
      accessToken,
      `/orgs/${encOrg}/teams/${encSlug}/members?per_page=100`,
    );
    return members.map((m) => this.mapMember(m, "member"));
  }

  async listOrgRepos(
    accessToken: string,
    org: Pick<ForgeOrg, "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeRepo>> {
    const path = org.isPersonal
      ? "/user/repos?affiliation=owner&sort=updated&per_page=100"
      : `/orgs/${encodeURIComponent(org.login)}/repos?sort=updated&per_page=100`;
    const repos = await this.apiGet<ReadonlyArray<GitHubApiRepo>>(accessToken, path);
    return repos.map((item) => this.mapRepo(item));
  }

  async listTeamRepos(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeRepo>> {
    const encOrg = encodeURIComponent(orgLogin);
    const encSlug = encodeURIComponent(teamSlug);
    const repos = await this.apiGet<ReadonlyArray<GitHubApiRepo>>(
      accessToken,
      `/orgs/${encOrg}/teams/${encSlug}/repos?per_page=100`,
    );
    return repos.map((item) => this.mapRepo(item));
  }
}
