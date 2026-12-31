import { isClosedWorkstreamStatus, WORKSTREAM_SYNC_BATCH } from "@t3tools/contracts/workstreams";
import { createIndexedDbQueryCache, type QueryCacheAdapter } from "@lunora/client";
import { resolveWorkstreamThreadIds } from "./workstreams.ts";
import type {
  WorkstreamDetail,
  WorkstreamSummary,
  WorkstreamItemRecord,
  WorkstreamLinkedThread,
} from "./workstreams.ts";

export interface WorkstreamDetailState {
  readonly detail: WorkstreamDetail | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface OptimisticWorkstreamHandle {
  readonly commit: (applyAuthoritative?: () => void) => void;
  readonly rollback: () => void;
}

type DetailResult =
  | { readonly ok: true; readonly data: WorkstreamDetail }
  | { readonly ok: false; readonly error: string; readonly status?: number | undefined };

type Update = (detail: WorkstreamDetail) => WorkstreamDetail;
const LIST = "list";
const VERSION = "1";

export function workstreamStorage(userId: string) {
  try {
    if (typeof indexedDB === "undefined") return undefined;
    return createIndexedDbQueryCache({ databaseName: "d7:workstreams:" + userId });
  } catch {
    return undefined;
  }
}

const DOCKYARD_CACHE_DB_PREFIXES = [
  "d7:workstreams:",
  "d7:projects:",
  "d7:memories:",
  "d7:reviews:",
] as const;
const TRACKED_CACHE_USERS_KEY = "d7:cached-user-ids:v1";

function readTrackedCacheUserIds(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(TRACKED_CACHE_USERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function writeTrackedCacheUserIds(userIds: ReadonlyArray<string>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const unique = [...new Set(userIds.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) {
      localStorage.removeItem(TRACKED_CACHE_USERS_KEY);
    } else {
      localStorage.setItem(TRACKED_CACHE_USERS_KEY, JSON.stringify(unique));
    }
  } catch {
    // ignore storage errors
  }
}

function deleteIndexedDbDatabase(name: string): Promise<void> {
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = finish;
      req.onerror = finish;
      req.onblocked = finish;
      // oxlint-disable-next-line effecttsgo/global-timers -- Browser IndexedDB deletion fallback timeout runs outside an Effect runtime.
      globalThis.setTimeout(finish, 250);
    } catch {
      finish();
    }
  });
}

async function listDockyardCacheDatabaseNames(): Promise<string[]> {
  if (typeof indexedDB === "undefined") return [];
  const idb = indexedDB as IDBFactory & {
    databases?: () => Promise<ReadonlyArray<{ name?: string | undefined }>>;
  };
  if (typeof idb.databases !== "function") return [];
  try {
    const dbs = await idb.databases();
    return dbs
      .map((entry) => entry.name)
      .filter(
        (name): name is string =>
          typeof name === "string" &&
          DOCKYARD_CACHE_DB_PREFIXES.some((prefix) => name.startsWith(prefix)),
      );
  } catch {
    return [];
  }
}

function parseCacheIdentity(
  identity: string | null | undefined,
): { readonly userId: string | null; readonly orgId: string | null } | null {
  if (!identity) return null;
  try {
    const parsed = JSON.parse(identity) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [userId, orgId] = parsed;
    if (
      (userId !== null && typeof userId !== "string") ||
      (orgId !== null && typeof orgId !== "string")
    ) {
      return null;
    }
    return { userId, orgId };
  } catch {
    return null;
  }
}

/**
 * Deletes every Dockyard IndexedDB query cache database (`d7:workstreams:*`, `d7:projects:*`,
 * `d7:memories:*`, `d7:reviews:*`), even when no signed-in context was loaded in the current page.
 */
export async function purgeAllDockyardQueryCaches(
  extraUserIds: ReadonlyArray<string> = [],
): Promise<void> {
  const dbNames = new Set<string>(await listDockyardCacheDatabaseNames());
  for (const userId of [...readTrackedCacheUserIds(), ...extraUserIds]) {
    const clean = userId.trim();
    if (!clean) continue;
    for (const prefix of DOCKYARD_CACHE_DB_PREFIXES) {
      dbNames.add(`${prefix}${clean}`);
    }
  }
  writeTrackedCacheUserIds([]);
  await Promise.all([...dbNames].map((name) => deleteIndexedDbDatabase(name)));
}

/**
 * Evicts cached entries for organizations the active user no longer belongs to, and removes
 * any IndexedDB query caches belonging to other users on the same browser profile.
 */
export async function evictStaleDockyardQueryCaches(input: {
  readonly activeUserId: string;
  readonly allowedOrgIds: ReadonlySet<string>;
  readonly storages: ReadonlyArray<QueryCacheAdapter | undefined>;
}): Promise<void> {
  const activeUserId = input.activeUserId.trim();
  if (!activeUserId) return;

  const activeDbNames = new Set(
    DOCKYARD_CACHE_DB_PREFIXES.map((prefix) => `${prefix}${activeUserId}`),
  );
  const staleDbNames = new Set<string>();
  for (const name of await listDockyardCacheDatabaseNames()) {
    if (!activeDbNames.has(name)) staleDbNames.add(name);
  }
  for (const trackedUserId of readTrackedCacheUserIds()) {
    if (trackedUserId !== activeUserId) {
      for (const prefix of DOCKYARD_CACHE_DB_PREFIXES) {
        staleDbNames.add(`${prefix}${trackedUserId}`);
      }
    }
  }
  writeTrackedCacheUserIds([activeUserId]);
  await Promise.all([...staleDbNames].map((name) => deleteIndexedDbDatabase(name)));

  await Promise.all(
    input.storages.map(async (storage) => {
      if (!storage) return;
      try {
        const rows = await storage.load();
        const removals: Array<Promise<void>> = [];
        for (const row of rows) {
          const parsed = parseCacheIdentity(row.identity);
          const keep =
            parsed !== null &&
            parsed.userId === activeUserId &&
            parsed.orgId !== null &&
            input.allowedOrgIds.has(parsed.orgId);
          if (!keep) {
            removals.push(storage.remove(row.key).catch(() => {}));
          }
        }
        await Promise.all(removals);
      } catch {
        // ignore storage errors
      }
    }),
  );
}

function parseTimestampMs(value: string | number | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isStaleSummary(
  existing: WorkstreamSummary | undefined,
  incoming: WorkstreamSummary,
): boolean {
  if (!existing) return false;
  if (existing.syncRevision !== undefined && incoming.syncRevision !== undefined) {
    return incoming.syncRevision < existing.syncRevision;
  }
  const existingMs = parseTimestampMs(existing.updatedAt);
  const incomingMs = parseTimestampMs(incoming.updatedAt);
  return existingMs !== null && incomingMs !== null && incomingMs < existingMs;
}

function isStaleItem(
  existing: WorkstreamItemRecord | undefined,
  incoming: WorkstreamItemRecord,
): boolean {
  if (!existing) return false;
  const existingMs = parseTimestampMs(existing.updatedAt);
  const incomingMs = parseTimestampMs(incoming.updatedAt);
  return existingMs !== null && incomingMs !== null && incomingMs < existingMs;
}

function upsert<T extends { readonly id: string }>(list: readonly T[], item: T, first = false) {
  const index = list.findIndex((entry) => entry.id === item.id);
  if (index < 0) return first ? [item, ...list] : [...list, item];
  return list.with(index, item);
}

function isSummary(value: unknown): value is WorkstreamSummary {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "title" in value &&
    typeof value.title === "string" &&
    "goal" in value &&
    typeof value.goal === "string"
  );
}

function isDetail(value: unknown): value is WorkstreamDetail {
  return (
    typeof value === "object" &&
    value !== null &&
    "workstream" in value &&
    isSummary(value.workstream) &&
    "items" in value &&
    Array.isArray(value.items) &&
    "threads" in value &&
    Array.isArray(value.threads)
  );
}

interface WorkstreamCacheOptions {
  readonly userId: string | null;
  readonly orgId: string | null;
  readonly fetchBatch?: (ids: readonly string[]) => Promise<
    | {
        readonly ok: true;
        readonly data: { readonly details: readonly (WorkstreamDetail | null)[] };
      }
    | { readonly ok: false; readonly error: string; readonly status?: number }
  >;
  readonly fetchDetail: (id: string) => Promise<DetailResult>;
  readonly notify: () => void;
  readonly storage?: QueryCacheAdapter | undefined;
}

export class WorkstreamCache {
  list: readonly WorkstreamSummary[] = [];
  hydrated = false;
  readonly details = new Map<string, WorkstreamDetailState>();
  private _detailsSnapshot: ReadonlyMap<string, WorkstreamDetailState> | null = null;
  private threadIndex?: {
    list: readonly WorkstreamSummary[];
    details: ReadonlyMap<string, WorkstreamDetailState>;
    byThread: Map<string, WorkstreamSummary[]>;
  };
  private rawList: readonly WorkstreamSummary[] = [];
  private readonly rawDetails = new Map<string, WorkstreamDetailState>();
  private readonly optimisticLayers = new Map<
    string,
    Array<{ readonly token: symbol; readonly apply: Update }>
  >();
  private syncGeneration = 0;
  private readonly confirmed = new Map<string, number>();
  private readonly fresh = new Set<string>();
  private readonly pending = new Map<string, Update[]>();
  private readonly options: WorkstreamCacheOptions;
  private readonly now = Date.now;
  private readonly identity: string;
  private readonly restored: Promise<void>;
  private closed = false;

  constructor(options: WorkstreamCacheOptions) {
    this.options = options;
    this.identity = JSON.stringify([options.userId, options.orgId]);
    this.restored = this.restore().catch(() => {});
  }

  close() {
    this.closed = true;
    this.pending.clear();
    this.optimisticLayers.clear();
  }

  get detailsSnapshot(): ReadonlyMap<string, WorkstreamDetailState> {
    if (this._detailsSnapshot === null) {
      this._detailsSnapshot = new Map(this.details);
    }
    return this._detailsSnapshot;
  }

  // Invert the sidebar filter once per snapshot, not once per visible thread.
  forThread(threadId: string): readonly WorkstreamSummary[] | undefined {
    const details = this.detailsSnapshot;
    if (this.threadIndex?.list !== this.list || this.threadIndex.details !== details) {
      const byThread = new Map<string, WorkstreamSummary[]>();
      for (const workstream of this.list) {
        const ids = resolveWorkstreamThreadIds({
          workstreamId: workstream.id,
          workstream,
          detail: details.get(workstream.id)?.detail,
        });
        for (const id of ids) {
          const entries = byThread.get(id);
          if (entries) entries.push(workstream);
          else byThread.set(id, [workstream]);
        }
      }
      this.threadIndex = { list: this.list, details, byThread };
    }
    return this.threadIndex.byThread.get(threadId);
  }

  private key(id: string) {
    return JSON.stringify([this.options.orgId, id]);
  }

  private project(id: string) {
    const raw = this.rawDetails.get(id);
    if (!raw) {
      this.details.delete(id);
      this._detailsSnapshot = null;
      return;
    }
    const layers = this.optimisticLayers.get(id);
    if (!layers?.length || !raw.detail) {
      this.details.set(id, raw);
      this._detailsSnapshot = null;
      return;
    }
    const projected = layers.reduce((detail, layer) => layer.apply(detail), raw.detail);
    this.details.set(id, { ...raw, detail: projected });
    this._detailsSnapshot = null;
  }

  private projectList() {
    if (this.optimisticLayers.size === 0) {
      this.list = this.rawList;
      return;
    }
    this.list = this.rawList.map((summary) => {
      const layers = this.optimisticLayers.get(summary.id);
      if (!layers?.length) return summary;
      return this.details.get(summary.id)?.detail?.workstream ?? summary;
    });
  }

  private setRawDetailState(id: string, state: WorkstreamDetailState) {
    this.rawDetails.set(id, state);
    this.project(id);
  }

  private async restore() {
    if (!this.options.storage) return;
    const initialList = this.rawList;
    const rows = await this.options.storage.load();
    if (this.closed) return;
    const saved = rows.filter((row) => row.version === VERSION && row.identity === this.identity);
    const list = saved.find((row) => row.key === this.key(LIST))?.value;
    if (this.rawList === initialList && Array.isArray(list) && list.every(isSummary)) {
      this.rawList = list;
    }
    const current = new Map(this.rawList.map((ws) => [ws.id, ws]));
    const canRestoreThread = (t: WorkstreamLinkedThread) =>
      t.myRole === "none" || (t.ownerUserId === this.options.userId && t.myRole === "owner");
    for (const { key, value } of saved) {
      if (!isDetail(value)) continue;
      const id = value.workstream.id;
      const summary = current.get(id);
      const state = this.rawDetails.get(id);
      if (!summary || key !== this.key(id) || state?.detail) continue;
      // Older clients could persist collaborator coordinator reports before this filter existed.
      const sanitizedCoordinatorThread =
        value.coordinatorThread !== undefined
          ? value.coordinatorThread && canRestoreThread(value.coordinatorThread)
            ? value.coordinatorThread
            : null
          : undefined;
      const sanitizedValue: WorkstreamDetail = {
        ...value,
        threads: value.threads.filter(canRestoreThread),
        ...(sanitizedCoordinatorThread !== undefined
          ? { coordinatorThread: sanitizedCoordinatorThread }
          : {}),
      };
      const restored: WorkstreamDetail = { ...sanitizedValue, workstream: summary };
      this.confirm(sanitizedValue);
      if (this.hydrated && this.current(summary)) this.fresh.add(id);
      const updates = this.pending.get(id);
      this.setRawDetailState(id, {
        detail: updates?.reduce((detail, change) => change(detail), restored) ?? restored,
        loading: state?.loading ?? false,
        error: null,
      });
    }
    this.projectList();
    this.options.notify();
  }

  private save(id: string, value: WorkstreamDetail | readonly WorkstreamSummary[]) {
    if (!this.options.storage || this.closed) return;
    void this.options.storage
      .put(this.key(id), {
        identity: this.identity,
        version: VERSION,
        ts: this.now(),
        value,
      })
      .catch(() => {});
  }

  // Only a full read proves completeness. Live events can carry a newer summary
  // before the other changes in the same commit have arrived.
  private confirm(detail: WorkstreamDetail) {
    const { id, syncRevision, threadCount } = detail.workstream;
    this.confirmed.delete(id);
    const coordinatorThread = detail.coordinatorThread ?? null;
    const coordinatorOwnedOrAbsent =
      coordinatorThread === null ||
      (coordinatorThread.myRole === "owner" &&
        coordinatorThread.ownerUserId === this.options.userId);
    if (
      syncRevision !== undefined &&
      detail.threads.length === threadCount &&
      detail.threads.every((t) => t.myRole === "owner" && t.ownerUserId === this.options.userId) &&
      coordinatorOwnedOrAbsent
    ) {
      this.confirmed.set(id, syncRevision);
    }
  }

  private current(summary: WorkstreamSummary) {
    return (
      summary.syncRevision !== undefined && this.confirmed.get(summary.id) === summary.syncRevision
    );
  }

  private setDetail(detail: WorkstreamDetail) {
    const id = detail.workstream.id;
    this.setRawDetailState(id, { detail, loading: this.pending.has(id), error: null });
    this.projectList();
    // Shared thread access can expire between sessions. Only persist reports the viewer owns.
    const { syncRevision: _syncRevision, ...summary } = detail.workstream;
    const persistThread = (t: WorkstreamLinkedThread) =>
      t.myRole === "none" || (t.ownerUserId === this.options.userId && t.myRole === "owner");
    const persistedCoordinatorThread =
      detail.coordinatorThread && persistThread(detail.coordinatorThread)
        ? detail.coordinatorThread
        : null;
    this.save(id, {
      ...detail,
      workstream: this.current(detail.workstream) ? detail.workstream : summary,
      threads: detail.threads.filter(persistThread),
      ...(detail.coordinatorThread !== undefined
        ? { coordinatorThread: persistedCoordinatorThread }
        : {}),
    });
  }

  private forget(id: string) {
    this.pending.delete(id);
    this.optimisticLayers.delete(id);
    this.rawDetails.delete(id);
    this.details.delete(id);
    this._detailsSnapshot = null;
    this.confirmed.delete(id);
    this.fresh.delete(id);
    void this.options.storage?.remove(this.key(id)).catch(() => {});
  }

  remove(id: string) {
    this.forget(id);
    this.rawList = this.rawList.filter((ws) => ws.id !== id);
    this.projectList();
    this.save(LIST, this.rawList);
  }

  /**
   * Layers a local optimistic update over authoritative workstream state without writing
   * unconfirmed changes to persistent storage. Live updates and loads re-project underneath.
   */
  beginOptimistic(id: string, apply: Update): OptimisticWorkstreamHandle {
    const token = Symbol("optimistic-workstream");
    const existing = this.optimisticLayers.get(id) ?? [];
    this.optimisticLayers.set(id, [...existing, { token, apply }]);
    this.project(id);
    this.projectList();
    this.options.notify();

    let settled = false;
    const hasLayer = () =>
      this.optimisticLayers.get(id)?.some((entry) => entry.token === token) ?? false;
    const clearLayer = () => {
      const current = this.optimisticLayers.get(id);
      if (!current) return;
      const remaining = current.filter((entry) => entry.token !== token);
      if (remaining.length === 0) this.optimisticLayers.delete(id);
      else this.optimisticLayers.set(id, remaining);
    };

    return {
      commit: (applyAuthoritative) => {
        if (settled) return;
        settled = true;
        if (this.closed || !hasLayer()) return;
        clearLayer();
        if (applyAuthoritative) {
          applyAuthoritative();
        }
        this.project(id);
        this.projectList();
        this.options.notify();
      },
      rollback: () => {
        if (settled) return;
        settled = true;
        if (this.closed || !hasLayer()) return;
        clearLayer();
        this.project(id);
        this.projectList();
        this.options.notify();
      },
    };
  }

  snapshot(
    list: readonly WorkstreamSummary[],
    shown: ReadonlySet<string>,
    access?: ReadonlySet<string>,
  ) {
    if (list.some((ws) => ws.orgId && ws.orgId !== this.options.orgId)) return;
    const current = new Map(list.map((ws) => [ws.id, ws]));
    this.fresh.clear();
    // A request from before a disconnect may predate missed edits or an access revocation.
    const requested = new Set([...shown, ...this.pending.keys()]);
    for (const id of this.pending.keys()) this.cancel(id);
    for (const [id, state] of this.rawDetails) {
      const summary = current.get(id);
      if (!summary) {
        this.forget(id);
      } else if (state.detail) {
        if (this.current(summary)) this.fresh.add(id);
        const keepThread = (t: WorkstreamLinkedThread) =>
          !access ||
          t.myRole === "none" ||
          t.ownerUserId === this.options.userId ||
          access.has(t.threadId);
        const threads = state.detail.threads.filter(keepThread);
        const activeCoordId =
          summary.coordinator && summary.coordinator.leaseState !== "released"
            ? summary.coordinator.threadId
            : null;
        const coordinatorThread =
          state.detail.coordinatorThread !== undefined
            ? state.detail.coordinatorThread &&
              state.detail.coordinatorThread.threadId === activeCoordId &&
              keepThread(state.detail.coordinatorThread)
              ? state.detail.coordinatorThread
              : null
            : undefined;
        this.setRawDetailState(id, {
          ...state,
          detail: {
            ...state.detail,
            workstream: summary,
            threads,
            ...(coordinatorThread !== undefined ? { coordinatorThread } : {}),
          },
        });
      }
    }
    this.rawList = list;
    this.projectList();
    this.hydrated = true;
    this.save(LIST, list);
    void this.sync(list, requested, ++this.syncGeneration);
  }

  private cancel(id: string) {
    this.pending.delete(id);
    const state = this.rawDetails.get(id);
    if (state) this.setRawDetailState(id, { ...state, loading: false });
  }

  private async sync(
    list: readonly WorkstreamSummary[],
    shown: ReadonlySet<string>,
    generation: number,
  ) {
    await this.restored;
    if (this.closed || generation !== this.syncGeneration) return;
    for (const id of shown) if (this.rawList.some((ws) => ws.id === id)) void this.load(id);
    if (!this.options.storage) return;
    const fetchBatch = this.options.fetchBatch;
    const remaining = list
      .filter((ws) => !isClosedWorkstreamStatus(ws.status))
      .map((ws) => ws.id)
      .reverse();
    while (remaining.length && !this.closed && generation === this.syncGeneration) {
      const batch: string[] = [];
      while (remaining.length && batch.length < WORKSTREAM_SYNC_BATCH) {
        const id = remaining.pop()!;
        if (!this.fresh.has(id) && !this.pending.has(id) && this.rawList.some((ws) => ws.id === id))
          batch.push(id);
      }
      if (!batch.length) return;
      if (!fetchBatch || list[0]?.syncRevision === undefined) {
        for (const id of batch) {
          if (this.closed || generation !== this.syncGeneration) return;
          if (this.rawList.some((ws) => ws.id === id)) await this.load(id);
        }
        continue;
      }

      const requests = batch.map((id) => this.begin(id));
      this.options.notify();
      const result = await fetchBatch(batch);
      if (this.closed || generation !== this.syncGeneration) return;
      const details = result.ok ? result.data.details : undefined;
      for (const [index, id] of batch.entries()) {
        const updates = requests[index]!;
        if (this.pending.get(id) !== updates) continue;
        const detail = details?.[index];
        if (!result.ok) this.finish(id, updates, result);
        else if (detail === undefined) this.cancel(id);
        else if (detail === null) this.remove(id);
        else this.finish(id, updates, { ok: true, data: detail });
      }
      this.options.notify();
      if (!details?.length) return;
      // A large workstream can fill the response budget before the end of the batch.
      remaining.push(...batch.slice(details.length).reverse());
    }
  }

  private update(id: string, change: Update) {
    // Replay events that arrived while the server read was in flight, even on a cold open.
    this.pending.get(id)?.push(change);
    const detail = this.rawDetails.get(id)?.detail;
    if (!detail) {
      this.confirmed.delete(id);
      return;
    }
    const next = change(detail);
    if (next === detail) return;
    this.confirmed.delete(id);
    this.setDetail(next);
  }

  upsert(workstream: WorkstreamSummary, change?: Update) {
    if (workstream.orgId && workstream.orgId !== this.options.orgId) return;
    const existingSummary =
      this.rawDetails.get(workstream.id)?.detail?.workstream ??
      this.rawList.find((entry) => entry.id === workstream.id);
    const staleSummary = isStaleSummary(existingSummary, workstream);
    if (staleSummary && !change) return;
    if (!staleSummary) {
      this.rawList = upsert(this.rawList, workstream, true);
      this.projectList();
      this.save(LIST, this.rawList);
    }
    this.update(workstream.id, (detail) => {
      const updated = change?.(detail) ?? detail;
      if (staleSummary || isStaleSummary(detail.workstream, workstream)) return updated;
      return { ...updated, workstream };
    });
    if (
      !staleSummary &&
      this.options.storage &&
      !isClosedWorkstreamStatus(workstream.status) &&
      !this.rawDetails.has(workstream.id)
    )
      void this.load(workstream.id);
  }

  item(id: string, itemId: string, item: WorkstreamItemRecord | null, summary?: WorkstreamSummary) {
    const change = (detail: WorkstreamDetail) => {
      const staleBySummary = summary !== undefined && isStaleSummary(detail.workstream, summary);
      const existing = detail.items.find((entry) => entry.id === itemId);
      if (item && item.filingState !== "pending") {
        if (isStaleItem(existing, item) || staleBySummary) return detail;
        return {
          ...detail,
          items: upsert(detail.items, item),
        };
      }
      if (staleBySummary || (item && isStaleItem(existing, item))) return detail;
      if (!existing) return detail;
      return {
        ...detail,
        items: detail.items.filter((entry) => entry.id !== itemId),
      };
    };
    if (summary) this.upsert(summary, change);
    else this.update(id, change);
  }

  reorderItems(
    id: string,
    itemOrders: ReadonlyArray<{ readonly id: string; readonly sortOrder: number }>,
    summary?: WorkstreamSummary,
    updatedAt?: number,
  ): boolean {
    const existingSummary =
      this.rawDetails.get(id)?.detail?.workstream ?? this.rawList.find((entry) => entry.id === id);
    if (summary !== undefined && isStaleSummary(existingSummary, summary)) {
      return false;
    }
    const orderById = new Map(itemOrders.map((entry) => [entry.id, entry.sortOrder]));
    const reorderTimestamp =
      typeof updatedAt === "number" && Number.isFinite(updatedAt)
        ? updatedAt
        : parseTimestampMs(summary?.updatedAt);
    const change = (detail: WorkstreamDetail) => {
      if (summary !== undefined && isStaleSummary(detail.workstream, summary)) return detail;
      let changed = false;
      const items = detail.items.map((entry) => {
        const nextOrder = orderById.get(entry.id);
        if (nextOrder === undefined) return entry;
        const existingMs = parseTimestampMs(entry.updatedAt);
        const nextUpdatedAt =
          reorderTimestamp !== null && (existingMs === null || reorderTimestamp > existingMs)
            ? reorderTimestamp
            : entry.updatedAt;
        if (entry.sortOrder === nextOrder && nextUpdatedAt === entry.updatedAt) return entry;
        changed = true;
        return {
          ...entry,
          sortOrder: nextOrder,
          ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
        };
      });
      return changed ? { ...detail, items } : detail;
    };
    if (summary) this.upsert(summary, change);
    else this.update(id, change);
    return true;
  }

  thread(id: string, thread: WorkstreamLinkedThread) {
    this.update(id, (detail) => {
      const isCoordinator =
        detail.coordinatorThread?.threadId === thread.threadId ||
        (detail.workstream.coordinator?.leaseState !== "released" &&
          detail.workstream.coordinator?.threadId === thread.threadId);
      return {
        ...detail,
        threads: detail.threads.map((t) => (t.threadId === thread.threadId ? thread : t)),
        ...(isCoordinator ? { coordinatorThread: thread } : {}),
      };
    });
  }

  revoke(threadId: string) {
    for (const [id, state] of this.rawDetails) {
      const matchesCoordinator = state.detail?.coordinatorThread?.threadId === threadId;
      if (
        state.loading ||
        matchesCoordinator ||
        state.detail?.threads.some((t) => t.threadId === threadId)
      ) {
        this.update(id, (detail) => ({
          ...detail,
          threads: detail.threads.filter((t) => t.threadId !== threadId),
          ...(detail.coordinatorThread?.threadId === threadId ? { coordinatorThread: null } : {}),
        }));
        this.fresh.delete(id);
      }
    }
  }

  async load(id: string, force = false) {
    if (this.closed || (!force && (this.pending.has(id) || this.fresh.has(id)))) return;
    const updates = this.begin(id);
    this.options.notify();
    const result = await this.options.fetchDetail(id);
    if (this.pending.get(id) !== updates) return;
    this.finish(id, updates, result);
    this.options.notify();
  }

  private begin(id: string) {
    const updates: Update[] = [];
    this.pending.set(id, updates);
    this.setRawDetailState(id, {
      detail: this.rawDetails.get(id)?.detail ?? null,
      loading: true,
      error: null,
    });
    return updates;
  }

  private finish(id: string, updates: Update[], result: DetailResult) {
    if (this.pending.get(id) !== updates) return;
    this.pending.delete(id);
    if (
      result.ok &&
      result.data.workstream.id === id &&
      (!result.data.workstream.orgId || result.data.workstream.orgId === this.options.orgId)
    ) {
      const detail = updates.reduce((value, change) => change(value), result.data);
      this.fresh.add(id);
      if (!updates.length) this.confirm(detail);
      const summary = this.rawList.find((entry) => entry.id === id);
      if (
        !summary ||
        !summary.updatedAt ||
        summary.updatedAt !== detail.workstream.updatedAt ||
        summary.syncRevision !== detail.workstream.syncRevision
      ) {
        this.rawList = upsert(this.rawList, detail.workstream, true);
        this.projectList();
        this.save(LIST, this.rawList);
      }
      this.setDetail(detail);
    } else {
      this.fresh.delete(id);
      if (result.ok || result.status === 401 || result.status === 403 || result.status === 404) {
        this.remove(id);
      }
      this.setRawDetailState(id, {
        detail: this.rawDetails.get(id)?.detail ?? null,
        loading: false,
        error: result.ok ? null : result.error,
      });
    }
  }
}
