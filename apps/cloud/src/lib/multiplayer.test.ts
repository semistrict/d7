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
  FOREIGN_COLLABORATOR_ATTACHMENTS_UNSUPPORTED_ERROR,
  FOREIGN_THREAD_SCOPED_VIEW_RPCS,
  FOREIGN_WORKSPACE_SCOPED_VIEW_RPCS,
  authorizeForeignRpcRequest,
  buildSanitizedForkTranscript,
  formatOrgMemberLabel,
  isAllowedForeignHttpPath,
  isAttachmentOwnedByThread,
  isSafeRelativeSubpath,
  isWorkspacePathContainedInThread,
  normalizeThreadMemberGrants,
  normalizeThreadOrgRole,
  prepareMultiplayerDispatchCommand,
  resolveThreadAccessRole,
  signForeignAttachToken,
  stripCollaboratorPrefix,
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

    it("caps members lacking org threads:write permission (viewer role) at view even with collaborate orgRole or grant", () => {
      expect(
        resolveThreadAccessRole({
          userId: "usr_viewer",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          canCollaborate: false,
          orgRole: "collaborate",
          grantRole: "collaborate",
        }),
      ).toBe("view");

      expect(
        resolveThreadAccessRole({
          userId: "usr_viewer",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          canCollaborate: false,
          orgRole: "none",
          grantRole: "collaborate",
        }),
      ).toBe("view");

      // Owner retains owner role regardless of canCollaborate flag
      expect(
        resolveThreadAccessRole({
          userId: "usr_alice",
          ownerUserId: "usr_alice",
          isActiveOrgMember: true,
          canCollaborate: false,
          orgRole: "none",
          grantRole: null,
        }),
      ).toBe("owner");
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

    it("permits read-only thread and workspace RPCs only with matching scope and blocks mutations/admin RPCs", () => {
      for (const rpc of FOREIGN_THREAD_SCOPED_VIEW_RPCS) {
        expect(authorizeForeignRpcRequest(viewScope, rpc, { threadId: "thr_shared_1" })).toEqual({
          ok: true,
        });
        // Omitted threadId is strictly rejected on every thread-scoped read RPC
        expect(authorizeForeignRpcRequest(viewScope, rpc, {}).ok).toBe(false);
        expect(authorizeForeignRpcRequest(viewScope, rpc, { threadId: "thr_other" }).ok).toBe(
          false,
        );
      }

      for (const rpc of FOREIGN_WORKSPACE_SCOPED_VIEW_RPCS) {
        expect(
          authorizeForeignRpcRequest(viewScope, rpc, {
            cwd: "/workspace/threads/thr_shared_1",
          }),
        ).toEqual({ ok: true });
        // Omitted cwd/workspaceRoot is strictly rejected
        expect(authorizeForeignRpcRequest(viewScope, rpc, { threadId: "thr_shared_1" }).ok).toBe(
          false,
        );
        expect(authorizeForeignRpcRequest(viewScope, rpc, {}).ok).toBe(false);
      }

      // Viewers cannot dispatch any orchestration command
      expect(
        authorizeForeignRpcRequest(viewScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
          threadId: "thr_shared_1",
        }).ok,
      ).toBe(false);

      // Hub/admin/write/unscoped RPCs are blocked for both viewers and collaborators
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
        WS_METHODS.subscribeTerminalMetadata,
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

    it("enforces strict workspace containment and blocks path traversal / absolute / home / null-byte paths", () => {
      // Valid thread-contained workspace paths
      expect(
        isWorkspacePathContainedInThread("/workspace/threads/thr_shared_1", "thr_shared_1"),
      ).toBe(true);
      expect(
        isWorkspacePathContainedInThread("/workspace/threads/thr_shared_1/src/app", "thr_shared_1"),
      ).toBe(true);
      expect(
        authorizeForeignRpcRequest(viewScope, WS_METHODS.projectsReadFile, {
          cwd: "/workspace/threads/thr_shared_1/src",
          relativePath: "index.ts",
        }),
      ).toEqual({ ok: true });

      // Escaped or ambiguous workspace paths MUST be rejected
      const escapedCwds = [
        "/etc",
        "/etc/passwd",
        "/workspace/scratch",
        "/workspace/threads/thr_other/src",
        "/workspace/threads/thr_shared_12",
        "/workspace/threads/thr_shared_1/../thr_other",
        "/workspace/threads/thr_shared_1/a/../../etc",
        "/workspace/threads/thr_shared_1\0/../../etc",
        "/workspace/threads/thr_shared_1\\..\\thr_other",
        "workspace/threads/thr_shared_1",
        "",
      ];
      for (const badCwd of escapedCwds) {
        expect(isWorkspacePathContainedInThread(badCwd, "thr_shared_1")).toBe(false);
        expect(
          authorizeForeignRpcRequest(viewScope, WS_METHODS.projectsReadFile, {
            cwd: badCwd,
            relativePath: "index.ts",
          }).ok,
        ).toBe(false);
      }

      // Unsafe relativePath / filePath / path / directoryPath / oldPath / newPath values MUST be rejected
      const badSubpaths = [
        "/etc/passwd",
        "\\windows\\system32",
        "C:\\Users\\alice\\secret",
        "D:/secret.txt",
        "~/.ssh/id_rsa",
        "~",
        "../secret.env",
        "src/../../etc/passwd",
        "src\\..\\..\\secret",
        "index.ts\0.png",
      ];
      for (const badPath of badSubpaths) {
        expect(isSafeRelativeSubpath(badPath)).toBe(false);
        for (const field of [
          "relativePath",
          "filePath",
          "path",
          "directoryPath",
          "oldPath",
          "newPath",
        ]) {
          expect(
            authorizeForeignRpcRequest(viewScope, WS_METHODS.projectsReadFile, {
              cwd: "/workspace/threads/thr_shared_1",
              [field]: badPath,
            }).ok,
          ).toBe(false);
        }
      }

      // Empty directoryPath is allowed (lists workspace root), but empty relativePath is rejected
      expect(
        authorizeForeignRpcRequest(viewScope, WS_METHODS.projectsListEntries, {
          cwd: "/workspace/threads/thr_shared_1",
          directoryPath: "",
        }),
      ).toEqual({ ok: true });
      expect(
        authorizeForeignRpcRequest(viewScope, WS_METHODS.projectsReadFile, {
          cwd: "/workspace/threads/thr_shared_1",
          relativePath: "",
        }).ok,
      ).toBe(false);
    });

    it("enforces strict foreign HTTP pathname allowlist and attachment ownership check", () => {
      expect(isAllowedForeignHttpPath("/api/assets/d7a1.token/image.png")).toBe(true);
      expect(isAllowedForeignHttpPath("/attachments/thr_shared_1-abc.png")).toBe(true);

      const blockedPaths = [
        "/api/mcp-gateway/servers",
        "/api/preview-tunnel/abc/index.html",
        "/api/peer-links/123",
        "/api/devices/list",
        "/api/orchestration/shell",
        "/api/assets/../mcp-gateway/servers",
        "/api/assets/%2e%2e/mcp-gateway/servers",
        "/attachments/foo/../../etc/passwd",
        "/attachments/foo\0.png",
        "/api/assets/foo\\..\\bar",
        "",
      ];
      for (const path of blockedPaths) {
        expect(isAllowedForeignHttpPath(path)).toBe(false);
      }

      // Attachment ownership check: explicit non-null threadId MUST match even if stem starts with another threadId
      expect(
        isAttachmentOwnedByThread(
          { threadId: "thr_private" },
          "thr_shared_1",
          "thr_shared_1-spoofed-stem",
        ),
      ).toBe(false);
      expect(
        isAttachmentOwnedByThread({ threadId: "thr_shared_1" }, "thr_shared_1", "random-uuid-stem"),
      ).toBe(true);
      // Legacy null threadId falls back to stem prefix check
      expect(
        isAttachmentOwnedByThread({ threadId: null }, "thr_shared_1", "thr_shared_1-legacy-att"),
      ).toBe(true);
      expect(
        isAttachmentOwnedByThread({ threadId: null }, "thr_shared_1", "thr_other-legacy-att"),
      ).toBe(false);
    });

    it("permits only allowlisted collaborator commands, blocks next-turn-message & attachments, and blocks owner-only commands", () => {
      for (const cmd of FOREIGN_COLLABORATE_ALLOWED_COMMANDS) {
        expect(
          authorizeForeignRpcRequest(collabScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
            type: cmd,
            threadId: "thr_shared_1",
          }),
        ).toEqual({ ok: true });
      }

      // Foreign collaborator attachments on message.dispatch / queued-run.edit are rejected with clear message
      expect(
        authorizeForeignRpcRequest(collabScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
          threadId: "thr_shared_1",
          attachments: [{ id: "att_1" }],
        }),
      ).toEqual({
        ok: false,
        reason: FOREIGN_COLLABORATOR_ATTACHMENTS_UNSUPPORTED_ERROR,
      });
      expect(
        authorizeForeignRpcRequest(collabScope, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
          threadId: "thr_shared_1",
          attachments: [],
        }),
      ).toEqual({ ok: true });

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

      // Owner-only & removed next-turn-message commands are strictly rejected
      const forbiddenCommands = [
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
        "next-turn-message.enqueue",
        "next-turn-message.edit",
        "next-turn-message.cancel",
        "next-turn-message.reorder",
      ];
      for (const cmd of forbiddenCommands) {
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
    it("strips all system/owner fields and spoofed context.author/context.guest, forces user/web, and stamps [From Name]", () => {
      const prepared = prepareMultiplayerDispatchCommand({
        payload: {
          type: "message.dispatch",
          threadId: "thr_shared_1",
          text: "Can you check the edge case?",
          createdBy: "system",
          creationSource: "scheduled-task",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus" },
          freshContext: true,
          scheduledTaskId: "sched_1",
          senderThreadId: "thr_parent",
          linkedSender: { threadId: "thr_parent", title: "Boss" },
          guestMessageId: "gmsg_1",
          titleSeed: "Hijacked title",
          outputSchema: { type: "object" },
          delegatedCompletion: { parentRunId: "run_1", generation: 1, taskIds: ["n1"] },
          notification: { kind: "info", title: "Fake" },
          idleCompaction: { mode: "auto" },
          context: {
            version: 1,
            author: { userId: "usr_alice", displayName: "Spoofed Alice", text: "spoof" },
            guest: { name: "Spoofed Guest" },
            records: [],
          },
        },
        foreignScope: {
          principalUserId: "usr_bob",
          displayName: "José 田中 🚀",
          avatarUrl: "https://example.com/bob.png",
        },
        ownerAuthor: null,
        isSharedThread: true,
      }) as Record<string, unknown>;

      expect(prepared.createdBy).toBe("user");
      expect(prepared.creationSource).toBe("web");
      for (const strippedField of [
        "modelSelection",
        "freshContext",
        "scheduledTaskId",
        "senderThreadId",
        "linkedSender",
        "guestMessageId",
        "titleSeed",
        "outputSchema",
        "delegatedCompletion",
        "notification",
        "idleCompaction",
      ]) {
        expect(prepared[strippedField]).toBeUndefined();
      }
      expect(prepared.text).toBe("[From José 田中 🚀]:\nCan you check the edge case?");
      expect((prepared.context as Record<string, unknown>).guest).toBeUndefined();
      const decodedCtx = decodeMessageContext(prepared.context);
      expect(decodedCtx.author).toEqual({
        userId: "usr_bob",
        displayName: "José 田中 🚀",
        avatarUrl: "https://example.com/bob.png",
        text: "Can you check the edge case?",
      });

      // Defense-in-depth: prepareMultiplayerDispatchCommand also rejects non-empty foreign attachments
      expect(() =>
        prepareMultiplayerDispatchCommand({
          payload: {
            type: "message.dispatch",
            threadId: "thr_shared_1",
            text: "See screenshot",
            attachments: [{ id: "att_1" }],
          },
          foreignScope: {
            principalUserId: "usr_bob",
            displayName: "Bob",
            avatarUrl: null,
          },
          ownerAuthor: null,
          isSharedThread: true,
        }),
      ).toThrow(FOREIGN_COLLABORATOR_ATTACHMENTS_UNSUPPORTED_ERROR);
    });

    it("strips collaborator prefix for untitled thread titles and formats non-ASCII org member labels safely", () => {
      expect(stripCollaboratorPrefix("[From José 田中 🚀]:\nFix the OAuth redirect")).toBe(
        "Fix the OAuth redirect",
      );
      expect(stripCollaboratorPrefix("Regular prompt")).toBe("Regular prompt");

      expect(
        formatOrgMemberLabel({
          userId: "usr_9f8e7d6c5b4a3210",
          displayName: "José 田中 🚀",
          githubLogin: "jose",
        }),
      ).toBe("José 田中 🚀");
      expect(
        formatOrgMemberLabel({
          userId: "usr_9f8e7d6c5b4a3210",
          displayName: "usr_9f8e7d6c5b4a3210",
          githubLogin: "octocat",
        }),
      ).toBe("@octocat");
      expect(
        formatOrgMemberLabel({
          userId: "usr_9f8e7d6c5b4a3210",
          displayName: "",
          githubLogin: "",
        }),
      ).toBe("usr_9f8e7d6c");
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

      const ownerSharedEdit = prepareMultiplayerDispatchCommand({
        payload: {
          type: "queued-run.edit",
          threadId: "thr_shared_1",
          text: "Updated owner queued message",
        },
        foreignScope: null,
        ownerAuthor: {
          userId: "usr_alice",
          displayName: "Alice",
          avatarUrl: null,
        },
        isSharedThread: true,
      }) as Record<string, unknown>;
      expect(ownerSharedEdit.text).toBe("Updated owner queued message");
      expect(decodeMessageContext(ownerSharedEdit.context).author).toEqual({
        userId: "usr_alice",
        displayName: "Alice",
        avatarUrl: null,
        text: "Updated owner queued message",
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
