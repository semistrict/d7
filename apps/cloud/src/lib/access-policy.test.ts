import { describe, expect, it, vi } from "vite-plus/test";
import cloudflareConfig from "../../cloudflare.config.ts";
import type { AppEnv } from "../env.ts";
import { createDurableObjectState } from "../testing/durableObject.ts";
import {
  evaluateForgeAccess,
  isDomainMappedOrgLogin,
  isWaitlistAppAdmin,
  isWaitlistEnabled,
  parseAllowedDomains,
  parseAllowedLogins,
  parseDomainOrgMap,
} from "./access-policy.ts";
import { resolveEffectiveForgeOrgs, resolveUserForgeAccess } from "./forge/sync.ts";
import type { ForgeOrg, ForgeProvider, ForgeUser } from "./forge/types.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- cloudflare:workers is a Workers runtime virtual module unavailable in Node tests
vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { UserProfileDO } = await import("../durable-objects/user-profile-do.ts");
const { UserRegistryDO } = await import("../durable-objects/user-registry-do.ts");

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

    expect(
      evaluateForgeAccess(env, {
        login: "eve",
        verifiedEmails: ["eve@other.example"],
        existingUser: true,
      }),
    ).toEqual({
      allowed: true,
      reason: "existing_user",
      isAppAdmin: false,
      matchedDomains: [],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    });

    expect(
      evaluateForgeAccess(env, {
        login: "eve",
        verifiedEmails: ["eve@other.example"],
        existingUser: true,
        waitlistRevoked: true,
      }),
    ).toEqual({
      allowed: false,
      reason: "waitlisted",
      isAppAdmin: false,
      matchedDomains: [],
      mappedOrgLogins: [],
      restrictToMappedOrgs: false,
    });
  });

  it("configures production Worker env vars to allow only semistrict and @langchain.dev for new signups", () => {
    const resolveConfig = cloudflareConfig as unknown as (ctx: { mode?: string }) => {
      worker: { env: Record<string, { type?: string; value?: string }> };
    };
    const prodEnv = resolveConfig({}).worker.env;
    expect(prodEnv.WAITLIST_ENABLED).toMatchObject({ value: "true" });
    expect(prodEnv.WAITLIST_ALLOWED_LOGINS).toMatchObject({ value: "semistrict" });
    expect(prodEnv.WAITLIST_ALLOWED_DOMAINS).toMatchObject({ value: "langchain.dev" });

    const policyEnv = {
      WAITLIST_ENABLED: prodEnv.WAITLIST_ENABLED?.value ?? "",
      WAITLIST_ALLOWED_LOGINS: prodEnv.WAITLIST_ALLOWED_LOGINS?.value ?? "",
      WAITLIST_ALLOWED_DOMAINS: prodEnv.WAITLIST_ALLOWED_DOMAINS?.value ?? "",
    };
    expect(
      evaluateForgeAccess(policyEnv, {
        login: "semistrict",
        verifiedEmails: ["ramon@other.example"],
      }),
    ).toMatchObject({ allowed: true, reason: "allowed_login", isAppAdmin: true });
    expect(
      evaluateForgeAccess(policyEnv, {
        login: "teammate",
        verifiedEmails: ["teammate@langchain.dev"],
      }),
    ).toMatchObject({ allowed: true, reason: "allowed_domain", matchedDomains: ["langchain.dev"] });
    expect(
      evaluateForgeAccess(policyEnv, {
        login: "outsider",
        verifiedEmails: ["outsider@gmail.com"],
      }),
    ).toMatchObject({ allowed: false, reason: "waitlisted" });

    const giteaEnv = resolveConfig({ mode: "gitea" }).worker.env;
    expect(giteaEnv.WAITLIST_ENABLED).toMatchObject({ value: "false" });
  });

  it("allows existing non-revoked accounts via resolveUserForgeAccess while blocking new signups", async () => {
    const initDo = async <T>(ctor: new (ctx: DurableObjectState, env: AppEnv) => T): Promise<T> => {
      const state = createDurableObjectState();
      let ready = Promise.resolve();
      Object.assign(state, {
        blockConcurrencyWhile(fn: () => Promise<void>) {
          ready = fn();
          return ready;
        },
      });
      const instance = new ctor(state, {} as AppEnv);
      await ready;
      return instance;
    };
    const registry = await initDo(UserRegistryDO);
    const profiles = new Map<string, Promise<InstanceType<typeof UserProfileDO>>>();
    const getProfileDo = (userId: string) => {
      let existing = profiles.get(userId);
      if (!existing) {
        existing = initDo(UserProfileDO);
        profiles.set(userId, existing);
      }
      return existing;
    };
    const env = {
      WAITLIST_ENABLED: "true",
      WAITLIST_ALLOWED_LOGINS: "semistrict",
      WAITLIST_ALLOWED_DOMAINS: "langchain.dev",
      USER_REGISTRY_DO: { getByName: () => registry },
      USER_PROFILE_DO: {
        getByName: (userId: string) => ({
          hasExistingAccount: async () => (await getProfileDo(userId)).hasExistingAccount(),
        }),
      },
    } as unknown as AppEnv;

    // Brand-new outsider is blocked on repeated attempts (checking DO does not mark them existing).
    const firstAttempt = await resolveUserForgeAccess(env, {
      userId: "gh:100",
      login: "outsider",
      verifiedEmails: ["outsider@gmail.com"],
    });
    expect(firstAttempt).toMatchObject({ allowed: false, reason: "waitlisted" });
    const secondAttempt = await resolveUserForgeAccess(env, {
      userId: "gh:100",
      login: "outsider",
      verifiedEmails: ["outsider@gmail.com"],
    });
    expect(secondAttempt).toMatchObject({ allowed: false, reason: "waitlisted" });

    // Existing account with persisted profile continues to be allowed.
    (await getProfileDo("gh:200")).updateProfile({
      displayName: "Existing User",
      login: "existing",
    });
    const existingDecision = await resolveUserForgeAccess(env, {
      userId: "gh:200",
      login: "existing",
      verifiedEmails: ["existing@gmail.com"],
    });
    expect(existingDecision).toMatchObject({ allowed: true, reason: "existing_user" });

    // Explicitly revoked account is blocked even if a profile already exists.
    await registry.recordWaitlistSignup({
      userId: "gh:200",
      provider: "github",
      login: "existing",
      displayName: "Existing User",
      email: "existing@gmail.com",
      avatarUrl: null,
    });
    await registry.setWaitlistStatus("gh:200", "revoked", "semistrict");
    const revokedDecision = await resolveUserForgeAccess(env, {
      userId: "gh:200",
      login: "existing",
      verifiedEmails: ["existing@gmail.com"],
    });
    expect(revokedDecision).toMatchObject({ allowed: false, reason: "waitlisted" });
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
