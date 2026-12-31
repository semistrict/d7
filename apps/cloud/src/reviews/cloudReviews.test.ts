import * as NodeSqlite from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { AppEnv } from "../env.ts";
import { handleDockyardRoutes } from "../http/dockyard-routes.ts";
import type { CloudSession } from "../lib/session.ts";
import { callThreadTool, threadToolCatalog } from "../workstreams/threadTools.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- cloudflare:workers is a Workers runtime virtual module unavailable in Node tests
vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject<E = unknown> {
    ctx: DurableObjectState;
    env: E;
    constructor(ctx: DurableObjectState, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { OrgDO } = await import("../durable-objects/org-do.ts");

const FIXED_NOW = 1_798_541_000_000;

function makeSession(orgId: string, userId = "gh:1", login = "alice"): CloudSession {
  return {
    userId,
    githubLogin: login,
    displayName: login,
    avatarUrl: null,
    email: `${login}@example.com`,
    orgId,
    orgSlug: orgId,
    orgName: orgId,
    role: "admin",
    roles: ["admin"],
    permissions: ["threads:read", "threads:write", "projects:manage", "org:manage"],
    isAdmin: true,
    sessionId: "sess-1",
    authProvider: "github",
    sessionMethod: "machine-proxy",
    issuedAt: FIXED_NOW,
    expiresAt: FIXED_NOW + 3_600_000,
  };
}

async function createHarness(orgId = "gh_org_reviews") {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  let inTx = false;
  const sql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const rows = stmt.all(...(bindings as Array<string | number | null>)) as Array<T>;
      return {
        [Symbol.iterator]: () => rows[Symbol.iterator](),
        one: () => rows[0],
        toArray: () => rows,
      };
    },
  };
  let ready: Promise<void> = Promise.resolve();
  const pendingWaitUntil: Array<Promise<unknown>> = [];
  const state = {
    waitUntil: (promise: Promise<unknown>) => {
      pendingWaitUntil.push(promise);
    },
    blockConcurrencyWhile(fn: () => Promise<void> | void) {
      ready = Promise.resolve(fn());
      return ready;
    },
    storage: {
      sql,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      getAlarm: async () => null,
      transaction: async <T>(fn: () => Promise<T>) => {
        db.exec("BEGIN");
        try {
          const result = await fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
      transactionSync: <T>(fn: () => T): T => {
        if (inTx) return fn();
        inTx = true;
        db.exec("BEGIN");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        } finally {
          inTx = false;
        }
      },
    },
  } as unknown as DurableObjectState;

  const deliveredNotices: Array<{
    readonly owner: string;
    readonly threadId: string;
    readonly summary: string;
    readonly text: string;
  }> = [];

  let org!: InstanceType<typeof OrgDO>;
  const env = {
    ORG_DO: {
      getByName: () => org,
    },
    USER_PROFILE_DO: {
      getByName: () => ({
        machineList: async () => [{ id: "machine-1" }],
      }),
    },
    MACHINE_DO: {
      getByName: () => ({
        deliverCloudReviewNotice: async (input: {
          readonly owner: string;
          readonly threadId: string;
          readonly summary: string;
          readonly text: string;
        }) => {
          deliveredNotices.push(input);
          return true;
        },
      }),
    },
  } as unknown as AppEnv;

  org = new OrgDO(state, env);
  await ready;
  await org.ensureOrg({
    orgId,
    slug: orgId,
    name: orgId,
    isPersonal: false,
  });

  const drainWaitUntil = async () => {
    while (pendingWaitUntil.length > 0) {
      await Promise.allSettled(pendingWaitUntil.splice(0));
    }
  };

  return { org, env, drainWaitUntil, deliveredNotices };
}

describe("Dockyard 7 Cloud reviews", () => {
  it("exposes all d7_review_* MCP tools in the cloud thread tool catalog", () => {
    const names = threadToolCatalog.map((t) => t.name);
    expect(names).toContain("d7_review_request");
    expect(names).toContain("d7_review_list");
    expect(names).toContain("d7_review_show");
    expect(names).toContain("d7_review_start");
    expect(names).toContain("d7_review_findings");
    expect(names).toContain("d7_review_finish");
    expect(names).toContain("d7_review_triage");
    expect(names).toContain("d7_review_lifecycle");
    expect(names).toContain("d7_review_respond");
    expect(names).toContain("d7_review_walkthrough");
  });

  it("runs a full multi-reviewer lifecycle, auto-closes, and files deferred findings into workstream tasks", async () => {
    const { org, env } = await createHarness("gh_org_1");
    const session = makeSession("gh_org_1");

    const ws = await org.createWorkstream({
      title: "Review migration",
      goal: "Move reviews into D7",
      createdByUserId: "gh:1",
    });

    const caller = {
      machine: "m1",
      watcher: "thread-impl-1",
      owner: "gh:1",
      login: "alice",
    };

    // 1. Request review via MCP tool
    const reqRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      caller,
      {
        name: "d7_review_request",
        arguments: {
          title: "Move reviews off Hotbed",
          instructions: "Check for races",
          repo: "git@github.com:semistrict/d7.git",
          branch: "t3/move-reviews-into-d7",
          base: "aaaaaaa1111111",
          head: "bbbbbbb2222222",
          implementerModel: "gemini-4-neon",
          workstreamId: ws.id,
        },
      },
      { environmentId: "env-1", displayName: "Alice" },
    );
    expect(reqRes.status).toBe(201);
    const created = (await reqRes.json()) as {
      review: { id: string; number?: number; state: string; repo: string };
      defaultReviewer: { providerInstanceId: string; model: string };
      guidance: string;
    };
    expect(created.review.id).toMatch(/^rev_[A-Za-z0-9_-]{16}$/);
    expect(created.review.number).toBeUndefined();
    expect(created.review.state).toBe("requested");
    expect(created.review.repo).toBe("github.com/semistrict/d7");
    expect(created.defaultReviewer.model).toBe("claude-opus-5-5");
    expect(created.guidance).toContain(created.review.id);
    expect(created.guidance).not.toContain("#1");
    expect(created.guidance).toContain("d7_review_start");

    // 2. Reviewer subagent starts, reports findings, and finishes
    const reviewerCaller = {
      machine: "m1",
      watcher: "thread-subagent-1",
      owner: "gh:1",
      login: "alice",
    };
    const startRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      reviewerCaller,
      {
        name: "d7_review_start",
        arguments: { reviewId: created.review.id, model: "claude-opus-5-5", subagent: "round-1" },
      },
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as { reviewer: { id: number } };
    expect(started.reviewer.id).toBe(1);

    const findingsRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      reviewerCaller,
      {
        name: "d7_review_findings",
        arguments: {
          reviewId: 1,
          reviewerId: 1,
          findings: [
            {
              short_summary: "Missing null check",
              summary: "Dereferences optional payload",
              severity: "important",
              verdict: "CONFIRMED",
              locations: [{ path: "src/foo.ts", start_line: 10, end_line: 14, excerpt: "x.y()" }],
            },
            {
              title: "Pre-existing typo in helper",
              severity: "pre_existing",
              locations: [{ path: "src/bar.ts", startLine: 2 }],
            },
          ],
        },
      },
    );
    expect(findingsRes.status).toBe(200);

    const finishRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      reviewerCaller,
      {
        name: "d7_review_finish",
        arguments: { reviewId: 1, reviewerId: 1, summary: "1 important, 1 pre-existing." },
      },
    );
    expect(finishRes.status).toBe(200);
    const finished = (await finishRes.json()) as {
      review: { state: string; counts: { important: number; preExisting: number; open: number } };
      autoClosed: boolean;
    };
    expect(finished.autoClosed).toBe(false);
    expect(finished.review.state).toBe("done");
    expect(finished.review.counts).toMatchObject({ important: 1, preExisting: 1, open: 2 });

    // 3. Implementer fixes #1 and defers #2 -> review auto-closes and files #2 into workstream!
    const fixRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      caller,
      {
        name: "d7_review_triage",
        arguments: {
          reviewId: 1,
          findingIds: [1],
          decision: "fixed",
          commit: "ccccccc3333333",
          where: "src/foo.ts:10",
          notes: "Added guard",
        },
      },
    );
    expect(fixRes.status).toBe(200);
    const afterFix = (await fixRes.json()) as { review: { state: string }; autoClosed: boolean };
    expect(afterFix.autoClosed).toBe(false);
    expect(afterFix.review.state).toBe("done");

    const deferRes = await callThreadTool(
      org as unknown as Parameters<typeof callThreadTool>[0],
      caller,
      {
        name: "d7_review_triage",
        arguments: {
          reviewId: 1,
          findingIds: [2],
          decision: "defer",
          reason: "Pre-existing outside diff",
        },
      },
    );
    expect(deferRes.status).toBe(200);
    const afterDefer = (await deferRes.json()) as {
      review: {
        state: string;
        findings: Array<{ id: number; decision: string; workstreamTaskId?: string }>;
      };
      autoClosed: boolean;
    };
    expect(afterDefer.autoClosed).toBe(true);
    expect(afterDefer.review.state).toBe("closed");
    const deferredFinding = afterDefer.review.findings.find((f) => f.id === 2);
    expect(deferredFinding?.workstreamTaskId).toBeTruthy();

    // 4. Verify REST GET /api/dockyard/reviews?repo=...&branch=... AND project-scoped route + sinceRevision delta sync
    const detailAfter = (await org.getCloudReviewDetail(created.review.id))!;
    expect(detailAfter.projectId).toBeTruthy();

    const listRes = await handleDockyardRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/reviews?repo=semistrict/d7&branch=t3/move-reviews-into-d7",
      ),
      env,
      session,
    );
    expect(listRes?.status).toBe(200);
    const listed = (await listRes!.json()) as {
      reviews: Array<{ number: number; projectId: string; syncRevision: number }>;
    };
    expect(listed.reviews.map((r) => r.number)).toEqual([1]);
    expect(listed.reviews[0]?.projectId).toBe(detailAfter.projectId);
    expect(listed.reviews[0]?.syncRevision).toBeGreaterThan(0);

    const projectReviewsRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/projects/${detailAfter.projectId}/reviews`),
      env,
      session,
    );
    expect(projectReviewsRes?.status).toBe(200);
    const projectListed = (await projectReviewsRes!.json()) as {
      reviews: Array<{ number: number }>;
    };
    expect(projectListed.reviews.map((r) => r.number)).toEqual([1]);

    // sinceRevision at current revision returns empty delta
    const deltaEmptyRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/reviews?sinceRevision=${listed.reviews[0]!.syncRevision}`,
      ),
      env,
      session,
    );
    expect(deltaEmptyRes?.status).toBe(200);
    expect(((await deltaEmptyRes!.json()) as { reviews: unknown[] }).reviews).toEqual([]);
  });

  it("auto-closes immediately when a reviewer finishes with zero findings, supports walkthroughs, settings, and wakes owning thread on human feedback", async () => {
    const { org, env, drainWaitUntil, deliveredNotices } = await createHarness("gh_org_2");
    const browserSession: CloudSession = {
      ...makeSession("gh_org_2"),
      sessionMethod: "browser-session-cookie",
    };

    // Update default reviewer setting via REST
    const putSettings = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/reviews/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://acme.d7.example",
        },
        body: JSON.stringify({
          defaultReviewer: { providerInstanceId: "codex", model: "gpt-6.3-astra" },
        }),
      }),
      env,
      browserSession,
    );
    expect(putSettings?.status).toBe(200);
    expect(await putSettings!.json()).toEqual({
      defaultReviewer: { providerInstanceId: "codex", model: "gpt-6.3-astra" },
      inherited: false,
      projectId: null,
    });

    // Create review and finish with zero findings -> immediate auto-close
    const created = await org.requestCloudReview(
      {
        title: "Clean refactor",
        repo: "github.com/semistrict/d7",
        branch: "t3/clean",
        requestedThreadId: "thread-owner",
        environmentId: "env-1",
      },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "thread-owner" },
    );
    expect(created.defaultReviewer.model).toBe("gpt-6.3-astra");
    expect(created.review.projectId).toBeTruthy();

    // Per-project default reviewer override beats org default
    const putProjectSettings = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/projects/${created.review.projectId}/reviews/settings`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://acme.d7.example",
          },
          body: JSON.stringify({
            defaultReviewer: { providerInstanceId: "claude", model: "claude-opus-5-6" },
          }),
        },
      ),
      env,
      browserSession,
    );
    expect(putProjectSettings?.status).toBe(200);
    expect(await putProjectSettings!.json()).toEqual({
      defaultReviewer: { providerInstanceId: "claude", model: "claude-opus-5-6" },
      inherited: false,
      projectId: created.review.projectId,
    });

    await org.startCloudReviewReviewer(
      created.review.id,
      { model: "gpt-6.3-astra", t3codeThreadId: "thread-sub" },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "thread-sub" },
    );
    const finished = await org.finishCloudReviewReviewer(
      created.review.id,
      { summary: "LGTM!" },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "thread-sub" },
    );
    expect(finished?.autoClosed).toBe(true);
    expect(finished?.review.state).toBe("closed");

    // Attach walkthrough
    const withWalkthrough = await org.setCloudReviewWalkthrough(
      created.review.id,
      {
        overview: "Two-step walkthrough",
        steps: [
          {
            title: "Core change",
            kind: "core",
            narrative: "Moves review logic.",
            hunks: [{ hunkId: "H1", path: "src/a.ts", startLine: 1, endLine: 10, diff: "+ok" }],
          },
        ],
      },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "thread-owner" },
    );
    expect(withWalkthrough?.walkthroughSteps).toBe(1);
    expect(withWalkthrough?.walkthrough?.steps[0]?.hunks[0]?.hunkId).toBe("H1");

    // Human submits review verdict via REST -> wakes owning thread via MachineDO!
    const submitRes = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/reviews/${created.review.id}/submit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://acme.d7.example",
        },
        body: JSON.stringify({
          verdict: "request_changes",
          comment: "Please add a unit test.",
        }),
      }),
      env,
      browserSession,
    );
    expect(submitRes?.status).toBe(200);
    await drainWaitUntil();
    expect(deliveredNotices).toHaveLength(1);
    expect(deliveredNotices[0]?.threadId).toBe("thread-owner");
    expect(deliveredNotices[0]?.text).toContain("Please add a unit test.");
  });

  it("enforces project scoping, thread privacy/RBAC, multi-reviewer isolation, and terminal state invariants", async () => {
    const { org, env, drainWaitUntil, deliveredNotices } = await createHarness("gh_org_3");
    const aliceSession: CloudSession = {
      ...makeSession("gh_org_3", "gh:1", "alice"),
      sessionMethod: "browser-session-cookie",
    };
    const bobSession: CloudSession = {
      ...makeSession("gh_org_3", "gh:2", "bob"),
      role: "member",
      roles: ["member"],
      permissions: ["threads:read", "threads:write", "projects:manage"],
      isAdmin: false,
      sessionMethod: "browser-session-cookie",
    };
    const viewerSession: CloudSession = {
      ...makeSession("gh_org_3", "gh:3", "carol"),
      role: "viewer",
      roles: ["viewer"],
      permissions: ["threads:read"],
      isAdmin: false,
      sessionMethod: "browser-session-cookie",
    };

    // Reviews require a cloud project (projectId or repo)
    await expect(
      org.requestCloudReview(
        { title: "Orphan review" },
        { kind: "agent", userId: "gh:1", displayName: "Alice" },
      ),
    ).rejects.toThrow(/cloud project/i);

    // Non-admin cannot change org-wide default reviewer
    const nonAdminSettings = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/reviews/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "https://acme.d7.example" },
        body: JSON.stringify({
          defaultReviewer: { providerInstanceId: "codex", model: "gpt-6.3-astra" },
        }),
      }),
      env,
      bobSession,
    );
    expect(nonAdminSettings?.status).toBe(403);

    // Create private-thread review owned by Alice
    const created = await org.requestCloudReview(
      {
        title: "Private feature",
        repo: "github.com/semistrict/d7",
        branch: "t3/private",
        requestedThreadId: "thread-private-1",
      },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "thread-private-1" },
    );

    // Bob cannot see or mutate Alice's private thread review
    const bobList = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/reviews"),
      env,
      bobSession,
    );
    expect(((await bobList!.json()) as { reviews: unknown[] }).reviews).toEqual([]);

    const bobDetail = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/reviews/${created.review.id}`),
      env,
      bobSession,
    );
    expect(bobDetail?.status).toBe(404);

    const bobSubmit = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/reviews/${created.review.id}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://acme.d7.example" },
        body: JSON.stringify({ verdict: "request_changes", comment: "Injected prompt" }),
      }),
      env,
      bobSession,
    );
    expect(bobSubmit?.status).toBe(404);
    await drainWaitUntil();
    expect(deliveredNotices).toHaveLength(0);

    // Share thread as org_collaborate -> viewer Carol can read but cannot markRead or mutate;
    // collaborator Bob can submit and creates a pending prompt suggestion instead of direct wake
    await org.updateThreadAccess({
      threadId: "thread-private-1",
      environmentId: "env-1",
      actingUserId: "gh:1",
      actingDisplayName: "Alice",
      actingCanWrite: true,
      title: "Private feature",
      accessMode: "org_collaborate",
    });

    const carolDetail = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/reviews/${created.review.id}`),
      env,
      viewerSession,
    );
    expect(carolDetail?.status).toBe(200);

    const carolMarkRead = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/reviews/${created.review.id}/responses?markRead=true`,
      ),
      env,
      viewerSession,
    );
    expect(carolMarkRead?.status).toBe(403);

    const bobCollabSubmit = await handleDockyardRoutes(
      new Request(`https://acme.d7.example/api/dockyard/reviews/${created.review.id}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://acme.d7.example" },
        body: JSON.stringify({ verdict: "comment", comment: "Consider edge case" }),
      }),
      env,
      bobSession,
    );
    expect(bobCollabSubmit?.status).toBe(200);
    await drainWaitUntil();
    // Collaborator comment routes through prompt suggestions, not direct MachineDO injection
    expect(deliveredNotices).toHaveLength(0);
    const suggestions = await org.listThreadPromptSuggestions({
      threadId: "thread-private-1",
      viewerUserId: "gh:1",
      viewerCanWrite: true,
    });
    expect(suggestions).toHaveLength(1);
    expect(suggestions?.[0]?.text).toContain("Consider edge case");

    // Multi-reviewer isolation: S2 finishing with different model/thread must NOT overwrite S1
    await org.startCloudReviewReviewer(
      created.review.id,
      { model: "model-a", subagent: "s1", t3codeThreadId: "sub-1" },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "sub-1" },
    );
    const afterS2 = await org.finishCloudReviewReviewer(
      created.review.id,
      { model: "model-b", subagent: "s2", summary: "S2 report", reportMarkdown: "# Big report" },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "sub-2" },
    );
    expect(afterS2?.review.reviewers).toHaveLength(2);
    expect(afterS2?.review.reviewers[0]?.state).toBe("in_progress");
    expect(afterS2?.review.reviewers[1]?.state).toBe("done");
    expect(afterS2?.autoClosed).toBe(false);

    // List summary omits reportMarkdown while detail includes it
    const aliceList = await org.listCloudReviews(undefined, { userId: "gh:1", canWrite: true });
    expect(aliceList[0]?.reviewers[1]?.reportMarkdown).toBeUndefined();
    const aliceDetail = await org.getCloudReviewDetail(created.review.id, {
      userId: "gh:1",
      canWrite: true,
    });
    expect(aliceDetail?.reviewers[1]?.reportMarkdown).toBe("# Big report");

    // Malformed otherHunks without hunkId is sanitized cleanly
    const withWalkthrough = await org.setCloudReviewWalkthrough(
      created.review.id,
      {
        steps: [{ title: "Step 1" }],
        otherHunks: [{ path: "src/foo.ts" } as unknown as { hunkId: string; path: string }],
      },
      { kind: "agent", userId: "gh:1", displayName: "Alice" },
    );
    expect(withWalkthrough?.walkthrough?.otherHunks?.[0]?.hunkId).toBeTruthy();

    // Cancelled review cannot be reopened/closed by a late finishReviewer
    await org.lifecycleCloudReview(
      created.review.id,
      "cancel",
      "Superseded",
      { kind: "user", userId: "gh:1", displayName: "Alice" },
      { userId: "gh:1", canWrite: true },
    );
    await expect(
      org.finishCloudReviewReviewer(
        created.review.id,
        { reviewerId: 1, summary: "Late finish" },
        { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "sub-1" },
        { userId: "gh:1", canWrite: true },
      ),
    ).rejects.toThrow(/cancelled/i);

    // Reopen then manually close -> finishing S1 preserves closed state and closedAt
    await org.lifecycleCloudReview(
      created.review.id,
      "reopen",
      undefined,
      { kind: "user", userId: "gh:1", displayName: "Alice" },
      { userId: "gh:1", canWrite: true },
    );
    const closed = await org.lifecycleCloudReview(
      created.review.id,
      "close",
      "Done manually",
      { kind: "user", userId: "gh:1", displayName: "Alice" },
      { userId: "gh:1", canWrite: true },
    );
    const closedAt = closed?.review.closedAt;
    const afterLateFinish = await org.finishCloudReviewReviewer(
      created.review.id,
      { reviewerId: 1, summary: "Late finish on closed" },
      { kind: "agent", userId: "gh:1", displayName: "Alice", threadId: "sub-1" },
      { userId: "gh:1", canWrite: true },
    );
    expect(afterLateFinish?.review.state).toBe("closed");
    expect(afterLateFinish?.review.closedAt).toBe(closedAt);
    expect(aliceSession.userId).toBe("gh:1");

    // Org and per-project default reviewer settings (including options + repo/localProjectId resolution)
    const setOrgRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/reviews/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "https://acme.d7.example" },
        body: JSON.stringify({
          defaultReviewer: {
            providerInstanceId: "codex",
            model: "gpt-5.4",
            options: { reasoningEffort: "high" },
          },
        }),
      }),
      env,
      aliceSession,
    );
    expect(setOrgRes?.status).toBe(200);
    expect(await setOrgRes!.json()).toEqual({
      defaultReviewer: {
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "high" },
      },
      inherited: false,
      projectId: null,
    });

    // Unlinked repo reports inherited: true before any project record exists, then auto-links on override
    const unlinkedRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/reviews/settings?repo=${encodeURIComponent("github.com/semistrict/private-repo")}`,
      ),
      env,
      aliceSession,
    );
    expect(unlinkedRes?.status).toBe(200);
    expect(await unlinkedRes!.json()).toEqual({
      defaultReviewer: {
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "high" },
      },
      inherited: true,
      projectId: null,
    });

    // Setting a per-project override creates/resolves the project and takes precedence
    const setProjectRes = await handleDockyardRoutes(
      new Request("https://acme.d7.example/api/dockyard/reviews/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "https://acme.d7.example" },
        body: JSON.stringify({
          repo: "github.com/semistrict/private-repo",
          defaultReviewer: {
            providerInstanceId: "claudeAgent",
            model: "claude-opus-4-6",
            options: { effort: "max" },
          },
        }),
      }),
      env,
      aliceSession,
    );
    expect(setProjectRes?.status).toBe(200);
    const setProjectData = (await setProjectRes!.json()) as {
      defaultReviewer: {
        providerInstanceId: string;
        model: string;
        options?: Record<string, unknown>;
      };
      inherited: boolean;
      projectId: string | null;
    };
    expect(setProjectData.inherited).toBe(false);
    expect(setProjectData.projectId).toBeTruthy();
    expect(setProjectData.defaultReviewer).toEqual({
      providerInstanceId: "claudeAgent",
      model: "claude-opus-4-6",
      options: { effort: "max" },
    });

    const resetProjectRes = await handleDockyardRoutes(
      new Request(
        `https://acme.d7.example/api/dockyard/projects/${encodeURIComponent(setProjectData.projectId!)}/reviews/settings`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json", Origin: "https://acme.d7.example" },
          body: JSON.stringify({ defaultReviewer: null }),
        },
      ),
      env,
      aliceSession,
    );
    expect(resetProjectRes?.status).toBe(200);
    expect(await resetProjectRes!.json()).toEqual({
      defaultReviewer: {
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "high" },
      },
      inherited: true,
      projectId: setProjectData.projectId,
    });
  });
});
