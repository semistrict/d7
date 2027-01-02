import { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { makeDockyardApi } from "./dockyardApi.ts";

export class CloudReviewGuideError extends Schema.TaggedError<CloudReviewGuideError>()(
  "CloudReviewGuideError",
  {
    reason: Schema.Literals(["unavailable", "unauthorized", "invalid", "failed"]),
    detail: Schema.optional(Schema.String),
  },
) {}

const CloudReviewGuideGetResponse = Schema.Struct({
  guide: Schema.NullOr(PullRequestReviewGuide),
});

const CloudReviewGuidePutResponse = Schema.Struct({
  guide: PullRequestReviewGuide,
});

const decodeGetResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CloudReviewGuideGetResponse),
);
const decodePutResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CloudReviewGuidePutResponse),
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
    ) => Effect.Effect<Option.Option<PullRequestReviewGuide>, CloudReviewGuideError>;
    readonly put: (
      key: ThreadPullRequestKey,
      guide: PullRequestReviewGuide,
    ) => Effect.Effect<PullRequestReviewGuide, CloudReviewGuideError>;
  }
>()("t3/cloud/CloudReviewGuides") {}

const make = Effect.gen(function* () {
  const { credentials, request } = yield* makeDockyardApi;

  const isLinked = credentials.pipe(Effect.map((creds) => creds !== null));

  const get: CloudReviewGuides["Service"]["get"] = Effect.fn("CloudReviewGuides.get")(
    function* (key) {
      const creds = yield* credentials;
      if (creds === null) {
        return yield* new CloudReviewGuideError({ reason: "unavailable" });
      }
      const params = new URLSearchParams({
        host: key.host,
        repository: key.repository,
        number: String(key.number),
      });
      const reply = yield* request("GET", `/api/dockyard/review-guides?${params.toString()}`).pipe(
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
      return Option.fromNullishOr(decoded.guide);
    },
  );

  const put: CloudReviewGuides["Service"]["put"] = Effect.fn("CloudReviewGuides.put")(
    function* (key, guide) {
      const creds = yield* credentials;
      if (creds === null) {
        return yield* new CloudReviewGuideError({ reason: "unavailable" });
      }
      const reply = yield* request("PUT", "/api/dockyard/review-guides", {
        host: key.host,
        repository: key.repository,
        number: key.number,
        guide,
      }).pipe(
        Effect.mapError((err) =>
          err.code === "capability_denied"
            ? new CloudReviewGuideError({ reason: "unauthorized", detail: err.message })
            : new CloudReviewGuideError({ reason: "failed", detail: err.message }),
        ),
      );
      if (reply.status < 200 || reply.status >= 300) {
        return yield* mapStatusToError(reply.status);
      }
      const decoded = yield* decodePutResponse(reply.text).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("D7 review guide write returned unexpected JSON", { cause }),
        ),
        Effect.mapError(() => new CloudReviewGuideError({ reason: "failed" })),
      );
      return decoded.guide;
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
