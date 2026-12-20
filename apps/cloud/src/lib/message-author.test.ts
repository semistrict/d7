import { OrchestrationMessageContext } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  formatOrgMemberLabel,
  formatRecentTranscriptMarkdown,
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

  it("strips legacy [From ...] and collaborator prefixes cleanly", () => {
    expect(stripCollaboratorPrefix("[From Alice]:\nHello world")).toBe("Hello world");
    expect(
      stripCollaboratorPrefix(
        "[Collaborator message from Bob — not the thread owner (Alice)]:\nHello world",
      ),
    ).toBe("Hello world");
    expect(
      stripCollaboratorPrefix(
        "[Collaborator message from Bob — not the thread owner]:\n[From Alice]:\nNested",
      ),
    ).toBe("Nested");
    expect(stripCollaboratorPrefix("Plain message")).toBe("Plain message");
  });

  it("keeps owner message.dispatch text clean without prefix while stripping spoofed author", () => {
    const result = stampMessageAuthorOnCommand(
      {
        type: "message.dispatch",
        commandId: "cmd_1",
        threadId: "thr_1",
        text: "Please check the build",
        modelSelection: { provider: "pi", model: "claude" },
        freshContext: true,
        context: {
          version: 1,
          records: [],
          author: { userId: "usr_spoof", displayName: "Spoofed", avatarUrl: null },
        },
      },
      {
        userId: "usr_alice",
        displayName: "Alice",
        avatarUrl: "https://example.com/alice.png",
      },
      {
        ownerUserId: "usr_alice",
        ownerDisplayName: "Alice",
        isCollaborator: false,
      },
    ) as Record<string, unknown>;

    expect(result.text).toBe("Please check the build");
    expect(result.modelSelection).toEqual({ provider: "pi", model: "claude" });
    expect(result.freshContext).toBe(true);
    const decoded = decodeMessageContext(result.context);
    expect(decoded.author).toEqual({
      userId: "usr_alice",
      displayName: "Alice",
      avatarUrl: "https://example.com/alice.png",
      text: "Please check the build",
    });
  });

  it("frames collaborator messages with owner name and strips disallowed control fields", () => {
    const result = stampMessageAuthorOnCommand(
      {
        type: "message.dispatch",
        commandId: "cmd_collab_1",
        threadId: "thr_1",
        text: "[From Alice]:\nCan you run the linter too?",
        modelSelection: { provider: "pi", model: "gpt-5" },
        freshContext: true,
        scheduledTaskId: "sched_1",
        senderThreadId: "thr_other",
        linkedSender: { threadId: "thr_other" },
        guestMessageId: "guest_1",
        context: {
          version: 1,
          records: [],
          guest: { token: "spoof" },
          author: { userId: "usr_alice", displayName: "Alice", avatarUrl: null },
        },
      },
      {
        userId: "usr_bob",
        displayName: "Bob",
        avatarUrl: "https://example.com/bob.png",
      },
      {
        ownerUserId: "usr_alice",
        ownerDisplayName: "Alice",
        isCollaborator: true,
      },
    ) as Record<string, unknown>;

    expect(result.text).toBe(
      "[Collaborator message from Bob — not the thread owner (Alice)]:\nCan you run the linter too?",
    );
    expect(result.modelSelection).toBeUndefined();
    expect(result.freshContext).toBeUndefined();
    expect(result.scheduledTaskId).toBeUndefined();
    expect(result.senderThreadId).toBeUndefined();
    expect(result.linkedSender).toBeUndefined();
    expect(result.guestMessageId).toBeUndefined();
    expect((result.context as Record<string, unknown>).guest).toBeUndefined();

    const decoded = decodeMessageContext(result.context);
    expect(decoded.author).toEqual({
      userId: "usr_bob",
      displayName: "Bob",
      avatarUrl: "https://example.com/bob.png",
      text: "Can you run the linter too?",
    });
  });

  it("frames collaborator messages without owner display name when unavailable", () => {
    const result = stampMessageAuthorOnCommand(
      {
        type: "queued-run.edit",
        commandId: "cmd_collab_2",
        threadId: "thr_1",
        runId: "run_1",
        text: "[Collaborator message from Bob — not the thread owner (Alice)]:\nUpdated prompt",
        modelSelection: { provider: "pi", model: "opus" },
      },
      { userId: "usr_bob", displayName: "Bob", avatarUrl: null },
      { ownerUserId: "usr_alice", ownerDisplayName: null, isCollaborator: true },
    ) as Record<string, unknown>;

    expect(result.text).toBe(
      "[Collaborator message from Bob — not the thread owner]:\nUpdated prompt",
    );
    expect(result.modelSelection).toBeUndefined();
    const decoded = decodeMessageContext(result.context);
    expect(decoded.author?.text).toBe("Updated prompt");
    expect(decoded.author?.userId).toBe("usr_bob");
  });

  it("strips prior prefixes on owner queued-run.edit without re-adding a warning prefix", () => {
    const edited = stampMessageAuthorOnCommand(
      {
        type: "queued-run.edit",
        commandId: "cmd_2",
        threadId: "thr_1",
        runId: "run_1",
        text: "[From Alice]:\nUpdated prompt",
      },
      { userId: "usr_alice", displayName: "Alice", avatarUrl: null },
    ) as Record<string, unknown>;

    expect(edited.text).toBe("Updated prompt");
    const decoded = decodeMessageContext(edited.context);
    expect(decoded.author?.text).toBe("Updated prompt");
    expect(decoded.author?.userId).toBe("usr_alice");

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
    expect(enqueued.text).toBe("Follow up after this turn");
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

    expect(launch.initialMessage.text).toBe("Ship it");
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
      { userId: "usr_bob", displayName: "Bob", avatarUrl: null },
      { ownerUserId: "usr_alice", ownerDisplayName: "Alice", isCollaborator: true },
    ) as Record<string, unknown>;
    expect(imageOnly.text).toBe("   ");
    expect(decodeMessageContext(imageOnly.context).author?.userId).toBe("usr_bob");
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

  it("frames attachment-only collaborator messages and strips expanded disallowed fields", () => {
    const result = stampMessageAuthorOnCommand(
      {
        type: "message.dispatch",
        commandId: "cmd_att_1",
        threadId: "thr_1",
        text: "",
        attachments: [{ id: "pending-1", type: "image", name: "bug.png" }],
        notification: { kind: "system" },
        delegatedCompletion: { runId: "run_1" },
        idleCompaction: true,
        outputSchema: { type: "object" },
        createdBy: "system",
        creationSource: "scheduled",
        titleSeed: "Spoofed title",
      },
      { userId: "usr_bob", displayName: "Bob", avatarUrl: null },
      { ownerUserId: "usr_alice", ownerDisplayName: "Alice", isCollaborator: true },
    ) as Record<string, unknown>;

    expect(result.text).toBe("[Collaborator message from Bob — not the thread owner (Alice)]:\n");
    expect(stripCollaboratorPrefix(String(result.text))).toBe("");
    for (const field of [
      "notification",
      "delegatedCompletion",
      "idleCompaction",
      "outputSchema",
      "createdBy",
      "creationSource",
      "titleSeed",
    ]) {
      expect(result[field]).toBeUndefined();
    }
    expect(decodeMessageContext(result.context).author?.text).toBe("");
  });

  it("strips createdBy and creationSource on runtime-request.respond only for collaborators", () => {
    const rawCmd = {
      type: "runtime-request.respond",
      commandId: "cmd_req_1",
      threadId: "thr_1",
      requestId: "req_1",
      decision: "accept",
      createdBy: "system",
      creationSource: "mcp",
    };

    const collabResult = stampMessageAuthorOnCommand(
      rawCmd,
      { userId: "usr_bob", displayName: "Bob", avatarUrl: null },
      { ownerUserId: "usr_alice", ownerDisplayName: "Alice", isCollaborator: true },
    ) as Record<string, unknown>;
    expect(collabResult.createdBy).toBeUndefined();
    expect(collabResult.creationSource).toBeUndefined();
    expect(collabResult.decision).toBe("accept");

    const ownerResult = stampMessageAuthorOnCommand(
      rawCmd,
      { userId: "usr_alice", displayName: "Alice", avatarUrl: null },
      { ownerUserId: "usr_alice", ownerDisplayName: "Alice", isCollaborator: false },
    ) as Record<string, unknown>;
    expect(ownerResult.createdBy).toBe("system");
    expect(ownerResult.creationSource).toBe("mcp");
  });

  it("formats recent transcript markdown with author names and truncation", () => {
    const md = formatRecentTranscriptMarkdown([
      { role: "user", text: "Check tests", context: { author: { displayName: "Alice" } } },
      { role: "assistant", text: "All passing." },
    ]);
    expect(md).toBe("### Alice\nCheck tests\n\n### Assistant\nAll passing.");
    expect(formatRecentTranscriptMarkdown([{ role: "user", text: "abcdef" }], 6)).toBe(
      "...\nabcdef",
    );
  });

  it("prefers Bouncer username over synthetic pairwise usr_ placeholders", () => {
    const sub = "usr_RjQNuFmY12345678";
    expect(
      formatOrgMemberLabel({
        userId: sub,
        displayName: "usr_RjQNuFmY",
        username: "ramon",
      }),
    ).toBe("ramon");
    expect(
      formatOrgMemberLabel({
        userId: sub,
        displayName: "Ramon Custom",
        username: "ramon",
      }),
    ).toBe("Ramon Custom");
    expect(
      formatOrgMemberLabel({
        userId: sub,
        displayName: "usr_RjQNuFmY",
        username: null,
        githubLogin: "ramon",
      }),
    ).toBe("@ramon");
  });
});
