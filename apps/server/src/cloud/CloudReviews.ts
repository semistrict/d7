import {
  CLOUD_FINDING_KINDS,
  CLOUD_REVIEW_FINDING_KINDS_HEADER,
  CloudReviewDetailResult,
  CloudReviewError,
  CloudReviewSettingsResult,
  CloudReviewsResult,
  type CloudPullRequestReviewsInput,
  type CloudReviewDetailInput,
  type CloudReviewLifecycleInput,
  type CloudReviewListInput,
  type CloudReviewRespondInput,
  type CloudReviewSettingsInput,
  type CloudReviewSettingsUpdateInput,
  type CloudReviewSubmitInput,
  type CloudReviewTriageInput,
  type CloudThreadReviewsInput,
} from "@t3tools/contracts/cloudReviews";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { CallingLocalProject, CallingThread, makeDockyardApi } from "./dockyardApi.ts";

const EMPTY_REVIEWS_RESULT: CloudReviewsResult = { reviews: [] };
const REVIEW_CAPABILITY_HEADERS = {
  [CLOUD_REVIEW_FINDING_KINDS_HEADER]: CLOUD_FINDING_KINDS.join(","),
} as const;

function withOrgQuery(pathname: string, orgId?: string): string {
  const clean = orgId?.trim();
  if (!clean) return pathname;
  const separator = pathname.includes("?") ? "&" : "?";
  return `${pathname}${separator}orgId=${encodeURIComponent(clean)}`;
}

const decodeReviewsResult = Schema.decodeUnknownEffect(Schema.fromJsonString(CloudReviewsResult));
const decodeReviewDetailResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CloudReviewDetailResult),
);
const decodeReviewSettingsResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CloudReviewSettingsResult),
);

function mapStatusToError(status: number): CloudReviewError {
  if (status === 404) return new CloudReviewError({ reason: "not-found" });
  if (status === 401 || status === 403) return new CloudReviewError({ reason: "unauthorized" });
  if (status === 400) return new CloudReviewError({ reason: "invalid" });
  if (status === 408 || status === 504) return new CloudReviewError({ reason: "timeout" });
  return new CloudReviewError({ reason: "failed" });
}

export class CloudReviews extends Context.Service<
  CloudReviews,
  {
    readonly getThreadReviews: (
      input: CloudThreadReviewsInput,
    ) => Effect.Effect<CloudReviewsResult, CloudReviewError>;
    readonly getPullRequestReviews: (
      input: CloudPullRequestReviewsInput,
    ) => Effect.Effect<CloudReviewsResult, CloudReviewError>;
    readonly list: (
      input: CloudReviewListInput,
    ) => Effect.Effect<CloudReviewsResult, CloudReviewError>;
    readonly getDetail: (
      input: CloudReviewDetailInput,
    ) => Effect.Effect<CloudReviewDetailResult, CloudReviewError>;
    readonly triage: (
      input: CloudReviewTriageInput,
    ) => Effect.Effect<CloudReviewDetailResult, CloudReviewError>;
    readonly respond: (
      input: CloudReviewRespondInput,
    ) => Effect.Effect<CloudReviewDetailResult, CloudReviewError>;
    readonly submit: (
      input: CloudReviewSubmitInput,
    ) => Effect.Effect<CloudReviewDetailResult, CloudReviewError>;
    readonly lifecycle: (
      input: CloudReviewLifecycleInput,
    ) => Effect.Effect<CloudReviewDetailResult, CloudReviewError>;
    readonly getSettings: (
      input: CloudReviewSettingsInput,
    ) => Effect.Effect<CloudReviewSettingsResult, CloudReviewError>;
    readonly updateSettings: (
      input: CloudReviewSettingsUpdateInput,
    ) => Effect.Effect<CloudReviewSettingsResult, CloudReviewError>;
  }
>()("t3/cloud/CloudReviews") {}

const make = Effect.gen(function* () {
  const { credentials, request } = yield* makeDockyardApi;
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const scope = yield* Effect.scope;
  const inFlightLists = new Map<string, Deferred.Deferred<CloudReviewsResult, CloudReviewError>>();

  const deduplicatedList = (
    key: string,
    compute: () => Effect.Effect<CloudReviewsResult, CloudReviewError>,
  ): Effect.Effect<CloudReviewsResult, CloudReviewError> =>
    Effect.suspend(() => {
      const existing = inFlightLists.get(key);
      if (existing !== undefined) return Effect.succeed(existing);
      const next = Deferred.makeUnsafe<CloudReviewsResult, CloudReviewError>();
      inFlightLists.set(key, next);
      return compute().pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlightLists.get(key) === next) {
              inFlightLists.delete(key);
            }
          }),
        ),
        Deferred.into(next),
        Effect.forkIn(scope),
        Effect.as(next),
      );
    }).pipe(Effect.uninterruptible, Effect.flatMap(Deferred.await));

  const fetchList = Effect.fn("CloudReviews.fetchList")(function* (
    params: URLSearchParams,
  ): Effect.fn.Return<CloudReviewsResult, CloudReviewError> {
    const creds = yield* credentials;
    if (creds === null) return EMPTY_REVIEWS_RESULT;
    const query = params.toString();
    const reply = yield* request(
      "GET",
      `/api/dockyard/reviews${query ? `?${query}` : ""}`,
      undefined,
      REVIEW_CAPABILITY_HEADERS,
    ).pipe(
      Effect.mapError((err) =>
        err.code === "capability_denied"
          ? new CloudReviewError({ reason: "unauthorized" })
          : new CloudReviewError({ reason: "failed" }),
      ),
    );
    if (reply.status < 200 || reply.status >= 300) {
      return yield* mapStatusToError(reply.status);
    }
    return yield* decodeReviewsResult(reply.text).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("D7 reviews list returned unexpected JSON", { cause }),
      ),
      Effect.mapError(() => new CloudReviewError({ reason: "failed" })),
    );
  });

  const callDetail = Effect.fn("CloudReviews.callDetail")(function* (
    method: "GET" | "POST",
    pathname: string,
    body?: unknown,
  ): Effect.fn.Return<CloudReviewDetailResult, CloudReviewError> {
    const creds = yield* credentials;
    if (creds === null) {
      return yield* new CloudReviewError({ reason: "unavailable" });
    }
    const reply = yield* request(method, pathname, body, REVIEW_CAPABILITY_HEADERS).pipe(
      Effect.mapError((err) =>
        err.code === "capability_denied"
          ? new CloudReviewError({ reason: "unauthorized" })
          : new CloudReviewError({ reason: "failed" }),
      ),
    );
    if (reply.status < 200 || reply.status >= 300) {
      return yield* mapStatusToError(reply.status);
    }
    return yield* decodeReviewDetailResult(reply.text).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("D7 review detail returned unexpected JSON", { cause }),
      ),
      Effect.mapError(() => new CloudReviewError({ reason: "failed" })),
    );
  });

  const getThreadReviews = Effect.fn("CloudReviews.getThreadReviews")(function* (
    input: CloudThreadReviewsInput,
  ) {
    yield* Effect.annotateCurrentSpan({
      threadId: input.threadId,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
    });
    const explicitLocalProjectId = yield* CallingLocalProject;
    const localProjectId =
      explicitLocalProjectId ??
      (Option.isSome(orchestrator)
        ? (yield* orchestrator.value
            .getThreadShell(input.threadId)
            .pipe(Effect.orElseSucceed(() => null)))?.projectId
        : undefined);
    const params = new URLSearchParams({ threadId: input.threadId });
    if (input.repo) params.set("repo", input.repo);
    if (input.branch) params.set("branch", input.branch);
    return yield* deduplicatedList(`thread:${localProjectId ?? ""}:${params.toString()}`, () =>
      fetchList(params).pipe(
        Effect.provideService(CallingThread, input.threadId),
        Effect.provideService(CallingLocalProject, localProjectId),
      ),
    );
  });

  const getPullRequestReviews = Effect.fn("CloudReviews.getPullRequestReviews")(function* (
    input: CloudPullRequestReviewsInput,
  ) {
    yield* Effect.annotateCurrentSpan({ repo: input.repo, branch: input.branch });
    const params = new URLSearchParams({ repo: input.repo, branch: input.branch });
    return yield* deduplicatedList(`pr:${params.toString()}`, () => fetchList(params));
  });

  const list = Effect.fn("CloudReviews.list")(function* (input: CloudReviewListInput) {
    const params = new URLSearchParams();
    if (input.orgId) params.set("orgId", input.orgId);
    if (input.threadId) params.set("threadId", input.threadId);
    if (input.repo) params.set("repo", input.repo);
    if (input.branch) params.set("branch", input.branch);
    if (input.projectId) params.set("projectId", input.projectId);
    if (input.workstreamId) params.set("workstreamId", input.workstreamId);
    if (input.state) params.set("state", input.state);
    if (input.limit !== undefined) params.set("limit", String(Math.trunc(input.limit)));
    return yield* deduplicatedList(`list:${params.toString()}`, () =>
      input.threadId
        ? fetchList(params).pipe(Effect.provideService(CallingThread, input.threadId))
        : fetchList(params),
    );
  });

  const getDetail = Effect.fn("CloudReviews.getDetail")(function* (input: CloudReviewDetailInput) {
    yield* Effect.annotateCurrentSpan({ reviewId: input.reviewId });
    return yield* callDetail(
      "GET",
      withOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(input.reviewId)}`, input.orgId),
    );
  });

  const triage = Effect.fn("CloudReviews.triage")(function* (input: CloudReviewTriageInput) {
    yield* Effect.annotateCurrentSpan({ reviewId: input.reviewId });
    const { reviewId, orgId, ...payload } = input;
    return yield* callDetail(
      "POST",
      withOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/triage`, orgId),
      { ...payload, actorKind: "user" },
    );
  });

  const respond = Effect.fn("CloudReviews.respond")(function* (input: CloudReviewRespondInput) {
    yield* Effect.annotateCurrentSpan({ reviewId: input.reviewId });
    const { reviewId, orgId, ...payload } = input;
    return yield* callDetail(
      "POST",
      withOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/responses`, orgId),
      { ...payload, actorKind: "user" },
    );
  });

  const submit = Effect.fn("CloudReviews.submit")(function* (input: CloudReviewSubmitInput) {
    yield* Effect.annotateCurrentSpan({ reviewId: input.reviewId, verdict: input.verdict });
    const { reviewId, orgId, ...payload } = input;
    return yield* callDetail(
      "POST",
      withOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/submit`, orgId),
      { ...payload, actorKind: "user" },
    );
  });

  const lifecycle = Effect.fn("CloudReviews.lifecycle")(function* (
    input: CloudReviewLifecycleInput,
  ) {
    yield* Effect.annotateCurrentSpan({ reviewId: input.reviewId, action: input.action });
    const { reviewId, orgId, ...payload } = input;
    return yield* callDetail(
      "POST",
      withOrgQuery(`/api/dockyard/reviews/${encodeURIComponent(reviewId)}/lifecycle`, orgId),
      { ...payload, actorKind: "user" },
    );
  });

  const callSettings = Effect.fn("CloudReviews.callSettings")(function* (
    method: "GET" | "PUT",
    pathname: string,
    body?: unknown,
  ): Effect.fn.Return<CloudReviewSettingsResult, CloudReviewError> {
    const creds = yield* credentials;
    if (creds === null) {
      return yield* new CloudReviewError({ reason: "unavailable" });
    }
    const reply = yield* request(method, pathname, body, REVIEW_CAPABILITY_HEADERS).pipe(
      Effect.mapError((err) =>
        err.code === "capability_denied"
          ? new CloudReviewError({ reason: "unauthorized" })
          : new CloudReviewError({ reason: "failed" }),
      ),
    );
    if (reply.status < 200 || reply.status >= 300) {
      return yield* mapStatusToError(reply.status);
    }
    return yield* decodeReviewSettingsResult(reply.text).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("D7 review settings returned unexpected JSON", { cause }),
      ),
      Effect.mapError(() => new CloudReviewError({ reason: "failed" })),
    );
  });

  const getSettings = Effect.fn("CloudReviews.getSettings")(function* (
    input: CloudReviewSettingsInput,
  ) {
    const params = new URLSearchParams();
    if (input.orgId) params.set("orgId", input.orgId);
    if (input.localProjectId) params.set("localProjectId", input.localProjectId);
    if (input.repo) params.set("repo", input.repo);
    const query = params.toString();
    const basePath = input.projectId
      ? `/api/dockyard/projects/${encodeURIComponent(input.projectId)}/reviews/settings`
      : "/api/dockyard/reviews/settings";
    return yield* callSettings("GET", `${basePath}${query ? `?${query}` : ""}`).pipe(
      Effect.provideService(CallingLocalProject, input.localProjectId),
    );
  });

  const updateSettings = Effect.fn("CloudReviews.updateSettings")(function* (
    input: CloudReviewSettingsUpdateInput,
  ) {
    const params = new URLSearchParams();
    if (input.orgId) params.set("orgId", input.orgId);
    if (input.repo) params.set("repo", input.repo);
    const query = params.toString();
    const basePath = input.projectId
      ? `/api/dockyard/projects/${encodeURIComponent(input.projectId)}/reviews/settings`
      : "/api/dockyard/reviews/settings";
    return yield* callSettings("PUT", `${basePath}${query ? `?${query}` : ""}`, {
      defaultReviewer: input.defaultReviewer,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
      ...(input.repo ? { repo: input.repo } : {}),
    }).pipe(Effect.provideService(CallingLocalProject, input.localProjectId));
  });

  return CloudReviews.of({
    getThreadReviews,
    getPullRequestReviews,
    list,
    getDetail,
    triage,
    respond,
    submit,
    lifecycle,
    getSettings,
    updateSettings,
  });
});

export const layer = Layer.effect(CloudReviews, make);

export const layerNoop = Layer.succeed(
  CloudReviews,
  CloudReviews.of({
    getThreadReviews: Effect.fn("CloudReviews.getThreadReviews")(() =>
      Effect.succeed(EMPTY_REVIEWS_RESULT),
    ),
    getPullRequestReviews: Effect.fn("CloudReviews.getPullRequestReviews")(() =>
      Effect.succeed(EMPTY_REVIEWS_RESULT),
    ),
    list: Effect.fn("CloudReviews.list")(() => Effect.succeed(EMPTY_REVIEWS_RESULT)),
    getDetail: Effect.fn("CloudReviews.getDetail")(() =>
      Effect.fail(new CloudReviewError({ reason: "unavailable" })),
    ),
    triage: Effect.fn("CloudReviews.triage")(() =>
      Effect.fail(new CloudReviewError({ reason: "unavailable" })),
    ),
    respond: Effect.fn("CloudReviews.respond")(() =>
      Effect.fail(new CloudReviewError({ reason: "unavailable" })),
    ),
    submit: Effect.fn("CloudReviews.submit")(() =>
      Effect.fail(new CloudReviewError({ reason: "unavailable" })),
    ),
    lifecycle: Effect.fn("CloudReviews.lifecycle")(() =>
      Effect.fail(new CloudReviewError({ reason: "unavailable" })),
    ),
    getSettings: Effect.fn("CloudReviews.getSettings")(() =>
      Effect.fail(new CloudReviewError({ reason: "unavailable" })),
    ),
    updateSettings: Effect.fn("CloudReviews.updateSettings")(() =>
      Effect.fail(new CloudReviewError({ reason: "unavailable" })),
    ),
  }),
);
