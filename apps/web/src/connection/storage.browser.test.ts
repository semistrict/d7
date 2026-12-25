import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

it.effect("loads a linked machine's shell from D7 and retains newer local history", () =>
  Effect.gen(function* () {
    const store = yield* Persistence.EnvironmentCacheStore;
    const id = EnvironmentId.make("d7-offline");
    const shell = {
      schemaVersion: 1,
      snapshotSequence: 4,
      threads: [],
      archivedThreads: [],
      projects: [],
    };
    const original = window.fetch;
    Object.assign(window, {
      __DOCKYARD_CLOUD__: true,
      __D7_RELAY__: { accountId: "owner", relayUrl: "https://d7.example" },
    });
    window.fetch = async (url, init) => {
      expect(String(url)).toBe("/api/dockyard/history?environment=d7-offline");
      expect(new Headers(init?.headers).get("X-D7-Account")).toBe("owner");
      return Response.json(shell);
    };
    try {
      expect(yield* store.loadShell(id)).toEqual(Option.some(shell));
      const newer = { ...shell, snapshotSequence: 5 };
      yield* store.saveShell(id, newer);
      expect(yield* store.loadShell(id)).toEqual(Option.some(newer));
    } finally {
      window.fetch = original;
      Reflect.deleteProperty(window, "__DOCKYARD_CLOUD__");
      Reflect.deleteProperty(window, "__D7_RELAY__");
      yield* store.clear(id);
    }
  }).pipe(Effect.provide(ConnectionStorage.layer)),
);

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
