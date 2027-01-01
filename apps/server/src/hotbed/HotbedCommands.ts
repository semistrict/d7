import {
  HotbedAnyCommandState,
  HotbedCommandError,
  type HotbedAnyThreadCommand,
  type HotbedCommandProgress,
  type HotbedCompletedThreadCommand,
  type HotbedStopCommandInput,
  type HotbedThreadCommand,
  type HotbedThreadCommandsInput,
  type HotbedThreadCommandsResult,
} from "@t3tools/contracts/hotbed";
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
const HOTBED_ENDED_HISTORY_LIMIT = 30;
const MAX_CACHED_THREAD_SESSIONS = 256;

// Project live + recently ended commands and bound argv so large inline scripts never blow past maxOutputBytes.
const SESSION_STATUS_JQ =
  '{id,cockpitUrl,commands:[(.commands // [])[] | select(.state == "running" or .state == "queued" or .state == "paused" or .state == "parked" or .state == "succeeded" or .state == "failed" or .state == "cancelled") | {id,workspaceId,node,description,argv:((.argv // "")[0:240]),kind,state,exitCode,url,reason,progress,queuedAt,startedAt,endedAt,cockpitUrl}]}';

// `hotbed session status` only keeps just-ended commands briefly; `hotbed ps -e` supplies recent ended history.
const PS_HISTORY_JQ =
  '{commands:[(.commands // [])[] | {id,workspaceId,node:(.placement.hostname // null),description,argv:((.argv // "")[0:240]),kind,state:((.state // "") | sub("^COMMAND_STATE_";"") | ascii_downcase | if . == "canceled" then "cancelled" else . end),exitCode,url,reason,queuedAt:(if .queuedAt == null then null else (.queuedAt | tonumber?) end),startedAt:(if .startedAt == null then null else (.startedAt | tonumber?) end),endedAt:(if .endedAt == null then null else (.endedAt | tonumber?) end),cockpitUrl} | select(.state == "succeeded" or .state == "failed" or .state == "cancelled")]}';

const RawTimestamp = Schema.NullOr(Schema.Union([Schema.Number, Schema.String]));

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
  state: HotbedAnyCommandState,
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  progress: Schema.optionalKey(Schema.NullOr(RawProgress)),
  queuedAt: Schema.optionalKey(RawTimestamp),
  startedAt: Schema.optionalKey(RawTimestamp),
  endedAt: Schema.optionalKey(RawTimestamp),
  cockpitUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const RawSessionStatus = Schema.Struct({
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  cockpitUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  commands: Schema.optionalKey(Schema.NullOr(Schema.Array(RawCommand))),
});

const RawPsHistory = Schema.Struct({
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

const decodeCommand = Schema.decodeOption(Schema.fromJsonString(RawCommand));
const decodeSessionStatus = Schema.decodeUnknownOption(Schema.fromJsonString(RawSessionStatus));
const decodePsHistory = Schema.decodeUnknownOption(Schema.fromJsonString(RawPsHistory));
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

function normalizeTimestamp(value: number | string | null | undefined): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function isCompletedCommand(cmd: HotbedAnyThreadCommand): cmd is HotbedCompletedThreadCommand {
  return cmd.state === "succeeded" || cmd.state === "failed" || cmd.state === "cancelled";
}

function normalizeCommand(raw: typeof RawCommand.Type): HotbedAnyThreadCommand | null {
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
  const queuedAt = normalizeTimestamp(raw.queuedAt);
  const startedAt = normalizeTimestamp(raw.startedAt);
  const cockpitUrl = nonEmpty(raw.cockpitUrl);
  const base = {
    id,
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
  if (raw.state === "succeeded" || raw.state === "failed" || raw.state === "cancelled") {
    const exitCode =
      typeof raw.exitCode === "number" && Number.isFinite(raw.exitCode) ? raw.exitCode : undefined;
    const endedAt = normalizeTimestamp(raw.endedAt);
    return {
      ...base,
      state: raw.state,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
    };
  }
  return {
    ...base,
    state: raw.state,
  };
}

function mergeSessionAndHistoryCommands(
  sessionCommands: ReadonlyArray<HotbedAnyThreadCommand>,
  historyCommands: ReadonlyArray<HotbedCompletedThreadCommand>,
): {
  readonly commands: ReadonlyArray<HotbedThreadCommand>;
  readonly completedCommands: ReadonlyArray<HotbedCompletedThreadCommand>;
} {
  const byId = new Map<string, HotbedAnyThreadCommand>();
  for (const cmd of sessionCommands) {
    byId.set(cmd.id, cmd);
  }
  for (const hist of historyCommands) {
    const existing = byId.get(hist.id);
    if (existing === undefined) {
      byId.set(hist.id, hist);
      continue;
    }
    // Terminal states are absorbing: if ps -e already saw completion while a parallel session status
    // call still reported active, take the terminal state while preserving any richer metadata.
    if (!isCompletedCommand(existing)) {
      byId.set(hist.id, {
        ...existing,
        ...hist,
        ...(hist.node === undefined && existing.node !== undefined ? { node: existing.node } : {}),
      });
    } else {
      byId.set(hist.id, {
        ...hist,
        ...existing,
        ...(existing.node === undefined && hist.node !== undefined ? { node: hist.node } : {}),
      });
    }
  }
  const active: HotbedThreadCommand[] = [];
  const completed: HotbedCompletedThreadCommand[] = [];
  for (const cmd of byId.values()) {
    if (isCompletedCommand(cmd)) {
      completed.push(cmd);
    } else {
      active.push(cmd);
    }
  }
  completed.sort((left, right) => {
    const leftAt = left.endedAt ?? left.startedAt ?? left.queuedAt ?? 0;
    const rightAt = right.endedAt ?? right.startedAt ?? right.queuedAt ?? 0;
    if (rightAt !== leftAt) return rightAt - leftAt;
    return left.id.localeCompare(right.id);
  });
  return {
    commands: active,
    completedCommands: completed.slice(0, HOTBED_ENDED_HISTORY_LIMIT),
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
    readonly getThreadCommand: (
      threadId: ThreadId,
      commandId: string,
    ) => Effect.Effect<HotbedAnyThreadCommand, HotbedCommandError>;
    readonly getThreadCommands: (
      input: HotbedThreadCommandsInput,
    ) => Effect.Effect<HotbedThreadCommandsResult, HotbedCommandError>;
    readonly stopCommand: (
      input: HotbedStopCommandInput,
    ) => Effect.Effect<void, HotbedCommandError>;
    /** Server-internal ambient auth for embedded Hotbed Cockpit views; never expose over RPC. */
    readonly getControllerAuth: Effect.Effect<HotbedControllerAuth | null>;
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
  const lastSessionByThread = new Map<ThreadId, string>();
  let cachedAuth: {
    readonly value: HotbedControllerAuth | null;
    readonly expiresAt: number;
  } | null = null;
  let authInFlight: Deferred.Deferred<HotbedControllerAuth | null> | null = null;

  const rememberThreadSession = (threadId: ThreadId, sessionId: string | null) => {
    lastSessionByThread.delete(threadId);
    if (sessionId === null) return;
    if (lastSessionByThread.size >= MAX_CACHED_THREAD_SESSIONS) {
      const oldest = lastSessionByThread.keys().next().value;
      if (oldest !== undefined) lastSessionByThread.delete(oldest);
    }
    lastSessionByThread.set(threadId, sessionId);
  };

  const commandEnv = Effect.gen(function* () {
    const controller = yield* resolveController();
    const env: NodeJS.ProcessEnv = {
      HOTBED_SESSION: "",
      ...(controller ? { HOTBED_CONTROLLER: controller } : {}),
    };
    return env;
  });

  const readSessionStatus = Effect.fn("HotbedCommands.readSessionStatus")(function* (
    threadId: ThreadId,
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<
    {
      readonly sessionId: string | null;
      readonly cockpitUrl: string | null;
      readonly commands: ReadonlyArray<HotbedAnyThreadCommand>;
    },
    HotbedCommandError
  > {
    if (!command) return EMPTY_RESULT;
    const result = yield* runner
      .run({
        command,
        args: ["session", "status", "--t3code-thread-id", threadId, "--jq", SESSION_STATUS_JQ],
        env,
        timeout: "5 seconds",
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
      .filter((entry): entry is HotbedAnyThreadCommand => entry !== null);
    return { sessionId, cockpitUrl, commands };
  });

  const readSessionHistory = Effect.fn("HotbedCommands.readSessionHistory")(function* (
    sessionId: string,
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<ReadonlyArray<HotbedCompletedThreadCommand>> {
    if (!command) return [];
    const result = yield* runner
      .run({
        command,
        args: [
          "ps",
          "-s",
          sessionId,
          "-e",
          "-n",
          String(HOTBED_ENDED_HISTORY_LIMIT),
          "--jq",
          PS_HISTORY_JQ,
        ],
        env,
        // Keep status + history under the client's 8s RPC timeout even on a cold first poll.
        timeout: "2500 millis",
        maxOutputBytes: 64 * 1024,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Hotbed ps history failed", {
            sessionId,
            errorTag: error._tag,
            errorMessage: error.message,
          }).pipe(Effect.as(null)),
        ),
      );
    if (result === null || result.code !== 0) return [];
    const decoded = decodePsHistory(result.stdout.trim());
    if (decoded._tag === "None") return [];
    return (decoded.value.commands ?? [])
      .map(normalizeCommand)
      .filter(
        (entry): entry is HotbedCompletedThreadCommand =>
          entry !== null && isCompletedCommand(entry),
      );
  });

  const readThreadCommands = Effect.fn("HotbedCommands.readThreadCommands")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<HotbedThreadCommandsResult, HotbedCommandError> {
    if (!command) return EMPTY_RESULT;
    const env = yield* commandEnv;
    const cachedSessionId = lastSessionByThread.get(threadId);
    let status: {
      readonly sessionId: string | null;
      readonly cockpitUrl: string | null;
      readonly commands: ReadonlyArray<HotbedAnyThreadCommand>;
    };
    let history: ReadonlyArray<HotbedCompletedThreadCommand>;
    if (cachedSessionId !== undefined) {
      const [nextStatus, prefetchedHistory] = yield* Effect.all(
        [readSessionStatus(threadId, env), readSessionHistory(cachedSessionId, env)],
        { concurrency: 2 },
      );
      status = nextStatus;
      rememberThreadSession(threadId, status.sessionId);
      if (status.sessionId === null) return EMPTY_RESULT;
      history =
        status.sessionId === cachedSessionId
          ? prefetchedHistory
          : yield* readSessionHistory(status.sessionId, env);
    } else {
      status = yield* readSessionStatus(threadId, env);
      rememberThreadSession(threadId, status.sessionId);
      if (status.sessionId === null) return EMPTY_RESULT;
      history = yield* readSessionHistory(status.sessionId, env);
    }
    const merged = mergeSessionAndHistoryCommands(status.commands, history);
    return {
      sessionId: status.sessionId,
      cockpitUrl: status.cockpitUrl,
      commands: merged.commands,
      ...(merged.completedCommands.length > 0
        ? { completedCommands: merged.completedCommands }
        : {}),
    };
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

  const getThreadCommand = Effect.fn("HotbedCommands.getThreadCommand")(function* (
    threadId: ThreadId,
    commandId: string,
  ) {
    const session = yield* getThreadCommands({ threadId });
    const current =
      session.commands.find((cmd) => cmd.id === commandId) ??
      session.completedCommands?.find((cmd) => cmd.id === commandId);
    if (current) return current;
    // A burst of completions can push the watched command out of the recent history.
    if (!command || !session.sessionId || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(commandId))
      return yield* new HotbedCommandError({ reason: "not-found" });
    const result = yield* runner
      .run({
        command,
        env: yield* commandEnv,
        args: [
          "output",
          commandId,
          "--session",
          session.sessionId,
          "--tail",
          "1",
          "--jq",
          '{id:.commandId,state:(.state | sub("^COMMAND_STATE_";"") | ascii_downcase | if .=="canceled" then "cancelled" else . end),exitCode}',
        ],
        timeout: "5 seconds",
        maxOutputBytes: 4096,
      })
      .pipe(Effect.catch((error) => mapRunnerError("output", error)));
    if (result.code !== 0) return yield* mapCliFailure("output", result);
    const raw = decodeCommand(result.stdout.trim());
    const entry = raw._tag === "Some" ? normalizeCommand(raw.value) : null;
    if (entry?.id !== commandId) return yield* new HotbedCommandError({ reason: "not-found" });
    return entry;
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

  return HotbedCommands.of({
    getThreadCommands,
    getThreadCommand,
    stopCommand,
    getControllerAuth,
  });
});

export const layer = Layer.effect(HotbedCommands, make);

export const layerNoop = Layer.succeed(
  HotbedCommands,
  HotbedCommands.of({
    getThreadCommand: Effect.fn("HotbedCommands.getThreadCommand")(() =>
      Effect.fail(new HotbedCommandError({ reason: "unavailable" })),
    ),
    getThreadCommands: Effect.fn("HotbedCommands.getThreadCommands")(() =>
      Effect.succeed(EMPTY_RESULT),
    ),
    stopCommand: Effect.fn("HotbedCommands.stopCommand")(() =>
      Effect.fail(new HotbedCommandError({ reason: "unavailable" })),
    ),
    getControllerAuth: Effect.succeed(null),
  }),
);
