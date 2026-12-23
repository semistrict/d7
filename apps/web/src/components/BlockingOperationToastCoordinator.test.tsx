import { WS_METHODS } from "@t3tools/contracts/rpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resetBlockingOperationsForTest,
  trackBlockingRpcRequest,
} from "../rpc/blockingOperationState";
import { startBlockingOperationToasts } from "./BlockingOperationToastCoordinator";
import { toastManager } from "./ui/toast";

describe("startBlockingOperationToasts", () => {
  afterEach(() => {
    resetBlockingOperationsForTest();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stays silent for fast requests and shows a loading toast for slow blocking RPCs", () => {
    vi.useFakeTimers();
    const addSpy = vi.spyOn(toastManager, "add").mockReturnValue("toast-1" as never);
    const updateSpy = vi.spyOn(toastManager, "update").mockImplementation(() => {});
    const closeSpy = vi.spyOn(toastManager, "close").mockImplementation(() => {});

    const stop = startBlockingOperationToasts();

    const finishFast = trackBlockingRpcRequest("fast-1", {
      environmentId: "env-1",
      environmentLabel: "remote-box",
      method: WS_METHODS.projectsMutate,
      action: "project.create",
    });
    vi.advanceTimersByTime(100);
    finishFast();
    vi.advanceTimersByTime(500);
    expect(addSpy).not.toHaveBeenCalled();

    const finishSlow = trackBlockingRpcRequest("slow-1", {
      environmentId: "env-1",
      environmentLabel: "remote-box",
      method: WS_METHODS.projectsMutate,
      action: "project.create",
    });
    vi.advanceTimersByTime(350);

    expect(addSpy).toHaveBeenCalledWith({
      type: "loading",
      title: "Adding project…",
      description: "remote-box",
      timeout: 0,
    });

    const finishSecond = trackBlockingRpcRequest("slow-2", {
      environmentId: "env-1",
      environmentLabel: "remote-box",
      method: WS_METHODS.filesystemBrowse,
    });
    vi.advanceTimersByTime(350);

    expect(updateSpy).toHaveBeenCalledWith("toast-1", {
      type: "loading",
      title: "Loading folders…",
      description: "remote-box · +1 more",
      timeout: 0,
    });

    finishSecond();
    finishSlow();
    expect(closeSpy).toHaveBeenCalledWith("toast-1");

    stop();
  });
});
