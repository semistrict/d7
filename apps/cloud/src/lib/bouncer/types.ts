export const DEFAULT_BOUNCER_ISSUER = "https://bouncer.semistrict.com";

export type BouncerMetadata = Record<string, string | number | boolean | null>;

export interface PublicJwk extends JsonWebKey {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid?: string;
  alg?: string;
  use?: string;
}

export interface JwksDocument {
  keys: PublicJwk[];
}

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
  userinfo_endpoint: string;
  jwks_uri: string;
  revocation_endpoint: string;
  response_types_supported: string[];
  grant_types_supported?: string[];
  subject_types_supported: string[];
  id_token_signing_alg_values_supported: string[];
  scopes_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  code_challenge_methods_supported: string[];
  claims_supported: string[];
}

export interface BouncerIdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat: number;
  auth_time?: number;
  nonce?: string;
  role: string;
  roles?: string[];
  permissions?: string[];
  waitlisted?: boolean;
  org_id?: string;
  org_name?: string;
  policy_hash: string;
  admin_hash?: string;
  [key: string]: unknown;
}

export interface BouncerUser {
  sub: string;
  role: string;
  roles: string[];
  permissions: string[];
  isAdmin: boolean;
  waitlisted?: boolean;
  orgId?: string;
  orgName?: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  id_token: string;
  refresh_token?: string;
}

export interface BouncerAuthResult {
  user: BouncerUser;
  claims: BouncerIdTokenClaims;
  idToken: string;
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scope: string;
}

export interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export interface UserInfoResponse {
  sub: string;
  role: string;
  roles: string[];
  permissions: string[];
  waitlisted?: boolean;
  org_id?: string;
  org_name?: string;
  policy_hash: string;
}

export interface BouncerClientConfig {
  origin?: string;
  clientId?: string;
  redirectUri?: string;
  waitlist?: boolean;
  admins?: string[];
  allowedDomains?: string[];
  waitlistMode?: "bouncer" | "app";
  orgs?: boolean;
  defaultRole?: string;
  multipleRoles?: boolean;
  roles?: Record<string, string[]>;
  offlineAccess?: boolean;
  issuer?: string;
  fetch?: typeof fetch;
  jwksCacheTtlMs?: number;
}

export interface CreateAuthorizationUrlOptions {
  redirectUri?: string;
  offlineAccess?: boolean;
  state?: string;
  prompt?: "login";
  loginHint?: string;
  maxAge?: number;
  organizationId?: string;
}

export interface AuthorizationUrlResult {
  url: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  policyHash: string;
}

export interface ExchangeCodeParams {
  code: string;
  codeVerifier: string;
  redirectUri?: string;
  maxAge?: number;
  clockSkewSec?: number;
}

export interface RefreshTokenParams {
  refreshToken: string;
  organizationId?: string;
  clockSkewSec?: number;
}

export interface StartDeviceLoginOptions {
  offlineAccess?: boolean;
}

export interface PollDeviceLoginParams {
  deviceCode: string;
  intervalSec?: number;
  signal?: AbortSignal;
  clockSkewSec?: number;
}

export type OrgMembershipStatus = "active" | "inactive" | "pending";

export interface BouncerOrganization {
  object: "organization";
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  metadata: BouncerMetadata;
  created_at: number;
  updated_at: number;
}

export interface BouncerOrgMembershipSummary {
  object: "organization_membership";
  id: string;
  organization_id: string;
  status: OrgMembershipStatus;
  role: { slug: string };
  roles: Array<{ slug: string }>;
  permissions?: string[];
  custom_attributes?: BouncerMetadata;
}

export interface BouncerUserOrgEntry {
  organization: BouncerOrganization;
  membership: BouncerOrgMembershipSummary;
}

export interface BouncerOrgWithMembership extends BouncerOrganization {
  membership: BouncerOrgMembershipSummary | null;
}

export interface BouncerOrgMember {
  object: "organization_membership";
  id: string;
  organization_id: string;
  user_sub: string | null;
  status: OrgMembershipStatus;
  role: { slug: string };
  roles: Array<{ slug: string }>;
  permissions: string[];
  custom_attributes: BouncerMetadata;
  created_at: number;
  updated_at: number;
}

export interface BouncerRole {
  object: "role";
  slug: string;
  name: string;
  description?: string | null;
  type: "environment" | "organization";
  is_default?: boolean;
  permissions: string[];
  created_at?: number;
  updated_at?: number;
}

export interface BouncerOrgRolesList {
  default_role: string;
  multiple_roles: boolean;
  roles: BouncerRole[];
}

export interface BouncerOrgInvitation {
  object: "invitation";
  id: string;
  organization_id: string;
  invited_hint: string;
  role_slug: string;
  role_slugs: string[];
  state: "pending" | "accepted" | "revoked" | "expired";
  accept_invitation_url?: string;
  expires_at: number;
  created_at: number;
  accepted_at: number | null;
}

export interface CreateOrgParams {
  name: string;
  slug?: string;
  domains?: string[];
  auto_join_domains?: boolean;
  metadata?: BouncerMetadata;
}

export interface UpdateOrgParams {
  name?: string;
  slug?: string;
  domains?: string[];
  auto_join_domains?: boolean;
  metadata?: BouncerMetadata;
}

export interface AddOrgMemberParams {
  email: string;
  role_slug?: string;
  role_slugs?: string[];
  status?: OrgMembershipStatus;
  custom_attributes?: BouncerMetadata;
}

export interface UpdateOrgMemberParams {
  role_slug?: string;
  role_slugs?: string[];
  status?: OrgMembershipStatus;
  custom_attributes?: BouncerMetadata;
}

export interface UpsertOrgRoleParams {
  slug: string;
  name?: string;
  description?: string | null;
  permissions: string[];
}

export interface CreateOrgInvitationParams {
  email: string;
  role_slug?: string;
  role_slugs?: string[];
  expires_in_days?: number;
  send_email?: boolean;
}

export class BouncerError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly details: unknown;

  constructor(code: string, message: string, status?: number, details?: unknown) {
    super(message);
    this.name = "BouncerError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
