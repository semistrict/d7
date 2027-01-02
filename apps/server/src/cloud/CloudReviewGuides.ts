import { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CallingLocalProject, makeDockyardApi } from "./dockyardApi.ts";

export class CloudReviewGuideError extends Schema.TaggedError<CloudReviewGuideError>()(
  "CloudReviewGuideError",
  {
    reason: Schema.Literals(["unavailable", "unauthorized", "invalid", "failed"]),
    detail: Schema.optional(Schema.String),
  },
) {}

export interface CloudReviewGuideGetOptions {
  readonly localProjectId?: string | undefined;
  readonly orgId?: string | undefined;
}

export interface CloudReviewGuidePutOptions {
  readonly localProjectId?: string | undefined;
  readonly orgId?: string | undefined;
  readonly expectedRevision?: number | undefined;
}

export interface CloudReviewGuideGetResult {
  readonly guide: Option.Option<PullRequestReviewGuide>;
  readonly revision: number;
  readonly orgId: string | null;
}

export type CloudReviewGuidePutResult =
  | {
      readonly _tag: "Saved";
      readonly guide: PullRequestReviewGuide;
      readonly revision: number;
      readonly orgId: string | null;
    }
  | {
      readonly _tag: "Conflict";
      readonly guide: PullRequestReviewGuide | null;
      readonly revision: number;
      readonly orgId: string | null;
    };

const CloudReviewGuideGetResponse = Schema.Struct({
  guide: Schema.NullOr(PullRequestReviewGuide),
  revision: Schema.optional(Schema.Number),
  orgId: Schema.optional(Schema.NullOr(Schema.String)),
});

const CloudReviewGuidePutResponse = Schema.Struct({
  guide: PullRequestReviewGuide,
  revision: Schema.optional(Schema.Number),
  orgId: Schema.optional(Schema.NullOr(Schema.String)),
});

const CloudReviewGuideConflictResponse = Schema.Struct({
  guide: Schema.NullOr(PullRequestReviewGuide),
  revision: Schema.optional(Schema.Number),
  orgId: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeGetResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CloudReviewGuideGetResponse),
);
const decodePutResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CloudReviewGuidePutResponse),
);
const decodeConflictResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CloudReviewGuideConflictResponse),
);

function mapStatusToError(status: number): CloudReviewGuideError {
  if (status === 401 || status === 403)
    return new CloudReviewGuideError({ reason: "unauthorized" });
  if (status === 400) return new CloudReviewGuideError({ reason: "invalid" });
  return new CloudReviewGuideError({ reason: "failed" });
}

export class CloudReviewGuides extends Context.Service<
  CloudReviewGuides,
  {
    readonly isLinked: Effect.Effect<boolean>;
    readonly get: (
      key: ThreadPullRequestKey,
      options?: CloudReviewGuideGetOptions,
    ) => Effect.Effect<CloudReviewGuideGetResult, CloudReviewGuideError>;
    readonly put: (
      key: ThreadPullRequestKey,
      guide: PullRequestReviewGuide,
      options?: CloudReviewGuidePutOptions,
    ) => Effect.Effect<CloudReviewGuidePutResult, CloudReviewGuideError>;
  }
>()("t3/cloud/CloudReviewGuides") {}

const make = Effect.gen(function* () {
  const { credentials, request } = yield* makeDockyardApi;

  const isLinked = credentials.pipe(Effect.map((creds) => creds !== null));

  const withLocalProject = <A, E, R>(
    localProjectId: string | undefined,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    localProjectId ? Effect.provideService(effect, CallingLocalProject, localProjectId) : effect;

  const get: CloudReviewGuides["Service"]["get"] = Effect.fn("CloudReviewGuides.get")(
    function* (key, options) {
      const creds = yield* credentials;
      if (creds === null) {
        return yield* new CloudReviewGuideError({ reason: "unavailable" });
      }
      const params = new URLSearchParams({
        host: key.host,
        repository: key.repository,
        number: String(key.number),
      });
      if (options?.localProjectId) {
        params.set("localProjectId", options.localProjectId);
      }
      if (options?.orgId) {
        params.set("orgId", options.orgId);
      }
      const reply = yield* withLocalProject(
        options?.localProjectId,
        request("GET", `/api/dockyard/review-guides?${params.toString()}`),
      ).pipe(
        Effect.mapError((err) =>
          err.code === "capability_denied"
            ? new CloudReviewGuideError({ reason: "unauthorized", detail: err.message })
            : new CloudReviewGuideError({ reason: "failed", detail: err.message }),
        ),
      );
      if (reply.status < 200 || reply.status >= 300) {
        return yield* mapStatusToError(reply.status);
      }
      const decoded = yield* decodeGetResponse(reply.text).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("D7 review guide read returned unexpected JSON", { cause }),
        ),
        Effect.mapError(() => new CloudReviewGuideError({ reason: "failed" })),
      );
      return {
        guide: Option.fromNullishOr(decoded.guide),
        revision: decoded.revision ?? (decoded.guide ? 1 : 0),
        orgId: decoded.orgId ?? null,
      };
    },
  );

  const put: CloudReviewGuides["Service"]["put"] = Effect.fn("CloudReviewGuides.put")(
    function* (key, guide, options) {
      const creds = yield* credentials;
      if (creds === null) {
        return yield* new CloudReviewGuideError({ reason: "unavailable" });
      }
      const params = new URLSearchParams();
      if (options?.orgId) {
        params.set("orgId", options.orgId);
      }
      const pathnameAndQuery =
        params.size > 0
          ? `/api/dockyard/review-guides?${params.toString()}`
          : "/api/dockyard/review-guides";
      const reply = yield* withLocalProject(
        options?.localProjectId,
        request("PUT", pathnameAndQuery, {
          host: key.host,
          repository: key.repository,
          number: key.number,
          guide,
          ...(options?.localProjectId ? { localProjectId: options.localProjectId } : {}),
          ...(options?.expectedRevision !== undefined
            ? { expectedRevision: options.expectedRevision }
            : {}),
        }),
      ).pipe(
        Effect.mapError((err) =>
          err.code === "capability_denied"
            ? new CloudReviewGuideError({ reason: "unauthorized", detail: err.message })
            : new CloudReviewGuideError({ reason: "failed", detail: err.message }),
        ),
      );
      if (reply.status === 409) {
        const decoded = yield* decodeConflictResponse(reply.text).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("D7 review guide conflict returned unexpected JSON", { cause }),
          ),
          Effect.mapError(() => new CloudReviewGuideError({ reason: "failed" })),
        );
        return {
          _tag: "Conflict" as const,
          guide: decoded.guide,
          revision: decoded.revision ?? (decoded.guide ? 1 : 0),
          orgId: decoded.orgId ?? null,
        };
      }
      if (reply.status < 200 || reply.status >= 300) {
        return yield* mapStatusToError(reply.status);
      }
      const decoded = yield* decodePutResponse(reply.text).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("D7 review guide write returned unexpected JSON", { cause }),
        ),
        Effect.mapError(() => new CloudReviewGuideError({ reason: "failed" })),
      );
      return {
        _tag: "Saved" as const,
        guide: decoded.guide,
        revision: decoded.revision ?? 1,
        orgId: decoded.orgId ?? null,
      };
    },
  );

  return CloudReviewGuides.of({ isLinked, get, put });
});

export const layer = Layer.effect(CloudReviewGuides, make);

export const layerNoop = Layer.succeed(
  CloudReviewGuides,
  CloudReviewGuides.of({
    isLinked: Effect.succeed(false),
    get: Effect.fn("CloudReviewGuides.get")(() =>
      Effect.fail(new CloudReviewGuideError({ reason: "unavailable" })),
    ),
    put: Effect.fn("CloudReviewGuides.put")(() =>
      Effect.fail(new CloudReviewGuideError({ reason: "unavailable" })),
    ),
  }),
);
