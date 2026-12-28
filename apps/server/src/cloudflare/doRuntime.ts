import * as DoSqliteClient from "@t3tools/shared/doSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SqlClient from "effect/sql/SqlClient";

import * as MigrationEntries from "../persistence/MigrationEntries.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";

export interface DoServerCoreConfig {
  readonly sql: DoSqliteClient.DoSqlStorage;
  readonly transactionSync?: <A>(fn: () => A) => A;
}

/**
 * Subsetted real `apps/server` persistence & Orchestration V2 core running natively on
 * Cloudflare Durable Object SQLite (`ctx.storage.sql`) with zero Node-only dependencies.
 *
 * Runs the real `statev2.sqlite` migrations (`Migrations.runMigrations()`) and provides
 * `EventStoreV2`, `ProjectStoreV2`, `ProjectionStoreV2`, `EventSinkV2`, `CommandReceiptStoreV2`,
 * `EffectOutboxV2`, `TurnItemPositionStoreV2`, and `ProviderSessionRuntime`.
 */
export function makeDoServerCoreLayer(config: DoServerCoreConfig) {
  const layerSql = DoSqliteClient.layer({
    sql: config.sql,
    ...(config.transactionSync ? { transactionSync: config.transactionSync } : {}),
    spanAttributes: { "service.name": "d7-cloud-do" },
  });

  const layerMigratedSql = Layer.provideMerge(
    Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON;`;
        yield* MigrationEntries.runMigrationsCore();
      }),
    ),
    layerSql,
  );

  const layerEventInfra = Layer.mergeAll(
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
    ProviderSessionRuntime.layer,
  );

  const layerEventStore = EventStore.layerFromOrchestrationEventStore.pipe(
    Layer.provide(layerEventInfra),
  );
  const layerCommandReceiptStore = CommandReceiptStore.layerFromApplicationReceipts.pipe(
    Layer.provide(layerEventInfra),
  );

  const layerStores = Layer.mergeAll(
    layerEventInfra,
    layerEventStore,
    ProjectStore.layer,
    layerCommandReceiptStore,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
  );

  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, ProjectionStore.layer, ThreadViewers.layer)),
  );

  return Layer.mergeAll(
    layerStores,
    ProjectionStore.layer,
    ThreadViewers.layer,
    layerEventSink,
  ).pipe(Layer.provideMerge(Digest.layerWebCrypto), Layer.provideMerge(layerMigratedSql));
}

export type DoServerCoreLayer = ReturnType<typeof makeDoServerCoreLayer>;
export type DoServerCoreServices = Layer.Success<DoServerCoreLayer>;

/** Creates a long-lived `ManagedRuntime` owned by one Cloudflare SQLite Durable Object. */
export function makeDoServerCoreRuntime(config: DoServerCoreConfig) {
  return ManagedRuntime.make(makeDoServerCoreLayer(config));
}
