export interface CacheEntry {
  readonly key: string;
  readonly vector: readonly number[];
  readonly expiresAt: number;
}

export class VectorCache {
  readonly #store = new Map<string, CacheEntry>();
  readonly #maxEntries: number;

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  set(key: string, vector: readonly number[], ttlMs: number, now = Date.now()): void {
    if (this.#store.size > this.#maxEntries) {
      const oldestKey = this.#store.keys().next().value;
      if (oldestKey !== undefined) {
        this.#store.delete(oldestKey);
      }
    }
    this.#store.set(key, { key, vector, expiresAt: now + ttlMs });
  }

  get(key: string, now = Date.now()): readonly number[] | undefined {
    const entry = this.#store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.#store.delete(key);
      return undefined;
    }
    return entry.vector;
  }

  get size(): number {
    return this.#store.size;
  }
}
