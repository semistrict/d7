import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationMessageContext,
  OrchestrationV2ThreadShell,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  FOREIGN_COLLABORATE_ALLOWED_COMMANDS,
  FOREIGN_VIEW_ALLOWED_RPCS,
  authorizeForeignRpcRequest,
  buildSanitizedForkTranscript,
  normalizeThreadMemberGrants,
  normalizeThreadOrgRole,
  prepareMultiplayerDispatchCommand,
  resolveThreadAccessRole,
  signForeignAttachToken,
  synthesizeSharedThreadShell,
  verifyForeignAttachToken,
} from "./multiplayer.ts";

const decodeMessageContext = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationMessageContext),
);
const decodeThreadShell = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadShell));

describe("Dockyard 7 multiplayer core", () => {
  describe("ACL role resolution precedence", () => {
    it("enforces owner > collaborate > view > none and denies inactive/removed members", () => {
      // Owner always resolves to owner regardless of orgRole/grant
      expect(
        resolveThreadAccessRole({
          userId: "usr_alice",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          orgRole: "none",
          grantRole: null,
        }),
      ).toBe("owner");

      // Removed/inactive member always resolves to none even with org-wide collaborate + explicit grant
      expect(
        resolveThreadAccessRole({
          userId: "usr_bob",
          ownerUserId: "usr_alice",
          isActiveOrgMember: false,
          orgRole: "collaborate",
          grantRole: "collaborate",
        }),
      ).toBe("none");

      // Highest privilege wins between orgRole and per-user grant
      expect(
        resolveThreadAccessRole({
          userId: "usr_bob",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          orgRole: "view",
          grantRole: "collaborate",
        }),
      ).toBe("collaborate");
      expect(
        resolveThreadAccessRole({
          userId: "usr_bob",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          orgRole: "collaborate",
          grantRole: "view",
        }),
      ).toBe("collaborate");
      expect(
        resolveThreadAccessRole({
          userId: "usr_bob",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          orgRole: "none",
          grantRole: "view",
        }),
      ).toBe("view");
      expect(
        resolveThreadAccessRole({
          userId: "usr_bob",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          orgRole: "none",
          grantRole: null,
        }),
      ).toBe("none");
    });

    it("normalizes org roles and deduplicates grants while excluding the owner", () => {
      expect(normalizeThreadOrgRole("collaborate", "members")).toBe("collaborate");
      expect(normalizeThreadOrgRole(undefined, "org")).toBe("view");
      expect(normalizeThreadOrgRole(undefined, "members")).toBe("none");

      expect(
        normalizeThreadMemberGrants(
          [
            { userId: "usr_alice", role: "collaborate" },
            { userId: "usr_bob", role: "view" },
            { userId: "usr_bob", role: "collaborate" },
            { userId: "usr_charlie", role: "view" },
          ],
          undefined,
          "usr_alice",
        ),
      ).toEqual([
        { userId: "usr_bob", role: "collaborate" },
        { userId: "usr_charlie", role: "view" },
      ]);

      expect(
        normalizeThreadMemberGrants(undefined, ["usr_alice", "usr_bob", "usr_bob"], "usr_alice"),
      ).toEqual([{ userId: "usr_bob", role: "view" }]);
    });
  });

  describe("Foreign RPC allowlists & command gating", () => {
    const viewScope = { threadId: "thr_shared_1", role: "view" as const };
    const collabScope = { threadId: "thr_shared_1", role: "collaborate" as const };

    it("permits read-only thread RPCs for viewers and blocks mutations and hub admin RPCs", () => {
      for (const rpc of FOREIGN_VIEW_ALLOWED_RPCS) {
        expect(authorizeForeignRpcRequest(viewScope, rpc, { threadId: "thr_shared_1" })).toEqual({
          ok: true,
        });
      }

      // Viewers cannot dispatch any orchestration command
      expect(
        authorizeForeignRpcRequest(viewScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
          threadId: "thr_shared_1",
        }).ok,
      ).toBe(false);

      // Hub/admin/write RPCs are blocked for both viewers and collaborators
      const forbiddenRpcs = [
        ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        ORCHESTRATION_V2_WS_METHODS.launchThread,
        WS_METHODS.serverUpdateSettings,
        WS_METHODS.serverUpsertKeybinding,
        WS_METHODS.scheduledTasksUpsert,
        WS_METHODS.projectsMutate,
        WS_METHODS.projectsWriteFile,
        WS_METHODS.terminalWrite,
        WS_METHODS.terminalOpen,
        WS_METHODS.guestShareCreate,
      ];
      for (const rpc of forbiddenRpcs) {
        expect(authorizeForeignRpcRequest(viewScope, rpc, { threadId: "thr_shared_1" }).ok).toBe(
          false,
        );
        expect(authorizeForeignRpcRequest(collabScope, rpc, { threadId: "thr_shared_1" }).ok).toBe(
          false,
        );
      }
    });

    it("enforces strict threadId and workspace path scoping", () => {
      expect(
        authorizeForeignRpcRequest(viewScope, ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
          threadId: "thr_other",
        }).ok,
      ).toBe(false);
      expect(
        authorizeForeignRpcRequest(viewScope, WS_METHODS.projectsReadFile, {
          cwd: "/workspace/threads/thr_other/src",
          path: "index.ts",
        }).ok,
      ).toBe(false);
      expect(
        authorizeForeignRpcRequest(viewScope, WS_METHODS.projectsReadFile, {
          cwd: "/workspace/threads/thr_shared_1/src",
          path: "index.ts",
        }),
      ).toEqual({ ok: true });
    });

    it("permits only allowlisted collaborator commands and blocks owner-only lifecycle commands", () => {
      for (const cmd of FOREIGN_COLLABORATE_ALLOWED_COMMANDS) {
        expect(
          authorizeForeignRpcRequest(collabScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
            type: cmd,
            threadId: "thr_shared_1",
          }),
        ).toEqual({ ok: true });
      }

      // Collaborator command targeting another thread or missing threadId is rejected
      expect(
        authorizeForeignRpcRequest(collabScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
          threadId: "thr_other",
        }).ok,
      ).toBe(false);
      expect(
        authorizeForeignRpcRequest(collabScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
        }).ok,
      ).toBe(false);

      // Owner-only thread lifecycle & settings commands are strictly rejected
      const ownerOnlyCommands = [
        "thread.create",
        "thread.delete",
        "thread.archive",
        "thread.unarchive",
        "thread.metadata.update",
        "thread.runtime-mode.set",
        "thread.interaction-mode.set",
        "thread.model-selection.set",
        "thread.fork",
        "thread.guest-share.open",
      ];
      for (const cmd of ownerOnlyCommands) {
        expect(
          authorizeForeignRpcRequest(collabScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
            type: cmd,
            threadId: "thr_shared_1",
          }).ok,
        ).toBe(false);
      }
    });
  });

  describe("Author attribution stamping & command sanitization", () => {
    it("strips modelSelection, freshContext, and spoofed author on foreign message.dispatch and stamps [From Name]", () => {
      const prepared = prepareMultiplayerDispatchCommand({
        payload: {
          type: "message.dispatch",
          threadId: "thr_shared_1",
          text: "Can you check the edge case?",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus" },
          freshContext: true,
          context: {
            version: 1,
            author: { userId: "usr_alice", displayName: "Spoofed Alice", text: "spoof" },
            records: [],
          },
        },
        foreignScope: {
          principalUserId: "usr_bob",
          displayName: "Bob",
          avatarUrl: "https://example.com/bob.png",
        },
        ownerAuthor: null,
        isSharedThread: true,
      }) as Record<string, unknown>;

      expect(prepared.modelSelection).toBeUndefined();
      expect(prepared.freshContext).toBeUndefined();
      expect(prepared.text).toBe("[From Bob]:\nCan you check the edge case?");
      const decodedCtx = decodeMessageContext(prepared.context);
      expect(decodedCtx.author).toEqual({
        userId: "usr_bob",
        displayName: "Bob",
        avatarUrl: "https://example.com/bob.png",
        text: "Can you check the edge case?",
      });
    });

    it("does not prefix whitespace-only collaborator messages and handles queued-run.edit", () => {
      const emptyDispatch = prepareMultiplayerDispatchCommand({
        payload: {
          type: "message.dispatch",
          threadId: "thr_shared_1",
          text: "   ",
        },
        foreignScope: {
          principalUserId: "usr_bob",
          displayName: "Bob",
          avatarUrl: "",
        },
        ownerAuthor: null,
        isSharedThread: true,
      }) as Record<string, unknown>;
      expect(emptyDispatch.text).toBe("   ");
      const emptyCtx = decodeMessageContext(emptyDispatch.context);
      expect(emptyCtx.author?.avatarUrl).toBeNull();

      const edited = prepareMultiplayerDispatchCommand({
        payload: {
          type: "queued-run.edit",
          threadId: "thr_shared_1",
          text: "Updated prompt",
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          freshContext: true,
        },
        foreignScope: {
          principalUserId: "usr_bob",
          displayName: "Bob",
          avatarUrl: null,
        },
        ownerAuthor: null,
        isSharedThread: true,
      }) as Record<string, unknown>;
      expect(edited.modelSelection).toBeUndefined();
      expect(edited.freshContext).toBeUndefined();
      expect(edited.text).toBe("[From Bob]:\nUpdated prompt");
      expect(decodeMessageContext(edited.context).author?.text).toBe("Updated prompt");
    });

    it("stamps owner author on shared threads without prefix and always strips spoofed author on private threads", () => {
      const ownerShared = prepareMultiplayerDispatchCommand({
        payload: {
          type: "message.dispatch",
          threadId: "thr_shared_1",
          text: "Let's ship this",
          context: {
            version: 1,
            author: { userId: "usr_spoof", displayName: "Hacker" },
            records: [],
          },
        },
        foreignScope: null,
        ownerAuthor: {
          userId: "usr_alice",
          displayName: "Alice",
          avatarUrl: null,
        },
        isSharedThread: true,
      }) as Record<string, unknown>;

      expect(ownerShared.text).toBe("Let's ship this");
      expect(decodeMessageContext(ownerShared.context).author).toEqual({
        userId: "usr_alice",
        displayName: "Alice",
        avatarUrl: null,
        text: "Let's ship this",
      });

      const ownerPrivate = prepareMultiplayerDispatchCommand({
        payload: {
          type: "message.dispatch",
          threadId: "thr_private",
          text: "Private prompt",
          context: {
            version: 1,
            author: { userId: "usr_spoof", displayName: "Hacker" },
            records: [],
          },
        },
        foreignScope: null,
        ownerAuthor: {
          userId: "usr_alice",
          displayName: "Alice",
          avatarUrl: null,
        },
        isSharedThread: false,
      }) as Record<string, unknown>;

      expect(decodeMessageContext(ownerPrivate.context).author).toBeUndefined();
    });
  });

  describe("Internal attach token, fork transcript sanitization & shell fallback", () => {
    it("signs and verifies internal foreign-ws tokens bound to org, owner, principal, and thread", async () => {
      const secret = "test-multiplayer-internal-secret-32b!";
      const scope = {
        orgId: "org_acme",
        ownerUserId: "usr_alice",
        principalUserId: "usr_bob",
        threadId: "thr_shared_1",
      };
      const token = await signForeignAttachToken(secret, scope);
      expect(await verifyForeignAttachToken(secret, token, scope)).toBe(true);
      expect(await verifyForeignAttachToken("wrong-secret", token, scope)).toBe(false);
      expect(
        await verifyForeignAttachToken(secret, token, { ...scope, threadId: "thr_other" }),
      ).toBe(false);

      vi.useFakeTimers();
      try {
        const shortToken = await signForeignAttachToken(secret, { ...scope, ttlMs: 1_000 });
        vi.advanceTimersByTime(2_000);
        expect(await verifyForeignAttachToken(secret, shortToken, scope)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sanitizes cross-user fork transcripts by keeping only user/assistant text and redacting secrets", () => {
      const transcript = buildSanitizedForkTranscript({
        title: "Auth debugging",
        messages: [
          {
            role: "system",
            text: "INTERNAL SYSTEM SECRET",
          },
          {
            role: "user",
            text: "[From Bob]:\nCheck token sk-ant-api03-abcdefghijklmnopqrstuvwx",
            context: {
              version: 1,
              author: {
                userId: "usr_bob",
                displayName: "Bob",
                text: "Check token sk-ant-api03-abcdefghijklmnopqrstuvwx",
              },
              records: [],
            },
          },
          {
            role: "assistant",
            text: "Found issue with ghp_1234567890abcdefghij1234567890",
          },
        ],
      });
      expect(transcript).not.toBeNull();
      expect(transcript).not.toContain("INTERNAL SYSTEM SECRET");
      expect(transcript).not.toContain("sk-ant-api03");
      expect(transcript).not.toContain("ghp_1234567890");
      expect(transcript).toContain("Bob: Check token [REDACTED]");
      expect(transcript).toContain("Assistant: Found issue with [REDACTED]");
    });

    it("synthesizes a schema-valid OrchestrationV2ThreadShell fallback", () => {
      const raw = synthesizeSharedThreadShell({
        threadId: "thr_shared_fallback",
        projectId: "prj_acme",
        title: "Shared thread fallback",
        branch: "feat/multiplayer",
        liveStatus: "running",
        updatedAt: Date.parse("2026-12-19T00:00:00.000Z"),
      });
      const decoded = decodeThreadShell(raw);
      expect(decoded.id).toBe("thr_shared_fallback");
      expect(decoded.projectId).toBe("prj_acme");
      expect(decoded.title).toBe("Shared thread fallback");
      expect(decoded.branch).toBe("feat/multiplayer");
      expect(decoded.status).toBe("running");
    });
  });
});
