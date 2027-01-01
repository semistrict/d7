import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts/server";
import {
  CLI_RELEASE_CHECKSUMS_FILE,
  CLI_RELEASE_LATEST_URL,
  CLI_RELEASE_NIGHTLY_FEED_URL,
  cliReleaseAssetUrl,
} from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const nightlyVersion = "0.1.19-nightly.20270101.90";
const stableVersion = "0.1.19";

const makeService = (httpClient: HttpClient.HttpClient) =>
  NpmRelease.make().pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

it.effect("reads the Dockyard 7 nightly feed pointer and caches results for one minute", () =>
  Effect.gen(function* () {
    const requests: Array<{ method: string; url: string }> = [];
    const service = yield* makeService(
      HttpClient.make((request) => {
        requests.push({ method: request.method, url: request.url });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                tag_name: `v${nightlyVersion}`,
                name: `Dockyard 7 Nightly ${nightlyVersion}`,
                body: "- fix",
              }),
            ),
          ),
        );
      }),
    );

    expect(yield* service.get({ spec: "nightly" })).toEqual({ version: nightlyVersion });
    expect(yield* service.get({ spec: "nightly" })).toEqual({ version: nightlyVersion });
    expect(requests).toEqual([{ method: "GET", url: CLI_RELEASE_NIGHTLY_FEED_URL }]);

    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: "nightly" })).toEqual({ version: nightlyVersion });
    expect(requests).toHaveLength(2);
  }),
);

it.effect("retains migration compatibility metadata when present on the release pointer", () =>
  Effect.gen(function* () {
    const service = yield* makeService(
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                tag_name: `v${nightlyVersion}`,
                databaseMigration: 204,
              }),
            ),
          ),
        ),
      ),
    );

    expect(yield* service.get({ spec: "nightly" })).toEqual({
      version: nightlyVersion,
      databaseMigration: 204,
    });
  }),
);

it.effect("reads latest stable release and treats a missing stable release index as null", () =>
  Effect.gen(function* () {
    let hasStable = false;
    const accepts: Array<string | undefined> = [];
    const service = yield* makeService(
      HttpClient.make((request) => {
        expect(request.url).toBe(CLI_RELEASE_LATEST_URL);
        accepts.push(request.headers["accept"]);
        const body = hasStable
          ? { tag_name: `v${stableVersion}` }
          : { payload: { releasesIndexRoute: { page: 1 } } };
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body))),
        );
      }),
    );

    expect(yield* service.get({ spec: "latest" })).toBeNull();
    hasStable = true;
    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: "latest" })).toEqual({ version: stableVersion });
    expect(accepts).toEqual(["application/json", "application/json"]);
  }),
);

it.effect("checks exact versions against the GitHub release checksums asset", () =>
  Effect.gen(function* () {
    const requests: Array<{ method: string; url: string }> = [];
    const publishedUrl = cliReleaseAssetUrl(nightlyVersion, CLI_RELEASE_CHECKSUMS_FILE);
    const missingUrl = cliReleaseAssetUrl(
      "0.1.19-nightly.20270101.7111",
      CLI_RELEASE_CHECKSUMS_FILE,
    );
    const service = yield* makeService(
      HttpClient.make((request) => {
        requests.push({ method: request.method, url: request.url });
        const status = request.url === publishedUrl ? 200 : 404;
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })));
      }),
    );

    expect(yield* service.get({ spec: nightlyVersion })).toEqual({ version: nightlyVersion });
    expect(yield* service.get({ spec: "0.1.19-nightly.20270101.7111" })).toBeNull();
    expect(requests).toEqual([
      { method: "HEAD", url: publishedUrl },
      { method: "HEAD", url: missingUrl },
    ]);
  }),
);

it.effect("retries a failed lookup instead of caching the failure", () =>
  Effect.gen(function* () {
    let calls = 0;
    const service = yield* makeService(
      HttpClient.make((request) => {
        calls += 1;
        if (calls === 1) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(new ReadableStream())),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ tag_name: `v${nightlyVersion}` })),
          ),
        );
      }),
    );

    const first = yield* service.get({ spec: "nightly" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    const firstResult = yield* Fiber.join(first);
    expect(Result.isFailure(firstResult)).toBe(true);
    if (Result.isFailure(firstResult)) {
      expect(firstResult.failure).toBeInstanceOf(ServerNpmReleaseError);
    }

    expect(yield* service.get({ spec: "nightly" })).toEqual({ version: nightlyVersion });
    expect(calls).toBe(2);
  }),
);

it.effect("rejects invalid release metadata or mismatched tracks", () =>
  Effect.gen(function* () {
    const service = yield* makeService(
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ tag_name: `v${stableVersion}` })),
          ),
        ),
      ),
    );

    const found = yield* service.get({ spec: "nightly" }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) {
      expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
    }
  }),
);

it.effect.each(["--registry=https://example.com"])(
  "rejects invalid release specs before making a request: %s",
  (spec) =>
    Effect.gen(function* () {
      const service = yield* makeService(
        HttpClient.make(() => Effect.die("invalid specs must not issue HTTP requests")),
      );
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
    }),
);
