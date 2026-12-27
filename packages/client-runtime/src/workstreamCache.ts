import { createIndexedDbQueryCache, type QueryCacheAdapter } from "@lunora/client";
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

type DetailResult =
  | { readonly ok: true; readonly data: WorkstreamDetail }
  | { readonly ok: false; readonly error: string; readonly status?: number | undefined };

type Update = (detail: WorkstreamDetail) => WorkstreamDetail;
const LIST = "list";
const VERSION = "1";

export function workstreamStorage(userId: string) {
  try {
    if (typeof indexedDB === "undefined") return undefined;
    return createIndexedDbQueryCache({ databaseName: "d7:workstreams:" + userId, maxEntries: 64 });
  } catch {
    return undefined;
  }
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
  readonly fetchDetail: (id: string) => Promise<DetailResult>;
  readonly notify: () => void;
  readonly storage?: QueryCacheAdapter | undefined;
}

export class WorkstreamCache {
  list: readonly WorkstreamSummary[] = [];
  hydrated = false;
  readonly details = new Map<string, WorkstreamDetailState>();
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
  }

  private key(id: string) {
    return JSON.stringify([this.options.orgId, id]);
  }

  private async restore() {
    if (!this.options.storage) return;
    const initialList = this.list;
    const rows = await this.options.storage.load();
    if (this.closed) return;
    const saved = rows.filter((row) => row.version === VERSION && row.identity === this.identity);
    const list = saved.find((row) => row.key === this.key(LIST))?.value;
    if (this.list === initialList && Array.isArray(list) && list.every(isSummary)) {
      this.list = list;
    }
    const current = new Map(this.list.map((ws) => [ws.id, ws]));
    for (const { key, value } of saved) {
      if (!isDetail(value)) continue;
      const id = value.workstream.id;
      const summary = current.get(id);
      const state = this.details.get(id);
      if (!summary || key !== this.key(id) || state?.detail) continue;
      const restored = { ...value, workstream: summary };
      const updates = this.pending.get(id);
      this.details.set(id, {
        detail: updates?.reduce((detail, change) => change(detail), restored) ?? restored,
        loading: state?.loading ?? false,
        error: null,
      });
    }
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

  private setDetail(detail: WorkstreamDetail) {
    const id = detail.workstream.id;
    this.details.set(id, { detail, loading: this.pending.has(id), error: null });
    // Shared thread access can expire between sessions. Only persist reports the viewer owns.
    this.save(id, {
      ...detail,
      threads: detail.threads.filter(
        (t) =>
          t.myRole === "none" || (t.ownerUserId === this.options.userId && t.myRole === "owner"),
      ),
    });
  }

  private forget(id: string) {
    this.pending.delete(id);
    this.details.delete(id);
    this.fresh.delete(id);
    void this.options.storage?.remove(this.key(id)).catch(() => {});
  }

  remove(id: string) {
    this.forget(id);
    this.list = this.list.filter((ws) => ws.id !== id);
    this.save(LIST, this.list);
  }

  snapshot(
    list: readonly WorkstreamSummary[],
    shown: ReadonlySet<string>,
    access?: ReadonlySet<string>,
  ) {
    const first = !this.hydrated;
    if (list.some((ws) => ws.orgId && ws.orgId !== this.options.orgId)) return;
    const current = new Map(list.map((ws) => [ws.id, ws]));
    this.fresh.clear();
    // A request from before a disconnect may predate missed edits or an access revocation.
    if (!first) {
      for (const id of this.pending.keys()) {
        const state = this.details.get(id);
        if (state) this.details.set(id, { ...state, loading: false });
      }
      this.pending.clear();
    }
    for (const [id, state] of this.details) {
      const summary = current.get(id);
      if (!summary) {
        this.forget(id);
      } else if (state.detail) {
        const threads = state.detail.threads.filter(
          (t) =>
            !access ||
            t.myRole === "none" ||
            t.ownerUserId === this.options.userId ||
            access.has(t.threadId),
        );
        this.details.set(id, {
          ...state,
          detail: { ...state.detail, workstream: summary, threads },
        });
      }
    }
    this.list = list;
    this.hydrated = true;
    this.save(LIST, list);
    for (const id of shown) {
      if (current.has(id)) void this.load(id);
    }
    if (first && this.options.storage) {
      void this.warmRecent(list);
    }
  }

  private async warmRecent(list: readonly WorkstreamSummary[]) {
    await this.restored;
    for (const { id } of list.filter((ws) => ws.status === "active").slice(0, 4)) {
      if (this.closed) return;
      if (this.list.some((ws) => ws.id === id)) await this.load(id);
    }
  }

  private update(id: string, change: Update) {
    // Replay events that arrived while the server read was in flight, even on a cold open.
    this.pending.get(id)?.push(change);
    const detail = this.details.get(id)?.detail;
    if (detail) this.setDetail(change(detail));
  }

  upsert(workstream: WorkstreamSummary, change?: Update) {
    if (workstream.orgId && workstream.orgId !== this.options.orgId) return;
    this.list = upsert(this.list, workstream, true);
    this.save(LIST, this.list);
    this.update(workstream.id, (detail) => ({ ...(change?.(detail) ?? detail), workstream }));
  }

  item(id: string, itemId: string, item: WorkstreamItemRecord | null, summary?: WorkstreamSummary) {
    const change = (detail: WorkstreamDetail) => ({
      ...detail,
      items:
        item && item.filingState !== "pending"
          ? upsert(detail.items, item)
          : detail.items.filter((entry) => entry.id !== itemId),
    });
    if (summary) this.upsert(summary, change);
    else this.update(id, change);
  }

  thread(id: string, thread: WorkstreamLinkedThread) {
    this.update(id, (detail) => ({
      ...detail,
      threads: detail.threads.map((t) => (t.threadId === thread.threadId ? thread : t)),
    }));
  }

  revoke(threadId: string) {
    for (const [id, state] of this.details) {
      if (state.loading || state.detail?.threads.some((t) => t.threadId === threadId)) {
        this.update(id, (detail) => ({
          ...detail,
          threads: detail.threads.filter((t) => t.threadId !== threadId),
        }));
        this.fresh.delete(id);
      }
    }
  }

  async load(id: string, force = false) {
    if (this.closed || (!force && (this.pending.has(id) || this.fresh.has(id)))) return;
    const updates: Update[] = [];
    this.pending.set(id, updates);
    this.details.set(id, {
      detail: this.details.get(id)?.detail ?? null,
      loading: true,
      error: null,
    });
    this.options.notify();

    const result = await this.options.fetchDetail(id);
    if (this.pending.get(id) !== updates) return;
    this.pending.delete(id);
    if (
      result.ok &&
      result.data.workstream.id === id &&
      (!result.data.workstream.orgId || result.data.workstream.orgId === this.options.orgId)
    ) {
      const detail = updates.reduce((value, change) => change(value), result.data);
      this.fresh.add(id);
      const summary = this.list.find((entry) => entry.id === id);
      if (!summary || !summary.updatedAt || summary.updatedAt !== detail.workstream.updatedAt) {
        this.list = upsert(this.list, detail.workstream, true);
        this.save(LIST, this.list);
      }
      this.setDetail(detail);
    } else {
      this.fresh.delete(id);
      if (result.ok || result.status === 401 || result.status === 403 || result.status === 404) {
        this.remove(id);
      }
      this.details.set(id, {
        detail: this.details.get(id)?.detail ?? null,
        loading: false,
        error: result.ok ? null : result.error,
      });
    }
    this.options.notify();
  }
}
