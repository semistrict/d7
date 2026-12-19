import { describe, expect, it } from "vite-plus/test";
import type { DockyardSharedThreadEntry, DockyardThreadSharing } from "~/lib/dockyardApi";
import {
  isDockyardAccessErrorMessage,
  isDockyardNonOwnerRole,
  reconcileDockyardThreadSharingMap,
} from "./dockyardSharingStore";

function makeSharing(overrides: Partial<DockyardThreadSharing> = {}): DockyardThreadSharing {
  return {
    threadId: "thr_1",
    ownerUserId: "usr_owner",
    ownerGithubLogin: "owner",
    ownerDisplayName: "Owner",
    ownerAvatarUrl: null,
    visibility: "org",
    orgRole: "view",
    myRole: "view",
    granteeUserIds: [],
    grants: [],
    ...overrides,
  };
}

function makeSharedEntry(
  overrides: Partial<DockyardSharedThreadEntry> = {},
): DockyardSharedThreadEntry {
  return {
    threadId: "thr_1",
    ownerUserId: "usr_owner",
    ownerGithubLogin: "owner",
    ownerDisplayName: "Owner",
    ownerAvatarUrl: null,
    projectId: "proj_1",
    title: "Shared thread",
    branch: "main",
    orgRole: "view",
    myRole: "view",
    visibility: "org",
    liveStatus: "idle",
    grantCount: 0,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("reconcileDockyardThreadSharingMap", () => {
  it("immediately upgrades view to collaborate and schedules full refetch", () => {
    const current = new Map([["thr_1", makeSharing({ myRole: "view", orgRole: "view" })]]);
    const previousShared = new Map([
      ["thr_1", makeSharedEntry({ myRole: "view", orgRole: "view" })],
    ]);
    const nextShared = new Map([
      [
        "thr_1",
        makeSharedEntry({ myRole: "collaborate", orgRole: "collaborate", updatedAt: 2_000 }),
      ],
    ]);

    const result = reconcileDockyardThreadSharingMap({
      currentThreadSharingById: current,
      previousSharedThreadsById: previousShared,
      nextSharedThreadsById: nextShared,
      currentUserId: "usr_alice",
    });

    expect(result.changed).toBe(true);
    expect(result.nextThreadSharingById.get("thr_1")?.myRole).toBe("collaborate");
    expect(result.nextThreadSharingById.get("thr_1")?.orgRole).toBe("collaborate");
    expect(result.refetchThreadIds).toEqual(["thr_1"]);
  });

  it("immediately downgrades collaborate to view", () => {
    const current = new Map([
      ["thr_1", makeSharing({ myRole: "collaborate", orgRole: "collaborate" })],
    ]);
    const nextShared = new Map([["thr_1", makeSharedEntry({ myRole: "view", orgRole: "view" })]]);

    const result = reconcileDockyardThreadSharingMap({
      currentThreadSharingById: current,
      previousSharedThreadsById: new Map(),
      nextSharedThreadsById: nextShared,
      currentUserId: "usr_alice",
    });

    expect(result.changed).toBe(true);
    expect(result.nextThreadSharingById.get("thr_1")?.myRole).toBe("view");
    expect(result.refetchThreadIds).toEqual(["thr_1"]);
  });

  it("marks a non-owner thread as myRole none when it disappears from sharedThreadsById", () => {
    const current = new Map([["thr_1", makeSharing({ myRole: "collaborate" })]]);

    const result = reconcileDockyardThreadSharingMap({
      currentThreadSharingById: current,
      previousSharedThreadsById: new Map([["thr_1", makeSharedEntry({ myRole: "collaborate" })]]),
      nextSharedThreadsById: new Map(),
      currentUserId: "usr_alice",
    });

    expect(result.changed).toBe(true);
    expect(result.nextThreadSharingById.get("thr_1")).toMatchObject({
      myRole: "none",
      visibility: "private",
      orgRole: "none",
      grants: [],
    });
  });

  it("resets an owner thread to private without revoking ownership when unshared elsewhere", () => {
    const current = new Map([
      ["thr_1", makeSharing({ myRole: "owner", visibility: "org", orgRole: "view" })],
    ]);

    const result = reconcileDockyardThreadSharingMap({
      currentThreadSharingById: current,
      previousSharedThreadsById: new Map([["thr_1", makeSharedEntry({ myRole: "owner" })]]),
      nextSharedThreadsById: new Map(),
      currentUserId: "usr_owner",
    });

    expect(result.changed).toBe(true);
    expect(result.nextThreadSharingById.get("thr_1")).toMatchObject({
      myRole: "owner",
      visibility: "private",
      orgRole: "none",
    });
  });
});

describe("dockyard role & error helpers", () => {
  it("classifies non-owner roles including revoked none", () => {
    expect(isDockyardNonOwnerRole("view")).toBe(true);
    expect(isDockyardNonOwnerRole("collaborate")).toBe(true);
    expect(isDockyardNonOwnerRole("none")).toBe(true);
    expect(isDockyardNonOwnerRole("owner")).toBe(false);
    expect(isDockyardNonOwnerRole(null)).toBe(false);
  });

  it("detects Dockyard read-only and revoked RPC error messages", () => {
    expect(isDockyardAccessErrorMessage("Forbidden: view-only access to this shared thread.")).toBe(
      true,
    );
    expect(
      isDockyardAccessErrorMessage(
        "Forbidden: command 'thread.delete' is not permitted for collaborators.",
      ),
    ).toBe(true);
    expect(isDockyardAccessErrorMessage("Access revoked")).toBe(true);
    expect(isDockyardAccessErrorMessage("Network timeout")).toBe(false);
    expect(isDockyardAccessErrorMessage(null)).toBe(false);
  });
});
