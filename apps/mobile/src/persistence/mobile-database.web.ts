import {
  mobileCloudPreferences,
  mobilePreferencePatch,
  queueCloudPreferences,
  syncCloudPreferences,
} from "@t3tools/client-runtime/cloud-preferences";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  ClientCacheKind,
  MobileDatabase,
  MobileDatabaseError,
  type ClientCacheSummaryRow,
  type StoredPreferencesJson,
} from "./mobile-database.ts";

export {
  ClientCacheKind,
  MobileDatabase,
  MobileDatabaseError,
  type ClientCacheSummaryRow,
  type StoredPreferencesJson,
};

const account = (globalThis as { __D7_RELAY__?: { accountId: string } }).__D7_RELAY__?.accountId;
const LEGACY_PREFERENCES_KEY = "t3mobile:preferences:v2";
const PREFERENCES_STORAGE_KEY = account
  ? `d7:mobile:preferences:${account}`
  : LEGACY_PREFERENCES_KEY;
const CACHE_TTL_MS = 30 * 24 * 60 * 60_000;

const StoredPreferencesJsonCodec = Schema.fromJsonString(
  Schema.Struct({
    payload: Schema.String,
    updatedAt: Schema.Number,
  }),
);
const encodePayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeStoredPreferences = Schema.decodeUnknownOption(StoredPreferencesJsonCodec);
const encodeStoredPreferences = Schema.encodeUnknownOption(StoredPreferencesJsonCodec);

function readPreferences() {
  try {
    const storage = globalThis.localStorage;
    const raw = storage?.getItem(PREFERENCES_STORAGE_KEY);
    if (account && raw === null) {
      const legacy = storage.getItem(LEGACY_PREFERENCES_KEY);
      if (legacy && Option.isSome(decodeStoredPreferences(legacy))) {
        storage.setItem(PREFERENCES_STORAGE_KEY, legacy);
        storage.removeItem(LEGACY_PREFERENCES_KEY);
        return decodeStoredPreferences(legacy);
      }
    }
    return decodeStoredPreferences(raw);
  } catch {
    return Option.none<StoredPreferencesJson>();
  }
}

function parsePreferences(stored: Option.Option<StoredPreferencesJson>) {
  return Option.isSome(stored) ? (JSON.parse(stored.value.payload) as Record<string, unknown>) : {};
}

function writePreferences(next: StoredPreferencesJson) {
  const encoded = encodeStoredPreferences(next);
  if (Option.isNone(encoded)) return;
  try {
    globalThis.localStorage?.setItem(PREFERENCES_STORAGE_KEY, encoded.value);
  } catch {
    // Ignore quota errors
  }
}

interface CacheEntry {
  readonly environmentId: EnvironmentId;
  readonly kind: ClientCacheKind;
  readonly cacheKey: string;
  readonly schemaVersion: number;
  readonly payload: string;
  readonly updatedAt: number;
}

function makeWebDatabase() {
  const cache = new Map<string, CacheEntry>();
  const keyOf = (environmentId: EnvironmentId, kind: ClientCacheKind, cacheKey: string) =>
    `${environmentId}\0${kind}\0${cacheKey}`;

  return MobileDatabase.of({
    loadCache: Effect.fn("MobileDatabase.loadCache")(function* (environmentId, kind, cacheKey) {
      const now = yield* Clock.currentTimeMillis;
      const entry = cache.get(keyOf(environmentId, kind, cacheKey));
      if (!entry) return Option.none();
      if (kind === "pull-request" && entry.updatedAt < now - CACHE_TTL_MS) {
        return Option.none();
      }
      return Option.some(entry.payload);
    }),
    listCache: Effect.fn("MobileDatabase.listCache")((kind) =>
      Effect.sync(() =>
        Array.from(cache.values())
          .filter((entry) => entry.kind === kind)
          .sort((a, b) => a.updatedAt - b.updatedAt)
          .map((entry) => entry.payload),
      ),
    ),
    saveCache: Effect.fn("MobileDatabase.saveCache")(
      function* (environmentId, kind, cacheKey, schemaVersion, payload) {
        // `textCompression.web.ts` never compresses.
        if (typeof payload !== "string") return;
        if (kind === "pull-request" && payload.length > 4 * 1024 * 1024) return;
        const updatedAt = yield* Clock.currentTimeMillis;
        cache.set(keyOf(environmentId, kind, cacheKey), {
          environmentId,
          kind,
          cacheKey,
          schemaVersion,
          payload,
          updatedAt,
        });
      },
    ),
    removeCache: Effect.fn("MobileDatabase.removeCache")((environmentId, kind, cacheKey) =>
      Effect.sync(() => {
        cache.delete(keyOf(environmentId, kind, cacheKey));
      }),
    ),
    clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
      Effect.sync(() => {
        for (const [key, entry] of cache) {
          if (entry.environmentId === environmentId && entry.kind === kind) {
            cache.delete(key);
          }
        }
      }),
    ),
    clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
      Effect.sync(() => {
        for (const [key, entry] of cache) {
          if (entry.environmentId === environmentId) {
            cache.delete(key);
          }
        }
      }),
    ),
    clearAllCaches: Effect.sync(() => {
      cache.clear();
    }),
    inspectCaches: Effect.sync(() => {
      const groups = new Map<
        string,
        {
          environmentId: EnvironmentId;
          kind: ClientCacheKind;
          recordCount: number;
          payloadBytes: number;
        }
      >();
      const encoder = new TextEncoder();
      for (const entry of cache.values()) {
        const groupKey = `${entry.environmentId}\0${entry.kind}`;
        const existing = groups.get(groupKey);
        const bytes = encoder.encode(entry.payload).length;
        if (existing) {
          existing.recordCount += 1;
          existing.payloadBytes += bytes;
        } else {
          groups.set(groupKey, {
            environmentId: entry.environmentId,
            kind: entry.kind,
            recordCount: 1,
            payloadBytes: bytes,
          });
        }
      }
      return Array.from(groups.values()).sort((a, b) =>
        a.environmentId === b.environmentId
          ? a.kind.localeCompare(b.kind)
          : a.environmentId.localeCompare(b.environmentId),
      );
    }),
    loadPreferencesJson: Effect.promise(async () => {
      const stored = readPreferences();
      if (!account) return stored;
      try {
        const local = parsePreferences(stored);
        const remote = await syncCloudPreferences(
          account,
          PREFERENCES_STORAGE_KEY,
          mobileCloudPreferences(local),
          true,
        );
        if (!remote) return readPreferences();
        const next = {
          payload: encodePayload({ ...local, ...mobilePreferencePatch(remote) }),
          updatedAt: Option.getOrNull(stored)?.updatedAt ?? 0,
        };
        writePreferences(next);
        return Option.some(next);
      } catch {
        return stored;
      }
    }),
    savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")((payload, updatedAt) =>
      Effect.promise(async () => {
        const stored = readPreferences();
        const next = { payload, updatedAt };
        writePreferences(next);
        if (!account) return;
        try {
          const current = mobileCloudPreferences(parsePreferences(Option.some(next)));
          queueCloudPreferences(
            PREFERENCES_STORAGE_KEY,
            current,
            mobileCloudPreferences(parsePreferences(stored)),
          );
          await syncCloudPreferences(account, PREFERENCES_STORAGE_KEY, current, false);
        } catch {
          // Storage may be unavailable in private browsing.
        }
      }),
    ),
  });
}

export const make = Effect.sync(makeWebDatabase);
export const layer = Layer.sync(MobileDatabase, makeWebDatabase);
