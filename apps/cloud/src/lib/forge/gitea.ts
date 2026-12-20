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

export const GITEA_OAUTH_SCOPE = "read:user read:organization write:repository";

const GITEA_PAGE_LIMIT = 50;
const GITEA_MAX_PAGES = 10;

interface ParsedGiteaHost {
  readonly host: string;
  readonly webBase: string;
}

function parseGiteaHost(raw: string | undefined, fallback = "gitea.com"): ParsedGiteaHost {
  const cleaned = (raw ?? "").trim().replace(/\/+$/g, "");
  if (!cleaned) {
    return { host: fallback, webBase: `https://${fallback}` };
  }
  const hasScheme = /^https?:\/\//i.test(cleaned);
  try {
    const parsed = new URL(hasScheme ? cleaned : `https://${cleaned}`);
    const protocol = parsed.protocol.toLowerCase() === "http:" ? "http:" : "https:";
    const host = parsed.host.toLowerCase();
    const basePath = parsed.pathname.replace(/\/+$/g, "");
    return {
      host,
      webBase: `${protocol}//${host}${basePath}`,
    };
  } catch {
    const host =
      cleaned
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/g, "")
        .toLowerCase() || fallback;
    return {
      host,
      webBase: `https://${host}`,
    };
  }
}

function normalizeTeamBaseSlug(name: string, id: number): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `team-${id}`;
}

function buildTeamSlugMap(teams: ReadonlyArray<GiteaApiTeam>): Map<number, string> {
  const sorted = [...teams].sort((a, b) => a.id - b.id);
  const baseSlugs = new Map<number, string>();
  const baseCounts = new Map<string, number>();

  for (const team of sorted) {
    const base = normalizeTeamBaseSlug(team.name, team.id);
    baseSlugs.set(team.id, base);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const resolved = new Map<number, string>();
  const used = new Set<string>();
  for (const team of sorted) {
    const base = baseSlugs.get(team.id) ?? `team-${team.id}`;
    const candidate =
      (baseCounts.get(base) ?? 0) > 1 || used.has(base) ? `${base}-${team.id}` : base;
    used.add(candidate);
    resolved.set(team.id, candidate);
  }

  return resolved;
}

function isOwnerTeam(team: Pick<GiteaApiTeam, "permission" | "name">): boolean {
  const permission = team.permission?.trim().toLowerCase();
  const name = team.name?.trim().toLowerCase();
  return permission === "owner" || name === "owners";
}

function httpErrorStatus(err: unknown): number | undefined {
  return err && typeof err === "object" && "status" in err
    ? (err as { status?: number }).status
    : undefined;
}

interface GiteaTokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly scope?: string;
  readonly error?: string;
  readonly error_description?: string;
}

interface GiteaApiUser {
  readonly id: number;
  readonly login?: string | null;
  readonly username?: string | null;
  readonly full_name?: string | null;
  readonly email?: string | null;
  readonly avatar_url?: string | null;
  readonly html_url?: string | null;
}

interface GiteaApiEmail {
  readonly email: string;
  readonly verified?: boolean;
  readonly primary?: boolean;
}

interface GiteaApiOrg {
  readonly id: number;
  readonly username?: string | null;
  readonly name?: string | null;
  readonly full_name?: string | null;
  readonly description?: string | null;
  readonly avatar_url?: string | null;
}

interface GiteaApiTeam {
  readonly id: number;
  readonly name: string;
  readonly description?: string | null;
  readonly permission?: string | null;
  readonly organization?: {
    readonly id?: number;
    readonly username?: string | null;
    readonly name?: string | null;
  };
}

interface GiteaApiRepo {
  readonly id: number;
  readonly full_name: string;
  readonly name: string;
  readonly owner?: { readonly login?: string | null; readonly username?: string | null };
  readonly default_branch?: string | null;
  readonly private?: boolean;
  readonly html_url?: string | null;
  readonly clone_url?: string | null;
  readonly description?: string | null;
}

export interface GiteaForgeProviderOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly host?: string;
  readonly fetch?: typeof fetch;
}

export class GiteaForgeProvider implements ForgeProvider {
  readonly kind = "gitea" as const;
  readonly displayName = "Gitea";
  readonly host: string;
  readonly gitHttpUsername = "oauth2";

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly webBase: string;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GiteaForgeProviderOptions = {}) {
    const parsed = parseGiteaHost(options.host);
    this.host = parsed.host;
    this.webBase = parsed.webBase;
    this.apiBase = `${this.webBase}/api/v1`;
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
      const err = new Error(`Gitea API GET ${path} failed: HTTP ${res.status}`) as Error & {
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
    maxPages = GITEA_MAX_PAGES,
  ): Promise<ReadonlyArray<T>> {
    const results: T[] = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const pagePath = page === 1 ? path : `${path}${path.includes("?") ? "&" : "?"}page=${page}`;
      const res = await this.fetchImpl(`${this.apiBase}${pagePath}`, {
        headers: this.apiHeaders(accessToken),
      });
      if (!res.ok) {
        const err = new Error(`Gitea API GET ${pagePath} failed: HTTP ${res.status}`) as Error & {
          status?: number;
        };
        err.status = res.status;
        throw err;
      }
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data) || data.length === 0) break;
      results.push(...(data as ReadonlyArray<T>));
      if (data.length < GITEA_PAGE_LIMIT) break;

      const totalCountHeader = res.headers.get("X-Total-Count");
      if (totalCountHeader !== null) {
        const totalCount = Number.parseInt(totalCountHeader, 10);
        if (Number.isFinite(totalCount) && results.length >= totalCount) break;
      }
      const linkHeader = res.headers.get("Link");
      if (linkHeader !== null && !/rel=["']?next["']?/i.test(linkHeader)) {
        break;
      }
    }
    return results;
  }

  private resolveUserLogin(user: Pick<GiteaApiUser, "id" | "login" | "username">): string {
    return user.login?.trim() || user.username?.trim() || String(user.id);
  }

  private resolveOrgLogin(org: Pick<GiteaApiOrg, "username" | "name">): string {
    return org.username?.trim() || org.name?.trim() || "";
  }

  private mapMember(item: GiteaApiUser, role: "admin" | "member"): ForgeOrgMember {
    const externalId = String(item.id);
    const login = this.resolveUserLogin(item);
    return {
      externalId,
      userId: `gt:${externalId}`,
      login,
      displayName: item.full_name?.trim() || login,
      avatarUrl: item.avatar_url ?? null,
      profileUrl: item.html_url || `${this.webBase}/${encodeURIComponent(login)}`,
      role,
    };
  }

  private mapRepo(item: GiteaApiRepo): ForgeRepo {
    const owner =
      item.owner?.login?.trim() ||
      item.owner?.username?.trim() ||
      item.full_name.split("/")[0] ||
      "";
    return {
      id: item.id,
      fullName: item.full_name,
      name: item.name,
      owner,
      defaultBranch: item.default_branch?.trim() || "main",
      isPrivate: Boolean(item.private),
      htmlUrl: item.html_url || `${this.webBase}/${item.full_name}`,
      cloneUrl: item.clone_url || `${this.webBase}/${item.full_name}.git`,
      description: item.description ?? null,
    };
  }

  private async resolveOrgTeam(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<GiteaApiTeam> {
    const encOrg = encodeURIComponent(orgLogin);
    const teams = await this.apiGetPaginated<GiteaApiTeam>(
      accessToken,
      `/orgs/${encOrg}/teams?limit=${GITEA_PAGE_LIMIT}`,
    );
    const slugMap = buildTeamSlugMap(teams);
    const needle = teamSlug.trim().toLowerCase();

    const matched =
      teams.find((t) => slugMap.get(t.id)?.toLowerCase() === needle) ??
      teams.find((t) => String(t.id) === needle || `gt_team_${t.id}` === needle) ??
      teams.find(
        (t) =>
          normalizeTeamBaseSlug(t.name, t.id) === needle || t.name.trim().toLowerCase() === needle,
      );

    if (!matched) {
      const err = new Error(`Gitea team "${teamSlug}" not found in org "${orgLogin}"`) as Error & {
        status?: number;
      };
      err.status = 404;
      throw err;
    }
    return matched;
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
      membersUrl: isPersonal || !clean ? orgUrl : `${this.webBase}/org/${encoded}/members`,
      teamsUrl: isPersonal || !clean ? orgUrl : `${this.webBase}/org/${encoded}/teams`,
    };
  }

  buildAuthorizeUrl(params: ForgeAuthorizeParams): string {
    if (!this.clientId) {
      throw new Error("GITEA_CLIENT_ID is not configured.");
    }
    if (!this.clientSecret) {
      throw new Error("GITEA_CLIENT_SECRET is not configured.");
    }
    const url = new URL(`${this.webBase}/login/oauth/authorize`);
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", GITEA_OAUTH_SCOPE);
    url.searchParams.set("state", params.state);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  async exchangeCode(params: ForgeExchangeCodeParams): Promise<ForgeTokenSet> {
    if (!this.clientId) {
      throw new Error("GITEA_CLIENT_ID is not configured.");
    }
    if (!this.clientSecret) {
      throw new Error("GITEA_CLIENT_SECRET is not configured.");
    }
    const form = new URLSearchParams({
      grant_type: "authorization_code",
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
    const data = (await res.json().catch(() => ({}))) as GiteaTokenResponse;
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(
        `Gitea OAuth token exchange failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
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
      throw new Error("GITEA_CLIENT_ID is not configured.");
    }
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.clientId,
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
    const data = (await res.json().catch(() => ({}))) as GiteaTokenResponse;
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(
        `Gitea OAuth token refresh failed: ${data.error_description || data.error || `HTTP ${res.status}`}`,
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
      this.apiGet<GiteaApiUser>(accessToken, "/user"),
      this.apiGet<ReadonlyArray<GiteaApiEmail>>(accessToken, "/user/emails").catch(
        () => [] as ReadonlyArray<GiteaApiEmail>,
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
    const login = this.resolveUserLogin(data);
    return {
      provider: this.kind,
      externalId,
      userId: `gt:${externalId}`,
      login,
      displayName: data.full_name?.trim() || login,
      email,
      verifiedEmails,
      avatarUrl: data.avatar_url ?? null,
      profileUrl: data.html_url || `${this.webBase}/${encodeURIComponent(login)}`,
    };
  }

  async getOrgByLogin(orgLogin: string, accessToken: string): Promise<ForgeOrg | null> {
    const clean = orgLogin.trim();
    if (!clean) return null;
    const path = `/orgs/${encodeURIComponent(clean)}`;
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      headers: this.apiHeaders(accessToken),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(`Gitea API GET ${path} failed: HTTP ${res.status}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    const data = (await res.json()) as GiteaApiOrg;
    const login = this.resolveOrgLogin(data);
    if (!data?.id || !login) return null;
    const externalId = String(data.id);
    return {
      provider: this.kind,
      externalId,
      orgId: `gt_org_${externalId}`,
      slug: normalizePersonalOrgSlug(login),
      login,
      name: data.full_name?.trim() || login,
      description: data.description ?? null,
      avatarUrl: data.avatar_url ?? null,
      htmlUrl: `${this.webBase}/${encodeURIComponent(login)}`,
      isPersonal: false,
      role: "member",
    };
  }

  async listUserOrgs(accessToken: string, user: ForgeUser): Promise<ReadonlyArray<ForgeOrg>> {
    const [rawOrgs, userTeams] = await Promise.all([
      this.apiGetPaginated<GiteaApiOrg>(accessToken, `/user/orgs?limit=${GITEA_PAGE_LIMIT}`),
      this.apiGetPaginated<GiteaApiTeam>(
        accessToken,
        `/user/teams?limit=${GITEA_PAGE_LIMIT}`,
      ).catch(() => [] as ReadonlyArray<GiteaApiTeam>),
    ]);

    const ownerOrgIds = new Set<string>();
    const ownerOrgLogins = new Set<string>();
    for (const team of userTeams) {
      if (!isOwnerTeam(team)) continue;
      if (team.organization?.id !== undefined) {
        ownerOrgIds.add(String(team.organization.id));
      }
      const orgLogin = team.organization?.username?.trim() || team.organization?.name?.trim() || "";
      if (orgLogin) {
        ownerOrgLogins.add(orgLogin.toLowerCase());
      }
    }

    const orgs: ForgeOrg[] = [];
    const seen = new Set<string>();
    for (const item of rawOrgs) {
      const login = this.resolveOrgLogin(item);
      if (!item?.id || !login) continue;
      const externalId = String(item.id);
      const orgId = `gt_org_${externalId}`;
      if (seen.has(orgId)) continue;
      seen.add(orgId);
      const isAdmin = ownerOrgIds.has(externalId) || ownerOrgLogins.has(login.toLowerCase());
      orgs.push({
        provider: this.kind,
        externalId,
        orgId,
        slug: normalizePersonalOrgSlug(login),
        login,
        name: item.full_name?.trim() || login,
        description: item.description ?? null,
        avatarUrl: item.avatar_url ?? null,
        htmlUrl: `${this.webBase}/${encodeURIComponent(login)}`,
        isPersonal: false,
        role: isAdmin ? "admin" : "member",
      });
    }

    // Personal workspace always comes last so shared orgs take priority.
    orgs.push({
      provider: this.kind,
      externalId: user.externalId,
      orgId: `gt_user_${user.externalId}`,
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
    let roleRestricted = false;

    const [allMembers, orgTeams] = await Promise.all([
      this.apiGetPaginated<GiteaApiUser>(
        accessToken,
        `/orgs/${encOrg}/members?limit=${GITEA_PAGE_LIMIT}`,
      ),
      this.apiGetPaginated<GiteaApiTeam>(
        accessToken,
        `/orgs/${encOrg}/teams?limit=${GITEA_PAGE_LIMIT}`,
      ).catch((err: unknown) => {
        const status = httpErrorStatus(err);
        if (status === 403 || status === 404) {
          roleRestricted = true;
          return [] as ReadonlyArray<GiteaApiTeam>;
        }
        throw err;
      }),
    ]);

    const ownerTeams = orgTeams.filter(isOwnerTeam);
    const ownerMemberBatches = await Promise.all(
      ownerTeams.map((team) =>
        this.apiGetPaginated<GiteaApiUser>(
          accessToken,
          `/teams/${team.id}/members?limit=${GITEA_PAGE_LIMIT}`,
        ).catch((err: unknown) => {
          const status = httpErrorStatus(err);
          if (status === 403 || status === 404) {
            roleRestricted = true;
            return [] as ReadonlyArray<GiteaApiUser>;
          }
          throw err;
        }),
      ),
    );

    const ownerMembers = ownerMemberBatches.flat();
    const ownerIds = new Set(ownerMembers.map((m) => String(m.id)));
    const byId = new Map<string, ForgeOrgMember>();

    for (const member of allMembers) {
      const externalId = String(member.id);
      const mapped = this.mapMember(member, ownerIds.has(externalId) ? "admin" : "member");
      byId.set(externalId, roleRestricted ? { ...mapped, roleUnknown: true } : mapped);
    }
    for (const owner of ownerMembers) {
      const externalId = String(owner.id);
      if (!byId.has(externalId)) {
        byId.set(externalId, this.mapMember(owner, "admin"));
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
      this.apiGetPaginated<GiteaApiTeam>(
        accessToken,
        `/orgs/${encOrg}/teams?limit=${GITEA_PAGE_LIMIT}`,
      ).catch(() => [] as ReadonlyArray<GiteaApiTeam>),
      this.apiGetPaginated<GiteaApiTeam>(
        accessToken,
        `/user/teams?limit=${GITEA_PAGE_LIMIT}`,
      ).catch(() => [] as ReadonlyArray<GiteaApiTeam>),
    ]);

    const matchingUserTeams = userTeams.filter((team) => {
      const login = team.organization?.username?.trim() || team.organization?.name?.trim() || "";
      return login.toLowerCase() === orgLoginLower;
    });
    const userTeamIds = new Set(matchingUserTeams.map((t) => String(t.id)));

    const merged = new Map<string, GiteaApiTeam>();
    for (const team of orgTeams) {
      merged.set(String(team.id), team);
    }
    for (const team of matchingUserTeams) {
      const key = String(team.id);
      if (!merged.has(key)) {
        merged.set(key, team);
      }
    }

    const mergedList = [...merged.values()];
    const slugMap = buildTeamSlugMap(mergedList);

    return mergedList
      .map((team): ForgeTeam => {
        const externalId = String(team.id);
        const slug = slugMap.get(team.id) ?? normalizeTeamBaseSlug(team.name, team.id);
        return {
          provider: this.kind,
          externalId,
          teamId: `gt_team_${externalId}`,
          orgId: org.orgId,
          slug,
          name: team.name,
          description: team.description ?? null,
          privacy: "closed",
          permission: team.permission ?? null,
          htmlUrl: `${this.webBase}/org/${encOrg}/teams/${encodeURIComponent(team.name)}`,
          memberCount: 0,
          repoCount: 0,
          isMember: userTeamIds.has(externalId),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  async listTeamMembers(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeOrgMember>> {
    const team = await this.resolveOrgTeam(accessToken, orgLogin, teamSlug);
    const members = await this.apiGetPaginated<GiteaApiUser>(
      accessToken,
      `/teams/${team.id}/members?limit=${GITEA_PAGE_LIMIT}`,
    );
    const role = isOwnerTeam(team) ? "admin" : "member";
    return members.map((m) => this.mapMember(m, role));
  }

  async listOrgRepos(
    accessToken: string,
    org: Pick<ForgeOrg, "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeRepo>> {
    if (org.isPersonal) {
      const repos = await this.apiGetPaginated<GiteaApiRepo>(
        accessToken,
        `/user/repos?limit=${GITEA_PAGE_LIMIT}`,
      );
      const targetOwner = org.login.toLowerCase();
      return repos
        .filter((repo) => {
          const owner =
            repo.owner?.login?.trim() ||
            repo.owner?.username?.trim() ||
            repo.full_name.split("/")[0] ||
            "";
          return owner.toLowerCase() === targetOwner;
        })
        .map((item) => this.mapRepo(item));
    }

    const repos = await this.apiGetPaginated<GiteaApiRepo>(
      accessToken,
      `/orgs/${encodeURIComponent(org.login)}/repos?limit=${GITEA_PAGE_LIMIT}`,
    );
    return repos.map((item) => this.mapRepo(item));
  }

  async listTeamRepos(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeRepo>> {
    const team = await this.resolveOrgTeam(accessToken, orgLogin, teamSlug);
    const repos = await this.apiGetPaginated<GiteaApiRepo>(
      accessToken,
      `/teams/${team.id}/repos?limit=${GITEA_PAGE_LIMIT}`,
    );
    return repos.map((item) => this.mapRepo(item));
  }
}
