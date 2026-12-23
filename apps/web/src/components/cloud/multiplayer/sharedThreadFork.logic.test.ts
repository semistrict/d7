import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { buildSharedThreadFork } from "./sharedThreadFork.logic";

const now = DateTime.makeUnsafe("2026-10-23T10:00:00.000Z");
const threadId = ThreadId.make("alice-thread");
const owner = { userId: "gt:alice", displayName: "Alice Chen" };

function row(
  id: string,
  type: "user_message" | "assistant_message",
  options: { readonly runId?: string; readonly context?: OrchestrationMessageContext } = {},
): OrchestrationV2ProjectedTurnItem {
  const common = {
    id: TurnItemId.make(id),
    threadId,
    runId: RunId.make(options.runId ?? "run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(id),
    text: id,
  };
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: common.id,
    item:
      type === "assistant_message"
        ? { ...common, type, streaming: false }
        : {
            ...common,
            type,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            attachments: [],
            ...(options.context ? { context: options.context } : {}),
          },
  };
}

const conversation = [
  row("q1", "user_message"),
  row("a1", "assistant_message"),
  row("q2", "user_message"),
  row("a2", "assistant_message"),
  row("q3", "user_message"),
  row("a3", "assistant_message"),
];
const fork = (input: {
  readonly target: number;
  readonly live: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly synced?: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly liveIsWhole?: boolean;
}) =>
  buildSharedThreadFork({
    target: conversation[input.target]!,
    live: { visibleTurnItems: input.live, runs: [] },
    liveIsWhole: input.liveIsWhole ?? false,
    synced: input.synced ? { visibleTurnItems: input.synced, runs: [] } : null,
    owner,
  });
const texts = (result: ReturnType<typeof fork>) => result?.history.map((message) => message.text);

describe("buildSharedThreadFork", () => {
  it("keeps the reply it forks from, and hands a user message back as the prompt", () => {
    const fromReply = fork({ target: 1, live: conversation, liveIsWhole: true });
    expect(texts(fromReply)).toEqual(["q1", "a1"]);
    expect(fromReply?.prompt).toBeNull();

    const fromPrompt = fork({ target: 2, live: conversation, liveIsWhole: true });
    expect(texts(fromPrompt)).toEqual(["q1", "a1"]);
    expect(fromPrompt?.prompt).toBe("q2");
  });

  it("joins the live window to the synced history, and refuses when rows between are missing", () => {
    const live = conversation.slice(2);
    // The target is newer than the last sync.
    expect(texts(fork({ target: 5, live, synced: conversation.slice(0, 4) }))).toEqual([
      "q1",
      "a1",
      "q2",
      "a2",
      "q3",
      "a3",
    ]);
    expect(fork({ target: 5, live, synced: conversation.slice(0, 1) })).toBeNull();
    expect(fork({ target: 5, live })).toBeNull();
  });

  it("names who wrote each message and leaves out what a /clear dropped", () => {
    const bob = { userId: "gt:bob", displayName: "Bob Rivera" };
    const target = row("a2", "assistant_message", { runId: "fresh" });
    const live = [
      row("q1", "user_message"),
      row("q2", "user_message", { runId: "fresh" }),
      row("suggested", "user_message", {
        context: { version: 1, author: { ...bob, text: "raw words" }, records: [] },
      }),
      target,
    ];
    const result = buildSharedThreadFork({
      target,
      live: {
        visibleTurnItems: live,
        runs: [{ id: RunId.make("fresh"), freshContext: true } as OrchestrationV2Run],
      },
      liveIsWhole: true,
      synced: null,
      owner,
    });
    expect(result?.history.map(({ text, context }) => [text, context?.author])).toEqual([
      ["q2", owner],
      ["suggested", { ...bob, text: "raw words" }],
      ["a2", undefined],
    ]);
  });
});
