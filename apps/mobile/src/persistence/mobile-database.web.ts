import { mobilePreferenceStorageKey } from "@t3tools/client-runtime/cloud-preferences";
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

const PREFERENCES_STORAGE_KEY = mobilePreferenceStorageKey;
const CACHE_TTL_MS = 30 * 24 * 60 * 60_000;

const StoredPreferencesJsonCodec = Schema.fromJsonString(
  Schema.Struct({
    payload: Schema.String,
    updatedAt: Schema.Number,
  }),
);
const decodeStoredPreferences = Schema.decodeUnknownOption(StoredPreferencesJsonCodec);
const encodeStoredPreferences = Schema.encodeUnknownOption(StoredPreferencesJsonCodec);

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
    loadPreferencesJson: Effect.sync(() => {
      try {
        const raw = globalThis.localStorage?.getItem(PREFERENCES_STORAGE_KEY);
        if (!raw) return Option.none();
        return decodeStoredPreferences(raw);
      } catch {
        return Option.none();
      }
    }),
    savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")((payload, updatedAt) =>
      Effect.sync(() => {
        const encoded = encodeStoredPreferences({ payload, updatedAt });
        if (Option.isNone(encoded)) return;
        try {
          globalThis.localStorage?.setItem(PREFERENCES_STORAGE_KEY, encoded.value);
        } catch {
          // Ignore quota errors
        }
      }),
    ),
  });
}

export const make = Effect.sync(makeWebDatabase);
export const layer = Layer.sync(MobileDatabase, makeWebDatabase);
