import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts/server";
import {
  CLI_RELEASE_CHECKSUMS_FILE,
  CLI_RELEASE_LATEST_URL,
  CLI_RELEASE_NIGHTLY_FEED_URL,
  cliReleaseAssetUrl,
  cliReleaseChannelOf,
  npmReleaseDatabaseMigration,
} from "@t3tools/shared/cliRelease";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const TagVersionPattern = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const GithubReleasePointer = Schema.Struct({
  tag_name: Schema.optionalKey(Schema.String),
  databaseMigration: Schema.optionalKey(Schema.Int),
  t3code: Schema.optionalKey(Schema.Unknown),
});
const decodeGithubReleasePointer = Schema.decodeUnknownOption(
  Schema.fromJsonString(GithubReleasePointer),
);
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

const LOOKUP_TIMEOUT = Duration.seconds(15);

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

function toGithubRelease(
  spec: "latest" | "nightly",
  json: string,
): Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError> {
  const decoded = Option.getOrUndefined(decodeGithubReleasePointer(json));
  if (decoded === undefined) {
    return Effect.fail(
      new ServerNpmReleaseError({ reason: "GitHub returned invalid release metadata." }),
    );
  }
  if (decoded.tag_name === undefined) {
    // GitHub redirects /releases/latest to /releases when no stable release exists,
    // returning a releases index JSON object without tag_name.
    return spec === "latest"
      ? Effect.succeed(null)
      : Effect.fail(
          new ServerNpmReleaseError({ reason: "GitHub returned invalid release metadata." }),
        );
  }
  const version = TagVersionPattern.exec(decoded.tag_name.trim())?.[1];
  const expectedChannel = spec === "nightly" ? "nightly" : "stable";
  if (version === undefined || cliReleaseChannelOf(version) !== expectedChannel) {
    return Effect.fail(
      new ServerNpmReleaseError({ reason: "GitHub returned invalid release metadata." }),
    );
  }
  const databaseMigration = decoded.databaseMigration ?? npmReleaseDatabaseMigration(decoded);
  return Effect.succeed({
    version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  });
}

// Dockyard 7 ships on GitHub releases rather than npm's upstream `t3` package, so
// release lookups resolve against GitHub's release feed instead of registry.npmjs.org.
export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  const unreachable = new ServerNpmReleaseError({
    reason: "Could not reach Dockyard 7 releases on GitHub.",
  });

  const lookupTrack = Effect.fn("NpmRelease.lookupTrack")(function* (spec: "latest" | "nightly") {
    const request =
      spec === "nightly"
        ? HttpClientRequest.get(CLI_RELEASE_NIGHTLY_FEED_URL)
        : HttpClientRequest.get(CLI_RELEASE_LATEST_URL).pipe(
            HttpClientRequest.setHeader("Accept", "application/json"),
          );
    const json = yield* Effect.gen(function* () {
      const response = yield* http.execute(request);
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    }).pipe(
      Effect.timeout(LOOKUP_TIMEOUT),
      Effect.mapError(() => unreachable),
    );
    return Option.isNone(json) ? null : yield* toGithubRelease(spec, json.value);
  });

  const lookupExactVersion = Effect.fn("NpmRelease.lookupExactVersion")(function* (spec: string) {
    const url = cliReleaseAssetUrl(spec, CLI_RELEASE_CHECKSUMS_FILE);
    return yield* Effect.gen(function* () {
      const response = yield* http.execute(HttpClientRequest.head(url));
      if (response.status === 404) return null;
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return { version: spec } satisfies ServerNpmRelease;
    }).pipe(
      Effect.timeout(LOOKUP_TIMEOUT),
      Effect.mapError(() => unreachable),
    );
  });

  const cache = yield* Cache.makeWith(
    Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      if (spec === "nightly" || spec === "latest") {
        return yield* lookupTrack(spec);
      }
      return yield* lookupExactVersion(spec);
    }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );

  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make());
