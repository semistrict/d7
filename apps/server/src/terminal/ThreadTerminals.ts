import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TerminalError,
  type TerminalSessionSnapshot,
  TerminalSessionStatus,
  type TerminalSummary,
} from "@t3tools/contracts/terminal";
import type { TerminalLayout, TerminalPlacement } from "@t3tools/contracts/terminalLayout";
import { graphemePrefix } from "@t3tools/shared/graphemes";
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
import { truncateSnippet } from "../orchestration-v2/threadWatch.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makePrepareTerminalLaunch } from "../workspace/restoreMissingWorktree.ts";
import * as TerminalManager from "./Manager.ts";
import * as TerminalLayoutBroker from "./TerminalLayoutBroker.ts";
import { BRACKETED_PASTE_OFF } from "./terminalModes.ts";
import { terminalKey, terminalScreenText, terminalTypedText } from "./terminalText.ts";

const READ_HISTORY_BYTES = 512 * 1024;
const DEFAULT_LINES = 100;
const MAX_OUTPUT_CHARS = 30_000;
const DEFAULT_WAIT_MS = 30_000;
// The agent wrote the command, so its start is enough to recognize a long one.
const MAX_REPORTED_COMMAND_CHARS = 2_000;
const COMMAND_START_WAIT_MS = 15_000;
const QUIET_MS = 500;
// With no line editor to announce it, a prompt looks like a shell that is starting or still working.
const UNANNOUNCED_PROMPT_QUIET_MS = 3_000;
// The echo of what was just typed can lag on a loaded or remote shell.
const FIRST_OUTPUT_WAIT_MS = 2_000;
// Compilers and servers often print nothing for a few seconds; a longer silence is worth a look.
export const DEFAULT_PROGRAM_QUIET_MS = 10_000;
// Reading renders the whole history, so a flood of output is checked a few times a second.
const RECHECK_INTERVAL = "100 millis";

/** `idle` is a shell back at its prompt, `quiet` something still running that stopped printing. */
export const TerminalWaitOutcome = Schema.Literals([
  "idle",
  "matched",
  "exited",
  "quiet",
  "timed-out",
]);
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
  /** How long a running program may print nothing before the wait ends as `quiet`. */
  readonly quietMs?: number | undefined;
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
    /** Tells the thread's agent that the user ran `command` from a code block in it. */
    readonly reportUserCommand: (
      input: Target & { readonly command: string },
    ) => Effect.Effect<void, ThreadTerminalsError>;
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

  const awaitTerminal = Effect.fnUntraced(function* (
    target: Target,
    wait: TerminalWait,
    options: {
      readonly since?: Cursor | undefined;
      /** Enter was pressed in a line editor, which announces both taking the line and its return. */
      readonly submitted: boolean;
      readonly timeoutMs: number;
      readonly quietMs: number;
      readonly unannouncedPromptQuietMs: number;
    },
  ) {
    const { since } = options;
    const changes = yield* Queue.sliding<void>(1);
    yield* Effect.acquireRelease(
      terminals.subscribe((event) =>
        event.threadId === target.threadId && event.terminalId === target.terminalId
          ? Effect.asVoid(Queue.offer(changes, undefined))
          : Effect.void,
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    const quietFor = (durationMs: number) =>
      (durationMs > 0
        ? Queue.take(changes).pipe(Effect.timeoutOption(durationMs))
        : Queue.poll(changes)
      ).pipe(Effect.map(Option.isNone));

    /** What a terminal that stopped printing is doing, and how much silence it takes to say so. */
    const settling = Effect.gen(function* () {
      const { snapshot, screen } = yield* observe(target, since);
      const running = yield* terminals.hasActiveSubprocess(target);
      if (screen.bracketedPaste) {
        const lineTaken = !options.submitted || snapshot.history.includes(BRACKETED_PASTE_OFF);
        // A program reading input is ready for more, but may still print what others wait for.
        if (running ? wait.for === "idle" : lineTaken) {
          return { outcome: "idle", afterMs: QUIET_MS } as const;
        }
      } else if (!running) {
        return { outcome: "idle", afterMs: options.unannouncedPromptQuietMs } as const;
      }
      return { outcome: "quiet", afterMs: options.quietMs } as const;
    });

    const settled: Effect.Effect<TerminalWaitOutcome, ThreadTerminalsError> = Effect.gen(
      function* () {
        while (true) {
          const { status, sequence } = yield* snapshotOf(target);
          if (wait.for === "text" && (yield* observe(target, since)).text.includes(wait.text)) {
            return "matched";
          }
          if (status === "exited" || status === "error") return "exited";
          const unanswered = since !== undefined && sequence === since.afterSequence;
          const pauseMs = unanswered ? FIRST_OUTPUT_WAIT_MS : QUIET_MS;
          if (yield* quietFor(pauseMs)) {
            const { outcome, afterMs } = yield* settling;
            if (yield* quietFor(afterMs - pauseMs)) return outcome;
          }
          yield* Effect.sleep(RECHECK_INTERVAL);
        }
      },
    );
    return yield* settled.pipe(
      Effect.timeoutOption(options.timeoutMs),
      Effect.map(Option.getOrElse((): TerminalWaitOutcome => "timed-out")),
    );
  }, Effect.scoped);

  const readSince = Effect.fnUntraced(function* (
    target: Target,
    options: ReadOptions,
    since: Cursor | undefined,
    submitted = false,
  ) {
    const waited =
      options.wait === undefined
        ? undefined
        : yield* awaitTerminal(target, options.wait, {
            since,
            submitted,
            timeoutMs: options.timeoutMs ?? DEFAULT_WAIT_MS,
            quietMs: options.quietMs ?? DEFAULT_PROGRAM_QUIET_MS,
            unannouncedPromptQuietMs:
              options.wait.for === "idle" && !submitted ? QUIET_MS : UNANNOUNCED_PROMPT_QUIET_MS,
          });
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
      const submitted = screen.bracketedPaste && data.endsWith("\r");
      return yield* readSince(input, input, decodeCursor(encodeCursor(before)), submitted);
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
        {
          submitted: false,
          timeoutMs: COMMAND_START_WAIT_MS,
          quietMs: COMMAND_START_WAIT_MS,
          unannouncedPromptQuietMs: UNANNOUNCED_PROMPT_QUIET_MS,
        },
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

  const reportUserCommand: ThreadTerminals["Service"]["reportUserCommand"] = Effect.fn(
    "ThreadTerminals.reportUserCommand",
  )(function* ({ threadId, terminalId, command }) {
    yield* requireTerminal(threadId, terminalId);
    const id = yield* random.uuidV4();
    const shown =
      command.length > MAX_REPORTED_COMMAND_CHARS
        ? `${graphemePrefix(command, MAX_REPORTED_COMMAND_CHARS)}…`
        : command;
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:user-command:${id}`),
        threadId,
        messageId: MessageId.make(`message:user-command:${id}`),
        text: `The user clicked Run on a code block in this thread, which typed this command into terminal "${terminalId}":\n\n${shown}\n\nIt may still be running. Read its output with terminal_read (terminalId "${terminalId}", waitFor "idle"), then continue from what it shows.`,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: `Ran "${truncateSnippet(command, 80)}" in the terminal`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new ThreadTerminalsError({
              reason: "failed",
              message:
                userFacingDispatchErrorMessage(error) ??
                "The agent could not be told about this command.",
            }),
        ),
      );
  });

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

  return ThreadTerminals.of({ list, open, read, write, reportUserCommand, show, clear, close });
});

export const layer = Layer.effect(ThreadTerminals, make);
