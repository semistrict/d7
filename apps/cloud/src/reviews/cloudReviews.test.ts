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
    permissions: ["threads:read", "threads:write", "org:admin"],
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
      review: { id: string; number: number; state: string; repo: string };
      defaultReviewer: { providerInstanceId: string; model: string };
      guidance: string;
    };
    expect(created.review.number).toBe(1);
    expect(created.review.state).toBe("requested");
    expect(created.review.repo).toBe("github.com/semistrict/d7");
    expect(created.defaultReviewer.model).toBe("claude-opus-5-5");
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

    // 4. Verify REST GET /api/dockyard/reviews?repo=...&branch=... returns the review
    const listRes = await handleDockyardRoutes(
      new Request(
        "https://acme.d7.example/api/dockyard/reviews?repo=semistrict/d7&branch=t3/move-reviews-into-d7",
      ),
      env,
      session,
    );
    expect(listRes?.status).toBe(200);
    const listed = (await listRes!.json()) as { reviews: Array<{ number: number }> };
    expect(listed.reviews.map((r) => r.number)).toEqual([1]);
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
});
