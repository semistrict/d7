import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PendingHostFolder } from "@t3tools/contracts/rekernel";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { useGT, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { usePrimaryEnvironmentId } from "../state/environments";
import { rekernel } from "./bridge";

const NO_FOLDERS: ReadonlyArray<PendingHostFolder> = [];
const listPending = () => rekernel?.listPendingHostMounts() ?? NO_FOLDERS;
const subscribe = (listener: () => void) => rekernel?.subscribeHostMounts(listener) ?? (() => {});

/** The mounted folder one of these workspaces is in, while it waits for the user to reconnect it. */
export function usePendingHostFolder(
  workspaces: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }>,
): PendingHostFolder | null {
  const pending = useSyncExternalStore(subscribe, listPending);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return (
    pending.find((folder) =>
      workspaces.some(
        (workspace) =>
          workspace.environmentId === primaryEnvironmentId &&
          isSameOrInsideProjectPath(folder.path, workspace.workspaceRoot),
      ),
    ) ?? null
  );
}

/** Must run in a click: the browser asks for permission again only then. */
export function useReconnectHostFolder() {
  const gt = useGT();
  const messages = useMessages();
  return async (folder: PendingHostFolder) => {
    try {
      if (await rekernel?.reconnectHostFolder(folder.path)) return;
      toastManager.add({
        type: "info",
        title: gt`${{ folder: folder.name }} is still disconnected`,
        description: gt`Allow access when the browser asks.`,
      });
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not reconnect ${{ folder: folder.name }}`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    }
  };
}
