import { CloudPreferences, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

const keys = Object.keys(CloudPreferences.fields) as Array<keyof CloudPreferences>;
const decode = Schema.decodeUnknownSync(CloudPreferences);
const defaults: CloudPreferences = DEFAULT_CLIENT_SETTINGS;

export function queueCloudPreferences(
  storageKey: string,
  current: CloudPreferences,
  previous: CloudPreferences,
) {
  const pending = new Set(
    (localStorage.getItem(storageKey + ":pending") ?? "").split(",").filter(Boolean),
  );
  for (const key of keys) {
    if (
      current[key] !== undefined &&
      JSON.stringify(current[key]) !== JSON.stringify(previous[key])
    ) {
      pending.add(key);
    }
  }
  if (pending.size) localStorage.setItem(storageKey + ":pending", [...pending].join(","));
}

/** Pending keys refer to the durable local snapshot. Only acknowledge the snapshot we sent. */
export async function syncCloudPreferences(
  account: string,
  storageKey: string,
  local: CloudPreferences,
  refresh: boolean,
) {
  const pendingKey = storageKey + ":pending";
  const migratedKey = storageKey + ":lunora";
  const snapshot = localStorage.getItem(storageKey);
  const raw = localStorage.getItem(pendingKey);
  const pending = new Set(raw?.split(","));
  const patch = Object.fromEntries(
    keys
      .filter((key) => pending.has(key) && local[key] !== undefined)
      .map((key) => [key, local[key]]),
  );
  if (!refresh && !Object.keys(patch).length) return null;
  const migrate = refresh && !localStorage.getItem(migratedKey);
  const seed = migrate
    ? Object.fromEntries(
        keys
          .filter(
            (key) =>
              !pending.has(key) &&
              local[key] !== undefined &&
              JSON.stringify(local[key]) !== JSON.stringify(defaults[key]),
          )
          .map((key) => [key, local[key]]),
      )
    : {};
  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- Browser settings hydrate before the client Effect runtime starts.
    const response = await fetch("/api/dockyard/preferences", {
      method: "POST",
      headers: { "X-D7-Account": account, "Content-Type": "application/json" },
      body: JSON.stringify(Object.keys(seed).length ? { ...patch, seed } : patch),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const remote = decode(await response.json());
    if (localStorage.getItem(pendingKey) !== raw || localStorage.getItem(storageKey) !== snapshot)
      return null;
    if (migrate) localStorage.setItem(migratedKey, "1");
    localStorage.removeItem(pendingKey);
    return remote;
  } catch {
    return null;
  }
}

// Only the hosted mobile site has a Dockyard browser session. Its old cache has no account identity.
export const mobilePreferenceAccount = (globalThis as { __D7_RELAY__?: { accountId: string } })
  .__D7_RELAY__?.accountId;
export const mobilePreferenceStorageKey = mobilePreferenceAccount
  ? `d7:mobile:preferences:${mobilePreferenceAccount}`
  : "t3mobile:preferences:v2";

const mobileNames = {
  language: "language",
  usageLimitsShowUsed: "usageLimitsShowUsed",
  mathRenderingEnabled: "mathRenderingEnabled",
  notificationsOnlyWhenNeeded: "notificationsOnlyWhenNeeded",
  followUpBehavior: "followUpBehavior",
  toolCallVisibility: "toolCallVisibility",
  openThreadsAtLastUserMessage: "openThreadsAtLastUserMessage",
  sidebarThreadGroupTint: "sidebarThreadGroupTint",
  boringSidebarEnabled: "boringSidebarEnabled",
  foldBackgroundUpdates: "foldBackgroundUpdates",
  labsWarningAccepted: "labsWarningAccepted",
  sidebarProjectGroupingMode: "projectGroupingMode",
  sidebarRowLayout: "threadRowLayout",
  sidebarRowLayoutSetAt: "threadRowLayoutSetAt",
  sidebarWorkingShelfEnabled: "workingShelfEnabled",
} as const satisfies Partial<Record<keyof CloudPreferences, string>>;

function mobileCloudPreferences(preferences: Record<string, unknown>) {
  return decode(
    Object.fromEntries(
      Object.entries(mobileNames).flatMap(([key, name]) =>
        preferences[name] === undefined ? [] : [[key, preferences[name]]],
      ),
    ),
  );
}

function mobilePreferencePatch(remote: CloudPreferences) {
  return Object.fromEntries(
    Object.entries(mobileNames).flatMap(([key, name]) =>
      Object.hasOwn(remote, key) ? [[name, remote[key as keyof CloudPreferences]]] : [],
    ),
  );
}

export async function syncMobilePreferences(current: object, previous?: object) {
  if (!mobilePreferenceAccount) return null;
  try {
    const local = mobileCloudPreferences({ ...current });
    if (previous)
      queueCloudPreferences(
        mobilePreferenceStorageKey,
        local,
        mobileCloudPreferences({ ...previous }),
      );
    const remote = await syncCloudPreferences(
      mobilePreferenceAccount,
      mobilePreferenceStorageKey,
      local,
      !previous,
    );
    return remote ? mobilePreferencePatch(remote) : null;
  } catch {
    // Private browsers can deny access to the preferences cache.
    return null;
  }
}
