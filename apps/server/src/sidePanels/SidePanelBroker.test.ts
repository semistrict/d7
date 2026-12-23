import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { SidePanelId, type SidePanelRequests } from "@t3tools/contracts/sidePanel";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SidePanelBroker from "./SidePanelBroker.ts";

const threadId = ThreadId.make("thread-1");
const panelId = SidePanelId.make("board");
const layer = SidePanelBroker.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));
const tool = { name: "add", description: "Adds a card" };

const connect = Effect.fnUntraced(function* (clientId: string) {
  const broker = yield* SidePanelBroker.SidePanelBroker;
  const received = yield* Queue.unbounded<SidePanelRequests["requests"]>();
  const socket = yield* broker.connect(clientId).pipe(
    Stream.runForEach(({ requests }) => Queue.offer(received, requests)),
    Effect.forkScoped({ startImmediately: true }),
  );
  assert.deepEqual(yield* Queue.take(received), []);
  return {
    received,
    close: Fiber.interrupt(socket),
    shows: (status: SidePanelBroker.ShownSidePanel["status"], tools = [tool]) =>
      broker.report({ clientId, threadId, panelId, panel: { status, tools } }),
  };
});

it.layer(layer)("SidePanelBroker", (it) => {
  it.effect("sends a call to the window whose page has the tool, until it answers", () =>
    Effect.gen(function* () {
      const broker = yield* SidePanelBroker.SidePanelBroker;
      const signedOut = yield* connect("signed-out");
      const loaded = yield* connect("loaded");
      yield* signedOut.shows("sign-in", []);
      yield* loaded.shows("ready");
      assert.equal(broker.shown(threadId, panelId)?.status, "ready");

      const call = (title: string) =>
        broker
          .call({ threadId, panelId, tool: "add", arguments: { title } })
          .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped({ startImmediately: true }));
      const first = yield* call("one");
      const second = yield* call("two");
      const [firstRequest] = yield* Queue.take(loaded.received);
      // A window can miss a message, so the next one repeats what it has not answered.
      const requests = yield* Queue.take(loaded.received);
      assert.deepEqual(
        requests.map(({ action }) => action._tag === "call" && action.arguments),
        [{ title: "one" }, { title: "two" }],
      );
      assert.equal(yield* Queue.size(signedOut.received), 0);

      // Another window cannot answer for the page.
      const answer = (clientId: string, error: string) =>
        broker.respond({
          clientId,
          requestId: firstRequest!.requestId,
          outcome: { _tag: "failed", error },
        });
      yield* answer("signed-out", "forged");
      yield* answer("loaded", "The board is full.");
      assert.equal((yield* Fiber.join(first)).message, "The board is full.");

      yield* loaded.close;
      assert.equal((yield* Fiber.join(second)).reason, "failed");
      assert.equal(broker.shown(threadId, panelId)?.status, "sign-in");
    }),
  );

  it.effect("opens a panel in every window and reports how far its page got", () =>
    Effect.gen(function* () {
      const broker = yield* SidePanelBroker.SidePanelBroker;
      assert.isNull(yield* broker.open(threadId, panelId));

      const client = yield* connect("client");
      const opened = yield* broker
        .open(threadId, panelId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const [request] = yield* Queue.take(client.received);
      assert.equal(request!.action._tag, "open");
      yield* client.shows("loading", []);
      yield* client.shows("ready");
      assert.deepEqual((yield* Fiber.join(opened))?.tools, [tool]);

      const stuck = yield* broker
        .open(threadId, SidePanelId.make("other"))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      assert.isNull(yield* Fiber.join(stuck));
    }),
  );
});
