import { describe, expect, it, vi } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { AppEnv } from "../env.ts";
import { handleDockyardRoutes } from "../http/dockyard-routes.ts";
import { authenticateMachineSession } from "../http/machines.ts";
import type { CloudSession } from "../lib/session.ts";
import { createDurableObjectState } from "../testing/durableObject.ts";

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

const { OrgDO } = await import("../durable-objects/org-do.ts");

async function createOrg(
  orgId = "org_1",
  opts?: { slug?: string; name?: string; isPersonal?: boolean },
) {
  const state = createDurableObjectState();
  const org = new OrgDO(state, {} as AppEnv);
  await state.ready();
  await org.ensureOrg({
    orgId,
    slug: opts?.slug ?? "acme",
    name: opts?.name ?? "Acme",
    isPersonal: opts?.isPersonal ?? false,
  });
  await org.upsertMember({
    userId: "u_alice",
    githubLogin: "alice",
    displayName: "Alice",
    avatarUrl: "https://avatars.example/alice.png",
    role: "admin",
    roles: ["admin"],
    permissions: ["threads:write"],
    status: "active",
  });
  await org.upsertMember({
    userId: "u_bob",
    githubLogin: "bob",
    displayName: "Bob",
    avatarUrl: "https://avatars.example/bob.png",
    role: "member",
    roles: ["member"],
    permissions: ["threads:write"],
    status: "active",
  });
  return { org, state };
}

function makeEnv(org: InstanceType<typeof OrgDO>): AppEnv {
  return {
    ORG_DO: {
      idFromName: () => "org_1",
      get: () => org,
      getByName: () => org,
    },
  } as unknown as AppEnv;
}

function makeSession(
  userId: "u_alice" | "u_bob",
  permissions: ReadonlyArray<string> = ["threads:write"],
): CloudSession {
  return {
    sessionId: `sess_${userId}`,
    sessionMethod: "machine-proxy",
    userId,
    orgId: "org_1",
    orgSlug: "acme",
    orgName: "Acme",
    githubLogin: userId === "u_alice" ? "alice" : "bob",
    displayName: userId === "u_alice" ? "Alice" : "Bob",
    avatarUrl:
      userId === "u_alice"
        ? "https://avatars.example/alice.png"
        : "https://avatars.example/bob.png",
    email: null,
    isAdmin: userId === "u_alice",
    role: userId === "u_alice" ? "admin" : "member",
    roles: [userId === "u_alice" ? "admin" : "member"],
    permissions,
    issuedAt: 1,
    expiresAt: 10_000_000_000_000,
  };
}

const sampleGuide = (
  headSha = "1111111111111111111111111111111111111111",
): PullRequestReviewGuide => ({
  headSha,
  generatedAt: "2027-01-02T05:00:00.000Z",
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-6",
    options: [{ id: "effort", value: "high" }],
  },
  agent: {
    provider: "claudeAgent",
    providerLabel: "Claude",
    model: "claude-opus-5-6",
    modelLabel: "Claude Opus 5.6",
    options: { effort: "high" },
  },
  stops: [
    {
      title: "Match lines instead of line numbers",
      summary: "Resolves startMatch and endMatch uniquely.",
      attention: null,
      excerpts: [{ path: "src/guide.ts", side: "new", start: 10, end: 18, caption: "Matcher" }],
      files: [],
      notes: [
        {
          path: "src/guide.ts",
          side: "new",
          line: 12,
          title: "Unique check",
          body: "Rejects ambiguous matches.",
        },
      ],
      questions: [],
    },
  ],
});

const VALID_MACHINE_KEY = "A".repeat(43);

describe("CloudReviewGuides (Lunora)", () => {
  it("shares a PR review guide across org users via handleDockyardRoutes and stamps authoritative creator and agent details", async () => {
    const { org } = await createOrg();
    const env = makeEnv(org);

    const putRes = await handleDockyardRoutes(
      new Request("https://d7.example/api/dockyard/review-guides", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: "GitHub.com",
          repository: "Acme/App.git",
          number: 42,
          expectedRevision: 0,
          guide: {
            ...sampleGuide(),
            // Attempt to spoof createdBy; cloud must overwrite with authenticated session user.
            createdBy: { userId: "spoofed", displayName: "Mallory" },
          },
        }),
      }),
      env,
      makeSession("u_alice"),
    );
    expect(putRes?.status).toBe(200);
    const putBody = (await putRes!.json()) as {
      guide: PullRequestReviewGuide;
      revision: number;
      orgId: string;
    };
    expect(putBody.revision).toBe(1);
    expect(putBody.orgId).toBe("org_1");
    expect(putBody.guide.createdBy).toEqual({
      userId: "u_alice",
      displayName: "Alice",
      login: "alice",
      avatarUrl: "https://avatars.example/alice.png",
    });
    expect(putBody.guide.agent).toEqual({
      provider: "claudeAgent",
      providerLabel: "Claude",
      model: "claude-opus-5-6",
      modelLabel: "Claude Opus 5.6",
      options: { effort: "high" },
    });

    // Bob in the same org reads the exact same guide for the PR (case-normalized key).
    const getRes = await handleDockyardRoutes(
      new Request(
        "https://d7.example/api/dockyard/review-guides?host=github.com&repository=acme/app&number=42",
        { method: "GET" },
      ),
      env,
      makeSession("u_bob"),
    );
    expect(getRes?.status).toBe(200);
    const getBody = (await getRes!.json()) as {
      guide: PullRequestReviewGuide | null;
      revision: number;
      orgId: string;
    };
    expect(getBody.guide).toEqual(putBody.guide);
    expect(getBody.revision).toBe(1);
    expect(getBody.orgId).toBe("org_1");

    // Bob rewrites the guide for a new head; creator updates to Bob and revision advances.
    const nextHead = "2222222222222222222222222222222222222222";
    const rewriteRes = await handleDockyardRoutes(
      new Request("https://d7.example/api/dockyard/review-guides", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: "github.com",
          repository: "acme/app",
          number: 42,
          expectedRevision: 1,
          guide: sampleGuide(nextHead),
        }),
      }),
      env,
      makeSession("u_bob"),
    );
    expect(rewriteRes?.status).toBe(200);
    const rewriteBody = (await rewriteRes!.json()) as {
      guide: PullRequestReviewGuide;
      revision: number;
    };
    expect(rewriteBody.revision).toBe(2);
    expect(rewriteBody.guide.headSha).toBe(nextHead);
    expect(rewriteBody.guide.createdBy?.userId).toBe("u_bob");
    expect(rewriteBody.guide.createdBy?.displayName).toBe("Bob");
  });

  it("rejects a stale concurrent write with 409 without overwriting the newer guide", async () => {
    const { org } = await createOrg();
    const env = makeEnv(org);

    const headA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // Both Alice and Bob observe revision 0 before starting.
    const bobRes = await handleDockyardRoutes(
      new Request("https://d7.example/api/dockyard/review-guides", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: "github.com",
          repository: "acme/app",
          number: 77,
          expectedRevision: 0,
          guide: sampleGuide(headB),
        }),
      }),
      env,
      makeSession("u_bob"),
    );
    expect(bobRes?.status).toBe(200);

    // Alice finishes later for headA with stale expectedRevision 0.
    const aliceRes = await handleDockyardRoutes(
      new Request("https://d7.example/api/dockyard/review-guides", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: "github.com",
          repository: "acme/app",
          number: 77,
          expectedRevision: 0,
          guide: sampleGuide(headA),
        }),
      }),
      env,
      makeSession("u_alice"),
    );
    expect(aliceRes?.status).toBe(409);
    const conflictBody = (await aliceRes!.json()) as {
      guide: PullRequestReviewGuide | null;
      revision: number;
    };
    expect(conflictBody.revision).toBe(1);
    expect(conflictBody.guide?.headSha).toBe(headB);
    expect(conflictBody.guide?.createdBy?.userId).toBe("u_bob");

    // Subsequent GET still returns Bob's newer headB guide.
    const getRes = await handleDockyardRoutes(
      new Request(
        "https://d7.example/api/dockyard/review-guides?host=github.com&repository=acme/app&number=77",
        { method: "GET" },
      ),
      env,
      makeSession("u_alice"),
    );
    const getBody = (await getRes!.json()) as {
      guide: PullRequestReviewGuide | null;
      revision: number;
    };
    expect(getBody.revision).toBe(1);
    expect(getBody.guide?.headSha).toBe(headB);
  });

  it("routes machine review-guide GET and PUT to the repository's org when the user belongs to multiple orgs", async () => {
    const personal = await createOrg("org_personal", {
      slug: "alice",
      name: "Alice",
      isPersonal: true,
    });
    const work = await createOrg("org_acme", {
      slug: "acme",
      name: "Acme",
      isPersonal: false,
    });
    const orgs = new Map<string, InstanceType<typeof OrgDO>>([
      ["org_personal", personal.org],
      ["org_acme", work.org],
    ]);
    const env = {
      MACHINE_DO: {
        getByName: () => ({
          linkedOwner: async () => "u_alice",
          resolveThreadProjectBinding: async () => null,
        }),
      },
      USER_PROFILE_DO: {
        getByName: () => ({
          getProfile: async () => ({
            displayName: "Alice",
            avatarUrl: "https://avatars.example/alice.png",
            login: "alice",
            profileUrl: null,
            activeOrgId: "org_personal",
            verifiedEmails: [],
            updatedAt: 100,
          }),
          listCachedOrgs: async () => [
            {
              orgId: "org_personal",
              slug: "alice",
              login: "alice",
              name: "Alice",
              isPersonal: true,
              avatarUrl: null,
              htmlUrl: "",
              provider: "github" as const,
              role: "admin" as const,
            },
            {
              orgId: "org_acme",
              slug: "acme",
              login: "acme",
              name: "Acme",
              isPersonal: false,
              avatarUrl: null,
              htmlUrl: "",
              provider: "github" as const,
              role: "admin" as const,
            },
          ],
        }),
      },
      ORG_REGISTRY_DO: {
        getByName: () => ({
          getOrg: async (orgId: string) =>
            orgId === "org_acme"
              ? { orgId: "org_acme", slug: "acme", name: "Acme", isPersonal: false }
              : { orgId: "org_personal", slug: "alice", name: "Alice", isPersonal: true },
        }),
      },
      ORG_DO: {
        getByName: (orgId: string) => orgs.get(orgId),
      },
    } as unknown as AppEnv;

    const getSession = await authenticateMachineSession(
      new Request(
        "https://d7.example/api/dockyard/review-guides?host=github.com&repository=acme/app&number=42",
        {
          method: "GET",
          headers: {
            Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
            "X-D7-Environment-Id": "env_laptop_1",
          },
        },
      ),
      env,
    );
    expect(getSession?.orgId).toBe("org_acme");

    const putSession = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/review-guides", {
        method: "PUT",
        headers: {
          Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
          "X-D7-Environment-Id": "env_laptop_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          host: "github.com",
          repository: "acme/app",
          number: 42,
          guide: sampleGuide(),
        }),
      }),
      env,
    );
    expect(putSession?.orgId).toBe("org_acme");

    // Explicit orgId pins the write to the org captured at generation start.
    const pinnedSession = await authenticateMachineSession(
      new Request("https://d7.example/api/dockyard/review-guides?orgId=org_acme", {
        method: "PUT",
        headers: {
          Authorization: `D7-Machine ${VALID_MACHINE_KEY}`,
          "X-D7-Environment-Id": "env_laptop_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          host: "github.com",
          repository: "other/repo",
          number: 1,
          guide: sampleGuide(),
        }),
      }),
      env,
    );
    expect(pinnedSession?.orgId).toBe("org_acme");
  });

  it("requires threads:write permission to store a guide while allowing read-only members to read", async () => {
    const { org } = await createOrg();
    const env = makeEnv(org);

    const forbidden = await handleDockyardRoutes(
      new Request("https://d7.example/api/dockyard/review-guides", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: "github.com",
          repository: "acme/app",
          number: 99,
          guide: sampleGuide(),
        }),
      }),
      env,
      makeSession("u_bob", []),
    );
    expect(forbidden?.status).toBe(403);

    const missing = await handleDockyardRoutes(
      new Request(
        "https://d7.example/api/dockyard/review-guides?host=github.com&repository=acme/app&number=99",
        { method: "GET" },
      ),
      env,
      makeSession("u_bob", []),
    );
    expect(missing?.status).toBe(200);
    expect(await missing!.json()).toEqual({ guide: null, revision: 0, orgId: "org_1" });
  });
});
