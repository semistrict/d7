import * as Schema from "effect/Schema";
import {
  type ClientSettings,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
} from "@t3tools/contracts/settings";
import { SavedClientSettings } from "@t3tools/shared/clientSettingsFile";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

import { dockyardRelay } from "./cloud/publicConfig";
const account = dockyardRelay()?.accountId;
const decodeSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const CLIENT_SETTINGS_STORAGE_KEY = account
  ? `d7:preferences:${account}`
  : "t3code:client-settings:v1";
const pendingKey = `${CLIENT_SETTINGS_STORAGE_KEY}:pending`;

export async function syncBrowserPreferences(settings?: ClientSettings) {
  if (!account && settings) {
    writeBrowserClientSettings(settings);
    return settings;
  }
  const current = readBrowserClientSettings();
  if (settings) writeBrowserClientSettings(settings);
  const local = settings ?? current;
  if (!account) return local;
  const pending = new Set<string>(
    (localStorage.getItem(pendingKey) ?? "").split(",").filter(Boolean),
  );
  if (settings) {
    const previous = current ?? DEFAULT_CLIENT_SETTINGS;
    for (const key of Object.keys(settings) as Array<keyof ClientSettings>) {
      if (JSON.stringify(previous[key]) !== JSON.stringify(settings[key])) pending.add(key);
    }
    localStorage.setItem(pendingKey, [...pending].join(","));
  }
  if (settings && !pending.size) return settings;
  try {
    const patch = Object.fromEntries(
      Object.entries(local ?? {}).filter(([key]) => pending.has(key)),
    );
    const response = await fetch("/api/dockyard/preferences", {
      method: "POST",
      headers: { "X-D7-Account": account, "Content-Type": "application/json" },
      body: JSON.stringify(patch),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return local;
    const merged = decodeSettings(await response.json());
    if (JSON.stringify(readBrowserClientSettings()) !== JSON.stringify(local))
      return readBrowserClientSettings();
    localStorage.removeItem(pendingKey);
    writeBrowserClientSettings(merged);
    return merged;
  } catch {
    return local;
  }
}

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  return getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, SavedClientSettings);
}

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, settings, ClientSettingsSchema);
}

/** Storage events fire only for other tabs' writes; a null key means storage was cleared. */
export function subscribeBrowserClientSettingsWrites(onChange: () => void): () => void {
  if (!hasWindow()) {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === CLIENT_SETTINGS_STORAGE_KEY || event.key === null) {
      onChange();
    }
  };
  const target = window;
  target.addEventListener("storage", handleStorage);
  if (account) {
    target.addEventListener("focus", onChange);
    target.addEventListener("online", onChange);
  }
  return () => {
    target.removeEventListener("storage", handleStorage);
    target.removeEventListener("focus", onChange);
    target.removeEventListener("online", onChange);
  };
}
