import type { AppEnv } from "../env.ts";

export type AccessPolicyEnv = Pick<
  AppEnv,
  | "WAITLIST_ENABLED"
  | "WAITLIST_ALLOWED_LOGINS"
  | "WAITLIST_ALLOWED_DOMAINS"
  | "WAITLIST_DOMAIN_ORGS"
>;

export type ForgeAccessReason =
  | "allowed_login"
  | "allowed_domain"
  | "waitlist_disabled"
  | "approved_waitlist"
  | "existing_user"
  | "waitlisted";

export interface ForgeAccessDecision {
  readonly allowed: boolean;
  readonly reason: ForgeAccessReason;
  readonly isAppAdmin: boolean;
  readonly matchedDomains: ReadonlyArray<string>;
  readonly mappedOrgLogins: ReadonlyArray<string>;
  readonly restrictToMappedOrgs: boolean;
}

function normalizeToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/^@+/, "");
}

function splitEntries(raw: string | undefined): Array<string> {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function extractEmailDomain(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) return null;
  const domain = trimmed.slice(atIndex + 1);
  if (!domain || domain.startsWith(".") || domain.endsWith(".")) return null;
  return domain;
}

export function isWaitlistEnabled(env: Pick<AccessPolicyEnv, "WAITLIST_ENABLED">): boolean {
  const raw = (env.WAITLIST_ENABLED ?? "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

export function parseAllowedLogins(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const entry of splitEntries(raw)) {
    const clean = normalizeToken(entry);
    if (clean) out.add(clean);
  }
  return out;
}

export function parseAllowedDomains(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const entry of splitEntries(raw)) {
    const clean = normalizeToken(entry);
    if (clean) out.add(clean);
  }
  return out;
}

export function parseDomainOrgMap(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of splitEntries(raw)) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0) continue;
    const domain = normalizeToken(entry.slice(0, eqIndex));
    const orgLogin = normalizeToken(entry.slice(eqIndex + 1));
    if (!domain || !orgLogin) continue;
    out.set(domain, orgLogin);
  }
  return out;
}

export function isWaitlistAppAdmin(
  env: Pick<AccessPolicyEnv, "WAITLIST_ALLOWED_LOGINS">,
  login: string | null | undefined,
): boolean {
  if (!login) return false;
  const normalized = normalizeToken(login);
  if (!normalized) return false;
  return parseAllowedLogins(env.WAITLIST_ALLOWED_LOGINS).has(normalized);
}

export function isDomainMappedOrgLogin(
  env: Pick<AccessPolicyEnv, "WAITLIST_DOMAIN_ORGS">,
  orgLogin: string | null | undefined,
): boolean {
  if (!orgLogin) return false;
  const normalized = normalizeToken(orgLogin);
  if (!normalized) return false;
  const domainOrgMap = parseDomainOrgMap(env.WAITLIST_DOMAIN_ORGS);
  for (const mappedLogin of domainOrgMap.values()) {
    if (mappedLogin === normalized) return true;
  }
  return false;
}

export function evaluateForgeAccess(
  env: AccessPolicyEnv,
  input: {
    readonly login: string;
    readonly verifiedEmails: ReadonlyArray<string>;
    readonly waitlistApproved?: boolean;
    readonly waitlistRevoked?: boolean;
    readonly existingUser?: boolean;
  },
): ForgeAccessDecision {
  const allowedLogins = parseAllowedLogins(env.WAITLIST_ALLOWED_LOGINS);
  const allowedDomains = parseAllowedDomains(env.WAITLIST_ALLOWED_DOMAINS);
  const domainOrgMap = parseDomainOrgMap(env.WAITLIST_DOMAIN_ORGS);

  const normalizedLogin = normalizeToken(input.login);
  const verifiedDomains: Array<string> = [];
  const seenDomains = new Set<string>();
  for (const email of input.verifiedEmails) {
    const domain = extractEmailDomain(email);
    if (!domain || seenDomains.has(domain)) continue;
    seenDomains.add(domain);
    verifiedDomains.push(domain);
  }

  const matchedDomains = verifiedDomains.filter((domain) => allowedDomains.has(domain));

  const mappedOrgsForMatchedDomains: Array<string> = [];
  const seenMatchedOrgs = new Set<string>();
  for (const domain of matchedDomains) {
    const orgLogin = domainOrgMap.get(domain);
    if (orgLogin && !seenMatchedOrgs.has(orgLogin)) {
      seenMatchedOrgs.add(orgLogin);
      mappedOrgsForMatchedDomains.push(orgLogin);
    }
  }

  if (normalizedLogin && allowedLogins.has(normalizedLogin)) {
    const allConfiguredDomainOrgLogins = [...new Set(domainOrgMap.values())];
    return {
      allowed: true,
      reason: "allowed_login",
      isAppAdmin: true,
      matchedDomains,
      mappedOrgLogins: allConfiguredDomainOrgLogins,
      restrictToMappedOrgs: false,
    };
  }

  if (matchedDomains.length > 0) {
    return {
      allowed: true,
      reason: "allowed_domain",
      isAppAdmin: false,
      matchedDomains,
      mappedOrgLogins: mappedOrgsForMatchedDomains,
      restrictToMappedOrgs: mappedOrgsForMatchedDomains.length > 0,
    };
  }

  if (!isWaitlistEnabled(env)) {
    const mappedOrgsForAnyDomain: Array<string> = [];
    const seenAnyOrgs = new Set<string>();
    for (const domain of verifiedDomains) {
      const orgLogin = domainOrgMap.get(domain);
      if (orgLogin && !seenAnyOrgs.has(orgLogin)) {
        seenAnyOrgs.add(orgLogin);
        mappedOrgsForAnyDomain.push(orgLogin);
      }
    }
    return {
      allowed: true,
      reason: "waitlist_disabled",
      isAppAdmin: false,
      matchedDomains,
      mappedOrgLogins: mappedOrgsForAnyDomain,
      restrictToMappedOrgs: false,
    };
  }

  if (input.waitlistApproved === true) {
    return {
      allowed: true,
      reason: "approved_waitlist",
      isAppAdmin: false,
      matchedDomains: [],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    };
  }

  if (input.existingUser === true && input.waitlistRevoked !== true) {
    return {
      allowed: true,
      reason: "existing_user",
      isAppAdmin: false,
      matchedDomains: [],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    };
  }

  return {
    allowed: false,
    reason: "waitlisted",
    isAppAdmin: false,
    matchedDomains: [],
    mappedOrgLogins: [],
    restrictToMappedOrgs: false,
  };
}
