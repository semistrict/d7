import type { Pool } from "pg";
import { cosineSimilarity } from "./similarity.ts";

/** Durable vectors in Postgres. */
export class VectorStore {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async nearest(query: readonly number[], limit: number): Promise<readonly string[]> {
    const { rows } = await this.#pool.query("select key, vector from vectors");
    return rows
      .toSorted((a, b) => cosineSimilarity(b.vector, query) - cosineSimilarity(a.vector, query))
      .slice(0, limit)
      .map((row) => row.key);
  }
}
