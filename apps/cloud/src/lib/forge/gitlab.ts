import { normalizePersonalOrgSlug } from "../org-host.ts";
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

export const GITLAB_OAUTH_SCOPE = "read_user api";

function normalizeHost(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/g, "")
    .toLowerCase();
  return cleaned || fallback;
}

interface GitLabTokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly scope?: string;
  readonly error?: string;
  readonly error_description?: string;
}

interface GitLabApiUser {
  readonly id: number;
  readonly username: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly confirmed_at?: string | null;
  readonly avatar_url?: string | null;
  readonly web_url?: string | null;
}

interface GitLabApiEmail {
  readonly id?: number;
  readonly email: string;
  readonly confirmed_at?: string | null;
}

interface GitLabApiGroup {
  readonly id: number;
  readonly path: string;
  readonly full_path: string;
  readonly name: string;
  readonly description?: string | null;
  readonly avatar_url?: string | null;
  readonly web_url?: string | null;
  readonly visibility?: string | null;
  readonly max_access_level?: number;
  readonly access_level?: number;
}

interface GitLabApiMember {
  readonly id: number;
  readonly username: string;
  readonly name?: string | null;
  readonly avatar_url?: string | null;
  readonly web_url?: string | null;
  readonly access_level?: number;
}

interface GitLabApiProject {
  readonly id: number;
  readonly path_with_namespace: string;
  readonly path: string;
  readonly name: string;
  readonly namespace?: { readonly full_path?: string; readonly path?: string };
  readonly default_branch?: string | null;
  readonly visibility?: string | null;
  readonly web_url?: string | null;
  readonly http_url_to_repo?: string | null;
  readonly description?: string | null;
}

export interface GitLabForgeProviderOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly host?: string;
  readonly fetch?: typeof fetch;
}

export class GitLabForgeProvider implements ForgeProvider {
  readonly kind = "gitlab" as const;
  readonly displayName = "GitLab";
  readonly host: string;
  readonly gitHttpUsername = "oauth2";

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly webBase: string;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitLabForgeProviderOptions = {}) {
    this.host = normalizeHost(options.host, "gitlab.com");
    this.webBase = `https://${this.host}`;
    this.apiBase = `${this.webBase}/api/v4`;
    this.clientId = options.clientId?.trim() || "";
    this.clientSecret = options.clientSecret?.trim() || "";
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private apiHeaders(accessToken: string): HeadersInit {
    return {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "dockyard7",
    };
  }

  private async apiGet<T>(accessToken: string, path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      headers: this.apiHeaders(accessToken),
    });
    if (!res.ok) {
      throw new Error(`GitLab API GET ${path} failed: HTTP ${res.status}`);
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
        throw new Error(`GitLab API GET ${pagePath} failed: HTTP ${res.status}`);
      }
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data) || data.length === 0) break;
      results.push(...(data as ReadonlyArray<T>));
      const nextPageHeader = res.headers.get("X-Next-Page")?.trim() ?? "";
      const linkHeader = res.headers.get("Link");
      if (nextPageHeader.length > 0) {
        continue;
      }
      if (res.headers.has("X-Next-Page") && nextPageHeader.length === 0) {
        break;
      }
      if (linkHeader !== null) {
        if (!/rel=["']?next["']?/i.test(linkHeader)) break;
      } else if (data.length < 100) {
        break;
      }
    }
    return results;
  }

  private mapMember(item: GitLabApiMember): ForgeOrgMember {
    const externalId = String(item.id);
    const accessLevel = item.access_level ?? 0;
    return {
      externalId,
      userId: `gl:${externalId}`,
      login: item.username,
      displayName: item.name?.trim() || item.username,
      avatarUrl: item.avatar_url ?? null,
      profileUrl: item.web_url ?? `${this.webBase}/${encodeURIComponent(item.username)}`,
      role: accessLevel >= 40 ? "admin" : "member",
    };
  }

  private mapRepo(item: GitLabApiProject): ForgeRepo {
    const fullName = item.path_with_namespace;
    const owner = item.namespace?.full_path ?? item.namespace?.path ?? fullName.split("/")[0] ?? "";
    return {
      id: item.id,
      fullName,
      name: item.path || item.name,
      owner,
      defaultBranch: item.default_branch ?? "main",
      isPrivate: item.visibility !== "public",
      htmlUrl: item.web_url ?? `${this.webBase}/${fullName}`,
      cloneUrl: item.http_url_to_repo ?? `${this.webBase}/${fullName}.git`,
      description: item.description ?? null,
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
      membersUrl:
        isPersonal || !clean ? orgUrl : `${this.webBase}/groups/${encoded}/-/group_members`,
      teamsUrl: isPersonal || !clean ? orgUrl : `${this.webBase}/groups/${encoded}/-/subgroups`,
    };
  }

  buildAuthorizeUrl(params: ForgeAuthorizeParams): string {
    if (!this.clientId) {
      throw new Error("GITLAB_CLIENT_ID is not configured.");
    }
    if (!this.clientSecret) {
      throw new Error("GITLAB_CLIENT_SECRET is not configured.");
    }
    const url = new URL(`${this.webBase}/oauth/authorize`);
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", GITLAB_OAUTH_SCOPE);
    url.searchParams.set("state", params.state);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  async exchangeCode(params: ForgeExchangeCodeParams): Promise<ForgeTokenSet> {
    if (!this.clientId) {
      throw new Error("GITLAB_CLIENT_ID is not configured.");
    }
    if (!this.clientSecret) {
      throw new Error("GITLAB_CLIENT_SECRET is not configured.");
    }
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code: params.code,
      grant_type: "authorization_code",
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    const res = await this.fetchImpl(`${this.webBase}/oauth/token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "dockyard7",
      },
      body: form.toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GitLabTokenResponse;
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(
        `GitLab OAuth token exchange failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
      );
    }
    const now = Date.now();
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? now + data.expires_in * 1000 : 0,
      refreshExpiresAt: 0,
      scope: data.scope ?? "",
    };
  }

  async refreshToken(refreshToken: string): Promise<ForgeTokenSet> {
    if (!this.clientId) {
      throw new Error("GITLAB_CLIENT_ID is not configured.");
    }
    const form = new URLSearchParams({
      client_id: this.clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (this.clientSecret) {
      form.set("client_secret", this.clientSecret);
    }
    const res = await this.fetchImpl(`${this.webBase}/oauth/token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "dockyard7",
      },
      body: form.toString(),
    });
    const data = (await res.json().catch(() => ({}))) as GitLabTokenResponse;
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(
        `GitLab OAuth token refresh failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
      );
    }
    const now = Date.now();
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      expiresAt: data.expires_in ? now + data.expires_in * 1000 : 0,
      refreshExpiresAt: 0,
      scope: data.scope ?? "",
    };
  }

  async getCurrentUser(accessToken: string): Promise<ForgeUser> {
    const [data, emails] = await Promise.all([
      this.apiGet<GitLabApiUser>(accessToken, "/user"),
      this.apiGet<ReadonlyArray<GitLabApiEmail>>(accessToken, "/user/emails").catch(
        () => [] as ReadonlyArray<GitLabApiEmail>,
      ),
    ]);
    const verifiedSet = new Set<string>();
    const rawPrimaryEmail = data.email?.trim() || null;
    if (rawPrimaryEmail && data.confirmed_at !== null && data.confirmed_at !== "") {
      verifiedSet.add(rawPrimaryEmail.toLowerCase());
    }
    for (const entry of emails) {
      if (!entry.confirmed_at) continue;
      const normalized = entry.email?.trim().toLowerCase();
      if (normalized) verifiedSet.add(normalized);
    }
    const externalId = String(data.id);
    return {
      provider: this.kind,
      externalId,
      userId: `gl:${externalId}`,
      login: data.username,
      displayName: data.name?.trim() || data.username,
      email: rawPrimaryEmail,
      verifiedEmails: [...verifiedSet],
      avatarUrl: data.avatar_url ?? null,
      profileUrl: data.web_url ?? `${this.webBase}/${encodeURIComponent(data.username)}`,
    };
  }

  async getOrgByLogin(orgLogin: string, accessToken: string): Promise<ForgeOrg | null> {
    const clean = orgLogin.trim();
    if (!clean) return null;
    const path = `/groups/${encodeURIComponent(clean)}`;
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      headers: this.apiHeaders(accessToken),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`GitLab API GET ${path} failed: HTTP ${res.status}`);
    }
    const group = (await res.json()) as GitLabApiGroup;
    if (!group?.id) return null;
    const externalId = String(group.id);
    const login = group.full_path || group.path;
    return {
      provider: this.kind,
      externalId,
      orgId: `gl_group_${externalId}`,
      slug: normalizePersonalOrgSlug(group.path || login),
      login,
      name: group.name?.trim() || login,
      description: group.description ?? null,
      avatarUrl: group.avatar_url ?? null,
      htmlUrl: group.web_url || `${this.webBase}/${login}`,
      isPersonal: false,
      role: "member",
    };
  }

  async listUserOrgs(accessToken: string, user: ForgeUser): Promise<ReadonlyArray<ForgeOrg>> {
    const [groups, adminGroups] = await Promise.all([
      this.apiGet<ReadonlyArray<GitLabApiGroup>>(
        accessToken,
        "/groups?top_level_only=true&min_access_level=10&per_page=100",
      ),
      this.apiGet<ReadonlyArray<GitLabApiGroup>>(
        accessToken,
        "/groups?top_level_only=true&min_access_level=40&per_page=100",
      ),
    ]);

    const adminGroupIds = new Set(adminGroups.map((g) => g.id));
    const orgs: ForgeOrg[] = [];
    const seen = new Set<string>();
    for (const group of groups) {
      const externalId = String(group.id);
      const orgId = `gl_group_${externalId}`;
      if (seen.has(orgId)) continue;
      seen.add(orgId);
      const login = group.full_path || group.path;
      orgs.push({
        provider: this.kind,
        externalId,
        orgId,
        slug: normalizePersonalOrgSlug(group.path || login),
        login,
        name: group.name || login,
        description: group.description ?? null,
        avatarUrl: group.avatar_url ?? null,
        htmlUrl: group.web_url ?? `${this.webBase}/${login}`,
        isPersonal: false,
        role: adminGroupIds.has(group.id) ? "admin" : "member",
      });
    }

    orgs.push({
      provider: this.kind,
      externalId: user.externalId,
      orgId: `gl_user_${user.externalId}`,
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
    const encGroup = encodeURIComponent(org.login);
    const members = await this.apiGetPaginated<GitLabApiMember>(
      accessToken,
      `/groups/${encGroup}/members/all?per_page=100`,
    );
    return members.map((m) => this.mapMember(m));
  }

  async listOrgTeams(
    accessToken: string,
    org: Pick<ForgeOrg, "orgId" | "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeTeam>> {
    if (org.isPersonal) return [];
    const encGroup = encodeURIComponent(org.login);
    const [allSubgroups, memberSubgroups, maintainerSubgroups] = await Promise.all([
      this.apiGet<ReadonlyArray<GitLabApiGroup>>(
        accessToken,
        `/groups/${encGroup}/subgroups?per_page=100`,
      ).catch(() => []),
      this.apiGet<ReadonlyArray<GitLabApiGroup>>(
        accessToken,
        `/groups/${encGroup}/subgroups?min_access_level=10&per_page=100`,
      ).catch(() => []),
      this.apiGet<ReadonlyArray<GitLabApiGroup>>(
        accessToken,
        `/groups/${encGroup}/subgroups?min_access_level=40&per_page=100`,
      ).catch(() => []),
    ]);

    const memberIds = new Set(memberSubgroups.map((sg) => sg.id));
    const maintainerIds = new Set(maintainerSubgroups.map((sg) => sg.id));
    const byId = new Map<number, GitLabApiGroup>();
    for (const sg of allSubgroups) byId.set(sg.id, sg);
    for (const sg of memberSubgroups) {
      if (!byId.has(sg.id)) byId.set(sg.id, sg);
    }
    for (const sg of maintainerSubgroups) {
      if (!byId.has(sg.id)) byId.set(sg.id, sg);
    }

    return [...byId.values()]
      .map((sg): ForgeTeam => {
        const externalId = String(sg.id);
        const privacy =
          sg.visibility === "private"
            ? "secret"
            : sg.visibility === "public"
              ? "visible"
              : "closed";
        const isMaintainer = maintainerIds.has(sg.id);
        const isMember = memberIds.has(sg.id) || isMaintainer;
        const permission = isMaintainer ? "maintain" : isMember ? "push" : "pull";
        return {
          provider: this.kind,
          externalId,
          teamId: `gl_team_${externalId}`,
          orgId: org.orgId,
          slug: sg.path,
          name: sg.name,
          description: sg.description ?? null,
          privacy,
          permission,
          htmlUrl: sg.web_url ?? `${this.webBase}/${sg.full_path}`,
          memberCount: 0,
          repoCount: 0,
          isMember,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  async listTeamMembers(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeOrgMember>> {
    const groupPath = encodeURIComponent(`${orgLogin}/${teamSlug}`);
    const members = await this.apiGet<ReadonlyArray<GitLabApiMember>>(
      accessToken,
      `/groups/${groupPath}/members/all?per_page=100`,
    );
    return members.map((m) => this.mapMember(m));
  }

  async listOrgRepos(
    accessToken: string,
    org: Pick<ForgeOrg, "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeRepo>> {
    const enc = encodeURIComponent(org.login);
    const path = org.isPersonal
      ? `/users/${enc}/projects?per_page=100&order_by=updated_at`
      : `/groups/${enc}/projects?include_subgroups=true&per_page=100&order_by=updated_at`;
    const projects = await this.apiGet<ReadonlyArray<GitLabApiProject>>(accessToken, path);
    return projects.map((item) => this.mapRepo(item));
  }

  async listTeamRepos(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeRepo>> {
    const groupPath = encodeURIComponent(`${orgLogin}/${teamSlug}`);
    const projects = await this.apiGet<ReadonlyArray<GitLabApiProject>>(
      accessToken,
      `/groups/${groupPath}/projects?per_page=100&order_by=updated_at`,
    );
    return projects.map((item) => this.mapRepo(item));
  }
}
