import { useMemo } from "react";

export const isEnabled = false;
export const isEmbeddedLaunch = true;
export const channel = "web";
export const runtimeVersion = "web";
export const updateId = null;
export const createdAt = null;
export const checkAutomatically = "NEVER";

export async function checkForUpdateAsync() {
  return { isAvailable: false };
}
export async function fetchUpdateAsync() {
  return { isNew: false };
}
export async function reloadAsync() {
  if (typeof window !== "undefined") window.location.reload();
}
export async function readLogEntriesAsync(_maxAge?: number) {
  return [];
}
export function useUpdates() {
  return useMemo(
    () => ({
      currentlyRunning: {
        updateId: null,
        channel: "web",
        runtimeVersion: "web",
        isEmbeddedLaunch: true,
      },
      isUpdateAvailable: false,
      isUpdatePending: false,
      isChecking: false,
      isDownloading: false,
      checkError: undefined,
      downloadError: undefined,
    }),
    [],
  );
}
