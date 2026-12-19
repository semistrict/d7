import { OrchestrationMessageContext } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  formatOrgMemberLabel,
  stampMessageAuthorOnCommand,
  stripCollaboratorPrefix,
} from "./message-author.ts";

const decodeMessageContext = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationMessageContext),
);

describe("message-author", () => {
  it("formats org member labels in priority order", () => {
    expect(
      formatOrgMemberLabel({
        userId: "usr_1234567890",
        displayName: "Alice",
        fallbackDisplayName: "Fallback",
        githubLogin: "alicegh",
      }),
    ).toBe("Alice");

    expect(
      formatOrgMemberLabel({
        userId: "usr_1234567890",
        displayName: "usr_1234567890",
        githubLogin: "alicegh",
      }),
    ).toBe("@alicegh");

    expect(formatOrgMemberLabel({ userId: "usr_1234567890" })).toBe("usr_12345678");
  });

  it("strips collaborator prefixes cleanly", () => {
    expect(stripCollaboratorPrefix("[From Alice]:\nHello world")).toBe("Hello world");
    expect(stripCollaboratorPrefix("Plain message")).toBe("Plain message");
  });

  it("strips spoofed context.author, stamps server-verified author, and prefixes message.dispatch", () => {
    const result = stampMessageAuthorOnCommand(
      {
        type: "message.dispatch",
        commandId: "cmd_1",
        threadId: "thr_1",
        text: "Please check the build",
        context: {
          version: 1,
          records: [],
          author: { userId: "usr_spoof", displayName: "Spoofed", avatarUrl: null },
        },
      },
      {
        userId: "usr_bob",
        displayName: "Bob",
        avatarUrl: "https://example.com/bob.png",
      },
    ) as Record<string, unknown>;

    expect(result.text).toBe("[From Bob]:\nPlease check the build");
    const decoded = decodeMessageContext(result.context);
    expect(decoded.author).toEqual({
      userId: "usr_bob",
      displayName: "Bob",
      avatarUrl: "https://example.com/bob.png",
      text: "Please check the build",
    });
  });

  it("avoids double-prefixing on queued-run.edit and next-turn-message commands", () => {
    const edited = stampMessageAuthorOnCommand(
      {
        type: "queued-run.edit",
        commandId: "cmd_2",
        threadId: "thr_1",
        runId: "run_1",
        text: "[From Alice]:\nUpdated prompt",
      },
      { userId: "usr_bob", displayName: "Bob", avatarUrl: null },
    ) as Record<string, unknown>;

    expect(edited.text).toBe("[From Bob]:\nUpdated prompt");
    const decoded = decodeMessageContext(edited.context);
    expect(decoded.author?.text).toBe("Updated prompt");
    expect(decoded.author?.userId).toBe("usr_bob");

    const enqueued = stampMessageAuthorOnCommand(
      {
        type: "next-turn-message.enqueue",
        commandId: "cmd_3",
        threadId: "thr_1",
        messageId: "msg_1",
        text: "Follow up after this turn",
      },
      { userId: "usr_alice", displayName: "Alice", avatarUrl: null },
    ) as Record<string, unknown>;
    expect(enqueued.text).toBe("[From Alice]:\nFollow up after this turn");
    expect(enqueued.context).toBeUndefined();
  });

  it("stamps initialMessage on thread.create and launchThread without prefixing empty text", () => {
    const launch = stampMessageAuthorOnCommand(
      {
        threadId: "thr_2",
        projectId: "prj_1",
        initialMessage: {
          text: "Ship it",
          attachments: [],
        },
      },
      { userId: "usr_alice", displayName: "Alice", avatarUrl: null },
    ) as { initialMessage: Record<string, unknown> };

    expect(launch.initialMessage.text).toBe("[From Alice]:\nShip it");
    const decoded = decodeMessageContext(launch.initialMessage.context);
    expect(decoded.author?.displayName).toBe("Alice");
    expect(decoded.author?.text).toBe("Ship it");

    const imageOnly = stampMessageAuthorOnCommand(
      {
        type: "message.dispatch",
        commandId: "cmd_4",
        threadId: "thr_2",
        text: "   ",
      },
      { userId: "usr_alice", displayName: "Alice", avatarUrl: null },
    ) as Record<string, unknown>;
    expect(imageOnly.text).toBe("   ");
    expect(decodeMessageContext(imageOnly.context).author?.userId).toBe("usr_alice");
  });

  it("leaves unrelated commands untouched", () => {
    const cmd = { type: "thread.archive", commandId: "cmd_5", threadId: "thr_1" };
    expect(
      stampMessageAuthorOnCommand(cmd, {
        userId: "usr_alice",
        displayName: "Alice",
        avatarUrl: null,
      }),
    ).toBe(cmd);
  });
});
