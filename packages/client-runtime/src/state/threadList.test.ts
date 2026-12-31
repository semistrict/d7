import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { workstreamCoordinatorAvatarSeed } from "@t3tools/contracts/workstreams";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  buildThreadListItems,
  partitionThreadList,
  separatePersistentAgents,
} from "./threadList.ts";

function shell(
  id: string,
  snoozedUntil: string | null = null,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    createdAt: "2026-04-10T00:00:00.000Z",
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedAt: null,
    snoozedUntil,
    interactionMode: "default",
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    persistentIdentity: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    ...overrides,
  };
  return thread as EnvironmentThreadShell;
}

function coordinatorShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return shell(id, null, {
    title: `${id} Coordinator`,
    persistentIdentity: {
      name: `${id} Coordinator`,
      description: "Coordinates workstream",
      avatarSeed: workstreamCoordinatorAvatarSeed(`ws_${id}`),
    },
    ...overrides,
  });
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, undated ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });

  it("orders equal wake times by most recently snoozed first", () => {
    const indefinitely = "9999-12-31T23:59:59.000Z";
    const partition = partitionThreadList({
      threads: [
        shell("forever-old", indefinitely, { snoozedAt: "2026-04-08T09:00:00.000Z" }),
        shell("tie-old", "2026-04-11T09:00:00.000Z", { snoozedAt: "2026-04-09T09:00:00.000Z" }),
        shell("forever-new", indefinitely, { snoozedAt: "2026-04-10T09:00:00.000Z" }),
        shell("tie-unknown", "2026-04-11T09:00:00.000Z"),
        shell("tie-new", "2026-04-11T09:00:00.000Z", { snoozedAt: "2026-04-10T10:00:00.000Z" }),
        shell("forever-mid", indefinitely, { snoozedAt: "2026-04-09T09:00:00.000Z" }),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "tie-new",
      "tie-old",
      "tie-unknown",
      "forever-new",
      "forever-mid",
      "forever-old",
    ]);
  });

  it("filters visible threads by scopedThreadIds when provided", () => {
    const partition = partitionThreadList({
      threads: [shell("thr-1", null), shell("thr-2", null), shell("thr-3", null)],
      now: "2026-04-10T12:00:00.000Z",
      scopedThreadIds: new Set(["thr-2"]),
    });

    expect(partition.visibleThreads.map((thread) => thread.id)).toEqual(["thr-2"]);
    expect(partition.activeThreads.map((thread) => thread.id)).toEqual(["thr-2"]);
  });

  it("excludes threads in excludedThreadIds when provided", () => {
    const partition = partitionThreadList({
      threads: [shell("thr-1", null), shell("thr-2", null), shell("thr-3", null)],
      now: "2026-04-10T12:00:00.000Z",
      excludedThreadIds: new Set(["thr-2"]),
    });

    expect(partition.visibleThreads.map((thread) => thread.id)).toEqual(["thr-1", "thr-3"]);
    expect(partition.activeThreads.map((thread) => thread.id)).toEqual(["thr-1", "thr-3"]);
  });

  it("lists idle workstream coordinators in Settled while keeping working, attention-needing, pinned, and non-coordinator agents visible", () => {
    const now = "2026-04-10T12:00:00.000Z";
    const threads = [
      coordinatorShell("idle", {
        latestRun: {
          runId: "run-idle" as never,
          status: "completed",
          requestedAt: "2026-04-10T10:00:00.000Z",
          startedAt: "2026-04-10T10:00:01.000Z",
          completedAt: "2026-04-10T10:01:00.000Z",
          assistantMessageId: null,
        },
        lastVisitedAt: "2026-04-10T09:00:00.000Z",
      }),
      coordinatorShell("working", {
        runtime: {
          status: "running",
          activeRunId: "run-work" as never,
          providerInstanceId: "codex" as never,
          providerName: "codex",
          lastError: null,
          updatedAt: now,
        },
      }),
      coordinatorShell("asking", {
        hasPendingUserInput: true,
      }),
      coordinatorShell("approval", {
        hasPendingApprovals: true,
      }),
      coordinatorShell("failed-unseen", {
        runtime: {
          status: "failed",
          activeRunId: null,
          providerInstanceId: "codex" as never,
          providerName: "codex",
          lastError: "boom",
          updatedAt: "2026-04-10T11:00:00.000Z",
        },
        latestRun: {
          runId: "run-fail" as never,
          status: "failed",
          requestedAt: "2026-04-10T10:59:00.000Z",
          startedAt: "2026-04-10T10:59:01.000Z",
          completedAt: "2026-04-10T11:00:00.000Z",
          assistantMessageId: null,
        },
        lastVisitedAt: "2026-04-10T10:00:00.000Z",
      }),
      coordinatorShell("failed-seen", {
        runtime: {
          status: "failed",
          activeRunId: null,
          providerInstanceId: "codex" as never,
          providerName: "codex",
          lastError: "boom",
          updatedAt: "2026-04-10T11:00:00.000Z",
        },
        latestRun: {
          runId: "run-fail-seen" as never,
          status: "failed",
          requestedAt: "2026-04-10T10:59:00.000Z",
          startedAt: "2026-04-10T10:59:01.000Z",
          completedAt: "2026-04-10T11:00:00.000Z",
          assistantMessageId: null,
        },
        lastVisitedAt: "2026-04-10T11:30:00.000Z",
      }),
      coordinatorShell("pinned", {
        pinnedAt: "2026-04-10T08:00:00.000Z",
      }),
      coordinatorShell("snoozed", {
        snoozedAt: "2026-04-10T11:00:00.000Z",
        snoozedUntil: "2026-04-10T15:00:00.000Z",
      }),
      coordinatorShell("reopened", {
        settledOverride: "active",
      }),
      shell("other-agent", null, {
        persistentIdentity: {
          name: "Hotbed Fixer",
          description: "Fixes Hotbed issues",
          avatarSeed: "hotbed-fixer",
        },
      }),
    ];

    const partition = partitionThreadList({
      threads,
      now,
      workingShelfEnabled: true,
    });
    const separated = separatePersistentAgents(partition);

    expect(partition.pinnedThreads.map((t) => t.id)).toEqual(["pinned"]);
    expect(separated.persistentThreads.map((t) => t.id)).toEqual(["other-agent"]);
    expect(separated.activeThreads.map((t) => t.id).sort()).toEqual([
      "approval",
      "asking",
      "failed-unseen",
      "reopened",
    ]);
    expect(separated.workingThreads.map((t) => t.id)).toEqual(["working"]);
    expect(separated.snoozedThreads.map((t) => t.id)).toEqual(["snoozed"]);
    expect(separated.settledThreads.map((t) => t.id).sort()).toEqual(["failed-seen", "idle"]);

    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      settledShelfExpanded: true,
    });
    expect(layout.workingCount).toBe(1);
    expect(layout.snoozedCount).toBe(1);
    expect(layout.settledCount).toBe(2);
    expect(
      layout.items
        .filter((item) => item.variant === "slim" && !item.snoozed)
        .map((i) => i.thread.id)
        .sort(),
    ).toEqual(["failed-seen", "idle"]);
  });

  it("keeps working workstream coordinators in Active when the Working shelf is disabled", () => {
    const now = "2026-04-10T12:00:00.000Z";
    const threads = [
      coordinatorShell("working", {
        runtime: {
          status: "running",
          activeRunId: "run-work" as never,
          providerInstanceId: "codex" as never,
          providerName: "codex",
          lastError: null,
          updatedAt: now,
        },
      }),
      coordinatorShell("idle"),
    ];

    const partition = partitionThreadList({
      threads,
      now,
      workingShelfEnabled: false,
    });
    const separated = separatePersistentAgents(partition);

    expect(separated.persistentThreads).toEqual([]);
    expect(separated.activeThreads.map((t) => t.id)).toEqual(["working"]);
    expect(separated.settledThreads.map((t) => t.id)).toEqual(["idle"]);
  });
});
