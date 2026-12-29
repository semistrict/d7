import {
  HotbedCommandError,
  HotbedCommandState,
  type HotbedCommandProgress,
  type HotbedPullRequestReviewsInput,
  type HotbedReviewsResult,
  type HotbedStopCommandInput,
  type HotbedThreadCommand,
  type HotbedThreadCommandsInput,
  type HotbedThreadCommandsResult,
  type HotbedThreadReviewsInput,
} from "@t3tools/contracts/hotbed";
import { EMPTY_REVIEWS_RESULT, makeHotbedReviewsOps } from "./HotbedReviews.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { parseHotbedTokenJson, type HotbedControllerAuth } from "@t3tools/shared/hotbedAuth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DockyardLink from "../cloud/DockyardLink.ts";
import * as ProcessRunner from "../processRunner.ts";

const EMPTY_RESULT: HotbedThreadCommandsResult = {
  sessionId: null,
  cockpitUrl: null,
  commands: [],
};

const MAX_ERROR_DETAIL_CHARS = 200;
const HOTBED_TOKEN_HIT_TTL_MS = 60_000;
const HOTBED_TOKEN_MISS_TTL_MS = 15_000;
const HOTBED_TOKEN_JQ = "{controller,token}";

// Project live commands and bound argv so large inline scripts never blow past maxOutputBytes.
const SESSION_STATUS_JQ =
  '{id,cockpitUrl,commands:[(.commands // [])[] | select(.state == "running" or .state == "queued" or .state == "paused" or .state == "parked") | {id,workspaceId,node,description,argv:((.argv // "")[0:240]),kind,state,url,reason,progress,queuedAt,startedAt,cockpitUrl}]}';

const RawProgress = Schema.Struct({
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  percent: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  done: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  total: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  etaSeconds: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  updatedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const RawCommand = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  node: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  argv: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: HotbedCommandState,
  url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  progress: Schema.optionalKey(Schema.NullOr(RawProgress)),
  queuedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  startedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  cockpitUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const RawSessionStatus = Schema.Struct({
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  cockpitUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  commands: Schema.optionalKey(Schema.NullOr(Schema.Array(RawCommand))),
});

const RawCliError = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
    }),
  ),
});

const decodeSessionStatus = Schema.decodeUnknownOption(Schema.fromJsonString(RawSessionStatus));
const decodeCliError = Schema.decodeUnknownOption(Schema.fromJsonString(RawCliError));

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function boundedDetail(value: string | null | undefined): string | undefined {
  const clean = nonEmpty(value)?.replace(/\s+/g, " ");
  if (!clean) return undefined;
  return clean.length > MAX_ERROR_DETAIL_CHARS
    ? `${clean.slice(0, MAX_ERROR_DETAIL_CHARS - 1)}…`
    : clean;
}

function normalizeProgress(
  raw: typeof RawProgress.Type | null | undefined,
): HotbedCommandProgress | undefined {
  if (!raw) return undefined;
  const status = nonEmpty(raw.status);
  const percent =
    typeof raw.percent === "number" && Number.isFinite(raw.percent) ? raw.percent : undefined;
  const done = typeof raw.done === "number" && Number.isFinite(raw.done) ? raw.done : undefined;
  const total = typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : undefined;
  const etaSeconds =
    typeof raw.etaSeconds === "number" && Number.isFinite(raw.etaSeconds)
      ? raw.etaSeconds
      : undefined;
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined;
  if (
    status === undefined &&
    percent === undefined &&
    done === undefined &&
    total === undefined &&
    etaSeconds === undefined &&
    updatedAt === undefined
  ) {
    return undefined;
  }
  return {
    ...(status !== undefined ? { status } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(done !== undefined ? { done } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(etaSeconds !== undefined ? { etaSeconds } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function normalizeCommand(raw: typeof RawCommand.Type): HotbedThreadCommand | null {
  const id = nonEmpty(raw.id);
  if (!id) return null;
  const workspaceId = nonEmpty(raw.workspaceId);
  const node = nonEmpty(raw.node);
  const description = nonEmpty(raw.description);
  const argv = nonEmpty(raw.argv);
  const kind = nonEmpty(raw.kind);
  const url = nonEmpty(raw.url);
  const reason = nonEmpty(raw.reason);
  const progress = normalizeProgress(raw.progress);
  const queuedAt =
    typeof raw.queuedAt === "number" && Number.isFinite(raw.queuedAt) && raw.queuedAt > 0
      ? raw.queuedAt
      : undefined;
  const startedAt =
    typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) && raw.startedAt > 0
      ? raw.startedAt
      : undefined;
  const cockpitUrl = nonEmpty(raw.cockpitUrl);
  return {
    id,
    state: raw.state,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(node !== undefined ? { node } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(argv !== undefined ? { argv } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(queuedAt !== undefined ? { queuedAt } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(cockpitUrl !== undefined ? { cockpitUrl } : {}),
  };
}

function mapRunnerError(
  operation: string,
  error: ProcessRunner.ProcessRunError,
): Effect.Effect<never, HotbedCommandError> {
  const reason = error._tag === "ProcessTimeoutError" ? ("timeout" as const) : ("failed" as const);
  return Effect.logWarning("Hotbed CLI process failed", {
    operation,
    errorTag: error._tag,
    errorMessage: error.message,
  }).pipe(Effect.andThen(Effect.fail(new HotbedCommandError({ reason }))));
}

function mapCliFailure(
  operation: string,
  result: ProcessRunner.ProcessRunOutput,
): Effect.Effect<never, HotbedCommandError> {
  const parsed = decodeCliError(result.stdout.trim());
  const code = parsed._tag === "Some" ? nonEmpty(parsed.value.error?.code) : undefined;
  const detail = parsed._tag === "Some" ? boundedDetail(parsed.value.error?.message) : undefined;
  if (code === "NOT_FOUND") {
    return Effect.fail(new HotbedCommandError({ reason: "not-found" }));
  }
  const reason =
    code === "UNAUTHENTICATED" || code === "PERMISSION_DENIED"
      ? ("unauthorized" as const)
      : ("failed" as const);
  return Effect.logWarning("Hotbed CLI exited non-zero", {
    operation,
    exitCode: result.code,
    ...(code !== undefined ? { code } : {}),
    ...(detail !== undefined ? { detail } : {}),
  }).pipe(Effect.andThen(Effect.fail(new HotbedCommandError({ reason }))));
}

export const resolveHotbedCommand = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  if (env.T3CODE_HOTBED === "0") return undefined;
  const path = yield* Path.Path;
  const command = yield* resolveCommandPath("hotbed");
  if (!command || !path.isAbsolute(command)) return undefined;
  return command;
});

export class HotbedCommands extends Context.Service<
  HotbedCommands,
  {
    readonly getThreadCommands: (
      input: HotbedThreadCommandsInput,
    ) => Effect.Effect<HotbedThreadCommandsResult, HotbedCommandError>;
    readonly stopCommand: (
      input: HotbedStopCommandInput,
    ) => Effect.Effect<void, HotbedCommandError>;
    /** Server-internal ambient auth for embedded Hotbed Cockpit views; never expose over RPC. */
    readonly getControllerAuth: Effect.Effect<HotbedControllerAuth | null>;
    readonly getThreadReviews: (
      input: HotbedThreadReviewsInput,
    ) => Effect.Effect<HotbedReviewsResult, HotbedCommandError>;
    readonly getPullRequestReviews: (
      input: HotbedPullRequestReviewsInput,
    ) => Effect.Effect<HotbedReviewsResult, HotbedCommandError>;
  }
>()("t3/hotbed/HotbedCommands") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const resolveController = yield* DockyardLink.makeLinkedHotbedControllerResolver;
  const command = yield* resolveHotbedCommand;
  const scope = yield* Effect.scope;
  const inFlight = new Map<
    ThreadId,
    Deferred.Deferred<HotbedThreadCommandsResult, HotbedCommandError>
  >();
  let cachedAuth: {
    readonly value: HotbedControllerAuth | null;
    readonly expiresAt: number;
  } | null = null;
  let authInFlight: Deferred.Deferred<HotbedControllerAuth | null> | null = null;

  const commandEnv = Effect.gen(function* () {
    const controller = yield* resolveController();
    const env: NodeJS.ProcessEnv = {
      HOTBED_SESSION: "",
      ...(controller ? { HOTBED_CONTROLLER: controller } : {}),
    };
    return env;
  });

  const readThreadCommands = Effect.fn("HotbedCommands.readThreadCommands")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<HotbedThreadCommandsResult, HotbedCommandError> {
    if (!command) return EMPTY_RESULT;
    const env = yield* commandEnv;
    const result = yield* runner
      .run({
        command,
        args: ["session", "status", "--t3code-thread-id", threadId, "--jq", SESSION_STATUS_JQ],
        env,
        timeout: "6 seconds",
        maxOutputBytes: 64 * 1024,
      })
      .pipe(Effect.catch((error) => mapRunnerError("session status", error)));
    if (result.code !== 0) {
      const parsed = decodeCliError(result.stdout.trim());
      if (parsed._tag === "Some" && parsed.value.error?.code === "NOT_FOUND") {
        return EMPTY_RESULT;
      }
      return yield* mapCliFailure("session status", result);
    }
    const decoded = decodeSessionStatus(result.stdout.trim());
    if (decoded._tag === "None") {
      yield* Effect.logWarning("Hotbed session status returned unexpected JSON", { threadId });
      return yield* new HotbedCommandError({ reason: "failed" });
    }
    const sessionId = nonEmpty(decoded.value.id) ?? null;
    const cockpitUrl = nonEmpty(decoded.value.cockpitUrl) ?? null;
    const commands = (decoded.value.commands ?? [])
      .map(normalizeCommand)
      .filter((entry): entry is HotbedThreadCommand => entry !== null);
    return { sessionId, cockpitUrl, commands };
  });

  const getThreadCommands = Effect.fn("HotbedCommands.getThreadCommands")(function* (
    input: HotbedThreadCommandsInput,
  ): Effect.fn.Return<HotbedThreadCommandsResult, HotbedCommandError> {
    if (!command) return EMPTY_RESULT;
    yield* Effect.annotateCurrentSpan({ threadId: input.threadId });
    const deferred = yield* Effect.suspend(() => {
      const existing = inFlight.get(input.threadId);
      if (existing !== undefined) return Effect.succeed(existing);
      const next = Deferred.makeUnsafe<HotbedThreadCommandsResult, HotbedCommandError>();
      inFlight.set(input.threadId, next);
      return readThreadCommands(input.threadId).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlight.get(input.threadId) === next) {
              inFlight.delete(input.threadId);
            }
          }),
        ),
        Deferred.into(next),
        Effect.forkIn(scope),
        Effect.as(next),
      );
    }).pipe(Effect.uninterruptible);
    return yield* Deferred.await(deferred);
  });

  const stopCommand = Effect.fn("HotbedCommands.stopCommand")(function* (
    input: HotbedStopCommandInput,
  ): Effect.fn.Return<void, HotbedCommandError> {
    if (!command) {
      return yield* new HotbedCommandError({ reason: "unavailable" });
    }
    yield* Effect.annotateCurrentSpan({
      commandId: input.commandId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    const env = yield* commandEnv;
    const result = yield* runner
      .run({
        command,
        args: [
          "stop",
          input.commandId,
          ...(input.sessionId ? ["-s", input.sessionId] : []),
          // Project to a tiny value on success so large command payloads never trip output caps;
          // CLI error envelopes still write structured JSON to stdout on non-zero exit.
          "--jq",
          ".id",
        ],
        env,
        timeout: "10 seconds",
        maxOutputBytes: 16 * 1024,
        outputMode: "truncate",
      })
      .pipe(Effect.catch((error) => mapRunnerError("stop", error)));
    if (result.code === 0) return;
    return yield* mapCliFailure("stop", result);
  });

  const readControllerAuth = Effect.fn("HotbedCommands.readControllerAuth")(function* () {
    if (!command) return null;
    const env = yield* commandEnv;
    const result = yield* runner
      .run({
        command,
        args: ["token", "--jq", HOTBED_TOKEN_JQ],
        env,
        timeout: "3 seconds",
        maxOutputBytes: 8 * 1024,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (result === null || result.code !== 0) return null;
    return parseHotbedTokenJson(result.stdout);
  });

  const getControllerAuth = Effect.gen(function* () {
    if (!command) return null;
    const now = yield* Clock.currentTimeMillis;
    if (cachedAuth !== null && now < cachedAuth.expiresAt) {
      return cachedAuth.value;
    }
    const deferred = yield* Effect.suspend(() => {
      if (authInFlight !== null) return Effect.succeed(authInFlight);
      const next = Deferred.makeUnsafe<HotbedControllerAuth | null>();
      authInFlight = next;
      return readControllerAuth().pipe(
        Effect.tap((value) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((doneAt) => {
              cachedAuth = {
                value,
                expiresAt:
                  doneAt + (value !== null ? HOTBED_TOKEN_HIT_TTL_MS : HOTBED_TOKEN_MISS_TTL_MS),
              };
            }),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (authInFlight === next) authInFlight = null;
          }),
        ),
        Deferred.into(next),
        Effect.forkIn(scope),
        Effect.as(next),
      );
    }).pipe(Effect.uninterruptible);
    return yield* Deferred.await(deferred);
  }).pipe(Effect.withSpan("HotbedCommands.getControllerAuth"));

  const reviewsOps = makeHotbedReviewsOps({
    command,
    runner,
    commandEnv,
    scope,
    mapRunnerError,
    mapCliFailure,
  });

  return HotbedCommands.of({
    getThreadCommands,
    stopCommand,
    getControllerAuth,
    getThreadReviews: reviewsOps.getThreadReviews,
    getPullRequestReviews: reviewsOps.getPullRequestReviews,
  });
});

export const layer = Layer.effect(HotbedCommands, make);

export const layerNoop = Layer.succeed(
  HotbedCommands,
  HotbedCommands.of({
    getThreadCommands: Effect.fn("HotbedCommands.getThreadCommands")(() =>
      Effect.succeed(EMPTY_RESULT),
    ),
    stopCommand: Effect.fn("HotbedCommands.stopCommand")(() =>
      Effect.fail(new HotbedCommandError({ reason: "unavailable" })),
    ),
    getControllerAuth: Effect.succeed(null),
    getThreadReviews: Effect.fn("HotbedCommands.getThreadReviews")(() =>
      Effect.succeed(EMPTY_REVIEWS_RESULT),
    ),
    getPullRequestReviews: Effect.fn("HotbedCommands.getPullRequestReviews")(() =>
      Effect.succeed(EMPTY_REVIEWS_RESULT),
    ),
  }),
);
