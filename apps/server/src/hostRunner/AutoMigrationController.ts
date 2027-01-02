// oxlint-disable effecttsgo/node-builtin-import -- AutoMigrationController tracks local statev2.sqlite completion metadata on disk.
import * as NodeFSP from "node:fs/promises";

import * as DateTime from "effect/DateTime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HostId,
  HostMigrationProgress,
  MigratePrioritizeResult,
} from "@t3tools/contracts/hostRunner";

import { StateMigrator } from "./StateMigrator.ts";

export interface AutoMigrationConfig {
  readonly dbPath: string;
  readonly cloudOrigin: string;
  readonly hostId: HostId;
  readonly token: string;
  readonly progressFilePath?: string;
  readonly completionMarkerPath?: string;
  readonly compactOldSteps?: boolean;
  readonly concurrency?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onProgressChange?: (progress: HostMigrationProgress) => void;
}

interface CompletionMarker {
  readonly version: 1;
  readonly dbPath: string;
  readonly dbSizeBytes: number;
  readonly dbMtimeMs: number;
  readonly totalThreads: number;
  readonly completedAt: string;
}

/**
 * Automatic background + on-demand `statev2.sqlite` migrator embedded inside `HostRunner`.
 *
 * Starts silently when the Host Runner connects to Cloud (Phase A sidebar in seconds, Phase B
 * background threads active-first with resumable checkpoints) and serves `migrate.prioritize`
 * immediately whenever the user clicks an unmigrated thread.
 */
export class AutoMigrationController {
  readonly #config: AutoMigrationConfig;
  readonly #migrator = new StateMigrator();
  readonly #progressFilePath: string;
  readonly #completionMarkerPath: string;
  readonly #inFlightSingle = new Map<string, Promise<MigratePrioritizeResult>>();
  #runPromise: Promise<void> | null = null;
  #stopped = false;
  #progress: HostMigrationProgress;

  constructor(config: AutoMigrationConfig) {
    this.#config = config;
    this.#progressFilePath =
      config.progressFilePath ?? `${config.dbPath}.d7-migration-progress.json`;
    this.#completionMarkerPath =
      config.completionMarkerPath ?? `${config.dbPath}.d7-migration-complete.json`;
    this.#progress = {
      phase: "idle",
      dbPath: config.dbPath,
      totalThreads: 0,
      uploadedThreads: 0,
      skippedThreads: 0,
      failedThreads: 0,
      activeThreadId: null,
      lastError: null,
    };
  }

  status(): HostMigrationProgress {
    return { ...this.#progress };
  }

  #updateProgress(patch: Partial<HostMigrationProgress>): void {
    this.#progress = { ...this.#progress, ...patch };
    this.#config.onProgressChange?.(this.status());
  }

  async #readDbSignature(): Promise<{ readonly size: number; readonly mtimeMs: number } | null> {
    try {
      const stat = await NodeFSP.stat(this.#config.dbPath);
      if (!stat.isFile() || stat.size === 0) return null;
      return { size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    } catch {
      return null;
    }
  }

  async #isAlreadyCompleted(sig: {
    readonly size: number;
    readonly mtimeMs: number;
  }): Promise<CompletionMarker | null> {
    try {
      const raw = await NodeFSP.readFile(this.#completionMarkerPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CompletionMarker>;
      if (
        parsed.version === 1 &&
        parsed.dbPath === this.#config.dbPath &&
        parsed.dbSizeBytes === sig.size &&
        parsed.dbMtimeMs === sig.mtimeMs &&
        typeof parsed.totalThreads === "number"
      ) {
        return parsed as CompletionMarker;
      }
      return null;
    } catch {
      return null;
    }
  }

  async #writeCompletionMarker(
    sig: { readonly size: number; readonly mtimeMs: number },
    totalThreads: number,
  ): Promise<void> {
    const marker: CompletionMarker = {
      version: 1,
      dbPath: this.#config.dbPath,
      dbSizeBytes: sig.size,
      dbMtimeMs: sig.mtimeMs,
      totalThreads,
      completedAt: DateTime.formatIso(DateTime.nowUnsafe()),
    };
    const tmp = `${this.#completionMarkerPath}.tmp`;
    await NodeFSP.writeFile(tmp, JSON.stringify(marker, null, 2), { mode: 0o600 });
    await NodeFSP.rename(tmp, this.#completionMarkerPath);
  }

  /** Starts automatic Phase A + Phase B migration once per launch (idempotent across reconnects). */
  startIfNeeded(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#runPromise) return this.#runPromise;
    this.#runPromise = this.#run().finally(() => {
      if (this.#progress.phase === "error") {
        this.#runPromise = null;
      }
    });
    return this.#runPromise;
  }

  async #run(): Promise<void> {
    const sig = await this.#readDbSignature();
    if (!sig) {
      this.#updateProgress({ phase: "done", totalThreads: 0, lastError: null });
      return;
    }

    const doneMarker = await this.#isAlreadyCompleted(sig);
    if (doneMarker) {
      this.#updateProgress({
        phase: "done",
        totalThreads: doneMarker.totalThreads,
        skippedThreads: doneMarker.totalThreads,
        lastError: null,
      });
      return;
    }

    try {
      const inspection = await this.#migrator.inspect(this.#config.dbPath);
      this.#updateProgress({
        phase: "shell",
        totalThreads: inspection.threadCount,
        uploadedThreads: 0,
        skippedThreads: 0,
        failedThreads: 0,
        activeThreadId: null,
        lastError: null,
      });

      if (this.#stopped) return;
      await this.#migrator.migrateShell({
        dbPath: this.#config.dbPath,
        cloudOrigin: this.#config.cloudOrigin,
        hostId: this.#config.hostId,
        token: this.#config.token,
        ...(this.#config.fetchImpl ? { fetchImpl: this.#config.fetchImpl } : {}),
      });

      if (this.#stopped) return;
      this.#updateProgress({ phase: "threads" });

      const result = await this.#migrator.migrateThreads({
        dbPath: this.#config.dbPath,
        cloudOrigin: this.#config.cloudOrigin,
        hostId: this.#config.hostId,
        token: this.#config.token,
        progressFilePath: this.#progressFilePath,
        compactOldSteps: this.#config.compactOldSteps ?? true,
        concurrency: this.#config.concurrency ?? 4,
        ...(this.#config.fetchImpl ? { fetchImpl: this.#config.fetchImpl } : {}),
        onThreadSettled: (event) => {
          this.#updateProgress({
            activeThreadId: event.threadId as ThreadId,
            uploadedThreads:
              this.#progress.uploadedThreads + (event.outcome === "uploaded" ? 1 : 0),
            skippedThreads: this.#progress.skippedThreads + (event.outcome === "skipped" ? 1 : 0),
            failedThreads: this.#progress.failedThreads + (event.outcome === "failed" ? 1 : 0),
            ...(event.error ? { lastError: event.error } : {}),
          });
        },
      });

      if (this.#stopped) return;
      if (result.failed.length === 0) {
        const latestSig = (await this.#readDbSignature()) ?? sig;
        await this.#writeCompletionMarker(latestSig, result.total);
        this.#updateProgress({
          phase: "done",
          totalThreads: result.total,
          uploadedThreads: result.uploaded,
          skippedThreads: result.skipped,
          failedThreads: 0,
          activeThreadId: null,
          lastError: null,
        });
      } else {
        this.#updateProgress({
          phase: "error",
          totalThreads: result.total,
          uploadedThreads: result.uploaded,
          skippedThreads: result.skipped,
          failedThreads: result.failed.length,
          activeThreadId: null,
          lastError: result.failed[0]?.error ?? "Some threads failed to migrate",
        });
      }
    } catch (error) {
      this.#updateProgress({
        phase: "error",
        activeThreadId: null,
        lastError: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Immediately migrates a single user-clicked thread ahead of the background queue so opening
   * any pending thread works seamlessly without waiting for background catch-up.
   */
  async prioritizeAndWait(threadId: ThreadId): Promise<MigratePrioritizeResult> {
    const existing = this.#inFlightSingle.get(threadId);
    if (existing) return await existing;

    this.#migrator.prioritizeThread(threadId);
    const work = this.#migrator
      .migrateSingleThread({
        dbPath: this.#config.dbPath,
        threadId,
        cloudOrigin: this.#config.cloudOrigin,
        hostId: this.#config.hostId,
        token: this.#config.token,
        progressFilePath: this.#progressFilePath,
        compactOldSteps: this.#config.compactOldSteps ?? true,
        ...(this.#config.fetchImpl ? { fetchImpl: this.#config.fetchImpl } : {}),
      })
      .then((res): MigratePrioritizeResult => {
        if (res.status === "migrated") {
          this.#updateProgress({
            uploadedThreads: this.#progress.uploadedThreads + 1,
          });
        }
        return { threadId, status: res.status };
      })
      .catch((error): MigratePrioritizeResult => ({
        threadId,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      }))
      .finally(() => {
        this.#inFlightSingle.delete(threadId);
      });

    this.#inFlightSingle.set(threadId, work);
    return await work;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.allSettled(this.#inFlightSingle.values());
  }
}
