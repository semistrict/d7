import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadQuestion, ThreadQuestionId } from "@t3tools/contracts/threadQuestion";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { assertSendableThread } from "../mcp/threadAccess.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  type AskedQuestion,
  formatAnswer,
  formatClosedQuestion,
  formatQuestion,
  formatReminder,
  questionCommandId,
  questionFollowUp,
  questionMessageId,
  reminderIds,
} from "./threadQuestion.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

/** Enough to count every reminder of a question among a thread's other work. */
const FOLLOW_UP_RUN_LIMIT = 50;
/** A closed question carries the asked agent's last message, which has no bound of its own. */
const LAST_MESSAGE_MAX_CHARS = 20_000;

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const describe = (error: unknown) =>
  userFacingDispatchErrorMessage(error) ??
  (error instanceof Error ? error.message : "T3 Code hit an unknown error.");

export class ThreadQuestionService extends Context.Service<
  ThreadQuestionService,
  {
    /** Records the question on the asking thread, then hands it to the asked one. */
    readonly ask: (input: {
      readonly askerThreadId: ThreadId;
      readonly threadId: ThreadId;
      readonly question: string;
    }) => Effect.Effect<ThreadQuestion, OrchestratorMcpFailure>;
    /**
     * Answers or dismisses a question for the thread that was asked. The thread that asked may
     * only dismiss its own, which withdraws it.
     */
    readonly answer: (input: {
      readonly callerThreadId: ThreadId;
      readonly questionId: ThreadQuestionId;
      readonly answer: string;
      readonly dismissed: boolean;
    }) => Effect.Effect<AskedQuestion, OrchestratorMcpFailure>;
    /** Threads that owe an answer. */
    readonly askedThreadIds: Effect.Effect<
      ReadonlySet<ThreadId>,
      ProjectionStore.ProjectionStoreV2Error
    >;
    /** Reminds a thread of its unanswered questions, or closes those it can no longer answer. */
    readonly followUp: (askedThreadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadQuestionService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;

  const openQuestions = projections
    .getThreadsWithOpenQuestions()
    .pipe(
      Effect.map((askers) =>
        askers.flatMap(({ id, title, openQuestions }) =>
          openQuestions.map((question): AskedQuestion => ({ ...question, asker: { id, title } })),
        ),
      ),
    );

  const uuid = random.uuidV4().pipe(Effect.orDie);

  /** The ids name the question, so delivering it again after a crash sends nothing twice. */
  const deliver = Effect.fn("ThreadQuestionService.deliver")(function* (question: AskedQuestion) {
    const target = yield* threads.getThreadRecords(question.threadId, []);
    const send = (mode: "auto" | "queue") =>
      threads.sendToThread({
        projectId: target.thread.projectId,
        commandId: questionCommandId(question.id, mode),
        threadId: question.threadId,
        senderThreadId: question.asker.id,
        messageId: questionMessageId(question.id),
        text: formatQuestion(question),
        attachments: [],
        mode,
        createdBy: "agent",
        creationSource: "mcp",
      });
    // A turn waiting on its user takes no steer; the question then follows that turn.
    yield* send("auto").pipe(
      Effect.catchTags({ OrchestratorSteerBlockedByQuestionError: () => send("queue") }),
    );
  });

  const close = Effect.fn("ThreadQuestionService.close")(function* (
    question: AskedQuestion,
    reply?: {
      readonly text: string;
      readonly senderThreadId?: ThreadId;
      readonly notification?: ReturnType<typeof formatClosedQuestion>["notification"];
    },
  ) {
    const id = yield* uuid;
    yield* threads.dispatch({
      type: "thread.question.close",
      commandId: CommandId.make(`server:thread-question-close:${id}`),
      threadId: question.asker.id,
      questionId: question.id,
      ...(reply === undefined
        ? {}
        : {
            reply: { ...reply, messageId: MessageId.make(`message:thread-question-reply:${id}`) },
          }),
    });
  });

  const ask: ThreadQuestionService["Service"]["ask"] = Effect.fn("ThreadQuestionService.ask")(
    function* ({ askerThreadId, threadId, question }) {
      const loadThread = (id: ThreadId) =>
        threads.getThreadShell(id).pipe(
          Effect.mapError((error) => failure("orchestration_error", describe(error))),
          Effect.filterOrFail(
            (shell): shell is NonNullable<typeof shell> =>
              shell !== null && shell.deletedAt === null,
            () => failure("thread_not_found", `Thread ${id} was not found.`),
          ),
        );
      const asker = yield* loadThread(askerThreadId);
      const target = yield* loadThread(threadId);
      yield* assertSendableThread(target, askerThreadId);
      const asked: ThreadQuestion = {
        id: yield* uuid,
        threadId,
        ...(target.title.trim() === "" ? {} : { title: target.title.trim() }),
        question,
        askedAt: DateTime.formatIso(yield* DateTime.now),
      };
      yield* threads
        .dispatch({
          type: "thread.question.open",
          commandId: CommandId.make(`server:thread-question-open:${asked.id}`),
          threadId: askerThreadId,
          question: asked,
        })
        .pipe(Effect.mapError((error) => failure("invalid_request", describe(error))));
      const withAsker = { ...asked, asker: { id: asker.id, title: asker.title } };
      // Not delivered means not asked: the caller hears why now instead of in a later turn.
      yield* deliver(withAsker).pipe(
        Effect.catch((error) =>
          close(withAsker).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("withdrawing an undelivered thread question failed", {
                questionId: asked.id,
                cause,
              }),
            ),
            Effect.andThen(Effect.fail(failure("thread_not_sendable", describe(error)))),
          ),
        ),
      );
      return asked;
    },
  );

  const answer: ThreadQuestionService["Service"]["answer"] = Effect.fn(
    "ThreadQuestionService.answer",
  )(function* ({ callerThreadId, questionId, answer, dismissed }) {
    const open = yield* openQuestions.pipe(
      Effect.mapError((error) => failure("orchestration_error", describe(error))),
    );
    const question = open.find(({ id }) => id === questionId);
    if (question === undefined) {
      return yield* failure(
        "invalid_request",
        `Question ${questionId} is not open. It was answered or dismissed already, or the asking thread no longer waits for it.`,
      );
    }
    const withdraws = question.asker.id === callerThreadId;
    if (withdraws && !dismissed) {
      return yield* failure(
        "invalid_request",
        `This thread asked question ${questionId}, so it cannot answer it. Pass \`dismissed: true\` to stop waiting for the answer.`,
      );
    }
    if (!withdraws && question.threadId !== callerThreadId) {
      return yield* failure(
        "capability_denied",
        `Question ${questionId} was asked to thread ${question.threadId}, not to this one.`,
      );
    }
    yield* close(
      question,
      withdraws
        ? undefined
        : { text: formatAnswer(question, answer, dismissed), senderThreadId: callerThreadId },
    ).pipe(Effect.mapError((error) => failure("orchestration_error", describe(error))));
    return question;
  });

  const lastAssistantMessage = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["messages"], {
        messageRoles: ["assistant"],
        recentMessageLimit: 1,
      })
      .pipe(
        Effect.map(({ messages }) => {
          const text = messages.at(-1)?.text.trim() ?? "";
          return text === "" ? null : Array.from(text).slice(0, LAST_MESSAGE_MAX_CHARS).join("");
        }),
      );

  const remind = Effect.fn("ThreadQuestionService.remind")(function* (
    threadId: ThreadId,
    ids: ReturnType<typeof reminderIds>,
    questions: ReadonlyArray<AskedQuestion>,
  ) {
    const { replayed } = yield* threads.dispatch({
      type: "message.dispatch",
      ...ids,
      threadId,
      ...formatReminder(questions),
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return replayed !== true;
  });

  const followUpOpen = Effect.fnUntraced(function* (askedThreadId: ThreadId) {
    const questions = (yield* openQuestions).filter(({ threadId }) => threadId === askedThreadId);
    if (questions.length === 0) return;
    const thread = yield* projections.getThreadShell(askedThreadId);
    const { runs, messages } =
      thread === null
        ? { runs: [], messages: [] }
        : yield* projections.getThreadRecords(askedThreadId, ["runs", "messages"], {
            latestRunLimit: FOLLOW_UP_RUN_LIMIT,
            messageIds: questions.map(({ id }) => questionMessageId(id)),
          });
    const deliveredIds = new Set<MessageId>(messages.map(({ id }) => id));
    const nowMs = yield* Clock.currentTimeMillis;

    const closeWithNotice = (
      question: AskedQuestion,
      outcome: Parameters<typeof formatClosedQuestion>[1],
    ) =>
      close(question, formatClosedQuestion(question, outcome)).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("closing an unanswered thread question failed", {
            questionId: question.id,
            cause,
          }),
        ),
      );
    const unreachable = (error: unknown) => `it could not be reached: ${describe(error)}`;

    const toRemind: Array<AskedQuestion> = [];
    let ids: ReturnType<typeof reminderIds> | undefined;
    for (const question of questions) {
      const next = questionFollowUp({
        question,
        delivered: deliveredIds.has(questionMessageId(question.id)),
        thread,
        runs,
        nowMs,
      });
      switch (next.type) {
        case "wait":
          break;
        case "deliver":
          yield* deliver(question).pipe(
            Effect.catch((error) =>
              closeWithNotice(question, { type: "close", reason: unreachable(error) }),
            ),
          );
          break;
        case "remind":
          ids = reminderIds(next.runId);
          toRemind.push(question);
          break;
        case "give_up":
          yield* closeWithNotice(question, {
            type: "give_up",
            lastMessage: yield* lastAssistantMessage(askedThreadId),
          });
          break;
        case "close":
          yield* closeWithNotice(question, next);
          break;
      }
    }
    if (ids === undefined) return;
    const problem = yield* remind(askedThreadId, ids, toRemind).pipe(
      // Already sent for this very run, yet no later run exists: nothing would ever follow.
      Effect.map((sent) => (sent ? null : "its reminder was removed from its queue.")),
      Effect.catch((error) => Effect.succeed(unreachable(error))),
    );
    if (problem === null) return;
    yield* Effect.forEach(
      toRemind,
      (question) => closeWithNotice(question, { type: "close", reason: problem }),
      { discard: true },
    );
  });

  const followUp: ThreadQuestionService["Service"]["followUp"] = Effect.fn(
    "ThreadQuestionService.followUp",
  )(
    function* (askedThreadId) {
      yield* followUpOpen(askedThreadId);
    },
    (effect, askedThreadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("following up on thread questions failed", {
            threadId: askedThreadId,
            cause,
          }),
        ),
      ),
  );

  return {
    ask,
    answer,
    askedThreadIds: openQuestions.pipe(
      Effect.map((open) => new Set(open.map(({ threadId }) => threadId))),
    ),
    followUp,
  } satisfies ThreadQuestionService["Service"];
});

export const layer = Layer.effect(ThreadQuestionService, make);
