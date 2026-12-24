import { assert, describe, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Questions Between Threads", () => {
  const story = Story.make({ name: "thread-questions", threadQuestions: true });
  const asker = Thread.ref("asker");
  const asked = Thread.ref("asked");

  /** Both threads exist, and the asker has ended its turn on a question the asked one is reading. */
  const waiting = [
    Story.runningTurn(asker, "plan the release"),
    Story.when(Thread.create(asked)),
    Story.ask(asker, asked, "Which port does the relay use?", { as: "port" }),
    Story.emit(Provider.turnCompleted(asker)),
    Story.turnStarts(asked, /Which port does the relay use\?[^]*t3_thread_answer/),
  ].flat();

  const openQuestions = (count: number) =>
    Story.projection(asker, (p) => assert.lengthOf(p.thread.openQuestions ?? [], count));

  it.effect(
    "reminds the asked thread after every turn until it answers, then wakes the asker",
    () =>
      story(
        waiting,
        Story.shell(asker, (shell) =>
          assert.deepEqual(
            shell.pendingBackgroundTasks?.map(({ awaited }) => awaited),
            [true],
          ),
        ),
        Story.emit(Provider.assistantMessage(asked, "It uses 8443.")),
        Story.emit(Provider.turnCompleted(asked)),
        Story.turnStarts(asked, /ended without answering[^]*Which port does the relay use\?/),
        Story.emit(Provider.turnCompleted(asked)),
        Story.turnStarts(asked, /ended without answering/),
        Story.runs(asker, ["completed"]),
        Story.answerQuestion(asker, "port", "8443", { refused: /cannot answer it/ }),
        Story.answerQuestion(asked, "port", "The relay uses 8443."),
        Story.turnStarts(asker, /answered your question[^]*The relay uses 8443\./),
        Story.answerQuestion(asked, "port", "Or 443.", { refused: /is not open/ }),
        Story.emit(Provider.turnCompleted(asked)),
        Story.emit(Provider.turnCompleted(asker)),
        Story.runs(asked, ["completed", "completed", "completed"]),
        Story.runs(asker, ["completed", "completed"]),
        openQuestions(0),
      ),
  );

  it.effect("wakes the asker with the reason when the asked thread dismisses", () =>
    story(
      waiting,
      Story.answerQuestion(asked, "port", "Ask the relay thread instead.", { dismissed: true }),
      Story.turnStarts(asker, /dismissed your question[^]*Ask the relay thread instead\./),
      Story.emit(Provider.turnCompleted(asked)),
      Story.emit(Provider.turnCompleted(asker)),
      Story.runs(asked, ["completed"]),
    ),
  );

  it.effect("wakes the asker when the asked thread's turn fails and nothing continues it", () =>
    story(
      waiting,
      Story.emit(Provider.turnFailed(asked, { message: "Model overloaded" })),
      Story.runs(asker, ["completed"]),
      Story.advance("2 minutes"),
      Story.turnStarts(asker, /will not answer your question[^]*its turn failed/),
      Story.emit(Provider.turnCompleted(asker)),
      openQuestions(0),
    ),
  );

  it.effect("steers a question into a running turn and reminds when that turn ends", () =>
    story(
      Story.runningTurn(asker, "plan the release"),
      Story.runningTurn(asked, "build the relay"),
      Story.ask(asker, asked, "Which port?", { as: "port" }),
      Story.call(Provider.steerTurn, { threadId: asked, text: /Which port\?/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(asked, { status: "completed" })),
      Story.emit(Provider.turnCompleted(asker)),
      Story.emit(Provider.turnCompleted(asked)),
      Story.turnStarts(asked, /ended without answering[^]*Which port\?/),
      Story.answerQuestion(asked, "port", "8443"),
      Story.turnStarts(asker, /answered your question[^]*8443/),
      Story.emit(Provider.turnCompleted(asked)),
      Story.emit(Provider.turnCompleted(asker)),
      openQuestions(0),
    ),
  );

  it.effect("queues a question behind a turn that waits for its user", () =>
    story(
      Story.runningTurn(asker, "plan the release"),
      Story.runningTurn(asked, "build the relay"),
      Story.emit(Provider.userInputRequest(asked, { id: "for-the-user" })),
      Story.ask(asker, asked, "Which port?", { as: "port" }),
      Story.runs(asked, ["running", "queued"]),
      Story.emit(Provider.turnCompleted(asker)),
      Story.advance("5 minutes"),
      Story.runs(asker, ["completed"]),
      openQuestions(1),
      Story.emit(Provider.turnCompleted(asked)),
      Story.turnStarts(asked, /Which port\?/),
      Story.answerQuestion(asked, "port", "8443"),
      Story.turnStarts(asker, /8443/),
      Story.emit(Provider.turnCompleted(asked)),
      Story.emit(Provider.turnCompleted(asker)),
    ),
  );

  it.effect("delivers a question the server recorded but never sent, once", () =>
    story(
      Story.runningTurn(asker, "plan the release"),
      Story.when(Thread.create(asked)),
      Story.when(Thread.recordQuestion(asker, asked, "Which port?")),
      Story.emit(Provider.turnCompleted(asker)),
      Story.advance("1 minute"),
      Story.turnStarts(asked, /Which port\?/),
      Story.advance("2 minutes"),
      Story.runs(asked, ["running"]),
      Story.emit(Provider.turnCompleted(asked)),
      Story.turnStarts(asked, /ended without answering/),
    ),
  );

  it.effect("wakes the asker when the asked thread is archived", () =>
    story(
      waiting,
      Story.answerQuestion(asked, "missing", "x", { refused: /is not open/ }),
      Story.when(Thread.stop(asked)),
      Story.turnInterrupts(asked),
      Story.when(Thread.archive(asked)),
      Story.call(Provider.unloadThread, { threadId: asked }),
      Story.succeed(Provider.unloadThread),
      Story.turnStarts(asker, /it was archived/),
      Story.emit(Provider.turnCompleted(asker)),
      openQuestions(0),
    ),
  );

  it.effect("gives the asker the last message of a thread that never answers", () =>
    story(
      waiting,
      Array.from({ length: 10 }, () => [
        Story.emit(Provider.turnCompleted(asked)),
        ...Story.turnStarts(asked, /ended without answering/),
      ]).flat(),
      Story.emit(Provider.assistantMessage(asked, "The relay port is 8443.")),
      Story.emit(Provider.turnCompleted(asked)),
      Story.turnStarts(asker, /did not answer your question[^]*The relay port is 8443\./),
      Story.emit(Provider.turnCompleted(asker)),
      openQuestions(0),
    ),
  );

  it.effect("stops reminding once the asker is stopped or withdraws the question", () =>
    story(
      waiting,
      Story.answerQuestion(asker, "port", "Found it.", { dismissed: true }),
      openQuestions(0),
      Story.emit(Provider.turnCompleted(asked)),
      Story.runs(asked, ["completed"]),
      Story.when(Thread.send(asker, "ask again")),
      Story.turnStarts(asker, "ask again"),
      Story.ask(asker, asked, "And the host?", { as: "host" }),
      Story.turnStarts(asked, /And the host\?/),
      Story.when(Thread.stop(asker)),
      Story.turnInterrupts(asker),
      openQuestions(0),
      Story.emit(Provider.turnCompleted(asked)),
      Story.runs(asked, ["completed", "completed"]),
    ),
  );
});
