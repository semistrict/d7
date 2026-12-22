import { embed } from "./embedder.ts";
import type { VectorCache } from "./vectorCache.ts";
import type { VectorStore } from "./vectorStore.ts";

const HOUR = 3_600_000;

/** GET /search?q= : embed the query (cached), then rank stored vectors. */
export async function search(q: string, cache: VectorCache, store: VectorStore) {
  let vector = cache.get(q);
  if (!vector) {
    vector = await embed(q);
    cache.set(q, vector, HOUR);
  }
  return store.nearest(vector, 10);
}
