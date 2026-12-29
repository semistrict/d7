import {
  normalizeCloudMemorySlug,
  normalizeCloudMemoryWhenFiles,
  type CloudMemory,
  type CloudMemoryCreateInput,
  type CloudMemoryImportEntry,
  type CloudMemoryScope,
  type CloudMemoryUpdatePatch,
} from "@t3tools/contracts/cloudMemories";
import { createIndexedDbQueryCache, type QueryCacheAdapter } from "@lunora/client";

const LIST_KEY = "list";
const VERSION = "1";

export function cloudMemoriesStorage(userId: string): QueryCacheAdapter | undefined {
  try {
    if (typeof indexedDB === "undefined") return undefined;
    return createIndexedDbQueryCache({ databaseName: "d7:memories:" + userId });
  } catch {
    return undefined;
  }
}

function isCloudMemory(value: unknown): value is CloudMemory {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "slug" in value &&
    typeof value.slug === "string" &&
    "summary" in value &&
    typeof value.summary === "string" &&
    "body" in value &&
    typeof value.body === "string"
  );
}

function sortMemories(memories: ReadonlyArray<CloudMemory>): ReadonlyArray<CloudMemory> {
  return [...memories].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

function upsertMemory(
  list: ReadonlyArray<CloudMemory>,
  incoming: CloudMemory,
): ReadonlyArray<CloudMemory> {
  const index = list.findIndex((entry) => entry.id === incoming.id);
  if (index < 0) return sortMemories([incoming, ...list]);
  const existing = list[index]!;
  if (
    existing.syncRevision !== undefined &&
    incoming.syncRevision !== undefined &&
    incoming.syncRevision < existing.syncRevision
  ) {
    return list;
  }
  return sortMemories(list.with(index, incoming));
}

function applyMemoryPatch(
  memory: CloudMemory,
  patch: CloudMemoryUpdatePatch,
  now: number,
  editor: { readonly userId: string; readonly displayName: string },
): CloudMemory {
  const nextScope: CloudMemoryScope =
    patch.scope ?? (patch.targetUserId ? "user" : patch.projectId ? "project" : memory.scope);
  return {
    ...memory,
    slug:
      patch.slug !== undefined ? normalizeCloudMemorySlug(patch.slug) || memory.slug : memory.slug,
    summary: patch.summary !== undefined ? patch.summary.trim() || memory.summary : memory.summary,
    body: patch.body !== undefined ? patch.body.trim() || memory.body : memory.body,
    rationale: patch.rationale !== undefined ? patch.rationale.trim() : memory.rationale,
    scope: nextScope,
    projectId:
      nextScope === "org"
        ? null
        : patch.projectId !== undefined
          ? patch.projectId
          : memory.projectId,
    targetUserId:
      nextScope === "user"
        ? patch.targetUserId !== undefined
          ? patch.targetUserId
          : memory.targetUserId
        : null,
    whenFiles:
      patch.whenFiles !== undefined
        ? normalizeCloudMemoryWhenFiles(patch.whenFiles)
        : memory.whenFiles,
    updatedByUserId: editor.userId,
    updatedByDisplayName: editor.displayName,
    revision: memory.revision + 1,
    updatedAt: now,
  };
}

type OptimisticMemoryOp =
  | { readonly kind: "create"; readonly memory: CloudMemory }
  | {
      readonly kind: "update";
      readonly memoryId: string;
      readonly patch: CloudMemoryUpdatePatch;
      readonly editor: { readonly userId: string; readonly displayName: string };
      readonly at: number;
    }
  | {
      readonly kind: "archive";
      readonly memoryId: string;
      readonly reason: string | null;
      readonly at: number;
    }
  | { readonly kind: "restore"; readonly memoryId: string; readonly at: number }
  | { readonly kind: "delete"; readonly memoryId: string };

export interface OptimisticMemoryHandle<TConfirm = CloudMemory> {
  readonly opId: string;
  readonly commit: (confirmed?: TConfirm | null) => void;
  readonly rollback: () => void;
}

export interface CloudMemoriesCacheOptions {
  readonly userId: string | null;
  readonly orgId: string | null;
  readonly notify: () => void;
  readonly storage?: QueryCacheAdapter | undefined;
  readonly now?: () => number;
}

export class CloudMemoriesCache {
  list: ReadonlyArray<CloudMemory> = [];
  hydrated = false;
  readonly restored: Promise<void>;
  private base: ReadonlyArray<CloudMemory> = [];
  private readonly optimistic = new Map<string, OptimisticMemoryOp>();
  private opCounter = 0;
  private readonly options: CloudMemoriesCacheOptions;
  private readonly now: () => number;
  private readonly identity: string;
  private closed = false;

  constructor(options: CloudMemoriesCacheOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.identity = JSON.stringify([options.userId, options.orgId]);
    this.restored = this.restore().catch(() => {});
  }

  close(): void {
    this.closed = true;
    this.optimistic.clear();
  }

  clearPersisted(): void {
    this.base = [];
    this.optimistic.clear();
    this.list = [];
    this.hydrated = false;
    void this.options.storage?.remove(this.key(LIST_KEY)).catch(() => {});
    this.options.notify();
  }

  get hasPendingOptimisticMutations(): boolean {
    return this.optimistic.size > 0;
  }

  get maxSyncRevision(): number {
    let max = 0;
    for (const memory of this.base) {
      if (memory.syncRevision !== undefined && memory.syncRevision > max) {
        max = memory.syncRevision;
      }
    }
    return max;
  }

  private key(name: string): string {
    return JSON.stringify([this.options.orgId, name]);
  }

  private async restore(): Promise<void> {
    if (!this.options.storage) return;
    const initialBase = this.base;
    const rows = await this.options.storage.load();
    if (this.closed) return;
    const saved = rows.find(
      (row) =>
        row.version === VERSION && row.identity === this.identity && row.key === this.key(LIST_KEY),
    )?.value;
    if (this.base === initialBase && Array.isArray(saved) && saved.every(isCloudMemory)) {
      this.base = sortMemories(saved);
      this.recompute();
      this.options.notify();
    }
  }

  private persistBase(): void {
    if (!this.options.storage || this.closed) return;
    void this.options.storage
      .put(this.key(LIST_KEY), {
        identity: this.identity,
        version: VERSION,
        ts: this.now(),
        value: this.base,
      })
      .catch(() => {});
  }

  private recompute(): void {
    if (this.optimistic.size === 0) {
      this.list = this.base;
      return;
    }
    let next = this.base.slice();
    for (const op of this.optimistic.values()) {
      switch (op.kind) {
        case "create": {
          if (!next.some((entry) => entry.id === op.memory.id)) {
            next.unshift(op.memory);
          }
          break;
        }
        case "update": {
          next = next.map((entry) =>
            entry.id === op.memoryId ? applyMemoryPatch(entry, op.patch, op.at, op.editor) : entry,
          );
          break;
        }
        case "archive": {
          next = next.map((entry) =>
            entry.id === op.memoryId
              ? { ...entry, archivedAt: op.at, archivedReason: op.reason, updatedAt: op.at }
              : entry,
          );
          break;
        }
        case "restore": {
          next = next.map((entry) =>
            entry.id === op.memoryId
              ? { ...entry, archivedAt: null, archivedReason: null, updatedAt: op.at }
              : entry,
          );
          break;
        }
        case "delete": {
          next = next.filter((entry) => entry.id !== op.memoryId);
          break;
        }
      }
    }
    this.list = sortMemories(next);
  }

  snapshot(memories: ReadonlyArray<CloudMemory>): void {
    if (this.closed) return;
    if (memories.some((memory) => memory.orgId && memory.orgId !== this.options.orgId)) return;
    this.base = sortMemories(memories);
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  applyDelta(memories: ReadonlyArray<CloudMemory>): void {
    if (this.closed || memories.length === 0) return;
    let next = this.base;
    for (const memory of memories) {
      if (memory.orgId && memory.orgId !== this.options.orgId) continue;
      next = upsertMemory(next, memory);
    }
    this.base = next;
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  upsert(memory: CloudMemory): void {
    if (this.closed) return;
    if (memory.orgId && memory.orgId !== this.options.orgId) return;
    this.base = upsertMemory(this.base, memory);
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  remove(memoryId: string): void {
    if (this.closed) return;
    const next = this.base.filter((entry) => entry.id !== memoryId);
    if (next.length === this.base.length && this.optimistic.size === 0) return;
    this.base = next;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  private nextOpId(): string {
    this.opCounter += 1;
    return `mop_${this.opCounter}`;
  }

  beginOptimisticCreate(
    data: CloudMemoryCreateInput,
    author: {
      readonly userId: string;
      readonly displayName: string;
      readonly avatarUrl: string | null;
      readonly targetUserDisplayName?: string | null;
    },
  ): OptimisticMemoryHandle<CloudMemory> & { readonly optimisticMemory: CloudMemory } {
    const opId = this.nextOpId();
    const now = this.now();
    const scope: CloudMemoryScope =
      data.scope ?? (data.targetUserId ? "user" : data.projectId ? "project" : "org");
    const optimisticMemory: CloudMemory = {
      id: `mem_optimistic_${opId}`,
      orgId: this.options.orgId ?? "",
      slug: normalizeCloudMemorySlug(data.slug) || data.slug.trim(),
      summary: data.summary.trim(),
      body: data.body.trim(),
      rationale: data.rationale?.trim() ?? "",
      scope,
      projectId: scope === "org" ? null : (data.projectId ?? null),
      targetUserId: scope === "user" ? (data.targetUserId ?? null) : null,
      targetUserDisplayName:
        scope === "user" ? (author.targetUserDisplayName ?? data.targetUserId ?? null) : null,
      whenFiles: data.whenFiles ? normalizeCloudMemoryWhenFiles(data.whenFiles) : [],
      authorUserId: author.userId,
      authorDisplayName: author.displayName,
      authorAvatarUrl: author.avatarUrl,
      updatedByUserId: author.userId,
      updatedByDisplayName: author.displayName,
      revision: 1,
      archivedAt: null,
      archivedReason: null,
      createdAt: now,
      updatedAt: now,
    };
    this.optimistic.set(opId, { kind: "create", memory: optimisticMemory });
    this.recompute();
    this.options.notify();
    return {
      opId,
      optimisticMemory,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertMemory(this.base, confirmed);
          this.persistBase();
        }
        this.recompute();
        this.options.notify();
      },
      rollback: () => {
        if (this.closed || !this.optimistic.delete(opId)) return;
        this.recompute();
        this.options.notify();
      },
    };
  }

  beginOptimisticUpdate(
    memoryId: string,
    patch: CloudMemoryUpdatePatch,
    editor: { readonly userId: string; readonly displayName: string },
  ): OptimisticMemoryHandle<CloudMemory> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, { kind: "update", memoryId, patch, editor, at: this.now() });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertMemory(this.base, confirmed);
          this.persistBase();
        }
        this.recompute();
        this.options.notify();
      },
      rollback: () => {
        if (this.closed || !this.optimistic.delete(opId)) return;
        this.recompute();
        this.options.notify();
      },
    };
  }

  beginOptimisticArchive(
    memoryId: string,
    reason: string | null,
  ): OptimisticMemoryHandle<CloudMemory> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, { kind: "archive", memoryId, reason, at: this.now() });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertMemory(this.base, confirmed);
          this.persistBase();
        }
        this.recompute();
        this.options.notify();
      },
      rollback: () => {
        if (this.closed || !this.optimistic.delete(opId)) return;
        this.recompute();
        this.options.notify();
      },
    };
  }

  beginOptimisticRestore(memoryId: string): OptimisticMemoryHandle<CloudMemory> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, { kind: "restore", memoryId, at: this.now() });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertMemory(this.base, confirmed);
          this.persistBase();
        }
        this.recompute();
        this.options.notify();
      },
      rollback: () => {
        if (this.closed || !this.optimistic.delete(opId)) return;
        this.recompute();
        this.options.notify();
      },
    };
  }

  beginOptimisticDelete(memoryId: string): OptimisticMemoryHandle<void> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, { kind: "delete", memoryId });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: () => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        this.base = this.base.filter((entry) => entry.id !== memoryId);
        this.persistBase();
        this.recompute();
        this.options.notify();
      },
      rollback: () => {
        if (this.closed || !this.optimistic.delete(opId)) return;
        this.recompute();
        this.options.notify();
      },
    };
  }
}

export type CloudMemoryImportParseError = "invalid_json" | "invalid_shape" | "empty";

export function parseCloudMemoryImportJson(
  rawJson: string,
):
  | { readonly ok: true; readonly entries: ReadonlyArray<CloudMemoryImportEntry> }
  | { readonly ok: false; readonly errorCode: CloudMemoryImportParseError } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, errorCode: "invalid_json" };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { memories?: unknown }).memories)
      ? (parsed as { memories: unknown[] }).memories
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : null;
  if (!list) {
    return { ok: false, errorCode: "invalid_shape" };
  }
  const entries: CloudMemoryImportEntry[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.archived_at || item.archivedAt) continue;
    const slug = typeof item.slug === "string" ? item.slug.trim() : "";
    const summary = typeof item.summary === "string" ? item.summary.trim() : "";
    const body = typeof item.body === "string" ? item.body.trim() : "";
    if (!slug || !summary || !body) continue;
    const rationale = typeof item.rationale === "string" ? item.rationale.trim() : undefined;
    const rawWhenFiles = Array.isArray(item.whenFiles)
      ? item.whenFiles
      : Array.isArray(item.when_files)
        ? item.when_files
        : undefined;
    const whenFiles = rawWhenFiles
      ? rawWhenFiles.filter((value): value is string => typeof value === "string")
      : undefined;
    const rawScope = typeof item.scope === "string" ? item.scope.trim().toLowerCase() : "";
    const rawProject =
      typeof item.projectRepo === "string"
        ? item.projectRepo.trim()
        : typeof item.project === "string"
          ? item.project.trim()
          : "";
    const projectId = typeof item.projectId === "string" ? item.projectId.trim() : undefined;
    const targetUserId =
      typeof item.targetUserId === "string" ? item.targetUserId.trim() : undefined;
    const scope: CloudMemoryScope | undefined =
      rawScope === "org" || rawScope === "project" || rawScope === "user"
        ? rawScope
        : rawScope === "global"
          ? "org"
          : targetUserId
            ? "user"
            : projectId || rawProject
              ? "project"
              : "org";
    entries.push({
      slug,
      summary,
      body,
      ...(rationale ? { rationale } : {}),
      ...(scope ? { scope } : {}),
      ...(projectId ? { projectId } : {}),
      ...(rawProject ? { projectRepo: rawProject } : {}),
      ...(targetUserId ? { targetUserId } : {}),
      ...(whenFiles && whenFiles.length > 0 ? { whenFiles } : {}),
    });
  }
  if (entries.length === 0) {
    return { ok: false, errorCode: "empty" };
  }
  return { ok: true, entries };
}
