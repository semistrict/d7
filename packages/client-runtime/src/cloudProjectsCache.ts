import type {
  CloudProject,
  CloudProjectCheckout,
  CloudProjectCreateInput,
  CloudProjectUpdatePatch,
} from "@t3tools/contracts/cloudProjects";
import { createIndexedDbQueryCache, type QueryCacheAdapter } from "@lunora/client";
import { applyCloudProjectPatch, buildOptimisticCloudProject } from "./cloudProjects.ts";

const LIST_KEY = "list";
const VERSION = "1";

export function cloudProjectsStorage(userId: string): QueryCacheAdapter | undefined {
  try {
    if (typeof indexedDB === "undefined") return undefined;
    return createIndexedDbQueryCache({ databaseName: "d7:projects:" + userId });
  } catch {
    return undefined;
  }
}

function isCloudProject(value: unknown): value is CloudProject {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "title" in value &&
    typeof value.title === "string" &&
    "checkouts" in value &&
    Array.isArray(value.checkouts)
  );
}

function sortProjects(projects: ReadonlyArray<CloudProject>): ReadonlyArray<CloudProject> {
  return [...projects].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

function upsertProject(
  list: ReadonlyArray<CloudProject>,
  incoming: CloudProject,
): ReadonlyArray<CloudProject> {
  const index = list.findIndex((entry) => entry.id === incoming.id);
  if (index < 0) {
    return sortProjects([incoming, ...list]);
  }
  const existing = list[index]!;
  if (
    existing.syncRevision !== undefined &&
    incoming.syncRevision !== undefined &&
    incoming.syncRevision < existing.syncRevision
  ) {
    return list;
  }
  return sortProjects(list.with(index, incoming));
}

type OptimisticOp =
  | { readonly kind: "create"; readonly project: CloudProject }
  | {
      readonly kind: "update";
      readonly projectId: string;
      readonly patch: CloudProjectUpdatePatch;
      readonly at: number;
    }
  | { readonly kind: "delete"; readonly projectId: string }
  | {
      readonly kind: "bind_checkout";
      readonly projectId: string;
      readonly checkout: CloudProjectCheckout;
      readonly at: number;
    }
  | {
      readonly kind: "unbind_checkout";
      readonly projectId: string;
      readonly environmentId: string;
      readonly localProjectId: string;
      readonly at: number;
    };

export interface OptimisticMutationHandle<TConfirm = CloudProject> {
  readonly opId: string;
  readonly commit: (confirmed?: TConfirm | null, extra?: CloudProject | null) => void;
  readonly rollback: () => void;
}

export interface CloudProjectsCacheOptions {
  readonly userId: string | null;
  readonly orgId: string | null;
  readonly notify: () => void;
  readonly storage?: QueryCacheAdapter | undefined;
  readonly now?: () => number;
}

export class CloudProjectsCache {
  list: ReadonlyArray<CloudProject> = [];
  hydrated = false;
  readonly restored: Promise<void>;
  private base: ReadonlyArray<CloudProject> = [];
  private readonly optimistic = new Map<string, OptimisticOp>();
  private opCounter = 0;
  private readonly options: CloudProjectsCacheOptions;
  private readonly now: () => number;
  private readonly identity: string;
  private closed = false;

  constructor(options: CloudProjectsCacheOptions) {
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

  get maxSyncRevision(): number {
    let max = 0;
    for (const project of this.base) {
      if (project.syncRevision !== undefined && project.syncRevision > max) {
        max = project.syncRevision;
      }
    }
    return max;
  }

  get hasPendingOptimisticMutations(): boolean {
    return this.optimistic.size > 0;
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
    if (this.base === initialBase && Array.isArray(saved) && saved.every(isCloudProject)) {
      this.base = sortProjects(saved);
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
          if (!next.some((entry) => entry.id === op.project.id)) {
            next.unshift(op.project);
          }
          break;
        }
        case "update": {
          next = next.map((entry) =>
            entry.id === op.projectId ? applyCloudProjectPatch(entry, op.patch, op.at) : entry,
          );
          break;
        }
        case "delete": {
          next = next.filter((entry) => entry.id !== op.projectId);
          break;
        }
        case "bind_checkout": {
          next = next.map((entry) => {
            const stripped = entry.checkouts.filter(
              (c) =>
                !(
                  c.environmentId === op.checkout.environmentId &&
                  c.localProjectId === op.checkout.localProjectId
                ),
            );
            if (entry.id === op.projectId) {
              return { ...entry, checkouts: [op.checkout, ...stripped], updatedAt: op.at };
            }
            if (stripped.length !== entry.checkouts.length) {
              return { ...entry, checkouts: stripped, updatedAt: op.at };
            }
            return entry;
          });
          break;
        }
        case "unbind_checkout": {
          next = next.map((entry) => {
            if (entry.id !== op.projectId) return entry;
            return {
              ...entry,
              checkouts: entry.checkouts.filter(
                (c) =>
                  !(c.environmentId === op.environmentId && c.localProjectId === op.localProjectId),
              ),
              updatedAt: op.at,
            };
          });
          break;
        }
      }
    }
    this.list = sortProjects(next);
  }

  snapshot(projects: ReadonlyArray<CloudProject>): void {
    if (this.closed) return;
    if (projects.some((project) => project.orgId && project.orgId !== this.options.orgId)) return;
    this.base = sortProjects(projects);
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  applyDelta(projects: ReadonlyArray<CloudProject>): void {
    if (this.closed || projects.length === 0) return;
    let next = this.base;
    for (const project of projects) {
      if (project.orgId && project.orgId !== this.options.orgId) continue;
      next = upsertProject(next, project);
    }
    this.base = next;
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  upsert(project: CloudProject): void {
    if (this.closed) return;
    if (project.orgId && project.orgId !== this.options.orgId) return;
    this.base = upsertProject(this.base, project);
    this.hydrated = true;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  remove(projectId: string): void {
    if (this.closed) return;
    const next = this.base.filter((entry) => entry.id !== projectId);
    if (next.length === this.base.length && this.optimistic.size === 0) return;
    this.base = next;
    this.persistBase();
    this.recompute();
    this.options.notify();
  }

  private nextOpId(): string {
    this.opCounter += 1;
    return `op_${this.opCounter}`;
  }

  beginOptimisticCreate(
    data: CloudProjectCreateInput,
    tempId?: string,
  ): OptimisticMutationHandle<CloudProject> & { readonly optimisticProject: CloudProject } {
    const opId = this.nextOpId();
    const optimisticProject = buildOptimisticCloudProject({
      tempId: tempId ?? `prj_optimistic_${opId}`,
      orgId: this.options.orgId ?? "",
      createdByUserId: this.options.userId ?? "",
      data,
      now: this.now(),
    });
    this.optimistic.set(opId, { kind: "create", project: optimisticProject });
    this.recompute();
    this.options.notify();
    return {
      opId,
      optimisticProject,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertProject(this.base, confirmed);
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
    projectId: string,
    patch: CloudProjectUpdatePatch,
  ): OptimisticMutationHandle<CloudProject> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, { kind: "update", projectId, patch, at: this.now() });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertProject(this.base, confirmed);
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

  beginOptimisticDelete(projectId: string): OptimisticMutationHandle<void> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, { kind: "delete", projectId });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: () => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        this.base = this.base.filter((entry) => entry.id !== projectId);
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

  beginOptimisticBindCheckout(
    projectId: string,
    checkout: CloudProjectCheckout,
  ): OptimisticMutationHandle<CloudProject> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, { kind: "bind_checkout", projectId, checkout, at: this.now() });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed, previousProject) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertProject(this.base, confirmed);
        }
        if (
          previousProject &&
          (!previousProject.orgId || previousProject.orgId === this.options.orgId)
        ) {
          this.base = upsertProject(this.base, previousProject);
        }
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

  beginOptimisticUnbindCheckout(
    projectId: string,
    environmentId: string,
    localProjectId: string,
  ): OptimisticMutationHandle<CloudProject> {
    const opId = this.nextOpId();
    this.optimistic.set(opId, {
      kind: "unbind_checkout",
      projectId,
      environmentId,
      localProjectId,
      at: this.now(),
    });
    this.recompute();
    this.options.notify();
    return {
      opId,
      commit: (confirmed) => {
        if (this.closed) return;
        this.optimistic.delete(opId);
        if (confirmed && (!confirmed.orgId || confirmed.orgId === this.options.orgId)) {
          this.base = upsertProject(this.base, confirmed);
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
}
