import { describe, expect, it, vi } from "vite-plus/test";
import type { AppEnv } from "../env.ts";
import {
  evaluateForgeAccess,
  isDomainMappedOrgLogin,
  isWaitlistAppAdmin,
  isWaitlistEnabled,
  parseAllowedDomains,
  parseAllowedLogins,
  parseDomainOrgMap,
} from "./access-policy.ts";
import { resolveEffectiveForgeOrgs } from "./forge/sync.ts";
import type { ForgeOrg, ForgeProvider, ForgeUser } from "./forge/types.ts";

describe("access-policy", () => {
  it("defaults to waitlist disabled and allows everyone when unset", () => {
    expect(isWaitlistEnabled({})).toBe(false);
    expect(isWaitlistEnabled({ WAITLIST_ENABLED: "false" })).toBe(false);
    expect(isWaitlistEnabled({ WAITLIST_ENABLED: "0" })).toBe(false);
    expect(isWaitlistEnabled({ WAITLIST_ENABLED: "true" })).toBe(true);
    expect(isWaitlistEnabled({ WAITLIST_ENABLED: "1" })).toBe(true);
    expect(isWaitlistEnabled({ WAITLIST_ENABLED: "YES" })).toBe(true);

    const decision = evaluateForgeAccess(
      {},
      {
        login: "carol",
        verifiedEmails: ["carol@personal.example"],
      },
    );
    expect(decision).toEqual({
      allowed: true,
      reason: "waitlist_disabled",
      isAppAdmin: false,
      matchedDomains: [],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    });
  });

  it("parses logins, domains, and domain-to-org mappings case-insensitively with optional leading @", () => {
    expect([...parseAllowedLogins(" @Alice, BOB \n @charlie ")]).toEqual([
      "alice",
      "bob",
      "charlie",
    ]);
    expect([...parseAllowedDomains("@Acme.Example, PARTNER.EXAMPLE")]).toEqual([
      "acme.example",
      "partner.example",
    ]);
    expect([
      ...parseDomainOrgMap(" @Acme.Example=@Acme-Org, partner.example=partner-org invalid =bad x="),
    ]).toEqual([
      ["acme.example", "acme-org"],
      ["partner.example", "partner-org"],
    ]);

    const env = {
      WAITLIST_ALLOWED_LOGINS: "@Alice",
      WAITLIST_DOMAIN_ORGS: "@Acme.Example=Acme-Org",
    };
    expect(isWaitlistAppAdmin(env, "alice")).toBe(true);
    expect(isWaitlistAppAdmin(env, "@ALICE")).toBe(true);
    expect(isWaitlistAppAdmin(env, "bob")).toBe(false);
    expect(isDomainMappedOrgLogin(env, "acme-org")).toBe(true);
    expect(isDomainMappedOrgLogin(env, "ACME-ORG")).toBe(true);
    expect(isDomainMappedOrgLogin(env, "other-org")).toBe(false);
  });

  it("evaluates waitlist-enabled access for allowed logins, allowed domains, approved users, and waitlisted users", () => {
    const env = {
      WAITLIST_ENABLED: "true",
      WAITLIST_ALLOWED_LOGINS: "@Alice",
      WAITLIST_ALLOWED_DOMAINS: "@acme.example, partner.example",
      WAITLIST_DOMAIN_ORGS: "acme.example=acme-org",
    };

    expect(
      evaluateForgeAccess(env, {
        login: "ALICE",
        verifiedEmails: ["alice@personal.example"],
      }),
    ).toEqual({
      allowed: true,
      reason: "allowed_login",
      isAppAdmin: true,
      matchedDomains: [],
      mappedOrgLogins: ["acme-org"],
      restrictToMappedOrgs: false,
    });

    expect(
      evaluateForgeAccess(env, {
        login: "bob",
        verifiedEmails: ["Bob@ACME.EXAMPLE"],
      }),
    ).toEqual({
      allowed: true,
      reason: "allowed_domain",
      isAppAdmin: false,
      matchedDomains: ["acme.example"],
      mappedOrgLogins: ["acme-org"],
      restrictToMappedOrgs: true,
    });

    expect(
      evaluateForgeAccess(env, {
        login: "carol",
        verifiedEmails: ["carol@partner.example"],
      }),
    ).toEqual({
      allowed: true,
      reason: "allowed_domain",
      isAppAdmin: false,
      matchedDomains: ["partner.example"],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    });

    expect(
      evaluateForgeAccess(env, {
        login: "dave",
        verifiedEmails: ["dave@other.example"],
      }),
    ).toEqual({
      allowed: false,
      reason: "waitlisted",
      isAppAdmin: false,
      matchedDomains: [],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    });

    expect(
      evaluateForgeAccess(env, {
        login: "dave",
        verifiedEmails: [],
        waitlistApproved: true,
      }),
    ).toEqual({
      allowed: true,
      reason: "approved_waitlist",
      isAppAdmin: false,
      matchedDomains: [],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    });
  });

  it("prevents subdomain and suffix spoofing on verified email domains", () => {
    const env = {
      WAITLIST_ENABLED: "true",
      WAITLIST_ALLOWED_DOMAINS: "acme.example",
      WAITLIST_DOMAIN_ORGS: "acme.example=acme-org",
    };

    for (const spoofed of [
      "bob@evil-acme.example",
      "bob@sub.acme.example",
      "bob@acme.example.evil.test",
      "bob@notacme.example",
      "acme.example",
      "bob@@acme.example",
    ]) {
      const decision = evaluateForgeAccess(env, {
        login: "bob",
        verifiedEmails: [spoofed],
      });
      expect(decision.allowed, `expected ${spoofed} to be waitlisted`).toBe(false);
      expect(decision.reason).toBe("waitlisted");
    }
  });
});

describe("resolveEffectiveForgeOrgs", () => {
  const baseUser: ForgeUser = {
    provider: "github",
    externalId: "42",
    userId: "gh:42",
    login: "bob",
    displayName: "Bob",
    email: "bob@acme.example",
    verifiedEmails: ["bob@acme.example"],
    avatarUrl: null,
    profileUrl: "https://github.com/bob",
  };

  const personalOrg: ForgeOrg = {
    provider: "github",
    externalId: "42",
    orgId: "gh_user_42",
    slug: "bob",
    login: "bob",
    name: "Bob",
    description: "Personal workspace",
    avatarUrl: null,
    htmlUrl: "https://github.com/bob",
    isPersonal: true,
    role: "admin",
  };

  const sharedOrg: ForgeOrg = {
    provider: "github",
    externalId: "700",
    orgId: "gh_org_700",
    slug: "acme-org",
    login: "acme-org",
    name: "Acme Org",
    description: "Shared org",
    avatarUrl: null,
    htmlUrl: "https://github.com/acme-org",
    isPersonal: false,
    role: "member",
  };

  function makeMockForge(overrides: {
    liveOrgs: ReadonlyArray<ForgeOrg>;
    orgByLogin?: (login: string) => Promise<ForgeOrg | null>;
  }): ForgeProvider {
    return {
      kind: "github",
      displayName: "GitHub",
      host: "github.com",
      gitHttpUsername: "x-access-token",
      buildOrgUrls: (orgLogin) => ({
        kind: "github",
        displayName: "GitHub",
        host: "github.com",
        orgUrl: `https://github.com/${orgLogin}`,
        membersUrl: `https://github.com/orgs/${orgLogin}/people`,
        teamsUrl: `https://github.com/orgs/${orgLogin}/teams`,
      }),
      buildAuthorizeUrl: vi.fn(),
      exchangeCode: vi.fn(),
      refreshToken: vi.fn(),
      getCurrentUser: vi.fn(),
      getOrgByLogin: vi.fn(async (login) =>
        overrides.orgByLogin ? overrides.orgByLogin(login) : null,
      ),
      listUserOrgs: vi.fn(async () => overrides.liveOrgs),
      listOrgMembers: vi.fn(),
      listOrgTeams: vi.fn(),
      listTeamMembers: vi.fn(),
      listOrgRepos: vi.fn(),
      listTeamRepos: vi.fn(),
    };
  }

  function makeMockEnv(regOrgBySlug: Record<string, unknown> = {}): AppEnv {
    return {
      ORG_REGISTRY_DO: {
        getByName: () => ({
          getOrgBySlug: vi.fn(async (slug: string) => regOrgBySlug[slug] ?? null),
        }),
      },
    } as unknown as AppEnv;
  }

  it("restricts domain-matched colleagues to only their mapped shared org", async () => {
    const forge = makeMockForge({
      liveOrgs: [personalOrg],
      orgByLogin: async (login) => (login === "acme-org" ? sharedOrg : null),
    });

    const orgs = await resolveEffectiveForgeOrgs({
      env: makeMockEnv(),
      forge,
      user: baseUser,
      accessToken: "tok",
      accessDecision: {
        allowed: true,
        reason: "allowed_domain",
        isAppAdmin: false,
        matchedDomains: ["acme.example"],
        mappedOrgLogins: ["acme-org"],
        restrictToMappedOrgs: true,
      },
    });

    expect(orgs).toHaveLength(1);
    expect(orgs[0]).toMatchObject({
      orgId: "gh_org_700",
      login: "acme-org",
      isPersonal: false,
      role: "member",
    });
  });

  it("merges mapped orgs as admin with live orgs without duplicates for allowed_login admins", async () => {
    const otherOrg: ForgeOrg = {
      ...sharedOrg,
      externalId: "701",
      orgId: "gh_org_701",
      slug: "side-project",
      login: "side-project",
      name: "Side Project",
      role: "admin",
    };
    const forge = makeMockForge({
      liveOrgs: [sharedOrg, otherOrg, personalOrg],
    });

    const orgs = await resolveEffectiveForgeOrgs({
      env: makeMockEnv(),
      forge,
      user: { ...baseUser, login: "alice" },
      accessToken: "tok",
      accessDecision: {
        allowed: true,
        reason: "allowed_login",
        isAppAdmin: true,
        matchedDomains: [],
        mappedOrgLogins: ["acme-org"],
        restrictToMappedOrgs: false,
      },
    });

    expect(orgs.map((o) => o.orgId)).toEqual(["gh_org_700", "gh_org_701", "gh_user_42"]);
    expect(orgs[0]?.role).toBe("admin");
  });

  it("falls back to OrgRegistryDO slug lookup if getOrgByLogin fails", async () => {
    const forge = makeMockForge({
      liveOrgs: [personalOrg],
      orgByLogin: async () => {
        throw new Error("GitHub unavailable");
      },
    });

    const env = makeMockEnv({
      "acme-org": {
        orgId: "gh_org_700",
        slug: "acme-org",
        name: "Acme Org",
        isPersonal: false,
        ownerUserId: "gh:1",
        createdAt: 1,
        updatedAt: 1,
      },
    });

    const orgs = await resolveEffectiveForgeOrgs({
      env,
      forge,
      user: baseUser,
      accessToken: "tok",
      accessDecision: {
        allowed: true,
        reason: "allowed_domain",
        isAppAdmin: false,
        matchedDomains: ["acme.example"],
        mappedOrgLogins: ["acme-org"],
        restrictToMappedOrgs: true,
      },
    });

    expect(orgs).toHaveLength(1);
    expect(orgs[0]).toMatchObject({
      orgId: "gh_org_700",
      slug: "acme-org",
      login: "acme-org",
      role: "member",
    });
  });
});
