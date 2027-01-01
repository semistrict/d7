import { assert, describe, it } from "@effect/vitest";
import { DOCKYARD_PROTOCOL_VERSION } from "@t3tools/contracts/dockyardProtocol";
import { buildWorkstreamWatchHold } from "@t3tools/contracts/workstreams";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Dockyard 7 And Threads", () => {
  const story = Story.make({ name: "dockyard-threads", dockyard: true });
  const asker = Thread.ref("asker");
  const other = Thread.ref("other");
  const author = { userId: "gh:1", displayName: "Alice Chen", text: "And the path?" };

  /** The asker has ended its turn on a question to the other thread. */
  const waiting = [
    Story.runningTurn(asker, "plan the release"),
    Story.when(Thread.create(other)),
    Story.ask(asker, other, "Which port?", { as: "port" }),
    Story.emit(Provider.turnCompleted(asker)),
  ].flat();

  it.effect("retires only the archived workstream’s coordinator and lets it finish its turn", () =>
    story(
      Story.runningTurn(asker, "Close the workstream"),
      Story.when(
        Thread.identify(asker, {
          name: "Rollout Coordinator",
          description: "Coordinates the rollout",
          avatarSeed: "workstream-coordinator:ws_rollout",
        }),
      ),
      Story.cloudRetiresCoordinator(asker, "ws_other"),
      Story.projection(asker, ({ thread }) => assert.isNotNull(thread.persistentIdentity)),
      Story.cloudRetiresCoordinator(asker, "ws_rollout"),
      Story.projection(asker, ({ thread }) => assert.isNull(thread.persistentIdentity)),
      Story.runs(asker, ["running"]),
      Story.emit(Provider.turnCompleted(asker)),
      Story.projection(asker, ({ thread }) => assert.equal(thread.settledOverride, "settled")),
      Story.call(Provider.unloadThread, { threadId: asker }),
      Story.succeed(Provider.unloadThread),
      Story.when(Thread.unsettle(asker)),
      Story.cloudRetiresCoordinator(asker, "ws_rollout"),
      Story.projection(asker, ({ thread }) => assert.equal(thread.settledOverride, "active")),
    ),
  );

  it.effect("interrupts and settles an active coordinator when retired with interrupt", () =>
    story(
      Story.runningTurn(asker, "Coordinate the rollout"),
      Story.when(
        Thread.identify(asker, {
          name: "Rollout Coordinator",
          description: "Coordinates the rollout",
          avatarSeed: "workstream-coordinator:ws_rollout",
        }),
      ),
      Story.cloudRetiresCoordinator(asker, "ws_rollout", { interrupt: true }),
      Story.turnInterrupts(asker),
      Story.projection(asker, ({ thread }) => {
        assert.isNull(thread.persistentIdentity);
        assert.equal(thread.settledOverride, "settled");
      }),
      Story.call(Provider.unloadThread, { threadId: asker }),
      Story.succeed(Provider.unloadThread),
    ),
  );

  it.effect(
    "settles an idle thread on settle-thread but skips one that is running or resumed later",
    () =>
      story(
        Story.when(Thread.create(other)),
        Story.cloudSettlesThread(other, "ws_rollout"),
        Story.cloudHears({
          type: "delivered",
          deliveryId: `settle:ws_rollout:${other}`,
          outcome: { type: "accepted" },
        }),
        Story.projection(other, ({ thread }) => assert.equal(thread.settledOverride, "settled")),
        // Running thread must NOT be deferred-settled when a delayed settle-thread arrives.
        Story.advance("1 minute"),
        Story.runningTurn(asker, "Resumed new work"),
        Story.cloudSettlesThread(asker, "ws_rollout", { id: "settle:ws_rollout:running" }),
        Story.cloudHears({
          type: "delivered",
          deliveryId: "settle:ws_rollout:running",
          outcome: { type: "accepted" },
        }),
        Story.emit(Provider.turnCompleted(asker)),
        Story.projection(asker, ({ thread }) => assert.notEqual(thread.settledOverride, "settled")),
        // Idle thread whose run happened AFTER requestedAt must also stay open.
        Story.cloudSettlesThread(asker, "ws_rollout", {
          id: "settle:ws_rollout:stale",
          requestedAt: "1970-01-01T00:00:10.000Z",
        }),
        Story.cloudHears({
          type: "delivered",
          deliveryId: "settle:ws_rollout:stale",
          outcome: { type: "accepted" },
        }),
        Story.projection(asker, ({ thread }) => assert.notEqual(thread.settledOverride, "settled")),
      ),
  );

  it.effect(
    "waits for idle, accepts an answer once and acknowledges its replay while running",
    () =>
      story(
        Story.runningTurn(asker, "investigate"),
        Story.cloudOffers(asker, "answer", { event: "question" }),
        Story.cloudHears({ type: "availability", deliveryId: "answer", ready: false }),
        Story.emit(Provider.turnCompleted(asker)),
        Story.cloudOffers(asker, "answer", { event: "question" }),
        Story.cloudHears({ type: "availability", deliveryId: "answer", ready: true }),
        Story.cloudDelivers(asker, "answer", "Question 826 was answered.", {
          mode: "queue",
          notice: { summary: "Hotbed question", outcome: "updated" },
          policy: { event: "question" },
          dispatchUntil: Number.MAX_SAFE_INTEGER,
        }),
        Story.turnStarts(asker, /Question 826/),
        Story.cloudHears({
          type: "delivered",
          deliveryId: "answer",
          outcome: { type: "accepted" },
        }),
        Story.cloudOffers(asker, "answer", { event: "question" }),
        Story.cloudHears({
          type: "delivered",
          deliveryId: "answer",
          outcome: { type: "accepted" },
        }),
        Story.runs(asker, ["completed", "running"]),
      ),
  );

  it.effect("never wakes an idle thread with a stale memory or agent roster change", () =>
    story(
      Story.when(Thread.create(asker)),
      ...(["agent", "memory"] as const).flatMap((event) => [
        Story.cloudDelivers(asker, event, "update", {
          notice: { summary: "Update", outcome: "updated" },
          policy: { event, runId: "previous" },
          dispatchUntil: Number.MAX_SAFE_INTEGER,
        }),
        Story.cloudHears({ type: "delivered", deliveryId: event, outcome: { type: "refused" } }),
      ]),
      Story.runs(asker, []),
    ),
  );

  const holds = (count: number) =>
    Story.projection(asker, (p) => assert.lengthOf(p.thread.holds ?? [], count));

  it.effect("keeps a thread waiting until the message that ends its hold, sent once", () =>
    story(
      waiting,
      Story.shell(asker, (shell) =>
        assert.deepEqual(
          shell.pendingBackgroundTasks?.map(({ awaited }) => awaited),
          [true],
        ),
      ),
      Story.cloudDelivers(asker, "outcome", "The port is 8443.", { releases: "port" }),
      Story.turnStarts(asker, /The port is 8443\./),
      Story.cloudHears({ type: "delivered", deliveryId: "outcome", outcome: { type: "accepted" } }),
      holds(0),
      Story.emit(Provider.turnCompleted(asker)),
      Story.cloudDelivers(asker, "outcome", "The port is 8443.", { releases: "port" }),
      Story.cloudHears({ type: "delivered", deliveryId: "outcome", outcome: { type: "accepted" } }),
      Story.runs(asker, ["completed", "completed"]),
    ),
  );

  it.effect(
    "reports a followed thread from the turn a message starts to that turn's last words",
    () =>
      story(
        Story.when(Thread.create(other)),
        Story.cloudFollows(other),
        Story.cloudHears({
          type: "report",
          threadId: other,
          state: { type: "idle", lastTurn: null },
        }),
        Story.cloudDelivers(other, "question", "Which port?"),
        Story.turnStarts(other, /Which port\?/),
        Story.cloudHears({ type: "report", threadId: other, state: { type: "working" } }),
        Story.emit(Provider.assistantMessage(other, "It is 8443.")),
        Story.emit(Provider.turnCompleted(other)),
        Story.cloudHears({
          type: "report",
          state: {
            type: "idle",
            lastTurn: { outcome: "completed", deliveryId: "question", text: "It is 8443." },
          },
        }),
        Story.advance("2 minutes"),
        Story.cloudHears(null),
        Story.when(Thread.archive(other)),
        Story.cloudHears({ type: "report", state: { type: "gone", reason: "archived" } }),
        Story.cloudDelivers(other, "late", "Still there?"),
        Story.cloudHears({
          type: "delivered",
          deliveryId: "late",
          outcome: { type: "refused", reason: /archived/ },
        }),
      ),
  );

  it.effect(
    "steers a workstream wake with mode auto into a running turn instead of queuing behind it",
    () => {
      const id = "workstream-watch:ws_design:steer";
      return story(
        Story.runningTurn(asker, "Coordinate the design"),
        Story.cloudDelivers(asker, id, "New task added to the workstream.", {
          mode: "auto",
          notice: { summary: "Workstream update", outcome: "updated" },
        }),
        Story.call(Provider.steerTurn, { threadId: asker, text: /New task added/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(asker, { status: "completed" })),
        Story.runs(asker, ["running"]),
        Story.emit(Provider.turnCompleted(asker)),
        Story.runs(asker, ["completed"]),
      );
    },
  );

  it.effect(
    "queues a workstream wake behind the launch turn and accepts a replay only once",
    () => {
      const id = "workstream-watch:ws_design:batch";
      const update = Story.cloudDelivers(asker, id, "Combine the design notes.", {
        mode: "queue",
        notice: { summary: "Workstream update", outcome: "updated" },
      });
      const accepted = Story.cloudHears({
        type: "delivered",
        deliveryId: id,
        outcome: { type: "accepted" },
      });
      return story(
        Story.runningTurn(asker, "Coordinate the design"),
        update,
        accepted,
        Story.runs(asker, ["running", "queued"]),
        Story.emit(Provider.turnCompleted(asker)),
        Story.turnStarts(asker, /Combine the design notes/),
        Story.emit(Provider.turnCompleted(asker)),
        update,
        accepted,
        Story.runs(asker, ["completed", "completed"]),
      );
    },
  );

  it.effect("describes a thread in a workstream, and sums up each of its turns once", () => {
    const summedUp = (done: string) =>
      Story.cloudHears({
        type: "report",
        threadId: other,
        state: { type: "idle" },
        about: { title: "Relay", recap: { done } },
      });
    return story(
      Story.when(Thread.create(other, { title: "Relay" })),
      Story.cloudDescribes(other, {
        turnId: "run-before",
        done: "Drew the plan.",
        next: null,
        blocked: null,
        needsUser: null,
      }),
      Story.cloudHears({ type: "report", about: { title: "Relay", pullRequests: [] } }),
      Story.when(Thread.send(other, "build the relay")),
      Story.turnStarts(other, "build the relay"),
      Story.cloudHears({ type: "report", state: { type: "working" } }),
      Story.emit(Provider.turnCompleted(other)),
      summedUp("Turn after: Drew the plan."),
      Story.cloudDescribes(other),
      Story.advance("2 minutes"),
      Story.cloudHears(null),
      Story.when(Thread.send(other, "test it")),
      Story.turnStarts(other, "test it"),
      Story.emit(Provider.turnCompleted(other)),
      summedUp("Turn after: Turn after: Drew the plan."),
      Story.cloudFollows(other),
      Story.cloudHears({ type: "report", about: undefined }),
    );
  });

  it.effect(
    "sums up a completed turn while holding background work and drops stale blockers from older turns",
    () =>
      story(
        waiting,
        Story.cloudDescribes(asker, {
          turnId: "run-before",
          done: "Started planning.",
          next: "Old next.",
          blocked: "Old blocker.",
          needsUser: "Old question.",
        }),
        Story.cloudHears({
          type: "report",
          threadId: asker,
          state: { type: "idle", backgroundWork: true },
          about: {
            recap: {
              done: "Turn after: Started planning.",
              next: null,
              blocked: null,
              needsUser: null,
            },
          },
        }),
        Story.withdrawQuestion(asker, "port"),
        Story.when(Thread.send(other, "finish with stale recap")),
        Story.turnStarts(other, "finish with stale recap"),
        Story.emit(Provider.turnCompleted(other)),
        Story.cloudDescribes(other, {
          turnId: "run-before",
          done: "Prior work.",
          next: "Old next.",
          blocked: "Old blocker.",
          needsUser: "Old question.",
        }),
        Story.cloudHears({
          type: "report",
          threadId: other,
          state: { type: "idle" },
          about: {
            recap: {
              turnId: "run-before",
              done: "Prior work.",
              next: null,
              blocked: null,
              needsUser: null,
            },
          },
        }),
      ),
  );

  it.effect("steers a message into a running turn, and queues it behind one that waits", () =>
    story(
      Story.runningTurn(other, "build the relay"),
      Story.cloudDelivers(other, "steered", "Which port?"),
      Story.call(Provider.steerTurn, { threadId: other, text: /Which port\?/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(other, { status: "completed" })),
      Story.emit(Provider.userInputRequest(other, { id: "for-the-user" })),
      Story.cloudFollows(other),
      Story.cloudHears({ type: "report", state: { type: "waiting-for-user" } }),
      Story.cloudDelivers(other, "queued", "And the host?"),
      Story.runs(other, ["running", "queued"]),
      Story.emit(Provider.turnCompleted(other)),
      Story.turnStarts(other, /And the host\?/),
      Story.cloudDelivers(other, "from-the-web", "And the path?", { author }),
      Story.runs(other, ["completed", "running", "queued"]),
      Story.emit(Provider.turnCompleted(other)),
      Story.turnStarts(other, /And the path\?/),
      Story.emit(Provider.turnCompleted(other)),
    ),
  );

  it.effect("tells the cloud when the user stops a waiting thread, and wakes it no more", () =>
    story(
      Story.runningTurn(asker, "plan the release"),
      Story.when(Thread.create(other)),
      Story.ask(asker, other, "Which port?", { as: "port" }),
      Story.when(Thread.stop(asker)),
      Story.turnInterrupts(asker),
      holds(0),
      Story.cloudHears({ type: "released", threadId: asker, holdIds: ["question-1"] }),
      Story.cloudDelivers(asker, "outcome", "The port is 8443.", { releases: "port" }),
      Story.runs(asker, ["interrupted"]),
    ),
  );

  it.effect("lets the asker take its question back", () =>
    story(
      waiting,
      Story.withdrawQuestion(asker, "port"),
      holds(0),
      Story.advance("2 days"),
      Story.runs(asker, ["completed"]),
    ),
  );

  it.effect("ends a hold by itself after its deadline, though not the moment it is due", () =>
    story(
      waiting,
      Story.advance("23 hours"),
      holds(1),
      Story.advance("62 minutes"),
      holds(1),
      Story.advance("5 minutes"),
      Story.turnStarts(asker, /No answer to question-1 arrived in time/),
      Story.emit(Provider.turnCompleted(asker)),
      holds(0),
    ),
  );

  it.effect("agrees with the cloud on what is still waited for when it reconnects", () =>
    story(
      waiting,
      Story.cloudReconnects({ holds: { [asker]: ["port", "never-told"] } }),
      Story.cloudHears({ type: "released", threadId: asker, holdIds: ["never-told"] }),
      holds(1),
      Story.cloudReconnects({}),
      Story.turnStarts(asker, /No answer to question-1 arrived in time/),
      Story.emit(Provider.turnCompleted(asker)),
      holds(0),
    ),
  );

  it.effect(
    "syncs workstream watch holds without expiring them, ignores stale seqs, preserves Stop across reconnect, and cleans up against v3 clouds",
    () => {
      const missing = Thread.ref("not-started-yet");
      const watchHold = buildWorkstreamWatchHold({
        workstreamId: "ws_falsim",
        holdGen: "gen1",
        title: "Falsim coverage & exploration improvements",
        ongoing: true,
        filterThreadIds: ["t1", "t2", "t3", "t4"],
        openedAt: "1970-01-01T00:00:00.000Z",
      });
      const updatedHold = buildWorkstreamWatchHold({
        workstreamId: "ws_falsim",
        holdGen: "gen1",
        title: "Falsim coverage & exploration improvements",
        ongoing: true,
        openedAt: "1970-01-01T00:00:00.000Z",
      });
      const nextGenHold = buildWorkstreamWatchHold({
        workstreamId: "ws_falsim",
        holdGen: "gen2",
        title: "Falsim coverage & exploration improvements",
        ongoing: true,
        filterThreadIds: ["t1", "t2", "t3", "t4"],
        openedAt: "1970-01-04T00:00:00.000Z",
      });
      return story(
        Story.runningTurn(asker, "Watch the Falsim workstream"),
        Story.emit(Provider.turnCompleted(asker)),
        Story.cloudHears({ type: "hello", protocol: DOCKYARD_PROTOCOL_VERSION }),
        // A sync mentioning a not-yet-created thread (e.g. coordinator auto-start) never emits released.
        Story.cloudSyncsHolds({ [asker]: [watchHold], [missing]: [watchHold] }, 2),
        holds(1),
        Story.cloudHears(null),
        Story.shell(asker, (shell) => {
          assert.deepEqual(
            shell.pendingBackgroundTasks?.map(({ description, awaited }) => ({
              description,
              awaited,
            })),
            [
              {
                description: "Watching 4 threads in Falsim coverage & exploration improvements",
                awaited: true,
              },
            ],
          );
        }),
        // Stale out-of-order snapshots (lower seq) are ignored instead of dropping the hold.
        Story.cloudSyncsHolds({}, 1),
        holds(1),
        // Workstream watch holds have no fixed deadline and must not expire with a failure turn.
        Story.advance("3 days"),
        holds(1),
        Story.runs(asker, ["completed"]),
        // Updating the watch summary replaces the hold in place without duplicating it.
        Story.cloudSyncsHolds({ [asker]: [updatedHold] }, 3),
        holds(1),
        Story.projection(asker, (p) =>
          assert.equal(
            p.thread.holds?.[0]?.summary,
            "Watching workstream Falsim coverage & exploration improvements",
          ),
        ),
        // Cloud-driven removal releases the hold silently without waking the thread or echoing released.
        Story.cloudSyncsHolds({}, 4),
        holds(0),
        Story.runs(asker, ["completed"]),
        Story.cloudHears(null),
        // Re-opening a new watch generation works cleanly and Stop reports released to the cloud.
        Story.cloudSyncsHolds({ [asker]: [nextGenHold] }, 5),
        holds(1),
        Story.when(Thread.stop(asker)),
        holds(0),
        Story.cloudHears({
          type: "released",
          threadId: asker,
          holdIds: ["workstream-watch:ws_falsim:gen2"],
        }),
        // Reconnecting while the cloud still lists the stopped hold re-sends released instead of reopening it.
        Story.cloudReconnects({ syncHolds: { [asker]: [nextGenHold] }, syncHoldsSeq: 5 }),
        holds(0),
        Story.cloudHears({
          type: "released",
          threadId: asker,
          holdIds: ["workstream-watch:ws_falsim:gen2"],
        }),
        // A queued workstream wake tagged with the stopped holdId is refused instead of waking the thread.
        Story.cloudDelivers(asker, "workstream-watch:ws_falsim:stale-wake", "Stale update", {
          holdId: nextGenHold.id,
        }),
        Story.cloudHears({
          type: "delivered",
          deliveryId: "workstream-watch:ws_falsim:stale-wake",
          outcome: { type: "refused", reason: "it is no longer waiting." },
        }),
        // Reconnecting to an older v3 cloud clears local holds without discarding unacknowledged Stop releases.
        Story.cloudReconnects({}),
        holds(0),
        Story.cloudReconnects({ syncHolds: {}, syncHoldsSeq: 6 }),
        Story.cloudHears({
          type: "released",
          threadId: asker,
          holdIds: ["workstream-watch:ws_falsim:gen2"],
        }),
        // A post-welcome sync-holds omitting gen2 confirms it; starting a new run opens a fresh watch cleanly.
        Story.cloudSyncsHolds({}, 7),
        Story.when(Thread.send(asker, "Start watching again")),
        Story.turnStarts(asker, "Start watching again"),
        Story.emit(Provider.turnCompleted(asker)),
        Story.cloudSyncsHolds({ [asker]: [watchHold] }, 8),
        holds(1),
        Story.cloudReconnects({}),
        holds(0),
      );
    },
  );
});
