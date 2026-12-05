import { useSyncExternalStore } from "react";
import type { DockyardOrgSandboxBackend } from "./dockyardApi";

const PREFERRED_RUNTIME_STORAGE_KEY = "dockyard:preferred-runtime:v1";

const VALID_BACKENDS = new Set<DockyardOrgSandboxBackend>([
  "browser-unkernel",
  "durable-pi",
  "cloudflare",
  "hotbed",
]);

function readStoredPreferredRuntime(): DockyardOrgSandboxBackend | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PREFERRED_RUNTIME_STORAGE_KEY);
    if (raw && VALID_BACKENDS.has(raw as DockyardOrgSandboxBackend)) {
      return raw as DockyardOrgSandboxBackend;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

let preferredRuntime: DockyardOrgSandboxBackend | null = readStoredPreferredRuntime();
const draftRuntimeByThread = new Map<string, DockyardOrgSandboxBackend>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getDraftRuntime(
  threadId: string | null | undefined,
  orgDefault: DockyardOrgSandboxBackend | null | undefined,
): DockyardOrgSandboxBackend {
  if (threadId) {
    const explicit = draftRuntimeByThread.get(threadId);
    if (explicit) return explicit;
  }
  return preferredRuntime ?? orgDefault ?? "durable-pi";
}

export function setDraftRuntime(threadId: string, backend: DockyardOrgSandboxBackend): void {
  draftRuntimeByThread.set(threadId, backend);
  preferredRuntime = backend;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(PREFERRED_RUNTIME_STORAGE_KEY, backend);
    }
  } catch {
    // ignore storage errors
  }
  notify();
}

export function useDraftRuntime(
  threadId: string | null | undefined,
  orgDefault: DockyardOrgSandboxBackend | null | undefined,
): DockyardOrgSandboxBackend {
  return useSyncExternalStore(
    subscribe,
    () => getDraftRuntime(threadId, orgDefault),
    () => orgDefault ?? "durable-pi",
  );
}
