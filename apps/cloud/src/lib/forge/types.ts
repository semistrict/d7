export type ForgeKind = "github" | "gitlab" | "gitea";

export interface ForgeTokenSet {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: number;
  readonly refreshExpiresAt: number;
  readonly scope: string;
}

export interface ForgeUser {
  readonly provider: ForgeKind;
  readonly externalId: string;
  /** Canonical Dockyard user ID: `gh:${id}` for GitHub, `gl:${id}` for GitLab, `gt:${id}` for Gitea. */
  readonly userId: string;
  readonly login: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
  readonly avatarUrl: string | null;
  readonly profileUrl: string;
}

export interface ForgeOrg {
  readonly provider: ForgeKind;
  readonly externalId: string;
  /** Canonical Dockyard org ID: `gh_org_${id}` / `gh_user_${id}`, `gl_group_${id}` / `gl_user_${id}`, or `gt_org_${id}` / `gt_user_${id}`. */
  readonly orgId: string;
  readonly slug: string;
  readonly login: string;
  readonly name: string;
  readonly description: string | null;
  readonly avatarUrl: string | null;
  readonly htmlUrl: string;
  readonly isPersonal: boolean;
  readonly role: "admin" | "member";
}

export interface ForgeOrgMember {
  readonly externalId: string;
  readonly userId: string;
  readonly login: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly profileUrl: string;
  readonly role: "admin" | "member";
  /** True when the Forge API could not authoritatively report org roles (e.g. 403/404 on admin query). */
  readonly roleUnknown?: boolean;
}

export interface ForgeTeam {
  readonly provider: ForgeKind;
  readonly externalId: string;
  /** Canonical Dockyard team ID: `gh_team_${id}` / `gl_team_${id}` / `gt_team_${id}`. */
  readonly teamId: string;
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly privacy: "closed" | "secret" | "visible";
  readonly permission: string | null;
  readonly htmlUrl: string;
  readonly memberCount: number;
  readonly repoCount: number;
  readonly isMember: boolean;
  readonly memberUserIds?: ReadonlyArray<string>;
  readonly memberLogins?: ReadonlyArray<string>;
}

export interface ForgeRepo {
  readonly id: string | number;
  readonly fullName: string;
  readonly name: string;
  readonly owner: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly htmlUrl: string;
  readonly cloneUrl: string;
  readonly description: string | null;
}

export interface ForgeInfo {
  readonly kind: ForgeKind;
  readonly displayName: string;
  readonly host: string;
  readonly orgUrl: string;
  readonly membersUrl: string;
  readonly teamsUrl: string;
}

export interface ForgeAuthorizeParams {
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
}

export interface ForgeExchangeCodeParams {
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
}

export interface ForgeProvider {
  readonly kind: ForgeKind;
  readonly displayName: string;
  readonly host: string;
  readonly gitHttpUsername: string;
  buildOrgUrls(orgLogin: string, isPersonal: boolean): ForgeInfo;
  buildAuthorizeUrl(params: ForgeAuthorizeParams): string;
  exchangeCode(params: ForgeExchangeCodeParams): Promise<ForgeTokenSet>;
  refreshToken(refreshToken: string): Promise<ForgeTokenSet>;
  getCurrentUser(accessToken: string): Promise<ForgeUser>;
  getOrgByLogin(orgLogin: string, accessToken: string): Promise<ForgeOrg | null>;
  listUserOrgs(accessToken: string, user: ForgeUser): Promise<ReadonlyArray<ForgeOrg>>;
  listOrgMembers(
    accessToken: string,
    org: Pick<ForgeOrg, "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeOrgMember>>;
  listOrgTeams(
    accessToken: string,
    org: Pick<ForgeOrg, "orgId" | "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeTeam>>;
  listTeamMembers(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeOrgMember>>;
  listOrgRepos(
    accessToken: string,
    org: Pick<ForgeOrg, "login" | "isPersonal">,
  ): Promise<ReadonlyArray<ForgeRepo>>;
  listTeamRepos(
    accessToken: string,
    orgLogin: string,
    teamSlug: string,
  ): Promise<ReadonlyArray<ForgeRepo>>;
}
