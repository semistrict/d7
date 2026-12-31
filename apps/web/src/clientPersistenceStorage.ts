import {
  queueCloudPreferences,
  syncCloudPreferences,
} from "@t3tools/client-runtime/cloud-preferences";
import {
  type ClientSettings,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
} from "@t3tools/contracts/settings";
import { SavedClientSettings } from "@t3tools/shared/clientSettingsFile";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

import { dockyardRelay } from "./cloud/publicConfig";
const account = dockyardRelay()?.accountId;
const CLIENT_SETTINGS_STORAGE_KEY = account
  ? `d7:preferences:${account}`
  : "t3code:client-settings:v1";

export async function syncBrowserPreferences(
  settings?: ClientSettings,
  readTheme?: () => Pick<ClientSettings, "themeSelection">,
) {
  if (!account && settings) {
    writeBrowserClientSettings(settings);
    return settings;
  }
  const current = readBrowserClientSettings();
  if (settings) writeBrowserClientSettings(settings);
  const local = settings ?? current;
  if (!account) return local;
  if (settings) {
    queueCloudPreferences(
      CLIENT_SETTINGS_STORAGE_KEY,
      settings,
      current ?? DEFAULT_CLIENT_SETTINGS,
    );
  }
  const remote = await syncCloudPreferences(
    account,
    CLIENT_SETTINGS_STORAGE_KEY,
    { ...readTheme?.(), ...local },
    !settings,
  );
  // The settings store publishes refreshes. A save only acknowledges its own edits.
  if (!remote || settings) return readBrowserClientSettings();
  const merged = { ...DEFAULT_CLIENT_SETTINGS, ...local, ...remote };
  writeBrowserClientSettings(merged);
  return merged;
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
