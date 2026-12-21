import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { SidePanelPluginKey, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as SidePanelBroker from "./SidePanelBroker.ts";

const testLayer = SidePanelBroker.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

describe("SidePanelBroker", () => {
  const threadId = ThreadId.make("thread-1");
  const pluginKey = SidePanelPluginKey.make("global:board");

  it.effect(
    "routes open-panel and call-tool commands to connected clients and resolves responses",
    () =>
      Effect.gen(function* () {
        const broker = yield* SidePanelBroker.SidePanelBroker;
        const stream = yield* broker.connect("client-1");
        const received = yield* Queue.unbounded<unknown>();
        const reader = yield* stream.pipe(
          Stream.runForEach((command) =>
            Effect.gen(function* () {
              yield* Queue.offer(received, command);
              if (command._tag === "call-tool") {
                yield* broker.respond({
                  clientId: "client-1",
                  requestId: command.requestId,
                  ok: true,
                  result: { echoed: command.arguments },
                });
              }
            }),
          ),
          Effect.forkScoped,
        );

        yield* broker.reportTools({
          clientId: "client-1",
          threadId,
          pluginKey,
          open: true,
          tools: [
            {
              name: "ping",
              description: "Echo arguments",
              inputSchema: { type: "object", properties: { msg: { type: "string" } } },
            },
          ],
        });

        const listed = yield* broker.getThreadTools({ threadId });
        expect(listed).toHaveLength(1);
        expect(listed[0]?.tools.map((t) => t.name)).toEqual(["ping"]);

        const opened = yield* broker.openPanelOnClient({
          threadId,
          pluginKey,
          title: "Board",
        });
        expect(opened).toBe(true);

        const result = yield* broker.callTool({
          threadId,
          pluginKey,
          tool: "ping",
          arguments: { msg: "hello" },
        });
        expect(result).toEqual({ echoed: { msg: "hello" } });

        yield* Fiber.interrupt(reader);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails callTool with client-unavailable when no client hosts the panel", () =>
    Effect.gen(function* () {
      const broker = yield* SidePanelBroker.SidePanelBroker;
      const outcome = yield* broker
        .callTool({
          threadId,
          pluginKey,
          tool: "ping",
          arguments: {},
        })
        .pipe(Effect.result);

      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        expect(outcome.failure.reason).toBe("client-unavailable");
      }
    }).pipe(Effect.provide(testLayer)),
  );
});
