import { verifyIdTokenWithJwks } from "./jwt.ts";
import { generatePkcePair, generateRandomString } from "./pkce.ts";
import { type ComputedBouncerPolicy, computeBouncerPolicy } from "./policy.ts";
import {
  type AddOrgMemberParams,
  type AuthorizationUrlResult,
  type BouncerAuthResult,
  type BouncerClientConfig,
  BouncerError,
  type BouncerIdTokenClaims,
  type BouncerOrgInvitation,
  type BouncerOrgMember,
  type BouncerOrgRolesList,
  type BouncerOrgWithMembership,
  type BouncerOrganization,
  type BouncerRole,
  type BouncerUserOrgEntry,
  type CreateAuthorizationUrlOptions,
  type CreateOrgInvitationParams,
  type CreateOrgParams,
  DEFAULT_BOUNCER_ISSUER,
  type DeviceAuthorizationResponse,
  type ExchangeCodeParams,
  type JwksDocument,
  type OidcDiscoveryDocument,
  type PollDeviceLoginParams,
  type RefreshTokenParams,
  type StartDeviceLoginOptions,
  type TokenResponse,
  type UpdateOrgMemberParams,
  type UpdateOrgParams,
  type UpsertOrgRoleParams,
  type UserInfoResponse,
} from "./types.ts";

function normalizeOrigin(input: string): string {
  const trimmed = input.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BouncerError("invalid_config", `Invalid origin URL: "${input}"`);
  }
  if (parsed.origin !== trimmed) {
    throw new BouncerError(
      "invalid_config",
      `origin must be an exact origin without path or trailing slash (e.g. "${parsed.origin}")`,
    );
  }
  return parsed.origin;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BouncerError("aborted", "Polling aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BouncerError("aborted", "Polling aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class BouncerClient {
  readonly issuer: string;
  readonly origin: string;
  readonly clientId: string;
  readonly redirectUri: string | undefined;
  readonly waitlist: boolean;
  readonly admins: string[];
  readonly allowedDomains: string[];
  readonly waitlistMode: "bouncer" | "app";
  readonly orgs: boolean;
  readonly defaultRole: string | undefined;
  readonly multipleRoles: boolean;
  readonly roles: Record<string, string[]> | undefined;
  readonly offlineAccess: boolean;

  private readonly fetchImpl: typeof fetch;
  private readonly jwksCacheTtlMs: number;
  private jwksCache: { doc: JwksDocument; fetchedAt: number } | null = null;
  private discoveryCache: OidcDiscoveryDocument | null = null;
  private policyPromise: Promise<ComputedBouncerPolicy> | null = null;

  constructor(config: BouncerClientConfig) {
    const rawOrigin = config.origin ?? config.clientId;
    if (!rawOrigin) {
      throw new BouncerError(
        "invalid_config",
        'BouncerClient requires an "origin" (e.g. "https://myapp.com" or "http://127.0.0.1")',
      );
    }

    this.origin = normalizeOrigin(rawOrigin);
    this.clientId = this.origin;
    this.issuer = (config.issuer ?? DEFAULT_BOUNCER_ISSUER).replace(/\/+$/, "");
    this.redirectUri = config.redirectUri;
    this.waitlist = Boolean(config.waitlist);
    this.admins = [...(config.admins ?? [])];
    this.allowedDomains = [...(config.allowedDomains ?? [])];
    this.waitlistMode = config.waitlistMode === "app" ? "app" : "bouncer";
    this.orgs = Boolean(config.orgs);
    this.defaultRole = config.defaultRole;
    this.multipleRoles = Boolean(config.multipleRoles);
    this.roles = config.roles ? { ...config.roles } : undefined;
    this.offlineAccess = Boolean(config.offlineAccess);
    this.fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.jwksCacheTtlMs = config.jwksCacheTtlMs ?? 5 * 60 * 1000;
  }

  getPolicy(): Promise<ComputedBouncerPolicy> {
    if (!this.policyPromise) {
      this.policyPromise = computeBouncerPolicy({
        origin: this.origin,
        waitlist: this.waitlist,
        admins: this.admins,
        allowedDomains: this.allowedDomains,
        waitlistMode: this.waitlistMode,
        orgs: this.orgs,
        ...(this.defaultRole ? { defaultRole: this.defaultRole } : {}),
        multipleRoles: this.multipleRoles,
        ...(this.roles ? { roles: this.roles } : {}),
      });
    }
    return this.policyPromise;
  }

  async getDiscovery(): Promise<OidcDiscoveryDocument> {
    if (this.discoveryCache) return this.discoveryCache;
    const res = await this.fetchImpl(`${this.issuer}/.well-known/openid-configuration`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new BouncerError(
        "discovery_failed",
        `Failed to fetch OpenID configuration (${res.status})`,
        res.status,
      );
    }
    this.discoveryCache = (await res.json()) as OidcDiscoveryDocument;
    return this.discoveryCache;
  }

  async getJwks(forceRefresh = false): Promise<JwksDocument> {
    const now = Date.now();
    if (!forceRefresh && this.jwksCache && now - this.jwksCache.fetchedAt < this.jwksCacheTtlMs) {
      return this.jwksCache.doc;
    }
    const res = await this.fetchImpl(`${this.issuer}/.well-known/jwks.json`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new BouncerError("jwks_failed", `Failed to fetch JWKS (${res.status})`, res.status);
    }
    const doc = (await res.json()) as JwksDocument;
    this.jwksCache = { doc, fetchedAt: now };
    return doc;
  }

  async createAuthorizationUrl(
    options: CreateAuthorizationUrlOptions = {},
  ): Promise<AuthorizationUrlResult> {
    const redirectUri = options.redirectUri ?? this.redirectUri;
    if (!redirectUri) {
      throw new BouncerError(
        "missing_redirect_uri",
        "redirectUri must be set in BouncerClient config or createAuthorizationUrl options",
      );
    }

    const [pkce, policy] = await Promise.all([generatePkcePair(), this.getPolicy()]);
    const state = options.state ?? generateRandomString(24);
    const useOffline = options.offlineAccess ?? this.offlineAccess;
    const scope = useOffline ? "openid offline_access" : "openid";

    const url = new URL(`${this.issuer}/oauth/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", pkce.codeChallenge);
    url.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);
    url.searchParams.set("bouncer_policy", policy.encoded);

    if (options.prompt) url.searchParams.set("prompt", options.prompt);
    if (options.loginHint) url.searchParams.set("login_hint", options.loginHint);
    if (options.maxAge !== undefined) url.searchParams.set("max_age", String(options.maxAge));
    if (options.organizationId) url.searchParams.set("organization_id", options.organizationId);

    return {
      url: url.toString(),
      state,
      codeVerifier: pkce.codeVerifier,
      codeChallenge: pkce.codeChallenge,
      policyHash: policy.policyHash,
    };
  }

  async exchangeCode(params: ExchangeCodeParams): Promise<BouncerAuthResult> {
    const redirectUri = params.redirectUri ?? this.redirectUri;
    if (!redirectUri) {
      throw new BouncerError(
        "missing_redirect_uri",
        "redirectUri must be set in BouncerClient config or exchangeCode params",
      );
    }

    const body = new URLSearchParams();
    body.set("grant_type", "authorization_code");
    body.set("code", params.code);
    body.set("redirect_uri", redirectUri);
    body.set("client_id", this.clientId);
    body.set("code_verifier", params.codeVerifier);

    const tokenRes = await this.postTokenEndpoint(body);
    return this.verifyAndBuildAuthResult(tokenRes, {
      ...(params.maxAge !== undefined ? { maxAge: params.maxAge } : {}),
      ...(params.clockSkewSec !== undefined ? { clockSkewSec: params.clockSkewSec } : {}),
    });
  }

  async refresh(params: RefreshTokenParams): Promise<BouncerAuthResult> {
    const body = new URLSearchParams();
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", params.refreshToken);
    body.set("client_id", this.clientId);
    if (params.organizationId) {
      body.set("organization_id", params.organizationId);
    }

    const tokenRes = await this.postTokenEndpoint(body);
    return this.verifyAndBuildAuthResult(
      tokenRes,
      params.clockSkewSec !== undefined ? { clockSkewSec: params.clockSkewSec } : {},
    );
  }

  async startDeviceLogin(
    options: StartDeviceLoginOptions = {},
  ): Promise<DeviceAuthorizationResponse> {
    const policy = await this.getPolicy();
    const useOffline = options.offlineAccess ?? true;
    const scope = useOffline ? "openid offline_access" : "openid";

    const body = new URLSearchParams();
    body.set("client_id", this.clientId);
    body.set("scope", scope);
    body.set("bouncer_policy", policy.encoded);

    const res = await this.fetchImpl(`${this.issuer}/oauth/device_authorization`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new BouncerError(
        typeof data.error === "string" ? data.error : "device_authorization_failed",
        typeof data.error_description === "string"
          ? data.error_description
          : `Device authorization failed (${res.status})`,
        res.status,
        data,
      );
    }

    return data as unknown as DeviceAuthorizationResponse;
  }

  async pollDeviceLogin(params: PollDeviceLoginParams): Promise<BouncerAuthResult> {
    let intervalMs = Math.max(1, params.intervalSec ?? 2) * 1000;

    while (true) {
      if (params.signal?.aborted) {
        throw new BouncerError("aborted", "Device login polling aborted");
      }

      const body = new URLSearchParams();
      body.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
      body.set("device_code", params.deviceCode);
      body.set("client_id", this.clientId);

      const res = await this.fetchImpl(`${this.issuer}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
        ...(params.signal ? { signal: params.signal } : {}),
      });

      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) {
        return this.verifyAndBuildAuthResult(
          data as unknown as TokenResponse,
          params.clockSkewSec !== undefined ? { clockSkewSec: params.clockSkewSec } : {},
        );
      }

      const errCode = typeof data.error === "string" ? data.error : "token_exchange_failed";
      if (errCode === "authorization_pending") {
        await sleep(intervalMs, params.signal);
        continue;
      }
      if (errCode === "slow_down") {
        intervalMs += 2000;
        await sleep(intervalMs, params.signal);
        continue;
      }

      throw new BouncerError(
        errCode,
        typeof data.error_description === "string"
          ? data.error_description
          : `Device login failed (${res.status})`,
        res.status,
        data,
      );
    }
  }

  async verifyIdToken(
    idToken: string,
    options: { maxAge?: number; clockSkewSec?: number } = {},
  ): Promise<BouncerIdTokenClaims> {
    const [jwks, policy] = await Promise.all([this.getJwks(false), this.getPolicy()]);
    try {
      return await verifyIdTokenWithJwks(idToken, jwks, {
        issuer: this.issuer,
        audience: this.clientId,
        expectedPolicyHash: policy.policyHash,
        expectedAdminHashes: policy.policy.admin_hashes,
        ...(options.maxAge !== undefined ? { maxAge: options.maxAge } : {}),
        ...(options.clockSkewSec !== undefined ? { clockSkewSec: options.clockSkewSec } : {}),
      });
    } catch (err) {
      if (err instanceof BouncerError && err.code === "unknown_kid") {
        const refreshed = await this.getJwks(true);
        return verifyIdTokenWithJwks(idToken, refreshed, {
          issuer: this.issuer,
          audience: this.clientId,
          expectedPolicyHash: policy.policyHash,
          expectedAdminHashes: policy.policy.admin_hashes,
          ...(options.maxAge !== undefined ? { maxAge: options.maxAge } : {}),
          ...(options.clockSkewSec !== undefined ? { clockSkewSec: options.clockSkewSec } : {}),
        });
      }
      throw err;
    }
  }

  async getUserInfo(accessToken: string): Promise<UserInfoResponse> {
    const res = await this.fetchImpl(`${this.issuer}/oauth/userinfo`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new BouncerError(
        "userinfo_failed",
        `Failed to fetch userinfo (${res.status})`,
        res.status,
      );
    }
    return (await res.json()) as UserInfoResponse;
  }

  async revokeToken(token: string): Promise<void> {
    const body = new URLSearchParams();
    body.set("token", token);
    const res = await this.fetchImpl(`${this.issuer}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new BouncerError("revoke_failed", `Failed to revoke token (${res.status})`, res.status);
    }
  }

  async listOrgs(accessToken: string): Promise<BouncerUserOrgEntry[]> {
    const res = await this.apiJson<{ data: BouncerUserOrgEntry[] }>(
      accessToken,
      "GET",
      "/api/v1/orgs",
    );
    return res.data;
  }

  async createOrg(accessToken: string, params: CreateOrgParams): Promise<BouncerOrgWithMembership> {
    return this.apiJson<BouncerOrgWithMembership>(accessToken, "POST", "/api/v1/orgs", params);
  }

  async getOrg(accessToken: string, orgId: string): Promise<BouncerOrgWithMembership> {
    return this.apiJson<BouncerOrgWithMembership>(
      accessToken,
      "GET",
      `/api/v1/orgs/${encodeURIComponent(orgId)}`,
    );
  }

  async updateOrg(
    accessToken: string,
    orgId: string,
    params: UpdateOrgParams,
  ): Promise<BouncerOrganization> {
    return this.apiJson<BouncerOrganization>(
      accessToken,
      "PATCH",
      `/api/v1/orgs/${encodeURIComponent(orgId)}`,
      params,
    );
  }

  async deleteOrg(accessToken: string, orgId: string): Promise<{ deleted: true; id: string }> {
    return this.apiJson<{ deleted: true; id: string }>(
      accessToken,
      "DELETE",
      `/api/v1/orgs/${encodeURIComponent(orgId)}`,
    );
  }

  async listOrgMembers(accessToken: string, orgId: string): Promise<BouncerOrgMember[]> {
    const res = await this.apiJson<{ data: BouncerOrgMember[] }>(
      accessToken,
      "GET",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members`,
    );
    return res.data;
  }

  async addOrgMember(
    accessToken: string,
    orgId: string,
    params: AddOrgMemberParams,
  ): Promise<BouncerOrgMember> {
    return this.apiJson<BouncerOrgMember>(
      accessToken,
      "POST",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members`,
      params,
    );
  }

  async updateOrgMember(
    accessToken: string,
    orgId: string,
    memberId: string,
    params: UpdateOrgMemberParams,
  ): Promise<BouncerOrgMember> {
    return this.apiJson<BouncerOrgMember>(
      accessToken,
      "PATCH",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(memberId)}`,
      params,
    );
  }

  async removeOrgMember(
    accessToken: string,
    orgId: string,
    memberId: string,
  ): Promise<{ deleted: true; id: string }> {
    return this.apiJson<{ deleted: true; id: string }>(
      accessToken,
      "DELETE",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(memberId)}`,
    );
  }

  async listOrgRoles(accessToken: string, orgId: string): Promise<BouncerOrgRolesList> {
    return this.apiJson<BouncerOrgRolesList>(
      accessToken,
      "GET",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/roles`,
    );
  }

  async upsertOrgRole(
    accessToken: string,
    orgId: string,
    params: UpsertOrgRoleParams,
  ): Promise<BouncerRole> {
    return this.apiJson<BouncerRole>(
      accessToken,
      "POST",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/roles`,
      params,
    );
  }

  async deleteOrgRole(
    accessToken: string,
    orgId: string,
    slug: string,
  ): Promise<{ deleted: true; slug: string }> {
    return this.apiJson<{ deleted: true; slug: string }>(
      accessToken,
      "DELETE",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/roles/${encodeURIComponent(slug)}`,
    );
  }

  async listOrgInvitations(accessToken: string, orgId: string): Promise<BouncerOrgInvitation[]> {
    const res = await this.apiJson<{ data: BouncerOrgInvitation[] }>(
      accessToken,
      "GET",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/invitations`,
    );
    return res.data;
  }

  async createOrgInvitation(
    accessToken: string,
    orgId: string,
    params: CreateOrgInvitationParams,
  ): Promise<BouncerOrgInvitation> {
    return this.apiJson<BouncerOrgInvitation>(
      accessToken,
      "POST",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/invitations`,
      params,
    );
  }

  async revokeOrgInvitation(
    accessToken: string,
    orgId: string,
    invitationId: string,
  ): Promise<{ revoked: true; id: string }> {
    return this.apiJson<{ revoked: true; id: string }>(
      accessToken,
      "DELETE",
      `/api/v1/orgs/${encodeURIComponent(orgId)}/invitations/${encodeURIComponent(invitationId)}`,
    );
  }

  private async apiJson<T>(
    accessToken: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await this.fetchImpl(`${this.issuer}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new BouncerError(
        typeof data.error === "string" ? data.error : "api_error",
        typeof data.error_description === "string"
          ? data.error_description
          : `Bouncer API request failed (${res.status})`,
        res.status,
        data,
      );
    }
    return data as unknown as T;
  }

  private async postTokenEndpoint(body: URLSearchParams): Promise<TokenResponse> {
    const res = await this.fetchImpl(`${this.issuer}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new BouncerError(
        typeof data.error === "string" ? data.error : "token_exchange_failed",
        typeof data.error_description === "string"
          ? data.error_description
          : `Token endpoint failed (${res.status})`,
        res.status,
        data,
      );
    }
    return data as unknown as TokenResponse;
  }

  private async verifyAndBuildAuthResult(
    tokenRes: TokenResponse,
    opts: { maxAge?: number; clockSkewSec?: number },
  ): Promise<BouncerAuthResult> {
    const claims = await this.verifyIdToken(tokenRes.id_token, opts);
    const role = typeof claims.role === "string" && claims.role ? claims.role : "member";
    const roles = Array.isArray(claims.roles)
      ? claims.roles.filter((r): r is string => typeof r === "string")
      : [role];
    const permissions = Array.isArray(claims.permissions)
      ? claims.permissions.filter((p): p is string => typeof p === "string")
      : [];
    const orgId = typeof claims.org_id === "string" && claims.org_id ? claims.org_id : undefined;
    const orgName =
      typeof claims.org_name === "string" && claims.org_name ? claims.org_name : undefined;

    return {
      user: {
        sub: claims.sub,
        role,
        roles,
        permissions,
        isAdmin: role === "admin" || roles.includes("admin"),
        waitlisted: Boolean(claims.waitlisted),
        ...(orgId ? { orgId } : {}),
        ...(orgName ? { orgName } : {}),
      },
      claims,
      idToken: tokenRes.id_token,
      accessToken: tokenRes.access_token,
      ...(tokenRes.refresh_token ? { refreshToken: tokenRes.refresh_token } : {}),
      expiresIn: tokenRes.expires_in,
      scope: tokenRes.scope,
    };
  }
}
