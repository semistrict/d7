import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect } from "vite-plus/test";

import * as CloudReviews from "./CloudReviews.ts";
import { CallingLocalProject } from "./dockyardApi.ts";
import * as DockyardLink from "./DockyardLink.ts";

function makeTestLayer(
  handler: (request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }) => {
    readonly status: number;
    readonly body: unknown;
  },
  linked = true,
) {
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const rawBody =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const reply = handler({
          method: request.method,
          url: request.url,
          headers: request.headers as Readonly<Record<string, string>>,
          body: rawBody,
        });
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(reply.body), {
            status: reply.status,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    ),
  );
  const dockyardLayer = Layer.succeed(
    DockyardLink.DockyardLink,
    DockyardLink.DockyardLink.of({
      command: () =>
        Effect.succeed(
          linked ? { status: "linked", origin: "https://acme.d7.example" } : { status: "idle" },
        ),
      credentials: Effect.succeed(
        linked
          ? {
              origin: "https://acme.d7.example",
              key: "secret-key",
              environmentId: "env-1",
            }
          : null,
      ),
      prepareBrowserLogin: Effect.succeed(null),
      completeBrowserLogin: () => Effect.succeed({ status: "idle" }),
    }),
  );
  return CloudReviews.layer.pipe(Layer.provide(Layer.mergeAll(httpLayer, dockyardLayer)));
}

const sampleReview = {
  id: "rev_1",
  number: 1,
  orgId: "org_1",
  repo: "github.com/semistrict/d7",
  branch: "t3/move-reviews-into-d7",
  title: "Move reviews into D7",
  state: "done" as const,
  counts: { important: 1, preExisting: 0, nits: 0, open: 1, accepted: 0, responses: 0 },
  reviewers: [{ id: 1, model: "claude-opus-5-5", state: "done" as const, findingsCount: 1 }],
  findings: [
    {
      id: 1,
      title: "Guard null input",
      severity: "important" as const,
      decision: "open" as const,
      locations: [{ path: "src/index.ts", startLine: 12 }],
    },
  ],
};

describe("CloudReviews server service", () => {
  it.effect("returns empty reviews gracefully when D7 is not linked", () =>
    Effect.gen(function* () {
      const service = yield* CloudReviews.CloudReviews;
      const result = yield* service.getThreadReviews({ threadId: ThreadId.make("thread-1") });
      expect(result.reviews).toEqual([]);
    }).pipe(
      Effect.provide(
        makeTestLayer(() => ({ status: 500, body: { error: "should not be called" } }), false),
      ),
    ),
  );

  it.effect(
    "fetches thread reviews with X-D7-Thread-Id, forwards orgId on detail/mutations, and submits user triage",
    () => {
      const calls: Array<{
        method: string;
        url: string;
        headers: Readonly<Record<string, string>>;
        body: string;
      }> = [];
      const layer = makeTestLayer((req) => {
        calls.push(req);
        if (req.method === "GET" && req.url.includes("/api/dockyard/reviews?")) {
          return { status: 200, body: { reviews: [sampleReview] } };
        }
        return {
          status: 200,
          body: {
            review: {
              ...sampleReview,
              responses: [],
              events: [],
              walkthrough: null,
            },
          },
        };
      });

      return Effect.gen(function* () {
        const service = yield* CloudReviews.CloudReviews;
        const threadRes = yield* service
          .getThreadReviews({ threadId: ThreadId.make("thread-1") })
          .pipe(Effect.provideService(CallingLocalProject, "proj-local-1"));
        expect(threadRes.reviews).toHaveLength(1);
        expect(threadRes.reviews[0]?.number).toBe(1);
        expect(calls[0]?.headers["x-d7-thread-id"]).toBe("thread-1");
        expect(calls[0]?.headers["x-d7-local-project-id"]).toBe("proj-local-1");
        expect(calls[0]?.headers["x-d7-review-finding-kinds"]).toBe("code,deviation,shortcut");

        const prRes = yield* service.getPullRequestReviews({
          repo: "github.com/semistrict/d7",
          branch: "t3/move-reviews-into-d7",
        });
        expect(prRes.reviews).toHaveLength(1);

        const detailRes = yield* service.getDetail({
          reviewId: "rev_1",
          orgId: "org_b",
        });
        expect(detailRes.review.id).toBe("rev_1");
        expect(calls[2]?.url).toContain("/api/dockyard/reviews/rev_1?orgId=org_b");

        const triageRes = yield* service.triage({
          reviewId: "rev_1",
          orgId: "org_b",
          findingIds: [1],
          quickAction: "verify",
        });
        expect(triageRes.review.id).toBe("rev_1");
        expect(calls[3]?.method).toBe("POST");
        expect(calls[3]?.url).toContain("/api/dockyard/reviews/rev_1/triage?orgId=org_b");
        expect(JSON.parse(calls[3]!.body)).toMatchObject({
          findingIds: [1],
          quickAction: "verify",
          actorKind: "user",
        });
        expect(JSON.parse(calls[3]!.body)).not.toHaveProperty("orgId");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("gets and updates org and project default reviewer settings", () => {
    const calls: Array<{
      method: string;
      url: string;
      headers: Readonly<Record<string, string>>;
      body: string;
    }> = [];
    const layer = makeTestLayer((req) => {
      calls.push(req);
      if (req.method === "GET") {
        return {
          status: 200,
          body: {
            defaultReviewer: {
              providerInstanceId: "codex",
              model: "gpt-5.4",
              options: { reasoningEffort: "high" },
            },
            inherited: false,
            projectId: "proj_cloud_1",
          },
        };
      }
      return {
        status: 200,
        body: {
          defaultReviewer: {
            providerInstanceId: "claudeAgent",
            model: "claude-opus-4-6",
          },
          inherited: true,
          projectId: "proj_cloud_1",
        },
      };
    });

    return Effect.gen(function* () {
      const service = yield* CloudReviews.CloudReviews;
      const got = yield* service.getSettings({
        localProjectId: "local-proj-1",
        repo: "github.com/semistrict/d7",
      });
      expect(got.defaultReviewer.options).toEqual({ reasoningEffort: "high" });
      expect(got.inherited).toBe(false);
      expect(got.projectId).toBe("proj_cloud_1");
      expect(calls[0]?.url).toContain("localProjectId=local-proj-1");
      expect(calls[0]?.url).toContain("repo=github.com%2Fsemistrict%2Fd7");
      expect(calls[0]?.headers["x-d7-local-project-id"]).toBe("local-proj-1");

      const updated = yield* service.updateSettings({
        localProjectId: "local-proj-1",
        repo: "github.com/semistrict/d7",
        defaultReviewer: null,
      });
      expect(updated.inherited).toBe(true);
      expect(calls[1]?.method).toBe("PUT");
      expect(JSON.parse(calls[1]!.body)).toEqual({
        defaultReviewer: null,
        localProjectId: "local-proj-1",
        repo: "github.com/semistrict/d7",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "decodes shortcut findings and tolerates unknown future finding kinds without failing list or detail",
    () => {
      const reviewWithKinds = {
        ...sampleReview,
        counts: {
          important: 2,
          preExisting: 0,
          nits: 1,
          shortcuts: 1,
          open: 3,
          accepted: 0,
          responses: 0,
        },
        findings: [
          {
            id: 1,
            kind: "shortcut",
            title: "Workaround shim instead of refactoring caller",
            severity: "important" as const,
            decision: "open" as const,
            locations: [],
          },
          {
            id: 2,
            kind: "future_kind_v99",
            title: "Future finding kind from newer cloud",
            severity: "nit" as const,
            decision: "open" as const,
            locations: [],
          },
        ],
      };
      const layer = makeTestLayer((req) =>
        req.url.includes("/api/dockyard/reviews?")
          ? { status: 200, body: { reviews: [reviewWithKinds] } }
          : {
              status: 200,
              body: {
                review: { ...reviewWithKinds, responses: [], events: [], walkthrough: null },
              },
            },
      );

      return Effect.gen(function* () {
        const service = yield* CloudReviews.CloudReviews;
        const listed = yield* service.getThreadReviews({ threadId: ThreadId.make("thread-1") });
        expect(listed.reviews[0]?.findings[0]?.kind).toBe("shortcut");
        expect(listed.reviews[0]?.findings[1]?.kind).toBeUndefined();

        const detail = yield* service.getDetail({ reviewId: "rev_1" });
        expect(detail.review.findings[0]?.kind).toBe("shortcut");
        expect(detail.review.findings[1]?.kind).toBeUndefined();
      }).pipe(Effect.provide(layer));
    },
  );
});
