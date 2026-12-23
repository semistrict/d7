import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  blockingOperationLabel,
  classifyBlockingRpcOperation,
  createBlockingOperationTracker,
  describeBlockingOperations,
  type BlockingOperationEntry,
} from "./blockingOperations.ts";

describe("classifyBlockingRpcOperation", () => {
  it("classifies project mutations by action", () => {
    expect(
      classifyBlockingRpcOperation({
        method: WS_METHODS.projectsMutate,
        action: "project.create",
      }),
    ).toBe("project.create");
    expect(
      classifyBlockingRpcOperation({
        method: WS_METHODS.projectsMutate,
        action: "project.delete",
      }),
    ).toBe("project.delete");
    expect(
      classifyBlockingRpcOperation({
        method: WS_METHODS.projectsMutate,
        action: "project.update",
      }),
    ).toBe("project.update");
  });

  it("classifies user-initiated blocking RPCs and ignores background reads", () => {
    expect(classifyBlockingRpcOperation({ method: WS_METHODS.filesystemBrowse })).toBe(
      "filesystem.browse",
    );
    expect(classifyBlockingRpcOperation({ method: WS_METHODS.projectsEnsureScratch })).toBe(
      "thread.start",
    );
    expect(
      classifyBlockingRpcOperation({
        method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
        action: "thread.delete",
      }),
    ).toBe("thread.delete");
    expect(
      classifyBlockingRpcOperation({
        method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
        action: "thread.visit",
      }),
    ).toBeNull();
    expect(classifyBlockingRpcOperation({ method: WS_METHODS.projectsListEntries })).toBeNull();
    expect(classifyBlockingRpcOperation({ method: WS_METHODS.serverGetUsageSummary })).toBeNull();
    expect(classifyBlockingRpcOperation({ method: WS_METHODS.pullRequestsList })).toBeNull();
  });
});

describe("createBlockingOperationTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not surface operations that finish before the delay threshold", () => {
    vi.useFakeTimers();
    const tracker = createBlockingOperationTracker({ delayMs: 350 });
    const snapshots: Array<ReadonlyArray<BlockingOperationEntry>> = [];
    const unsubscribe = tracker.subscribe((operations) => snapshots.push(operations));

    const finish = tracker.track({
      id: "1",
      kind: "project.create",
      environmentId: "env-1",
      environmentLabel: "dev-box",
    });
    vi.advanceTimersByTime(200);
    finish();
    vi.advanceTimersByTime(500);

    expect(tracker.getVisible()).toEqual([]);
    expect(snapshots).toEqual([[]]);
    unsubscribe();
  });

  it("surfaces slow operations after the delay and clears them on completion", () => {
    vi.useFakeTimers();
    const tracker = createBlockingOperationTracker({ delayMs: 350 });
    const snapshots: Array<ReadonlyArray<BlockingOperationEntry>> = [];
    const unsubscribe = tracker.subscribe((operations) => snapshots.push(operations));

    const finishCreate = tracker.track({
      id: "1",
      kind: "project.create",
      environmentId: "env-1",
      environmentLabel: "dev-box",
    });
    vi.advanceTimersByTime(350);

    expect(tracker.getVisible()).toHaveLength(1);
    expect(describeBlockingOperations(tracker.getVisible())).toEqual({
      title: blockingOperationLabel("project.create"),
      description: "dev-box",
    });

    const finishBrowse = tracker.track({
      id: "2",
      kind: "filesystem.browse",
      environmentId: "env-1",
      environmentLabel: "dev-box",
    });
    vi.advanceTimersByTime(350);

    expect(tracker.getVisible()).toHaveLength(2);
    expect(describeBlockingOperations(tracker.getVisible())).toEqual({
      title: blockingOperationLabel("filesystem.browse"),
      description: "dev-box · +1 more",
    });

    finishBrowse();
    finishCreate();
    expect(tracker.getVisible()).toEqual([]);
    expect(snapshots.at(-1)).toEqual([]);
    unsubscribe();
  });
});
