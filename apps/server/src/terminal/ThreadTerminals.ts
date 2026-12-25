import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TerminalError,
  type TerminalSessionSnapshot,
  TerminalSessionStatus,
  type TerminalSummary,
} from "@t3tools/contracts/terminal";
import type { TerminalLayout, TerminalPlacement } from "@t3tools/contracts/terminalLayout";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makePrepareTerminalLaunch } from "../workspace/restoreMissingWorktree.ts";
import * as TerminalManager from "./Manager.ts";
import * as TerminalLayoutBroker from "./TerminalLayoutBroker.ts";
import {
  terminalKey,
  terminalScreenText,
  terminalTypedText,
  type TerminalScreenText,
} from "./terminalText.ts";

const READ_HISTORY_BYTES = 512 * 1024;
const DEFAULT_LINES = 100;
const MAX_OUTPUT_CHARS = 30_000;
const DEFAULT_WAIT_MS = 30_000;
const COMMAND_START_WAIT_MS = 15_000;
const QUIET = "500 millis";
// A startup prompt with no line editor looks like a quiet shell, so typing into one waits longer.
const STARTUP_QUIET = "3 seconds";
// The echo of what was just typed can lag on a loaded or remote shell.
const FIRST_OUTPUT_WAIT = "2 seconds";
// Reading renders the whole history, so a flood of output is checked a few times a second.
const RECHECK_INTERVAL = "100 millis";

export const TerminalWaitOutcome = Schema.Literals(["idle", "matched", "exited", "timed-out"]);
export type TerminalWaitOutcome = typeof TerminalWaitOutcome.Type;

export const ThreadTerminalOutput = Schema.Struct({
  terminalId: Schema.String,
  status: TerminalSessionStatus,
  exitCode: Schema.NullOr(Schema.Int),
  output: Schema.String,
  truncated: Schema.Boolean,
  fullScreen: Schema.Boolean,
  cursor: Schema.String,
  cursorExpired: Schema.optionalKey(Schema.Boolean),
  waited: Schema.optionalKey(TerminalWaitOutcome),
});
export type ThreadTerminalOutput = typeof ThreadTerminalOutput.Type;

export class ThreadTerminalsError extends Schema.TaggedError<ThreadTerminalsError>()(
  "ThreadTerminalsError",
  { reason: Schema.Literals(["invalid", "failed"]), message: Schema.String },
) {}

const invalid = (message: string) => new ThreadTerminalsError({ reason: "invalid", message });

export type TerminalWait =
  | { readonly for: "idle" }
  | { readonly for: "exit" }
  | { readonly for: "text"; readonly text: string };

interface ReadOptions {
  readonly wait?: TerminalWait | undefined;
  readonly timeoutMs?: number | undefined;
  readonly lines?: number | undefined;
}

interface Target {
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

interface Cursor {
  readonly sessionGeneration: string;
  readonly afterSequence: number;
}

/** The terminals of one thread, as an agent working in it uses them. */
export class ThreadTerminals extends Context.Service<
  ThreadTerminals,
  {
    readonly list: (threadId: ThreadId) => Effect.Effect<{
      readonly terminals: ReadonlyArray<TerminalSummary>;
      readonly layout: TerminalLayout | null;
    }>;
    /** `check` runs again before `command` is typed, which waits for the shell to start. */
    readonly open: <E, R>(
      input: ReadOptions & {
        readonly threadId: ThreadId;
        readonly command?: string | undefined;
        readonly placement?: TerminalPlacement | undefined;
        readonly besideTerminalId?: string | undefined;
      },
      check: Effect.Effect<unknown, E, R>,
    ) => Effect.Effect<
      ThreadTerminalOutput & {
        readonly commandSent?: boolean;
        readonly layout: TerminalLayout | null;
      },
      ThreadTerminalsError | E,
      R
    >;
    readonly read: (
      input: Target & ReadOptions & { readonly since?: string | undefined },
    ) => Effect.Effect<ThreadTerminalOutput, ThreadTerminalsError>;
    /** Types `text`, then presses `keys`. Returns the output that followed. */
    readonly write: <E, R>(
      input: Target &
        ReadOptions & {
          readonly text?: string | undefined;
          readonly keys?: ReadonlyArray<string> | undefined;
          readonly enter?: boolean | undefined;
        },
      check: Effect.Effect<unknown, E, R>,
    ) => Effect.Effect<ThreadTerminalOutput, ThreadTerminalsError | E, R>;
    readonly show: (input: {
      readonly threadId: ThreadId;
      readonly terminalId?: string | undefined;
      readonly visible: boolean;
    }) => Effect.Effect<TerminalLayout | null, ThreadTerminalsError>;
    readonly clear: (input: Target) => Effect.Effect<void, ThreadTerminalsError>;
    readonly close: (input: Target) => Effect.Effect<void, ThreadTerminalsError>;
  }
>()("t3/terminal/ThreadTerminals") {}

const encodeCursor = (snapshot: TerminalSessionSnapshot) =>
  `${snapshot.sessionGeneration ?? ""}:${snapshot.sequence ?? 0}`;

const decodeCursor = (cursor: string): Cursor | undefined => {
  const match = /^(.+):(\d{1,15})$/.exec(cursor);
  return match === null
    ? undefined
    : { sessionGeneration: match[1]!, afterSequence: Number(match[2]) };
};

function lastLines(text: string, lines: number) {
  const tail = text.split("\n").slice(-lines).join("\n");
  // A cut can split a surrogate pair, which JSON cannot carry.
  return tail.length > MAX_OUTPUT_CHARS ? tail.slice(-MAX_OUTPUT_CHARS).toWellFormed() : tail;
}

const screenOf = ({ history, cols, rows }: TerminalSessionSnapshot) =>
  terminalScreenText(history, {
    cols: cols ?? TerminalManager.DEFAULT_OPEN_COLS,
    rows: rows ?? TerminalManager.DEFAULT_OPEN_ROWS,
  });

const make = Effect.gen(function* () {
  const terminals = yield* TerminalManager.TerminalManager;
  const layouts = yield* TerminalLayoutBroker.TerminalLayoutBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  const prepareLaunch = yield* makePrepareTerminalLaunch(threads.getThreadShell);

  const describe =
    (terminalId: string) =>
    (error: TerminalError): ThreadTerminalsError =>
      error._tag === "TerminalSessionLookupError"
        ? invalid(`This thread has no terminal "${terminalId}". Call terminal_list for its ids.`)
        : error._tag === "TerminalNotRunningError"
          ? invalid(`Terminal "${terminalId}" has exited. Open a new one with terminal_open.`)
          : new ThreadTerminalsError({ reason: "failed", message: error.message });

  const threadTerminals = (threadId: ThreadId) =>
    terminals.listMetadata.pipe(
      Effect.map((all) => all.filter((terminal) => terminal.threadId === threadId)),
    );

  const requireTerminal = Effect.fnUntraced(function* (threadId: ThreadId, terminalId: string) {
    const known = yield* threadTerminals(threadId);
    if (!known.some((terminal) => terminal.terminalId === terminalId)) {
      return yield* invalid(
        `This thread has no terminal "${terminalId}". Call terminal_list for its ids.`,
      );
    }
  });

  const snapshotOf = ({ threadId, terminalId }: Target, cursor?: Cursor) =>
    terminals
      .read({ threadId, terminalId, maxHistoryBytes: READ_HISTORY_BYTES, ...cursor })
      .pipe(Effect.mapError(describe(terminalId)));

  const observe = Effect.fnUntraced(function* (target: Target, since: Cursor | undefined) {
    const current = yield* snapshotOf(target);
    const screen = yield* screenOf(current);
    // A full-screen program draws over itself, so only its whole screen makes sense.
    if (since === undefined || screen.fullScreen) {
      return { snapshot: current, screen, text: screen.text, expired: false };
    }
    let delta = yield* snapshotOf(target, since);
    if (delta.incremental !== true && delta.sessionGeneration === since.sessionGeneration) {
      // No delta is served while an escape sequence is half received.
      yield* Effect.sleep("50 millis");
      delta = yield* snapshotOf(target, since);
    }
    return {
      snapshot: delta,
      screen,
      text: (yield* screenOf(delta)).text,
      expired: delta.incremental !== true,
    };
  });

  const isIdle = (target: Target, screen: TerminalScreenText) =>
    screen.bracketedPaste
      ? Effect.succeed(true)
      : Effect.map(terminals.hasActiveSubprocess(target), (active) => !active);

  const awaitTerminal = Effect.fnUntraced(function* (
    target: Target,
    wait: TerminalWait,
    since: Cursor | undefined,
    timeoutMs: number,
    fallbackQuiet: typeof QUIET | typeof STARTUP_QUIET,
  ) {
    const changes = yield* Queue.sliding<void>(1);
    yield* Effect.acquireRelease(
      terminals.subscribe((event) =>
        event.threadId === target.threadId && event.terminalId === target.terminalId
          ? Effect.asVoid(Queue.offer(changes, undefined))
          : Effect.void,
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    const quietFor = (duration: typeof QUIET | typeof STARTUP_QUIET | typeof FIRST_OUTPUT_WAIT) =>
      Queue.take(changes).pipe(Effect.timeoutOption(duration), Effect.map(Option.isNone));
    const settled: Effect.Effect<TerminalWaitOutcome, ThreadTerminalsError> = Effect.gen(
      function* () {
        if (wait.for === "idle" && since !== undefined) {
          const { sequence } = yield* snapshotOf(target);
          if (sequence === since.afterSequence) yield* quietFor(FIRST_OUTPUT_WAIT);
        }
        while (true) {
          if (wait.for === "idle" && !(yield* quietFor(QUIET))) {
            yield* Effect.sleep(RECHECK_INTERVAL);
            continue;
          }
          const { snapshot, screen, text } = yield* observe(target, since);
          if (snapshot.status === "exited" || snapshot.status === "error") return "exited";
          if (wait.for === "text" && text.includes(wait.text)) return "matched";
          if (wait.for === "idle" && (yield* isIdle(target, screen))) {
            if (screen.bracketedPaste || fallbackQuiet === QUIET) return "idle";
            if (yield* quietFor(fallbackQuiet)) return "idle";
            continue;
          }
          yield* Queue.take(changes);
          yield* Effect.sleep(RECHECK_INTERVAL);
        }
      },
    );
    return yield* settled.pipe(
      Effect.timeoutOption(timeoutMs),
      Effect.map(Option.getOrElse((): TerminalWaitOutcome => "timed-out")),
    );
  }, Effect.scoped);

  const readSince = Effect.fnUntraced(function* (
    target: Target,
    options: ReadOptions,
    since: Cursor | undefined,
  ) {
    const waited =
      options.wait === undefined
        ? undefined
        : yield* awaitTerminal(
            target,
            options.wait,
            since,
            options.timeoutMs ?? DEFAULT_WAIT_MS,
            QUIET,
          );
    const { snapshot, screen, text, expired } = yield* observe(target, since);
    const output = lastLines(text, options.lines ?? DEFAULT_LINES);
    return {
      terminalId: target.terminalId,
      status: snapshot.status,
      exitCode: snapshot.exitCode,
      output,
      truncated: output.length < text.length,
      fullScreen: screen.fullScreen,
      cursor: encodeCursor(snapshot),
      ...(expired ? { cursorExpired: true } : {}),
      ...(waited === undefined ? {} : { waited }),
    } satisfies ThreadTerminalOutput;
  });

  const send = Effect.fnUntraced(function* <E, R>(
    target: Target,
    data: string,
    check: Effect.Effect<unknown, E, R>,
  ) {
    const context = yield* Effect.context<R>();
    let refusal: Option.Option<E> = Option.none();
    const written = yield* terminals
      .writeAuthorized(
        { threadId: target.threadId, terminalId: target.terminalId, data },
        check.pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.sync(() => {
              refusal = Option.some(error);
              return false;
            }),
          ),
          Effect.provideContext(context),
        ),
      )
      .pipe(Effect.mapError(describe(target.terminalId)));
    if (Option.isSome(refusal)) return yield* Effect.fail(refusal.value);
    if (!written) {
      return yield* invalid(
        `Terminal "${target.terminalId}" has exited. Open a new one with terminal_open.`,
      );
    }
  });

  const list: ThreadTerminals["Service"]["list"] = Effect.fn("ThreadTerminals.list")(
    function* (threadId) {
      return yield* Effect.all(
        {
          terminals: threadTerminals(threadId),
          layout: layouts.request(threadId, { _tag: "inspect" }),
        },
        { concurrency: 2 },
      );
    },
  );

  const read: ThreadTerminals["Service"]["read"] = Effect.fn("ThreadTerminals.read")(
    function* (input) {
      const since = input.since === undefined ? undefined : decodeCursor(input.since);
      if (input.since !== undefined && since === undefined) {
        return yield* invalid("`since` must be a cursor an earlier terminal call returned.");
      }
      return yield* readSince(input, input, since);
    },
  );

  const write: ThreadTerminals["Service"]["write"] = Effect.fn("ThreadTerminals.write")(
    function* (input, check) {
      const before = yield* snapshotOf(input);
      const screen = yield* screenOf(before);
      const pressed: string[] = [];
      for (const key of input.keys ?? []) {
        const sequence = terminalKey(key, screen);
        if (sequence === undefined) {
          return yield* invalid(
            `Unknown key "${key}". Use enter, tab, shift+tab, escape, space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, ctrl+<letter> or a single character.`,
          );
        }
        pressed.push(sequence);
      }
      const enter = input.enter ?? (input.text !== undefined && pressed.length === 0);
      const data =
        terminalTypedText(input.text ?? "", screen) + pressed.join("") + (enter ? "\r" : "");
      if (data.length === 0) return yield* invalid("Pass `text`, `keys` or both.");
      yield* send(input, data, check);
      return yield* readSince(input, input, decodeCursor(encodeCursor(before)));
    },
  );

  const open: ThreadTerminals["Service"]["open"] = Effect.fn("ThreadTerminals.open")(
    function* (input, check) {
      const { threadId, command, besideTerminalId } = input;
      if (besideTerminalId !== undefined) yield* requireTerminal(threadId, besideTerminalId);
      const unavailable = () =>
        new ThreadTerminalsError({
          reason: "failed",
          message: "This thread's folder could not be read, so no terminal was opened.",
        });
      const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      const project =
        thread === null
          ? Option.none()
          : yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
      if (thread === null || Option.isNone(project)) return yield* unavailable();
      // Clients open with this same folder and environment; a difference would restart the shell.
      const location = {
        project: { cwd: project.value.workspaceRoot },
        worktreePath: thread.worktreePath,
      };
      const existing = yield* threadTerminals(threadId);
      const terminalId = nextTerminalId(
        existing.map((terminal) => terminal.terminalId),
        yield* random.uuidV4(),
      );
      const target = { threadId, terminalId };
      const launch = yield* prepareLaunch({
        ...target,
        cwd: projectScriptCwd(location),
        worktreePath: thread.worktreePath,
        env: projectScriptRuntimeEnv(location),
      });
      yield* terminals
        .open(launch.input, { closeOnInterrupt: true })
        .pipe(
          Effect.provideService(TerminalManager.TerminalCwdRecovery, launch.recover),
          Effect.mapError(describe(terminalId)),
        );
      const layout = yield* layouts.request(threadId, {
        _tag: "place",
        terminalId,
        placement: input.placement ?? "tab",
        ...(besideTerminalId === undefined ? {} : { besideTerminalId }),
      });
      if (command === undefined) {
        return { ...(yield* readSince(target, input, undefined)), layout };
      }
      const ready = yield* awaitTerminal(
        target,
        { for: "idle" },
        undefined,
        COMMAND_START_WAIT_MS,
        STARTUP_QUIET,
      );
      if (ready !== "idle") {
        return {
          ...(yield* readSince(target, { lines: input.lines }, undefined)),
          commandSent: false,
          layout,
        };
      }
      return {
        ...(yield* write({ ...input, ...target, text: command }, check)),
        commandSent: true,
        layout,
      };
    },
  );

  const show: ThreadTerminals["Service"]["show"] = Effect.fn("ThreadTerminals.show")(function* ({
    threadId,
    terminalId,
    visible,
  }) {
    if (!visible) return yield* layouts.request(threadId, { _tag: "hide" });
    if (terminalId !== undefined) yield* requireTerminal(threadId, terminalId);
    else if ((yield* threadTerminals(threadId)).length === 0) {
      return yield* invalid("This thread has no terminals. Open one with terminal_open.");
    }
    return yield* layouts.request(threadId, {
      _tag: "show",
      ...(terminalId === undefined ? {} : { terminalId }),
    });
  });

  const clear: ThreadTerminals["Service"]["clear"] = Effect.fn("ThreadTerminals.clear")(function* ({
    threadId,
    terminalId,
  }) {
    yield* terminals.clear({ threadId, terminalId }).pipe(Effect.mapError(describe(terminalId)));
  });

  const close: ThreadTerminals["Service"]["close"] = Effect.fn("ThreadTerminals.close")(function* ({
    threadId,
    terminalId,
  }) {
    yield* requireTerminal(threadId, terminalId);
    yield* terminals
      .close({ threadId, terminalId, deleteHistory: true })
      .pipe(Effect.mapError(describe(terminalId)));
  });

  return ThreadTerminals.of({ list, open, read, write, show, clear, close });
});

export const layer = Layer.effect(ThreadTerminals, make);
